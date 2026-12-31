import fs from "node:fs";
import path from "node:path";
import { vi } from "vitest";

// The router resolves dropdown keys through the capability mapper, which reads
// its names from adapter-core's I18n — no js-controller in a unit test.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: vi.fn((key: string) => ({ en: key })),
    translate: vi.fn((key: string) => key),
  },
}));

import { CommandRouter } from "./command-router";
import { DeviceRegistry } from "./device-registry";
import type { EffectOrder } from "./effects";
import type { GoveeCloudClient } from "./govee-cloud-client";
import type { GoveeLanClient } from "./govee-lan-client";
import type { RateLimiter } from "./rate-limiter";
import { CLOUD_APPLIANCE_DAILY_LIMIT, LAN_STATUS_AFTER_COMMAND_MS } from "./timing-constants";
import { mockLog } from "../../test/test-helpers";
import type { GoveeDevice, TimerAdapter } from "./types";

/** A catalog with no entries — tests that don't care about quirks. */
const emptyRegistry = (): DeviceRegistry => new DeviceRegistry({ data: { devices: {} } });
/** The catalog the constructed modules read — reassigned per suite where quirks matter. */
let registry: DeviceRegistry = emptyRegistry();

interface LanCall {
  method: string;
  args: unknown[];
}

function makeLanStub(): { client: GoveeLanClient; calls: LanCall[] } {
  const calls: LanCall[] = [];
  const record =
    (method: string) =>
    (...args: unknown[]): void => {
      calls.push({ method, args });
    };
  const client = {
    setPower: record("setPower"),
    setBrightness: record("setBrightness"),
    setColor: record("setColor"),
    setColorTemperature: record("setColorTemperature"),
    setScene: record("setScene"),
    setMusicMode: record("setMusicMode"),
    setGradient: record("setGradient"),
    setPartSwitch: record("setPartSwitch"),
    setSegmentColor: record("setSegmentColor"),
    setSegmentBrightness: record("setSegmentBrightness"),
    sendPtReal: record("sendPtReal"),
    requestStatus: record("requestStatus"),
  } as unknown as GoveeLanClient;
  return { client, calls };
}

interface CloudCall {
  sku: string;
  device: string;
  capabilityType: string;
  instance: string;
  value: unknown;
}

function makeCloudStub(throwOn?: string): { client: GoveeCloudClient; calls: CloudCall[] } {
  const calls: CloudCall[] = [];
  const client = {
    controlDevice: (sku: string, device: string, capabilityType: string, instance: string, value: unknown) => {
      calls.push({ sku, device, capabilityType, instance, value });
      if (throwOn === capabilityType) {
        return Promise.reject(new Error(`stub-throw on ${capabilityType}`));
      }
      return Promise.resolve();
    },
  } as unknown as GoveeCloudClient;
  return { client, calls };
}

function makeRateLimiter(): RateLimiter {
  // Direct-pass implementation — tests don't need queueing semantics here,
  // just "runs the callback inline".
  return {
    tryExecute: async (fn: () => Promise<void>): Promise<boolean> => {
      await fn();
      return true;
    },
    // User-command sends run through the tracked variant (M3); inline here too.
    executeTracked: async (fn: () => Promise<void>): Promise<void> => {
      await fn();
    },
  } as unknown as RateLimiter;
}

// setTimeout never fires here: the router's only one-shot timer is the LAN
// read-back (audit B5), which has its own tests with a recording clock.
const noopTimers: TimerAdapter = {
  setInterval: () => undefined,
  clearInterval: () => undefined,
  setTimeout: (): ioBroker.Timeout | undefined => undefined,
  clearTimeout: () => undefined,
  delay: () => Promise.resolve(),
};

function makeDevice(overrides: Partial<GoveeDevice> = {}): GoveeDevice {
  return {
    sku: "H6160",
    deviceId: "AA:BB:CC:DD:EE:01",
    name: "Test Light",
    type: "devices.types.light",
    capabilities: [
      { type: "devices.capabilities.on_off", instance: "powerSwitch" },
      { type: "devices.capabilities.range", instance: "brightness" },
      { type: "devices.capabilities.color_setting", instance: "colorRgb" },
      { type: "devices.capabilities.color_setting", instance: "colorTemperatureK" },
      { type: "devices.capabilities.dynamic_scene", instance: "lightScene" },
      { type: "devices.capabilities.dynamic_scene", instance: "diyScene" },
      { type: "devices.capabilities.dynamic_scene", instance: "snapshot" },
      { type: "devices.capabilities.segment_color_setting", instance: "segmentedColorRgb" },
      { type: "devices.capabilities.segment_color_setting", instance: "segmentedBrightness" },
      { type: "devices.capabilities.mode", instance: "presetScene" },
    ],
    scenes: [{ name: "Aurora", value: { paramId: 1 } }],
    diyScenes: [{ name: "MyDiy", value: { paramId: 2 } }],
    snapshots: [{ name: "Snap1", value: 7 }],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    state: { online: true },
    channels: { lan: true, mqtt: false, cloud: true },
    lanIp: "192.168.1.42",
    segmentCount: 10,
    ...overrides,
  };
}

describe("CommandRouter", () => {
  describe("LAN read-back after a command (audit B5)", () => {
    /** A clock that records every one-shot timer instead of firing it. */
    function recordingTimers(): {
      timers: TimerAdapter;
      pending: Array<{ cb: () => void; ms: number; handle: number; cleared: boolean }>;
    } {
      const pending: Array<{ cb: () => void; ms: number; handle: number; cleared: boolean }> = [];
      const timers: TimerAdapter = {
        ...noopTimers,
        setTimeout: (cb, ms) => {
          const handle = pending.length + 1;
          pending.push({ cb, ms, handle, cleared: false });
          return handle as unknown as ioBroker.Timeout;
        },
        clearTimeout: t => {
          const entry = pending.find(p => p.handle === (t as unknown as number));
          if (entry) {
            entry.cleared = true;
          }
        },
      };
      return { timers, pending };
    }

    it("asks the light for its status once, LAN_STATUS_AFTER_COMMAND_MS after the command", async () => {
      const lan = makeLanStub();
      const clock = recordingTimers();
      const router = new CommandRouter(mockLog, clock.timers, registry);
      router.setLanClient(lan.client);
      await router.sendCommand(makeDevice(), "power", true);
      expect(lan.calls.map(c => c.method)).toEqual(["setPower"]);
      expect(clock.pending).toHaveLength(1);
      expect(clock.pending[0].ms).toBe(LAN_STATUS_AFTER_COMMAND_MS);
      clock.pending[0].cb();
      expect(lan.calls[1]).toEqual({ method: "requestStatus", args: ["192.168.1.42"] });
    });

    it("a burst of commands asks once — every new command restarts the wait", async () => {
      const lan = makeLanStub();
      const clock = recordingTimers();
      const router = new CommandRouter(mockLog, clock.timers, registry);
      router.setLanClient(lan.client);
      await router.sendCommand(makeDevice(), "power", true);
      await router.sendCommand(makeDevice(), "brightness", 40);
      expect(clock.pending).toHaveLength(2);
      expect(clock.pending[0].cleared).toBe(true);
      expect(clock.pending[1].cleared).toBe(false);
    });

    it("two lights keep their own wait", async () => {
      const lan = makeLanStub();
      const clock = recordingTimers();
      const router = new CommandRouter(mockLog, clock.timers, registry);
      router.setLanClient(lan.client);
      await router.sendCommand(makeDevice(), "power", true);
      await router.sendCommand(makeDevice({ deviceId: "AA:BB:CC:DD:EE:02", lanIp: "192.168.1.43" }), "power", true);
      expect(clock.pending.map(p => p.cleared)).toEqual([false, false]);
    });

    /** A scene and a snapshot the light takes over LAN. */
    const local = {
      sceneLibrary: [{ name: "Aurora", sceneCode: 10 }],
      snapshotBleCmds: [{ name: "Snap1", cmds: [["AAAA"]] }],
    } as Partial<GoveeDevice>;
    for (const [command, value, method] of [
      ["power", true, "setPower"],
      ["brightness", 40, "setBrightness"],
      ["colorRgb", "#ff0000", "setColor"],
      ["colorTemperature", 4000, "setColorTemperature"],
      ["gradientToggle", true, "setGradient"],
      ["lightScene", 1, "setScene"],
      ["snapshot", 1, "sendPtReal"],
      ["segmentColor:0", "#ff0000", "setSegmentColor"],
      ["segmentBrightness:0", 40, "setSegmentBrightness"],
      ["segmentBatch", "0-1:#ff0000", "setSegmentColor"],
      ["segmentBatch", "0-1::40", "setSegmentBrightness"],
    ] as const) {
      it(`${command} (${method}) whose datagram fails is refused and reported, and the light is asked once`, async () => {
        const lan = makeLanStub();
        (lan.client as unknown as Record<string, unknown>)[method] = () => Promise.reject(new Error("send failed"));
        const clock = recordingTimers();
        const router = new CommandRouter(mockLog, clock.timers, registry);
        router.setLanClient(lan.client);
        const results: unknown[] = [];
        router.onCommandResult = (_device, entry) => results.push(entry);
        await expect(router.sendCommand(makeDevice(local), command, value)).rejects.toThrow("send failed");
        expect(results).toEqual([{ stateId: command, value, transport: "LAN", ok: false, error: "send failed" }]);
        expect(clock.pending).toHaveLength(1);
        clock.pending[0].cb();
        expect(lan.calls.at(-1)).toEqual({ method: "requestStatus", args: ["192.168.1.42"] });
      });
    }

    it("a command that never got as far as the send, and one the cloud refused, ask the LAN light once too", async () => {
      const lan = makeLanStub();
      const clock = recordingTimers();
      const router = new CommandRouter(mockLog, clock.timers, registry);
      router.setLanClient(lan.client);
      await expect(router.sendCommand(makeDevice(), "lightScene", 9)).rejects.toThrow("invalid scene index");
      expect(clock.pending).toHaveLength(1);
      router.setCloudClient(makeCloudStub("devices.capabilities.toggle").client);
      await expect(
        router.sendCapabilityCommand(makeDevice(), "devices.capabilities.toggle", "x", true),
      ).rejects.toThrow("stub-throw");
      expect(clock.pending.map(p => p.cleared)).toEqual([true, false]);
    });

    it("a refused command is reported also where there is no cloud to carry it", async () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const results: unknown[] = [];
      router.onCommandResult = (_device, entry) => results.push(entry);
      await expect(
        router.sendCapabilityCommand(makeDevice({ lanIp: undefined }), "devices.capabilities.toggle", "x", true),
      ).rejects.toThrow("No Cloud connection");
      expect(results).toEqual([expect.objectContaining({ stateId: "x", ok: false })]);
    });

    it("the question goes to the address of now — a device that lost its own meanwhile is not asked (GV-24)", () => {
      const lan = makeLanStub();
      const clock = recordingTimers();
      const router = new CommandRouter(mockLog, clock.timers, registry);
      router.setLanClient(lan.client);
      const moved = makeDevice();
      router.askAfterFailure(moved);
      moved.lanIp = "192.168.1.43";
      clock.pending[0].cb();
      expect(lan.calls).toEqual([{ method: "requestStatus", args: ["192.168.1.43"] }]);
      router.askAfterFailure(moved);
      delete moved.lanIp;
      clock.pending[1].cb();
      expect(lan.calls).toHaveLength(1);
    });

    it("a command the stopping adapter cuts off asks for nothing any more", () => {
      const lan = makeLanStub();
      const clock = recordingTimers();
      const router = new CommandRouter(mockLog, clock.timers, registry);
      router.setLanClient(lan.client);
      router.isUnloading = () => true;
      router.askAfterFailure(makeDevice());
      expect(clock.pending).toHaveLength(0);
      router.isUnloading = () => false;
      router.askAfterFailure(makeDevice());
      expect(clock.pending).toHaveLength(1);
    });

    it("a device its LAN answers do not speak for is not asked over LAN after a failure", () => {
      const lan = makeLanStub();
      const clock = recordingTimers();
      const router = new CommandRouter(mockLog, clock.timers, registry);
      router.setLanClient(lan.client);
      router.askAfterFailure(makeDevice({ type: "devices.types.heater" }));
      router.askAfterFailure(makeDevice({ lanIp: undefined }));
      expect(clock.pending).toHaveLength(0);
    });

    it("a light without LAN address schedules nothing", async () => {
      const lan = makeLanStub();
      const clock = recordingTimers();
      const router = new CommandRouter(mockLog, clock.timers, registry);
      router.setLanClient(lan.client);
      router.setCloudClient(makeCloudStub().client);
      await router.sendCommand(makeDevice({ lanIp: undefined }), "power", true);
      expect(clock.pending).toHaveLength(0);
    });
  });

  describe("sendCommand — LAN priority", () => {
    it("routes power to LAN setPower when device has lanIp", async () => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      await router.sendCommand(makeDevice(), "power", true);
      expect(lan.calls).toHaveLength(1);
      expect(lan.calls[0].method).toBe("setPower");
      expect(lan.calls[0].args).toEqual(["192.168.1.42", true]);
    });

    it("routes brightness to LAN setBrightness", async () => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      await router.sendCommand(makeDevice(), "brightness", 75);
      expect(lan.calls[0].method).toBe("setBrightness");
      expect(lan.calls[0].args).toEqual(["192.168.1.42", 75]);
    });

    it("routes colorRgb to LAN setColor with hex parsed to rgb", async () => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      await router.sendCommand(makeDevice(), "colorRgb", "#FF6600");
      expect(lan.calls[0].method).toBe("setColor");
      expect(lan.calls[0].args).toEqual(["192.168.1.42", 0xff, 0x66, 0x00]);
    });

    it("routes colorTemperature to LAN setColorTemperature", async () => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      await router.sendCommand(makeDevice(), "colorTemperature", 4000);
      expect(lan.calls[0].method).toBe("setColorTemperature");
      expect(lan.calls[0].args).toEqual(["192.168.1.42", 4000]);
    });

    it("reports the clamped LAN colour temperature as the value that went out (N19)", async () => {
      // H1630/H1771 declare 1000–10000 K; the LAN packet carries 2000–9000.
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      expect(await router.sendCommand(makeDevice(), "colorTemperature", 1500)).toBe(2000);
      expect(await router.sendCommand(makeDevice(), "colorTemperature", 9800)).toBe(9000);
      expect(await router.sendCommand(makeDevice(), "colorTemperature", 4000)).toBe(4000);
      expect(await router.sendCommand(makeDevice(), "brightness", 55)).toBe(55);
    });

    it("routes gradientToggle to LAN setGradient", async () => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      await router.sendCommand(makeDevice(), "gradientToggle", true);
      expect(lan.calls[0].method).toBe("setGradient");
      expect(lan.calls[0].args).toEqual(["192.168.1.42", true, undefined]);
    });

    it("hands the gradient frame of the model's catalogue entry to the LAN client", async () => {
      registry = new DeviceRegistry({
        data: {
          devices: {
            H6160: { name: "Test", type: "light", status: "seed", quirks: { gradientEncoding: "h6127" } },
          },
        } as never,
      });
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      await router.sendCommand(makeDevice(), "gradientToggle", false);
      expect(lan.calls[0]).toEqual({ method: "setGradient", args: ["192.168.1.42", false, "h6127"] });
    });
  });

  describe("sendCommand — Cloud fallback", () => {
    it("routes to Cloud when device has no lanIp", async () => {
      const cloud = makeCloudStub();
      const limiter = makeRateLimiter();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setCloudClient(cloud.client);
      router.setRateLimiter(limiter);
      const device = makeDevice({ lanIp: undefined });
      await router.sendCommand(device, "power", true);
      expect(cloud.calls).toHaveLength(1);
      expect(cloud.calls[0].instance).toBe("powerSwitch");
      expect(cloud.calls[0].value).toBe(1);
    });

    it("refuses with 'not ready yet' while the Cloud client is still being built (init-race) — L23, F9", async () => {
      const warns: string[] = [];
      const debugs: string[] = [];
      const log = {
        ...mockLog,
        warn: (m: string) => warns.push(m),
        debug: (m: string) => debugs.push(m),
      } as unknown as ioBroker.Logger;
      const router = new CommandRouter(log, noopTimers, registry);
      // No lanClient, no cloudClient — but channel says cloud:true (init-race)
      const device = makeDevice({ lanIp: undefined, channels: { lan: false, mqtt: false, cloud: true } });
      // Until 2026-09-14 this resolved after a debug line and the caller acked
      // the datapoint. Only a user command reaches here, so "not yet" is the
      // honest answer — carried by the rejection, warned once by the router.
      await expect(router.sendCommand(device, "power", true)).rejects.toThrow(/not ready yet/);
      expect(warns).toHaveLength(0);
      expect(debugs.some(d => /not ready yet/.test(d))).toBe(true);
    });

    it("refuses with 'No channel available' when neither LAN nor Cloud can carry the command (L23, F9)", async () => {
      const warns: string[] = [];
      const log = { ...mockLog, warn: (m: string) => warns.push(m) } as unknown as ioBroker.Logger;
      const router = new CommandRouter(log, noopTimers, registry);
      const device = makeDevice({ lanIp: undefined, channels: { lan: false, mqtt: false, cloud: false } });
      await expect(router.sendCommand(device, "power", true)).rejects.toThrow(/No channel available/);
      expect(warns).toHaveLength(0); // the one warn is the state-change router's "Command failed"
    });

    it("a LAN case that falls through to a FAILING Cloud call rejects — the state may not be acked", async () => {
      // A scene the library does not carry has no packets, so the LAN case hands
      // it to the cloud. This used to be fire-and-forget: sendCommand resolved, the router acked the state,
      // and a cloud call that failed afterwards was invisible — the user saw a
      // confirmed scene and an unchanged strip.
      const lan = makeLanStub();
      const limiter = makeRateLimiter();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      router.setRateLimiter(limiter);
      router.setCloudClient({
        controlDevice: () => Promise.reject(new Error("Govee quota exceeded")),
      } as never);
      await expect(router.sendCommand(makeDevice(), "lightScene", "1")).rejects.toThrow(/quota/i);
    });

    it("the same fallback with no API key at all rejects instead of confirming silently", async () => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      // No cloud client: the command cannot be sent by any route.
      await expect(router.sendCommand(makeDevice(), "lightScene", "1")).rejects.toThrow(/No Cloud connection/i);
    });

    it("a failed fallback is recorded as a FAILURE in the diagnostics report", async () => {
      // The report claimed `transport: "LAN", ok: true` for exactly this case —
      // it is the one place a maintainer looks to see whether a command landed.
      const results: Array<{ ok: boolean; error?: string }> = [];
      const lan = makeLanStub();
      const limiter = makeRateLimiter();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      router.setRateLimiter(limiter);
      router.setCloudClient({
        controlDevice: () => Promise.reject(new Error("Govee quota exceeded")),
      } as never);
      router.onCommandResult = (_, r) => results.push(r);
      await expect(router.sendCommand(makeDevice(), "lightScene", "1")).rejects.toThrow();
      expect(results).toHaveLength(1);
      expect(results[0].ok).toBe(false);
      expect(results[0].error).toMatch(/quota/i);
    });

    it("a failed fallback is not warned here — the one warning is the state-change router's", async () => {
      const warns: string[] = [];
      const log = { ...mockLog, warn: (m: string) => warns.push(m) } as unknown as ioBroker.Logger;
      const router = new CommandRouter(log, noopTimers, registry);
      router.setLanClient(makeLanStub().client);
      router.setRateLimiter(makeRateLimiter());
      router.setCloudClient({ controlDevice: () => Promise.reject(new Error("Govee quota exceeded")) } as never);
      await expect(router.sendCommand(makeDevice(), "lightScene", "1")).rejects.toThrow(/quota/i);
      await expect(
        router.sendCommand(makeDevice({ lanIp: undefined, capabilities: [] }), "power", true),
      ).rejects.toThrow(/no matching capability/i);
      expect(warns).toEqual([]);
    });

    it("a scene the LAN could not carry is reported with the way it really went", async () => {
      const results: Array<{ transport: string; ok: boolean }> = [];
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(makeLanStub().client);
      router.setRateLimiter(makeRateLimiter());
      router.setCloudClient(makeCloudStub().client);
      router.onCommandResult = (_, r) => results.push(r);
      const device = makeDevice();
      await router.sendCommand(device, "lightScene", "1");
      expect(results).toMatchObject([{ transport: "Cloud (no LAN data)", ok: true }]);
      expect(router.transportUsed(device, "lightScene")).toBe("cloud");
    });

    // K-05: ioBroker does not convert a written value to the datapoint's type.
    it.each([
      ["false", false],
      ["0", false],
      [0, false],
      ["true", true],
      [1, true],
    ])("reads the switch value %j as %s on every way", async (written, on) => {
      const lan = makeLanStub();
      const viaLan = new CommandRouter(mockLog, noopTimers, registry);
      viaLan.setLanClient(lan.client);
      expect(await viaLan.sendCommand(makeDevice(), "power", written)).toBe(on);
      expect(lan.calls.find(c => c.method === "setPower")?.args[1]).toBe(on);

      const cloud = makeCloudStub();
      const viaCloud = new CommandRouter(mockLog, noopTimers, registry);
      viaCloud.setCloudClient(cloud.client);
      viaCloud.setRateLimiter(makeRateLimiter());
      const cloudOnly = makeDevice({ lanIp: undefined, channels: { lan: false, mqtt: false, cloud: true } });
      expect(await viaCloud.sendCommand(cloudOnly, "power", written)).toBe(on);
      await viaCloud.sendCapabilityCommand(cloudOnly, "devices.capabilities.toggle", "oscillationToggle", written);
      expect(cloud.calls.map(c => c.value)).toEqual([on ? 1 : 0, on ? 1 : 0]);
    });

    it.each(["maybe", "", 7, null])("refuses %j as a switch value instead of switching", async written => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      await expect(router.sendCommand(makeDevice(), "power", written)).rejects.toThrow(/neither on nor off/);
      expect(lan.calls).toEqual([]);
    });

    it.each([
      ["brightness", "50", 50],
      ["colorTemperature", "4000", 4000],
      ["segmentBrightness:2", "30", 30],
      ["colorRgb", "ff6600", "#ff6600"],
      ["colorRgb", "#FF6600", "#ff6600"],
    ])("reads %s written as the text %j and hands back %j", async (command, written, sent) => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      expect(await router.sendCommand(makeDevice(), command, written)).toBe(sent);
      expect(lan.calls.length).toBeGreaterThan(0);
    });

    it.each([
      ["brightness", "bright"],
      ["brightness", null],
      ["colorTemperature", "warm"],
      ["colorTemperature", 0],
      ["colorRgb", "red"],
      ["colorRgb", "#f60"],
      ["segmentColor:2", "red"],
      ["segmentBrightness:2", ""],
    ])("refuses %s = %j instead of sending black, dark or the warmest white", async (command, written) => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      await expect(router.sendCommand(makeDevice(), command, written)).rejects.toThrow(
        /is no (number|colour|Kelvin value)/,
      );
      expect(lan.calls).toEqual([]);
    });

    it("a cloud command for a capability the device does not have rejects", async () => {
      const limiter = makeRateLimiter();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setRateLimiter(limiter);
      router.setCloudClient(makeCloudStub().client);
      const device = makeDevice({ lanIp: undefined, capabilities: [] });
      await expect(router.sendCommand(device, "power", true)).rejects.toThrow(/no matching capability/i);
    });
  });

  describe("segmentColor / segmentBrightness routing", () => {
    it("routes segmentColor:N to LAN setColor + setSegmentColor (forceColorMode + ptReal)", async () => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      await router.sendCommand(makeDevice(), "segmentColor:3", "#0000FF");
      // forceColorMode sends a setColor first
      const setColorCall = lan.calls.find(c => c.method === "setColor");
      expect(setColorCall).toBeDefined();
      const segColorCall = lan.calls.find(c => c.method === "setSegmentColor");
      expect(segColorCall).toBeDefined();
      expect(segColorCall!.args).toEqual(["192.168.1.42", 0x00, 0x00, 0xff, [3], undefined]);
    });

    it("routes segmentBrightness:N to setSegmentBrightness", async () => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      await router.sendCommand(makeDevice(), "segmentBrightness:5", 50);
      const segBrightCall = lan.calls.find(c => c.method === "setSegmentBrightness");
      expect(segBrightCall).toBeDefined();
      expect(segBrightCall!.args).toEqual(["192.168.1.42", 50, [5], undefined]);
    });

    it("every segment command names the way the model's catalog entry addresses segments", async () => {
      const panels = new DeviceRegistry({
        data: {
          devices: { H6061: { name: "Hexa", type: "light", status: "seed", quirks: { segmentEncoding: "panel" } } },
        } as never,
      });
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, panels);
      router.setLanClient(lan.client);
      const device = makeDevice({ sku: "H6061", segmentCount: 8 });
      await router.sendCommand(device, "segmentColor:3", "#0000FF");
      await router.sendCommand(device, "segmentBrightness:5", 50);
      await router.sendCommand(device, "segmentBatch", "0-1:#ff0000:40");
      expect(lan.calls.filter(c => c.method.startsWith("setSegment")).map(c => c.args.slice(1))).toEqual([
        [0, 0, 255, [3], "panel"],
        [50, [5], "panel"],
        [255, 0, 0, [0, 1], "panel"],
        [40, [0, 1], "panel"],
      ]);
    });

    it("rejects negative segment index — and says so, so the router does not confirm it", async () => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      await expect(router.sendCommand(makeDevice(), "segmentColor:-1", "#FF0000")).rejects.toThrow(
        /invalid segment index/,
      );
      await expect(router.sendCommand(makeDevice(), "segmentBrightness:x", 50)).rejects.toThrow(
        /invalid segment index/,
      );
      expect(lan.calls).toHaveLength(0);
    });

    it("refuses a malformed segment batch with the reason instead of confirming it (A4, audit 2026-09-24 D2)", async () => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      // ';' where a ':' is required — parseSegmentBatch returns null (live: h61d5).
      // The router's single "Command failed" warn carries this text and the
      // datapoint is not acked.
      await expect(router.sendCommand(makeDevice(), "segmentBatch", "1-15;#ffca91")).rejects.toThrow(
        /could not parse segment command "1-15;#ffca91"/,
      );
      expect(lan.calls).toHaveLength(0); // nothing sent
    });

    it("the LAN path confirms the segments once, after the batch went out (M2, 3.1.0)", async () => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      const order: string[] = [];
      router.onSegmentBatchUpdate = () => void order.push(`echo after ${lan.calls.length} send(s)`);
      await router.sendCommand(makeDevice({ segmentCount: 8 }), "segmentBatch", "0-2:#ff0000:50");
      expect(lan.calls.some(c => c.method === "setSegmentColor")).toBe(true);
      expect(order).toEqual([`echo after ${lan.calls.length} send(s)`]);
      expect(lan.calls.length).toBeGreaterThan(0);
    });

    it("emits onSegmentBatchUpdate exactly once on the Cloud path (I2)", async () => {
      const cloud = makeCloudStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setCloudClient(cloud.client);
      let emits = 0;
      router.onSegmentBatchUpdate = () => {
        emits += 1;
      };
      const dev = makeDevice({ lanIp: undefined, channels: { lan: false, mqtt: false, cloud: true }, segmentCount: 8 });
      await router.sendCommand(dev, "segmentBatch", "0-2:#ff0000:50");
      expect(emits).toBe(1); // dispatchSegmentBatch emits once; sendSegmentBatchParsed no longer re-fires
    });
  });

  describe("parseSegmentBatch", () => {
    it("parses range syntax (0-5:#ff0000:50)", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const result = router.parseSegmentBatch(makeDevice(), "0-5:#ff0000:50");
      expect(result).toEqual({ segments: [0, 1, 2, 3, 4, 5], color: 0xff0000, brightness: 50 });
    });

    it("clamps a pathological range so it can't block the event loop (L1/SEC-L1)", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const device = makeDevice({ segmentCount: 8 });
      const started = Date.now();
      const result = router.parseSegmentBatch(device, "0-2000000000:#ff0000:50");
      // Only real segments survive isValid; the huge end is clamped, not iterated.
      expect(result?.segments).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      // Without the SEGMENT_HARD_MAX clamp the loop runs ~2e9 times (many seconds).
      expect(Date.now() - started).toBeLessThan(1000);
    });

    it("parses comma-list (0,3,7:#00ff00:100)", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const result = router.parseSegmentBatch(makeDevice(), "0,3,7:#00ff00:100");
      expect(result).toEqual({ segments: [0, 3, 7], color: 0x00ff00, brightness: 100 });
    });

    it("parses 'all' to expanded indices", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const result = router.parseSegmentBatch(makeDevice({ segmentCount: 4 }), "all:#ffffff:75");
      expect(result?.segments).toEqual([0, 1, 2, 3]);
    });

    it("respects manualSegments (cut-strip)", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const device = makeDevice({ manualMode: true, manualSegments: [0, 2, 4] });
      const result = router.parseSegmentBatch(device, "all:#ff0000:50");
      expect(result?.segments).toEqual([0, 2, 4]);
    });

    it("filters out-of-range indices", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const device = makeDevice({ segmentCount: 5 });
      const result = router.parseSegmentBatch(device, "3-10:#ff0000:50");
      expect(result?.segments).toEqual([3, 4]);
    });

    it("returns null for empty/invalid input", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      expect(router.parseSegmentBatch(makeDevice(), "")).toBeNull();
      expect(router.parseSegmentBatch(makeDevice(), "::100")).toBeNull();
    });

    it("returns null when neither color nor brightness given", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      expect(router.parseSegmentBatch(makeDevice(), "0-5")).toBeNull();
    });

    it("accepts brightness-only (no color)", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const result = router.parseSegmentBatch(makeDevice(), "0-3::25");
      expect(result).toEqual({ segments: [0, 1, 2, 3], color: undefined, brightness: 25 });
    });

    it.each([
      ["a brightness above 100", "0-3::150"],
      ["a brightness above 100 beside a good colour", "0-3:#ff0000:150"],
      ["a brightness that is no number beside a good colour", "0-3:#ff0000:x"],
      ["a colour that is none beside a good brightness", "0-3:#zzz:50"],
      ["a segment that is no number beside a good one", "0,1x:#ff0000:50"],
      ["an open range beside a good segment", "0,3-:#ff0000:50"],
      ["a range that runs backwards beside a good segment", "0,5-2:#ff0000"],
      ["a brightness that only starts with a number", "1:#ff0000:5o"],
    ])("refuses the whole batch for %s — half of it is not what was written (GV-13)", (_what, batch) => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      expect(router.parseSegmentBatch(makeDevice(), batch)).toBeNull();
    });

    it("passes over an empty piece of the list — nothing is written there", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      expect(router.parseSegmentBatch(makeDevice(), "1,2,:#ff0000")?.segments).toEqual([1, 2]);
      expect(router.parseSegmentBatch(makeDevice(), ",:#ff0000")).toBeNull();
    });

    it("rejects non-string input", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      expect(router.parseSegmentBatch(makeDevice(), 42 as unknown as string)).toBeNull();
    });

    it("reads blanks around the parts and a trailing separator", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      expect(router.parseSegmentBatch(makeDevice(), " 0 , 2 - 3 : #ff0000 : 50 ")).toEqual({
        segments: [0, 2, 3],
        color: 0xff0000,
        brightness: 50,
      });
      expect(router.parseSegmentBatch(makeDevice(), "0:#ff0000:")).toEqual({
        segments: [0],
        color: 0xff0000,
        brightness: undefined,
      });
    });
  });

  describe("a strip whose length nothing has measured yet (audit 2026-09-24 H4)", () => {
    // The capability block as issue #44 recorded it for the H6076: 15 segments
    // declared, no learned count (no AA-A5 push yet, no wizard run). Until
    // 2.39.2 the batch parser and the lightScene heuristic read only the
    // learned value — every index was rejected and every scene went over the cloud.
    const recordedSegmentCap = {
      type: "devices.capabilities.segment_color_setting",
      instance: "segmentedColorRgb",
      parameters: {
        dataType: "STRUCT",
        fields: [
          {
            fieldName: "segment",
            size: { min: 1, max: 15 },
            dataType: "Array",
            elementRange: { min: 0, max: 14 },
            elementType: "INTEGER",
            required: true,
          },
          { fieldName: "rgb", dataType: "INTEGER", range: { min: 0, max: 16777215, precision: 1 }, required: true },
        ],
      },
    } as unknown as GoveeDevice["capabilities"][number];

    it('"all" addresses the 15 declared segments', async () => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      const device = makeDevice({ segmentCount: undefined, capabilities: [recordedSegmentCap] });
      await router.sendCommand(device, "segmentBatch", "all:#ff0000");
      const call = lan.calls.find(c => c.method === "setSegmentColor");
      expect(call?.args[4]).toEqual(Array.from({ length: 15 }, (_, i) => i));
    });

    it("a library scene reaches the LAN client with Govee's scene type (it picks the command byte)", async () => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      const device = makeDevice({
        segmentCount: undefined,
        capabilities: [recordedSegmentCap],
        scenes: [{ name: "Sweet", value: {} }],
        sceneLibrary: [{ name: "Sweet", sceneCode: 1170, scenceParam: "gwH/tP8yAATwAB7qACu8AP/jAP8=", sceneType: 1 }],
      });
      await router.sendCommand(device, "lightScene", "1");
      const call = lan.calls.find(c => c.method === "setScene");
      expect(call?.args.slice(1)).toEqual([1170, "gwH/tP8yAATwAB7qACu8AP/jAP8=", 1, undefined]);
    });

    it("a light that is one surface runs its scenes over the LAN, though it has no segments (#126)", async () => {
      const quirks = { ignoredCloudCapabilities: ["segmentedColorRgb"] };
      const reg = new DeviceRegistry({
        data: { devices: { H6022: { name: "Table Lamp 2", type: "light", status: "seed", quirks } } } as never,
      });
      const lan = makeLanStub();
      const cloud = makeCloudStub();
      const router = new CommandRouter(mockLog, noopTimers, reg);
      router.setLanClient(lan.client);
      router.setCloudClient(cloud.client);
      const device = makeDevice({
        sku: "H6022",
        segmentCount: 15,
        channels: { lan: true, mqtt: false, cloud: true },
        scenes: [{ name: "Aurora", value: {} }],
        sceneLibrary: [{ name: "Aurora", sceneCode: 8481 }],
      });
      await router.sendCommand(device, "lightScene", "1");
      expect(lan.calls.map(c => c.method)).toContain("setScene");
      expect(cloud.calls).toEqual([]);
    });

    it("a type-5 scene of a model with sceneEncoding reaches the LAN client with the encoding and without the speed byte (#126)", async () => {
      const h6022 = new DeviceRegistry({
        data: {
          devices: {
            H6022: { name: "Table Lamp 2", type: "light", status: "seed", quirks: { sceneEncoding: "h6022" } },
          },
        } as never,
      });
      // A param in the generic page layout, so the speed byte WOULD move: page count 1, one page of 10 bytes.
      const param = Buffer.from([1, 10, 0, 0, 0, 0, 0, 0xff, 0, 0, 0, 0]).toString("base64");
      const speed = { supSpeed: true, speedIndex: 0, config: JSON.stringify([{ page: 0, moveIn: [1, 2, 3] }]) };
      const send = async (reg: DeviceRegistry, sku: string): Promise<unknown[] | undefined> => {
        const lan = makeLanStub();
        const router = new CommandRouter(mockLog, noopTimers, reg);
        router.setLanClient(lan.client);
        const device = makeDevice({
          sku,
          sceneSpeed: 2,
          scenes: [{ name: "Aurora", value: {} }],
          sceneLibrary: [{ name: "Aurora", sceneCode: 8481, scenceParam: param, sceneType: 5, speedInfo: speed }],
        });
        await router.sendCommand(device, "lightScene", "1");
        return lan.calls.find(c => c.method === "setScene")?.args.slice(1);
      };
      expect(await send(h6022, "H6022")).toEqual([8481, param, 5, "h6022"]);
      // The same scene on a model without the quirk keeps the speed byte and the generic form.
      const generic = await send(emptyRegistry(), "H6160");
      expect(generic?.[1]).not.toBe(param);
      expect(generic?.slice(2)).toEqual([5, undefined]);
    });

    it("a scene goes over LAN (ptReal), not the cloud", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(makeLanStub().client);
      const device = makeDevice({ segmentCount: undefined, capabilities: [recordedSegmentCap] });
      expect(router.resolveTransport(device, "lightScene").kind).toBe("lan");
      // Without any segment source the heuristic still picks the cloud.
      router.setCloudClient(makeCloudStub().client);
      expect(
        router.resolveTransport(makeDevice({ segmentCount: undefined, capabilities: [] }), "lightScene").kind,
      ).toBe("cloud");
    });
  });

  describe("toCloudValue", () => {
    it("converts power true → 1, false → 0", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      expect(router.toCloudValue(makeDevice(), "power", true)).toBe(1);
      expect(router.toCloudValue(makeDevice(), "power", false)).toBe(0);
    });

    it("scene sends the presetScene option value Govee declared, not the dropdown's text key (M16)", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const dev = makeDevice({
        capabilities: [
          {
            type: "devices.capabilities.mode",
            instance: "presetScene",
            parameters: {
              dataType: "ENUM",
              options: [
                { name: "Sunrise", value: 1 },
                { name: "Candle", value: 2 },
              ],
            },
          },
        ] as GoveeDevice["capabilities"],
      });
      expect(router.toCloudValue(dev, "scene", "2")).toBe(2);
      expect(router.toCloudValue(dev, "scene", "7")).toBe("7"); // undeclared — unchanged
    });

    it("converts colorRgb hex to packed int", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      expect(router.toCloudValue(makeDevice(), "colorRgb", "#FF6600")).toBe(0xff6600);
    });

    it("resolves lightScene index to value payload", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const result = router.toCloudValue(makeDevice(), "lightScene", "1");
      expect(result).toEqual({ paramId: 1 });
    });

    it("resolves diyScene index", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      expect(router.toCloudValue(makeDevice(), "diyScene", "1")).toEqual({ paramId: 2 });
    });

    it("resolves snapshot index", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      expect(router.toCloudValue(makeDevice(), "snapshot", "1")).toBe(7);
    });

    it("refuses an invalid scene index — never Govee's raw dropdown key as a payload (N21)", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      expect(() => router.toCloudValue(makeDevice(), "lightScene", "99")).toThrow("invalid scene index 99");
    });

    it("converts segmentColor:N to {segment, rgb}", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const result = router.toCloudValue(makeDevice(), "segmentColor:3", "#FF0000") as {
        segment: number[];
        rgb: number;
      };
      expect(result.segment).toEqual([3]);
      expect(result.rgb).toBe(0xff0000);
    });

    it("converts segmentBrightness:N to {segment, brightness}", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const result = router.toCloudValue(makeDevice(), "segmentBrightness:7", 50);
      expect(result).toEqual({ segment: [7], brightness: 50 });
    });
  });

  describe("findCapabilityForCommand", () => {
    it("matches power → on_off", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const cap = router.findCapabilityForCommand(makeDevice(), "power");
      expect(cap?.instance).toBe("powerSwitch");
    });

    it("matches brightness → range/brightness", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const cap = router.findCapabilityForCommand(makeDevice(), "brightness");
      expect(cap?.instance).toBe("brightness");
    });

    it("matches colorRgb → color_setting/colorRgb", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const cap = router.findCapabilityForCommand(makeDevice(), "colorRgb");
      expect(cap?.instance).toBe("colorRgb");
    });

    it("matches lightScene → dynamic_scene/lightScene", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const cap = router.findCapabilityForCommand(makeDevice(), "lightScene");
      expect(cap?.instance).toBe("lightScene");
    });

    it("matches segmentColor:N → segment_color_setting (NOT brightness)", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const cap = router.findCapabilityForCommand(makeDevice(), "segmentColor:0");
      expect(cap?.instance).toBe("segmentedColorRgb");
    });

    it("matches segmentBrightness:N → segment_color_setting/brightness-flavour", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const cap = router.findCapabilityForCommand(makeDevice(), "segmentBrightness:0");
      expect(cap?.instance).toBe("segmentedBrightness");
    });

    it("returns undefined for unknown command", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      expect(router.findCapabilityForCommand(makeDevice(), "xyz")).toBeUndefined();
    });

    it("returns undefined when capabilities is empty", () => {
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const dev = makeDevice({ capabilities: [] });
      expect(router.findCapabilityForCommand(dev, "power")).toBeUndefined();
    });
  });

  describe("sendCapabilityCommand (generic capability route)", () => {
    it("records the outcome in the diagnostics report — the appliance route was blind (#47)", async () => {
      // The reporter's export: four level writes, no `sendCommand` line, no
      // result entry — the proof that Govee accepted them was only in the
      // control history.
      const cloud = makeCloudStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setCloudClient(cloud.client);
      router.setRateLimiter(makeRateLimiter());
      const results: Array<{ stateId: string; value: unknown; transport: string; ok: boolean; error?: string }> = [];
      const lines: string[] = [];
      router.onCommandResult = (_, r) => results.push(r);
      router.onDiagLog = (_, _level, msg) => lines.push(msg);
      await router.sendCapabilityCommand(makeDevice(), "devices.capabilities.work_mode", "workMode", {
        workMode: 1,
        modeValue: 2,
      });
      expect(results).toEqual([
        { stateId: "workMode", value: { workMode: 1, modeValue: 2 }, transport: "Cloud", ok: true },
      ]);
      expect(lines).toEqual(['sendCommand workMode={"workMode":1,"modeValue":2} → Cloud']);
    });

    it("a rejected appliance command is recorded as a failure and still rethrown", async () => {
      const cloud = makeCloudStub("devices.capabilities.work_mode");
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setCloudClient(cloud.client);
      router.setRateLimiter(makeRateLimiter());
      const results: Array<{ ok: boolean; error?: string }> = [];
      router.onCommandResult = (_, r) => results.push(r);
      await expect(
        router.sendCapabilityCommand(makeDevice(), "devices.capabilities.work_mode", "workMode", {
          workMode: 1,
          modeValue: 2,
        }),
      ).rejects.toThrow(/stub-throw/);
      expect(results).toHaveLength(1);
      expect(results[0].ok).toBe(false);
      expect(results[0].error).toMatch(/stub-throw/);
    });

    it("forwards toggle as 0/1", async () => {
      const cloud = makeCloudStub();
      const limiter = makeRateLimiter();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setCloudClient(cloud.client);
      router.setRateLimiter(limiter);
      await router.sendCapabilityCommand(makeDevice(), "devices.capabilities.toggle", "gradientToggle", true);
      expect(cloud.calls).toHaveLength(1);
      expect(cloud.calls[0].value).toBe(1);
    });

    describe("the part switches of a lamp (catalog quirk partSwitches, issue #15)", () => {
      const TOGGLE = "devices.capabilities.toggle";
      const setup = (
        quirks: Record<string, unknown> = { partSwitches: ["pillarLightToggle", "baseLightToggle"] },
      ): {
        router: CommandRouter;
        lan: ReturnType<typeof makeLanStub>;
        cloud: ReturnType<typeof makeCloudStub>;
        results: Array<{ stateId: string; value: unknown; transport: string; ok: boolean }>;
      } => {
        const parts = new DeviceRegistry({
          data: {
            devices: {
              H607C: {
                name: "Floor Lamp 2",
                type: "light",
                status: "seed",
                quirks,
              },
            },
          } as never,
        });
        const lan = makeLanStub();
        const cloud = makeCloudStub();
        const router = new CommandRouter(mockLog, noopTimers, parts);
        router.setLanClient(lan.client);
        router.setCloudClient(cloud.client);
        router.setRateLimiter(makeRateLimiter());
        const results: Array<{ stateId: string; value: unknown; transport: string; ok: boolean }> = [];
        router.onCommandResult = (_, r) => results.push(r);
        return { router, lan, cloud, results };
      };

      it("carry the frame the catalogue names (H60B2, homebridge-govee #1395)", async () => {
        const { router, lan } = setup({
          partSwitches: ["light1Toggle", "light2Toggle", "light3Toggle"],
          partSwitchEncoding: "h60b2",
        });
        await router.sendCapabilityCommand(makeDevice({ sku: "H607C" }), TOGGLE, "light3Toggle", true);
        expect(lan.calls).toEqual([{ method: "setPartSwitch", args: ["192.168.1.42", 2, true, "h60b2"] }]);
      });

      it("go over the LAN with the part number of the device, and the report names the LAN", async () => {
        const { router, lan, cloud, results } = setup();
        const device = makeDevice({ sku: "H607C" });
        await router.sendCapabilityCommand(device, TOGGLE, "pillarLightToggle", true);
        await router.sendCapabilityCommand(device, TOGGLE, "baseLightToggle", false);
        expect(lan.calls).toEqual([
          { method: "setPartSwitch", args: ["192.168.1.42", 0, true, undefined] },
          { method: "setPartSwitch", args: ["192.168.1.42", 1, false, undefined] },
        ]);
        expect(cloud.calls).toEqual([]);
        expect(results).toEqual([
          { stateId: "pillarLightToggle", value: true, transport: "LAN", ok: true },
          { stateId: "baseLightToggle", value: false, transport: "LAN", ok: true },
        ]);
      });

      it("a part switch whose datagram fails is refused and reported once, as failed", async () => {
        const { router, lan, cloud, results } = setup();
        (lan.client as unknown as Record<string, unknown>).setPartSwitch = () =>
          Promise.reject(new Error("send failed"));
        const outcome = await router
          .sendCapabilityCommand(makeDevice({ sku: "H607C" }), TOGGLE, "pillarLightToggle", true)
          .then(
            () => "sent",
            (e: Error) => e.message,
          );
        expect(outcome).toBe("send failed");
        expect(results).toEqual([
          { stateId: "pillarLightToggle", value: true, transport: "LAN", ok: false, error: "send failed" },
        ]);
        expect(cloud.calls).toEqual([]);
      });

      it("go through the API without a LAN address, and so does every other toggle of the lamp", async () => {
        const { router, lan, cloud } = setup();
        await router.sendCapabilityCommand(
          makeDevice({ sku: "H607C", lanIp: undefined }),
          TOGGLE,
          "baseLightToggle",
          true,
        );
        await router.sendCapabilityCommand(makeDevice({ sku: "H607C" }), TOGGLE, "dreamViewToggle", true);
        expect(cloud.calls.map(c => [c.instance, c.value])).toEqual([
          ["baseLightToggle", 1],
          ["dreamViewToggle", 1],
        ]);
        expect(lan.calls).toEqual([]);
      });
    });

    it("forwards non-toggle value verbatim", async () => {
      const cloud = makeCloudStub();
      const limiter = makeRateLimiter();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setCloudClient(cloud.client);
      router.setRateLimiter(limiter);
      await router.sendCapabilityCommand(makeDevice(), "devices.capabilities.dynamic_scene", "snapshot", { v: 1 });
      expect(cloud.calls[0].value).toEqual({ v: 1 });
    });

    // Was "no-op (debug, no cloud call)" until the 2026-09-12 audit: a silent
    // return let every caller ack the state as if the command had gone out —
    // the user cannot tell that from success, and the diagnostics report holds
    // no command result either. Same rule as sendCloudCommand: it throws.
    it("throws instead of returning silently when Cloud is not configured (L23)", async () => {
      const cloud = makeCloudStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      const device = makeDevice({ channels: { lan: true, mqtt: false, cloud: false } });
      await expect(router.sendCapabilityCommand(device, "devices.capabilities.toggle", "any", true)).rejects.toThrow(
        /No Cloud connection/,
      );
      expect(cloud.calls).toHaveLength(0);
    });
  });

  describe("transportOverrides (v2.10.0 — quirk-driven routing)", () => {
    // The override tests hand the router a catalog with transport overrides
    // with inline catalog data, then reset between tests so leakage can't
    // mask regressions. registry-aware tests live HERE, not in a separate
    // describe-each pattern, because the routing-decision is the unit
    // under test — registry presence is part of the fixture.
    beforeEach(() => {
      registry = emptyRegistry();
    });
    afterEach(() => {
      registry = emptyRegistry();
    });

    const TEST_CATALOG = {
      devices: {
        H70B3: {
          name: "Curtain Lights",
          type: "light",
          status: "verified",
          quirks: { transportOverrides: { snapshot: "cloud", lightScene: "cloud" } },
        },
        H612F: {
          name: "RGBIC LED Strip",
          type: "light",
          status: "verified",
          // No quirks — control group: default LAN-first routing
        },
      },
    } as const;

    function makeH70B3(opts: Partial<GoveeDevice> = {}): GoveeDevice {
      return makeDevice({
        sku: "H70B3",
        snapshots: [{ name: "Test", value: 3814455 }],
        // snapshotBleCmds: base64-encoded packet groups by snapshot name
        snapshotBleCmds: [{ name: "Test", cmds: [["MwRk", "pAAAAQ"]] }],
        segmentCount: 0,
        ...opts,
      });
    }

    it("an invalid scene, DIY or snapshot index on the LAN path is refused — nothing sent, nothing acked (C9)", async () => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      const cloud = makeCloudStub();
      router.setCloudClient(cloud.client);
      await expect(router.sendCommand(makeDevice(), "lightScene", "99")).rejects.toThrow("invalid scene index");
      await expect(router.sendCommand(makeDevice(), "diyScene", "abc")).rejects.toThrow("invalid scene index");
      await expect((router as any).sendLanCommand(makeDevice(), "diyScene", "1")).rejects.toThrow("has no LAN form");
      await expect(router.sendCommand(makeDevice(), "snapshot", "42")).rejects.toThrow("invalid snapshot index");
      expect(lan.calls).toEqual([]);
      expect(cloud.calls).toEqual([]);
    });

    it("a LAN send whose client is gone by then (adapter stopping) is refused, not silently confirmed (C9)", async () => {
      // The transport decision saw a LAN client; the unload dropped it before
      // the dispatch — the only way to reach this guard.
      const router = new CommandRouter(mockLog, noopTimers, registry);
      await expect((router as any).sendLanCommand(makeDevice(), "power", true)).rejects.toThrow("No LAN path");
    });

    it("a local snapshot sends the packets stored under ITS name, not under its position (M10)", async () => {
      // Issue #40 (H1310) names; the packets were fetched in the order lesen, couch1,
      // and the app list now reads couch1, lesen.
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      const device = makeDevice({
        snapshots: [
          { name: "couch1", value: 2 },
          { name: "lesen", value: 1 },
        ],
        snapshotBleCmds: [
          { name: "lesen", cmds: [["MwQnAAAAAAAAAAAAAAAAAAAAABA="]] },
          { name: "couch1", cmds: [["MwQGAAAAAAAAAAAAAAAAAAAAADE="]] },
        ],
      });
      await router.sendCommand(device, "snapshot", "1");
      const sent = lan.calls.find(c => c.method === "sendPtReal");
      expect(sent?.args[1]).toEqual(["MwQGAAAAAAAAAAAAAAAAAAAAADE="]);
    });

    it("snapshot=cloud + Cloud ready → sendCloudCommand, no ptReal", async () => {
      registry = new DeviceRegistry({ data: TEST_CATALOG });
      const lan = makeLanStub();
      const cloud = makeCloudStub();
      const limiter = makeRateLimiter();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      router.setCloudClient(cloud.client);
      router.setRateLimiter(limiter);
      await router.sendCommand(makeH70B3(), "snapshot", "1");
      expect(lan.calls.find(c => c.method === "sendPtReal")).toBeUndefined();
      expect(cloud.calls).toHaveLength(1);
      expect(cloud.calls[0].instance).toBe("snapshot");
    });

    it("snapshot=cloud + device.channels.cloud=false → refused, no LAN ptReal fallback", async () => {
      registry = new DeviceRegistry({ data: TEST_CATALOG });
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      const device = makeH70B3({ channels: { lan: true, mqtt: false, cloud: false } });
      // Cloud-override but no Cloud channel → no LAN ptReal, no Cloud send —
      // and since 2026-09-14 the command is refused rather than resolved (F9).
      await expect(router.sendCommand(device, "snapshot", "1")).rejects.toThrow(/override/);
      expect(lan.calls.find(c => c.method === "sendPtReal")).toBeUndefined();
    });

    it("snapshot=cloud + cloudClient=null (init-race) → refused, no LAN ptReal fallback", async () => {
      registry = new DeviceRegistry({ data: TEST_CATALOG });
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      // setCloudClient NOT called → cloudClient is null even though
      // device.channels.cloud=true
      await expect(router.sendCommand(makeH70B3(), "snapshot", "1")).rejects.toThrow(/override/);
      expect(lan.calls.find(c => c.method === "sendPtReal")).toBeUndefined();
    });

    it("snapshot=lan (or unset) → existing LAN ptReal path unchanged", async () => {
      // No catalog entry — default routing
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      const device = makeH70B3({ segmentCount: 22 }); // hasSegments=true so no heuristic
      await router.sendCommand(device, "snapshot", "1");
      const ptRealCall = lan.calls.find(c => c.method === "sendPtReal");
      expect(ptRealCall).toBeDefined();
    });

    it("what has no LAN form goes through the API at once, and the report names that way", async () => {
      const { client: lanClient, calls: lanCalls } = makeLanStub();
      const cloud = makeCloudStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lanClient);
      router.setCloudClient(cloud.client);
      const results: unknown[] = [];
      router.onCommandResult = (_device, entry) => results.push(entry);
      for (const command of ["diyScene", "scene"]) {
        expect(router.resolveTransport(makeDevice(), command), command).toEqual({
          kind: "cloud",
          reason: "no-lan-form",
        });
      }
      await router.sendCommand(makeDevice(), "diyScene", "1");
      expect(lanCalls).toEqual([]);
      expect(cloud.calls.map(c => c.instance)).toEqual(["diyScene"]);
      expect(results).toEqual([{ stateId: "diyScene", value: "1", transport: "Cloud", ok: true }]);
      router.setCloudClient(null as any);
      const noCloud = makeDevice({ channels: { lan: true, mqtt: false, cloud: false } });
      await expect(router.sendCommand(noCloud, "diyScene", "1")).rejects.toThrow("it needs the Cloud");
    });

    it("gradientToggle=cloud → Cloud via extended findCapabilityForCommand", async () => {
      registry = new DeviceRegistry({
        data: {
          devices: {
            H6160: {
              name: "Test",
              type: "light",
              status: "verified",
              quirks: { transportOverrides: { gradientToggle: "cloud" } },
            },
          },
        } as never,
      });
      const lan = makeLanStub();
      const cloud = makeCloudStub();
      const limiter = makeRateLimiter();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      router.setCloudClient(cloud.client);
      router.setRateLimiter(limiter);
      const device = makeDevice({
        capabilities: [{ type: "devices.capabilities.toggle", instance: "gradientToggle" }],
      });
      await router.sendCommand(device, "gradientToggle", true);
      expect(lan.calls.find(c => c.method === "setGradient")).toBeUndefined();
      expect(cloud.calls).toHaveLength(1);
      expect(cloud.calls[0].instance).toBe("gradientToggle");
      expect(cloud.calls[0].value).toBe(1);
    });

    it("segmentBatch over Cloud on a device that declares no segment capability is refused (C9)", async () => {
      registry = new DeviceRegistry({
        data: {
          devices: {
            H6160: {
              name: "Test",
              type: "light",
              status: "verified",
              quirks: { transportOverrides: { segmentBatch: "cloud" } },
            },
          },
        } as never,
      });
      const cloud = makeCloudStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(makeLanStub().client);
      router.setCloudClient(cloud.client);
      router.setRateLimiter(makeRateLimiter());
      const device = makeDevice({ capabilities: [], segmentCount: 15 });
      const echoes: unknown[] = [];
      router.onSegmentBatchUpdate = (_d, batch) => void echoes.push(batch);
      await expect(router.sendCommand(device, "segmentBatch", "0-2:#ff0000")).rejects.toThrow(
        "declares no segment capability",
      );
      expect(cloud.calls).toEqual([]);
      // Principle 5: the segment datapoints are not confirmed either (M2, 3.1.0 —
      // the echo fired before the send until then).
      expect(echoes).toEqual([]);
    });

    it("segmentBatch=cloud → Cloud via sendSegmentBatchParsed (not sendCloudCommand)", async () => {
      registry = new DeviceRegistry({
        data: {
          devices: {
            H6160: {
              name: "Test",
              type: "light",
              status: "verified",
              quirks: { transportOverrides: { segmentBatch: "cloud" } },
            },
          },
        } as never,
      });
      const lan = makeLanStub();
      const cloud = makeCloudStub();
      const limiter = makeRateLimiter();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      router.setCloudClient(cloud.client);
      router.setRateLimiter(limiter);
      await router.sendCommand(makeDevice(), "segmentBatch", "0-2:#ff0000:50");
      // No LAN segment-set
      expect(lan.calls.find(c => c.method === "setSegmentColor")).toBeUndefined();
      // Cloud got one colour + one brightness call for the same three segments.
      expect(cloud.calls.map(c => [c.instance, c.value])).toEqual([
        ["segmentedColorRgb", { segment: [0, 1, 2], rgb: 0xff0000 }],
        ["segmentedBrightness", { segment: [0, 1, 2], brightness: 50 }],
      ]);
    });

    it("segmentBatch=cloud leaves a per-segment command on LAN — the override names the batch only (YAGNI-6)", async () => {
      registry = new DeviceRegistry({
        data: {
          devices: {
            H6160: {
              name: "Test",
              type: "light",
              status: "verified",
              quirks: { transportOverrides: { segmentBatch: "cloud" } },
            },
          },
        } as never,
      });
      const lan = makeLanStub();
      const cloud = makeCloudStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      router.setCloudClient(cloud.client);
      router.setRateLimiter(makeRateLimiter());
      await router.sendCommand(makeDevice(), "segmentColor:5", "#00FF00");
      expect(lan.calls.find(c => c.method === "setSegmentColor")).toBeDefined();
      expect(cloud.calls).toEqual([]);
    });

    it("unknown SKU + segmentCount=0 + lightScene → hasSegments-Heuristic fires (regression-guard)", async () => {
      // No catalog entry — heuristic is the only defense
      const cloud = makeCloudStub();
      const limiter = makeRateLimiter();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(makeLanStub().client);
      router.setCloudClient(cloud.client);
      router.setRateLimiter(limiter);
      const device = makeDevice({
        sku: "H9999", // unknown
        segmentCount: 0,
        sceneLibrary: [{ name: "Aurora", sceneCode: 1, scenceParam: "abc" }],
      });
      await router.sendCommand(device, "lightScene", "1");
      // Heuristic routed to Cloud
      expect(cloud.calls.length).toBe(1);
      expect(cloud.calls[0].instance).toBe("lightScene");
    });

    it("registry not initialized → resolveTransport returns LAN default (no crash)", async () => {
      // Empty catalog — no overrides for any SKU
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      await router.sendCommand(makeDevice(), "power", true);
      expect(lan.calls).toHaveLength(1);
      expect(lan.calls[0].method).toBe("setPower");
    });

    it("override-cloud-missing REFUSES every command with the reason; the router owns the one warn (L23, F9)", async () => {
      const warns: string[] = [];
      const log = { ...mockLog, warn: (m: string) => warns.push(m) } as unknown as ioBroker.Logger;
      registry = new DeviceRegistry({ data: TEST_CATALOG });
      const router = new CommandRouter(log, noopTimers, registry);
      const device = makeH70B3({ channels: { lan: true, mqtt: false, cloud: false } });
      const results: Array<{ ok: boolean; error?: string }> = [];
      router.onCommandResult = (_id, r) => results.push({ ok: r.ok, error: r.error });
      // Until 2026-09-14 a skipped command resolved normally, the caller acked
      // the datapoint and the report logged ok:true. Now every one rejects
      // with the reason; the state-change router turns that into its single
      // "Command failed" warn, so nothing here warns on its own.
      for (let n = 0; n < 3; n++) {
        await expect(router.sendCommand(device, "snapshot", "1")).rejects.toThrow(/override.*no Cloud channel/);
      }
      expect(warns).toHaveLength(0);
      expect(results.map(r => r.ok)).toEqual([false, false, false]);
      expect(results[0].error).toMatch(/override/);
    });
  });

  describe("resolveTransport — Light without LAN (cloud fallback)", () => {
    it("Light without LAN gets light-no-lan-fallback reason, not plain no-lan", () => {
      const cloud = makeCloudStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setCloudClient(cloud.client);
      router.setRateLimiter(makeRateLimiter());
      const device = makeDevice({
        type: "devices.types.light",
        lanIp: undefined,
        channels: { lan: false, mqtt: false, cloud: true },
      });
      const decision = router.resolveTransport(device, "power");
      expect(decision.kind).toBe("cloud");
      expect(decision.reason).toBe("light-no-lan-fallback");
    });

    it("Appliance without LAN gets plain no-lan reason (unchanged)", () => {
      const cloud = makeCloudStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setCloudClient(cloud.client);
      const device = makeDevice({
        type: "devices.types.humidifier",
        lanIp: undefined,
        channels: { lan: false, mqtt: false, cloud: true },
      });
      const decision = router.resolveTransport(device, "power");
      expect(decision.kind).toBe("cloud");
      expect(decision.reason).toBe("no-lan");
    });

    it("Light with LAN still routes to LAN (no regression)", () => {
      const lan = makeLanStub();
      const router = new CommandRouter(mockLog, noopTimers, registry);
      router.setLanClient(lan.client);
      const device = makeDevice({
        type: "devices.types.light",
        lanIp: "192.168.1.42",
        channels: { lan: true, mqtt: false, cloud: true },
      });
      const decision = router.resolveTransport(device, "power");
      expect(decision.kind).toBe("lan");
      expect(decision.reason).toBe("default");
    });
  });

  // The devices.json transportOverrides mini-validator lives in
  // device-registry.test.ts (the registry owns the catalog contract) —
  // an identical copy here was removed in v2.16.1.
});

describe("CommandRouter — invariants without a test (mutation audit)", () => {
  it("the no-segment cloud heuristic applies to scene activation only", async () => {
    const lan = makeLanStub();
    const cloud = makeCloudStub();
    const router = new CommandRouter(mockLog, noopTimers, registry);
    router.setLanClient(lan.client);
    router.setCloudClient(cloud.client);
    router.setRateLimiter(makeRateLimiter());
    const noSegments = makeDevice({ segmentCount: 0 });

    // A scene on a segment-less SKU: the A3-framed ptReal frames get dropped
    // by the firmware, so this one goes to the Cloud.
    await router.sendCommand(noSegments, "lightScene", 1);
    expect(cloud.calls).toHaveLength(1);
    expect(lan.calls.find(c => c.method === "setScene")).toBeUndefined();

    // Everything else stays LAN-first — routing every command to the Cloud
    // would spend Govee's control budget (2 per second per device) and the
    // 5-10 s cloud round trip on plain power/brightness writes.
    await router.sendCommand(noSegments, "power", true);
    await router.sendCommand(noSegments, "brightness", 40);
    expect(cloud.calls).toHaveLength(1);
    expect(lan.calls.find(c => c.method === "setPower")).toBeDefined();
    expect(lan.calls.find(c => c.method === "setBrightness")).toBeDefined();
  });

  it("waits for the firmware to switch into colour mode before sending segments", async () => {
    const lan = makeLanStub();
    const order: string[] = [];
    const recordingTimers: TimerAdapter = {
      ...noopTimers,
      delay: (ms: number) => {
        order.push(`delay:${ms}`);
        return Promise.resolve();
      },
    };
    const router = new CommandRouter(mockLog, recordingTimers, registry);
    router.setLanClient(lan.client);
    const lanRecorder = new Proxy(lan.client as never, {
      get: (t: never, p: string) => {
        const orig = (t as Record<string, (...a: unknown[]) => unknown>)[p];
        return (...args: unknown[]) => {
          order.push(p);
          return orig(...args);
        };
      },
    });
    router.setLanClient(lanRecorder);

    await router.sendCommand(makeDevice(), "segmentColor:3", "#0000FF");
    // Without the settle window the strip is still in scene/gradient mode and
    // swallows the segment frame — the classic "nothing happened" symptom.
    expect(order.indexOf("setColor")).toBeLessThan(order.indexOf("delay:150"));
    expect(order.indexOf("delay:150")).toBeLessThan(order.indexOf("setSegmentColor"));
  });

  it("a user command is tracked to its real execution, never just enqueued", async () => {
    const seen: string[] = [];
    const limiter = {
      tryExecute: async (fn: () => Promise<void>): Promise<boolean> => {
        seen.push("tryExecute");
        await fn();
        return true;
      },
      executeTracked: async (fn: () => Promise<void>): Promise<void> => {
        seen.push("executeTracked");
        await fn();
      },
    } as unknown as RateLimiter;
    const cloud = makeCloudStub();
    const router = new CommandRouter(mockLog, noopTimers, registry);
    router.setCloudClient(cloud.client);
    router.setRateLimiter(limiter);

    // Cloud-only device → the send goes through the budget. tryExecute resolves
    // on ENQUEUE, so the router would ack a write that never ran (M3).
    await router.sendCommand(
      makeDevice({ lanIp: undefined, channels: { lan: false, mqtt: false, cloud: true } }),
      "power",
      true,
    );
    expect(seen).toEqual(["executeTracked"]);
  });

  it("a segment colour command never lands on the brightness capability", async () => {
    const cloud = makeCloudStub();
    const router = new CommandRouter(mockLog, noopTimers, registry);
    router.setCloudClient(cloud.client);
    router.setRateLimiter(makeRateLimiter());
    // Capability order is NOT guaranteed by Govee — list brightness first so a
    // matcher that only checks the capability TYPE picks the wrong one.
    const cloudOnly = makeDevice({
      lanIp: undefined,
      channels: { lan: false, mqtt: false, cloud: true },
      capabilities: [
        { type: "devices.capabilities.segment_color_setting", instance: "segmentedBrightness" },
        { type: "devices.capabilities.segment_color_setting", instance: "segmentedColorRgb" },
      ],
    });

    await router.sendCommand(cloudOnly, "segmentColor:3", "#0000FF");
    expect(cloud.calls).toHaveLength(1);
    expect(cloud.calls[0].instance).toBe("segmentedColorRgb");

    await router.sendCommand(cloudOnly, "segmentBrightness:3", 50);
    expect(cloud.calls[1].instance).toBe("segmentedBrightness");
  });
});

describe("per-device Cloud budget", () => {
  /** Captures what budget (if any) each tracked send was given. */
  function budgetCapturingLimiter(): { limiter: RateLimiter; budgets: Array<unknown>; lanes: Array<unknown> } {
    const budgets: unknown[] = [];
    const lanes: unknown[] = [];
    const limiter = {
      tryExecute: async (fn: () => Promise<void>): Promise<boolean> => {
        await fn();
        return true;
      },
      executeTracked: async (fn: () => Promise<void>, lane: unknown, _p?: number, budget?: unknown): Promise<void> => {
        lanes.push(lane);
        budgets.push(budget);
        await fn();
      },
    } as unknown as RateLimiter;
    return { limiter, budgets, lanes };
  }

  it("an appliance command carries its own daily allowance", async () => {
    // Govee gives an appliance 100 calls a day against the account's 10,000,
    // and appliance control has no local path — every write is a cloud call.
    const cloud = makeCloudStub();
    const { limiter, budgets, lanes } = budgetCapturingLimiter();
    const router = new CommandRouter(mockLog, noopTimers, registry);
    router.setCloudClient(cloud.client);
    router.setRateLimiter(limiter);
    const heater = makeDevice({
      sku: "H7131",
      deviceId: "AA:BB:CC:DD:EE:FF:00:22",
      type: "devices.types.heater",
      lanIp: undefined,
    });
    await router.sendCommand(heater, "power", true);
    expect(cloud.calls).toHaveLength(1);
    expect(budgets[0]).toEqual({ key: "H7131:AA:BB:CC:DD:EE:FF:00:22", perDay: CLOUD_APPLIANCE_DAILY_LIMIT });
    // And the control lane of THIS device (2.39.0): the command is charged to
    // the device's own burst bucket, never to a pot shared with other devices.
    expect(lanes[0]).toEqual({ kind: "device-control", deviceKey: "H7131:AA:BB:CC:DD:EE:FF:00:22" });
  });

  it("a light command carries none — its writes go over the LAN, the rest is the account budget", async () => {
    const cloud = makeCloudStub();
    const { limiter, budgets } = budgetCapturingLimiter();
    const router = new CommandRouter(mockLog, noopTimers, registry);
    router.setCloudClient(cloud.client);
    router.setRateLimiter(limiter);
    await router.sendCommand(makeDevice({ lanIp: undefined }), "power", true);
    expect(cloud.calls).toHaveLength(1);
    expect(budgets[0]).toBeUndefined();
  });
});

describe("a command that never reached Govee is sent again at once (issue #51)", () => {
  const neverSent = (): Error =>
    Object.assign(new Error("getaddrinfo EAI_AGAIN openapi.api.govee.com"), { code: "EAI_AGAIN", neverSent: true });
  const cloudLight = (): GoveeDevice =>
    makeDevice({ lanIp: undefined, channels: { lan: false, mqtt: false, cloud: true } });

  /**
   * A router whose cloud client answers each call with the next outcome in line;
   * `pauses` records every wait the retry took.
   *
   * @param outcomes What each successive controlDevice call does
   * @param onDelay Runs when the router waits — a test can write a newer value there
   */
  function bench(
    outcomes: Array<() => Promise<void>>,
    onDelay: () => void = () => undefined,
  ): { router: CommandRouter; calls: unknown[]; pauses: number[]; results: Array<{ ok: boolean }> } {
    const calls: unknown[] = [];
    const pauses: number[] = [];
    const results: Array<{ ok: boolean }> = [];
    const timers: TimerAdapter = {
      ...noopTimers,
      delay: (ms: number) => {
        pauses.push(ms);
        onDelay();
        return Promise.resolve();
      },
    };
    const router = new CommandRouter(mockLog, timers, registry);
    router.setCloudClient({
      controlDevice: (...args: unknown[]) => {
        calls.push(args);
        const next = outcomes.shift() ?? (() => Promise.resolve());
        return next();
      },
    } as unknown as GoveeCloudClient);
    router.setRateLimiter(makeRateLimiter());
    router.onCommandResult = (_d, r) => results.push({ ok: r.ok });
    return { router, calls, pauses, results };
  }

  it("the second attempt gets through: one success, nothing left unconfirmed", async () => {
    const { router, calls, pauses, results } = bench([() => Promise.reject(neverSent())]);
    await router.sendCommand(cloudLight(), "power", true);
    expect(calls).toHaveLength(2);
    expect(pauses).toEqual([1000]);
    expect(results).toEqual([{ ok: true }]);
  });

  it("gives up after three attempts and says so — one failure for the caller", async () => {
    const { router, calls, pauses, results } = bench([
      () => Promise.reject(neverSent()),
      () => Promise.reject(neverSent()),
      () => Promise.reject(neverSent()),
    ]);
    const err = await router.sendCommand(cloudLight(), "power", true).catch((e: unknown) => e);
    expect((err as { attempts?: number }).attempts).toBe(3);
    expect(calls).toHaveLength(3);
    expect(pauses).toEqual([1000, 2000]);
    expect(results).toEqual([{ ok: false }]);
  });

  it("a failure Govee may have received is never sent again — it could run twice", async () => {
    const timeout = Object.assign(new Error("Timeout after 15000ms"), { code: "ETIMEDOUT" });
    const { router, calls, pauses } = bench([() => Promise.reject(timeout)]);
    const err = await router.sendCommand(cloudLight(), "power", true).catch((e: unknown) => e);
    expect(err).toBe(timeout);
    expect((err as { attempts?: number }).attempts).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(pauses).toEqual([]);
  });

  it("not again once the window is spent — a DNS lookup that hung for 9 s leaves no room", async () => {
    const start = 1_000_000;
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(start);
      const { router, calls } = bench([
        () => {
          now.mockReturnValue(start + 9_500); // the failing lookup itself took 9.5 s
          return Promise.reject(neverSent());
        },
      ]);
      await expect(router.sendCommand(cloudLight(), "power", true)).rejects.toThrow("EAI_AGAIN");
      expect(calls).toHaveLength(1);
    } finally {
      now.mockRestore();
    }
  });

  it("a newer value for the same datapoint supersedes the old one — the old is never delivered after it", async () => {
    const ref: { router?: CommandRouter } = {};
    const device = cloudLight();
    const b = bench([() => Promise.reject(neverSent()), () => Promise.resolve()], () => {
      // While the old command waits, the user writes a new value.
      void ref.router?.sendCommand(device, "power", false);
    });
    ref.router = b.router;
    await expect(b.router.sendCommand(device, "power", true)).rejects.toThrow("EAI_AGAIN");
    await vi.waitFor(() => expect(b.calls).toHaveLength(2));
    // Two sends: the failed old one and the new one — the old value was not sent again.
    expect((b.calls[1] as unknown[])[4]).toBe(0);
  });

  it("superseded while the first attempt is still under way: no wait, no second attempt", async () => {
    const ref: { router?: CommandRouter } = {};
    const device = cloudLight();
    const b = bench([
      async () => {
        await ref.router?.sendCommand(device, "power", false); // the newer write, sent right away
        throw neverSent();
      },
      () => Promise.resolve(),
    ]);
    ref.router = b.router;
    await expect(b.router.sendCommand(device, "power", true)).rejects.toThrow("EAI_AGAIN");
    expect(b.pauses).toEqual([]);
    expect(b.calls).toHaveLength(2);
  });

  it("another segment of the same light does not supersede it — each segment is its own datapoint", async () => {
    // Until 3.3.0 a single segment shared the key of its capability: a write to segment 2 dropped the retry of segment 1.
    const ref: { router?: CommandRouter } = {};
    const device = cloudLight();
    let wrote = false;
    const b = bench([() => Promise.reject(neverSent())], () => {
      if (!wrote) {
        wrote = true;
        void ref.router?.sendCommand(device, "segmentColor:2", "#00ff00");
      }
    });
    ref.router = b.router;
    await b.router.sendCommand(device, "segmentColor:1", "#ff0000");
    const sent = b.calls.map(c => (c as unknown[])[4]);
    expect(sent.filter(v => (v as { segment: number[] }).segment[0] === 1)).toHaveLength(2);
  });

  it("another datapoint of the same device does not supersede it", async () => {
    const ref: { router?: CommandRouter } = {};
    const device = cloudLight();
    let wrote = false;
    const b = bench([() => Promise.reject(neverSent())], () => {
      if (!wrote) {
        wrote = true;
        void ref.router?.sendCommand(device, "brightness", 40);
      }
    });
    ref.router = b.router;
    await b.router.sendCommand(device, "power", true);
    expect(b.calls.filter(c => (c as unknown[])[3] === "powerSwitch")).toHaveLength(2);
  });
});

describe("sendCommand — the account broker between LAN and Cloud (K18)", () => {
  const TOPIC = "GD/0123456789abcdef0123456789abcdef";

  function makeBroker(connected = true): {
    client: { connected: boolean; publishCommand: (t: string, c: string, d: Record<string, unknown>) => boolean };
    published: Array<{ topic: string; cmd: string; data: Record<string, unknown> }>;
  } {
    const published: Array<{ topic: string; cmd: string; data: Record<string, unknown> }> = [];
    const client = {
      connected,
      publishCommand: (topic: string, cmd: string, data: Record<string, unknown>) => {
        if (!client.connected) {
          return false;
        }
        published.push({ topic, cmd, data });
        return true;
      },
    };
    return { client, published };
  }

  function cloudRouter(reg: DeviceRegistry = emptyRegistry()): {
    router: CommandRouter;
    cloud: ReturnType<typeof makeCloudStub>;
  } {
    const cloud = makeCloudStub();
    const router = new CommandRouter(mockLog, noopTimers, reg);
    router.setCloudClient(cloud.client);
    router.setRateLimiter(makeRateLimiter());
    return { router, cloud };
  }

  it("a light without LAN sends power over the broker, not the Cloud, and remembers the way", async () => {
    const { router, cloud } = cloudRouter();
    const broker = makeBroker();
    router.setBrokerClient(broker.client);
    const device = makeDevice({ lanIp: undefined, iotTopic: TOPIC });
    expect(router.resolveTransport(device, "power")).toEqual({ kind: "broker", reason: "no-lan" });
    expect(await router.sendCommand(device, "power", true)).toBe(true);
    expect(broker.published).toEqual([{ topic: TOPIC, cmd: "turn", data: { val: 1 } }]);
    expect(cloud.calls).toEqual([]);
    expect(router.transportUsed(device, "power")).toBe("broker");
  });

  it("an old light gets brightness and colour in its own form, and the written percent is what was sent", async () => {
    const { router } = cloudRouter(
      new DeviceRegistry({
        data: {
          devices: {
            H6110: {
              name: "Strip",
              type: "light",
              status: "seed",
              quirks: { accountBrightnessMin: 6, accountOldColor: true },
            },
          },
        } as never,
      }),
    );
    const broker = makeBroker();
    router.setBrokerClient(broker.client);
    const device = makeDevice({ sku: "H6110", lanIp: undefined, iotTopic: TOPIC, accountHardware: "1.00.02" });
    expect(await router.sendCommand(device, "brightness", 100)).toBe(100);
    await router.sendCommand(device, "colorRgb", "#ff0000");
    expect(broker.published.map(({ cmd, data }) => [cmd, data])).toEqual([
      ["brightness", { val: 254 }],
      ["color", { r: 255, g: 0, b: 0, red: 255, green: 0, blue: 0 }],
    ]);
  });

  it("LAN goes first: a light with a LAN address never touches the broker", async () => {
    const lan = makeLanStub();
    const broker = makeBroker();
    const router = new CommandRouter(mockLog, noopTimers, emptyRegistry());
    router.setLanClient(lan.client);
    router.setBrokerClient(broker.client);
    const device = makeDevice({ iotTopic: TOPIC });
    await router.sendCommand(device, "brightness", 40);
    expect(lan.calls.map(c => c.method)).toEqual(["setBrightness"]);
    expect(broker.published).toEqual([]);
    expect(router.transportUsed(device, "brightness")).toBe("lan");
  });

  it("a scene still goes over the Cloud — the broker carries only the four light commands", () => {
    const { router } = cloudRouter();
    router.setBrokerClient(makeBroker().client);
    expect(router.resolveTransport(makeDevice({ lanIp: undefined, iotTopic: TOPIC }), "lightScene").kind).toBe("cloud");
  });

  it("the catalog quirk brokenBrokerCommands keeps the model on the Cloud", async () => {
    const reg = new DeviceRegistry({
      data: {
        devices: {
          H9B01: { name: "Smart Light", type: "light", status: "reported", quirks: { brokenBrokerCommands: true } },
        },
      },
    });
    const { router, cloud } = cloudRouter(reg);
    const broker = makeBroker();
    router.setBrokerClient(broker.client);
    const device = makeDevice({ sku: "H9B01", lanIp: undefined, iotTopic: TOPIC });
    await router.sendCommand(device, "power", true);
    expect(broker.published).toEqual([]);
    expect(cloud.calls.map(c => c.instance)).toEqual(["powerSwitch"]);
    expect(router.transportUsed(device, "power")).toBe("cloud");
  });

  it("the broker exclusion holds for an untested (seed) model too", async () => {
    const reg = new DeviceRegistry({
      data: {
        devices: {
          H9B01: { name: "Smart Light", type: "light", status: "seed", quirks: { brokenBrokerCommands: true } },
        },
      },
    });
    const { router, cloud } = cloudRouter(reg);
    const broker = makeBroker();
    router.setBrokerClient(broker.client);
    const device = makeDevice({ sku: "H9B01", lanIp: undefined, iotTopic: TOPIC });
    expect(router.resolveTransport(device, "power")).toEqual({ kind: "cloud", reason: "light-no-lan-fallback" });
    await router.sendCommand(device, "power", true);
    expect(broker.published).toEqual([]);
    expect(cloud.calls.map(c => c.instance)).toEqual(["powerSwitch"]);
  });

  it("the shipped catalog sends H6121, H6154 and H6176 over the account like any light (homebridge-govee does, #64)", () => {
    // govee2mqtt excluded them (quirks.rs, issues #40/#49) after commands sent without the account topic did nothing;
    // homebridge-govee 11.39.1 controls them over the account with it, and so does this adapter since #64.
    const catalog = JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "..", "devices.json"), "utf-8")) as {
      devices: Record<string, { quirks?: { brokenBrokerCommands?: boolean } }>;
    };
    const { router } = cloudRouter(new DeviceRegistry());
    router.setBrokerClient(makeBroker().client);
    for (const sku of ["H6121", "H6154", "H6176"]) {
      expect(catalog.devices[sku].quirks?.brokenBrokerCommands, sku).toBeUndefined();
      const device = makeDevice({ sku, lanIp: undefined, iotTopic: TOPIC });
      expect(router.resolveTransport(device, "power"), sku).toEqual({ kind: "broker", reason: "no-lan" });
    }
  });

  it("a cloud override in the catalog wins over the broker", () => {
    const reg = new DeviceRegistry({
      data: {
        devices: {
          H6160: {
            name: "Strip",
            type: "light",
            status: "reported",
            quirks: { transportOverrides: { power: "cloud" } },
          },
        },
      },
    });
    const { router } = cloudRouter(reg);
    router.setBrokerClient(makeBroker().client);
    expect(router.resolveTransport(makeDevice({ lanIp: undefined, iotTopic: TOPIC }), "power").kind).toBe("cloud");
  });

  it("a broker that drops between decision and send hands the command to the Cloud — the next way in the order", async () => {
    const { router, cloud } = cloudRouter();
    const broker = makeBroker();
    router.setBrokerClient(broker.client);
    const device = makeDevice({ lanIp: undefined, iotTopic: TOPIC });
    const original = broker.client.publishCommand;
    broker.client.publishCommand = (t, c, d) => {
      broker.client.connected = false;
      return original(t, c, d);
    };
    await router.sendCommand(device, "colorRgb", "#00ff00");
    expect(broker.published).toEqual([]);
    expect(cloud.calls.map(c => c.instance)).toEqual(["colorRgb"]);
    expect(router.transportUsed(device, "colorRgb")).toBe("cloud");
  });

  it("a command over the broker is recorded as the account broker's in the report and the diag log", async () => {
    const { router } = cloudRouter();
    router.setBrokerClient(makeBroker().client);
    const results: Array<{ transport: string; ok: boolean }> = [];
    const lines: string[] = [];
    router.onCommandResult = (_, r) => results.push(r);
    router.onDiagLog = (_, _level, msg) => lines.push(msg);
    await router.sendCommand(makeDevice({ lanIp: undefined, iotTopic: TOPIC }), "power", true);
    expect(results.map(r => r.transport)).toEqual(["Account broker"]);
    expect(lines).toEqual(["sendCommand power=true → Account broker"]);
  });

  it("without a Cloud path a broker that dropped refuses the command instead of pretending it went out", async () => {
    const router = new CommandRouter(mockLog, noopTimers, emptyRegistry());
    const broker = makeBroker();
    router.setBrokerClient(broker.client);
    const device = makeDevice({
      lanIp: undefined,
      iotTopic: TOPIC,
      channels: { lan: false, mqtt: true, cloud: false },
    });
    broker.client.publishCommand = () => false;
    await expect(router.sendCommand(device, "power", false)).rejects.toThrow(/Account broker not connected/);
    expect(router.transportUsed(device, "power")).toBeUndefined();
  });

  it("asks the device once, 2 s after the last broker command — its report confirms or corrects the datapoint (GV-13)", async () => {
    const pending: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    const timers = {
      ...noopTimers,
      setTimeout: (fn: () => void, ms: number) => {
        const t = { fn, ms, cleared: false };
        pending.push(t);
        return t;
      },
      clearTimeout: (t: { cleared: boolean }) => {
        t.cleared = true;
      },
    } as unknown as TimerAdapter;
    const router = new CommandRouter(mockLog, timers, emptyRegistry());
    router.setBrokerClient(makeBroker().client);
    const asked: string[] = [];
    router.onBrokerReadBack = device => asked.push(device.deviceId);
    const device = makeDevice({
      lanIp: undefined,
      iotTopic: TOPIC,
      channels: { lan: false, mqtt: true, cloud: false },
    });
    await router.sendCommand(device, "power", true);
    await router.sendCommand(device, "brightness", 30);
    const live = pending.filter(t => !t.cleared);
    expect(live.map(t => t.ms)).toEqual([LAN_STATUS_AFTER_COMMAND_MS]);
    live[0].fn();
    expect(asked).toEqual([device.deviceId]);
  });

  describe("a light that ignores frames over the LAN (catalog quirk brokenLanFrames, H60A6, issue #120)", () => {
    const TOGGLE = "devices.capabilities.toggle";
    const setup = (
      connected = true,
      quirks: Record<string, unknown> = {},
    ): {
      router: CommandRouter;
      lan: ReturnType<typeof makeLanStub>;
      cloud: ReturnType<typeof makeCloudStub>;
      broker: ReturnType<typeof makeBroker>;
    } => {
      const { router, cloud } = cloudRouter(
        new DeviceRegistry({
          data: {
            devices: {
              H60A6: {
                name: "Ceiling Light Pro",
                type: "light",
                status: "seed",
                quirks: {
                  segmentCount: 13,
                  partSwitches: ["mainLightToggle", "backgroundLightToggle"],
                  brokenLanFrames: true,
                  ...quirks,
                },
              },
            },
          } as never,
        }),
      );
      const lan = makeLanStub();
      const broker = makeBroker(connected);
      router.setLanClient(lan.client);
      router.setBrokerClient(broker.client);
      return { router, lan, cloud, broker };
    };
    const ceiling = (extra: Partial<GoveeDevice> = {}): GoveeDevice =>
      makeDevice({ sku: "H60A6", iotTopic: TOPIC, capabilities: [], ...extra });
    const framesOf = (broker: ReturnType<typeof makeBroker>): string[][] =>
      broker.published.map(p =>
        (p.data.command as string[]).map(f => Buffer.from(f, "base64").subarray(0, 19).toString("hex")),
      );

    it("gets single segments as frames over the account, with the masks its own app snapshots carry", async () => {
      const { router, lan, cloud, broker } = setup();
      const device = ceiling();
      await router.sendCommand(device, "segmentColor:12", "#ff0000");
      await router.sendCommand(device, "segmentBrightness:12", 40);
      await router.sendCommand(device, "segmentBatch", "0-11:#0000ff:64");
      expect(broker.published.map(p => [p.topic, p.cmd])).toEqual(Array(3).fill([TOPIC, "ptReal"]));
      expect(framesOf(broker)).toEqual([
        ["33051501ff0000000000000000100000000000"],
        ["33051502280010000000000000000000000000"],
        ["330515010000ff0000000000ff0f0000000000", "3305150240ff0f000000000000000000000000"],
      ]);
      expect(lan.calls).toEqual([]);
      expect(cloud.calls).toEqual([]);
      expect(router.transportUsed(device, "segmentBatch")).toBe("broker");
    });

    it("sends what is made of frames through the API, and power, brightness and colour over the LAN", () => {
      const { router, lan } = setup();
      const device = ceiling();
      for (const command of ["lightScene", "snapshot", "gradientToggle"]) {
        expect(router.resolveTransport(device, command), command).toEqual({ kind: "cloud", reason: "frames" });
      }
      for (const command of ["power", "brightness", "colorRgb", "colorTemperature"]) {
        expect(router.resolveTransport(device, command), command).toEqual({ kind: "lan", reason: "default" });
      }
      expect(lan.calls).toEqual([]);
    });

    it("without the API there is no way for what is made of frames, and the reason says so", () => {
      const device = ceiling({ channels: { lan: true, mqtt: true, cloud: false } });
      expect(setup().router.resolveTransport(device, "lightScene")).toEqual({ kind: "skip", reason: "no-channel" });
    });

    it("switches its parts through the API", async () => {
      const { router, lan, cloud } = setup();
      await router.sendCapabilityCommand(ceiling(), TOGGLE, "backgroundLightToggle", false);
      expect(cloud.calls.map(c => [c.instance, c.value])).toEqual([["backgroundLightToggle", 0]]);
      expect(lan.calls).toEqual([]);
    });

    it("refuses a segment command without the account and says why, instead of sending what the light ignores", async () => {
      const { router, lan, cloud } = setup(false);
      await expect(router.sendCommand(ceiling(), "segmentColor:3", "#00ff00")).rejects.toThrow(
        /segments of .* work over the Govee account only/,
      );
      expect(lan.calls).toEqual([]);
      expect(cloud.calls).toEqual([]);
    });

    it("takes the API for segments the API lists, when the account is down or excluded", () => {
      const capabilities = [{ type: "devices.capabilities.segment_color_setting", instance: "segmentedColorRgb" }];
      const viaApi = { kind: "cloud", reason: "frames" };
      expect(setup(false).router.resolveTransport(ceiling({ capabilities }), "segmentColor:3")).toEqual(viaApi);
      expect(
        setup(true, { brokenBrokerCommands: true }).router.resolveTransport(ceiling({ capabilities }), "segmentBatch"),
      ).toEqual(viaApi);
    });

    it("a broker that drops between decision and send refuses the segment command", async () => {
      const { router, broker } = setup();
      broker.client.publishCommand = () => false;
      await expect(router.sendCommand(ceiling(), "segmentBrightness:0", 10)).rejects.toThrow(/Govee account only/);
    });

    it("a batch that cannot be read is refused before anything goes out", async () => {
      const { router, broker } = setup();
      await expect(router.sendCommand(ceiling(), "segmentBatch", "1-5;#ff0000")).rejects.toThrow(/could not parse/);
      await expect(router.sendCommand(ceiling(), "segmentColor:x", "#ff0000")).rejects.toThrow(/invalid segment index/);
      await expect(router.sendCommand(ceiling(), "segmentColor:-1", "#ff0000")).rejects.toThrow(
        /invalid segment index/,
      );
      expect(broker.published).toEqual([]);
    });
  });

  describe("the laser and aurora projector (catalog quirk projector, H7073, issue #91)", () => {
    const BLOCK = [1, 57, 1, 1, 1, 1, 50, 1, 10, 1, 10, 100, 1, 50, 2, 0, 255, 0, 0, 0, 255];
    const setup = (
      connected = true,
      quirks: Record<string, unknown> = {},
    ): { router: CommandRouter; broker: ReturnType<typeof makeBroker>; cloud: ReturnType<typeof makeCloudStub> } => {
      const { router, cloud } = cloudRouter(
        new DeviceRegistry({
          data: {
            devices: {
              H7073: { name: "Projector", type: "light", status: "seed", quirks: { projector: true, ...quirks } },
            },
          } as never,
        }),
      );
      const broker = makeBroker(connected);
      router.setBrokerClient(broker.client);
      return { router, broker, cloud };
    };
    const projector = (extra: Partial<GoveeDevice> = {}): GoveeDevice =>
      makeDevice({ sku: "H7073", lanIp: undefined, iotTopic: TOPIC, projectorBlock: BLOCK, ...extra });
    const sent = (broker: ReturnType<typeof makeBroker>, index: number): string[] =>
      (broker.published[index].data.command as string[]).map(f =>
        Buffer.from(f, "base64").subarray(0, 19).toString("hex"),
      );

    it("sends the whole block with the one setting changed, then the switch to its mode", async () => {
      const { router, broker, cloud } = setup();
      const device = projector();
      await router.sendCommand(device, "projector:laser.brightness", 80);
      expect(broker.published.map(p => [p.topic, p.cmd])).toEqual([[TOPIC, "ptReal"]]);
      expect(sent(broker, 0)).toEqual([
        "a30001020c01500101010132010a010a640132",
        "a3ff0200ff000000ff00000000000000000000",
        "33050c00000000000000000000000000000000",
      ]);
      expect(cloud.calls).toEqual([]);
      expect(router.transportUsed(device, "projector:laser.brightness")).toBe("broker");
    });

    it("a second setting written before the next report keeps the first", async () => {
      const { router } = setup();
      const device = projector();
      await router.sendCommand(device, "projector:laser.power", false);
      await router.sendCommand(device, "projector:aurora.brightness", 20);
      expect([device.projectorBlock![0], device.projectorBlock![11]]).toEqual([0, 20]);
    });

    it("refuses with the reason: nothing reported yet, a value the setting does not take, no Govee account", async () => {
      const { router, broker } = setup();
      await expect(
        router.sendCommand(projector({ projectorBlock: undefined }), "projector:laser.power", true),
      ).rejects.toThrow(/has not reported its laser and aurora settings yet/);
      const device = projector();
      await expect(router.sendCommand(device, "projector:laser.brightness", 0)).rejects.toThrow(
        "laser.brightness does not take 0",
      );
      expect(broker.published).toEqual([]);
      for (const { router: other } of [setup(false), setup(true, { brokenBrokerCommands: true })]) {
        await expect(other.sendCommand(device, "projector:laser.power", false)).rejects.toThrow(
          /laser and aurora of .* work over the Govee account only/,
        );
      }
      broker.client.publishCommand = () => false;
      await expect(router.sendCommand(device, "projector:laser.power", false)).rejects.toThrow(/Govee account only/);
      expect(device.projectorBlock, "what did not go out is not kept").toEqual(BLOCK);
    });

    it("never takes the LAN or the API, also when both are there", () => {
      const { router } = setup();
      router.setLanClient(makeLanStub().client);
      const device = projector({ lanIp: "192.168.1.91" });
      expect(router.resolveTransport(device, "projector:laser.power")).toEqual({ kind: "broker", reason: "frames" });
    });
  });

  describe("an own effect (catalog quirk effects)", () => {
    const ORDER: EffectOrder = {
      effect: "Breathe",
      look: { colors: ["#ff5000"], background: "#000000", speed: 50 },
      frames: ["AAAA", "BBBB"],
    };
    const setup = (
      opts: { lan?: boolean; broker?: boolean; quirks?: Record<string, unknown> } = {},
    ): {
      router: CommandRouter;
      lan: ReturnType<typeof makeLanStub>;
      broker: ReturnType<typeof makeBroker>;
      cloud: ReturnType<typeof makeCloudStub>;
    } => {
      const { router, cloud } = cloudRouter(
        new DeviceRegistry({
          data: {
            devices: { H612F: { name: "Strip", type: "light", status: "seed", quirks: opts.quirks ?? {} } },
          } as never,
        }),
      );
      const lan = makeLanStub();
      if (opts.lan !== false) {
        router.setLanClient(lan.client);
      }
      const broker = makeBroker(opts.broker !== false);
      router.setBrokerClient(broker.client);
      return { router, lan, broker, cloud };
    };
    const strip = (extra: Partial<GoveeDevice> = {}): GoveeDevice =>
      makeDevice({
        sku: "H612F",
        lanIp: "192.168.1.61",
        iotTopic: TOPIC,
        capabilities: [
          {
            type: "devices.capabilities.segment_color_setting",
            instance: "segmentedColorRgb",
            parameters: {} as never,
          },
        ],
        ...extra,
      });

    it("goes over the LAN as its frames, never over the API", async () => {
      const { router, lan, broker, cloud } = setup();
      const device = strip();
      expect(router.resolveTransport(device, "effect")).toEqual({ kind: "lan", reason: "default" });
      await router.sendCommand(device, "effect", ORDER);
      expect(lan.calls.filter(c => c.method === "sendPtReal")).toEqual([
        { method: "sendPtReal", args: ["192.168.1.61", ORDER.frames] },
      ]);
      expect([broker.published, cloud.calls]).toEqual([[], []]);
    });

    it("without an address it goes over the Govee account", async () => {
      const { router, broker, cloud } = setup();
      const device = strip({ lanIp: undefined });
      await router.sendCommand(device, "effect", ORDER);
      expect(broker.published).toEqual([{ topic: TOPIC, cmd: "ptReal", data: { command: ORDER.frames } }]);
      expect(cloud.calls).toEqual([]);
      expect(router.transportUsed(device, "effect")).toBe("broker");
    });

    it("goes over the LAN first also where the scenes take the API, by the catalog or for want of segments", () => {
      const curtain = setup({ quirks: { transportOverrides: { lightScene: "cloud" } } });
      expect(curtain.router.resolveTransport(strip(), "effect").kind).toBe("lan");
      const plain = strip({ capabilities: [], segmentCount: undefined });
      expect(setup().router.resolveTransport(plain, "effect").kind).toBe("lan");
    });

    it("a light that ignores raw frames over the LAN gets it over the account, or not at all", () => {
      const quirks = { brokenLanFrames: true };
      expect(setup({ quirks }).router.resolveTransport(strip(), "effect")).toEqual({
        kind: "broker",
        reason: "frames",
      });
      const deaf = setup({ quirks, broker: false });
      expect(deaf.router.resolveTransport(strip(), "effect")).toEqual({ kind: "skip", reason: "no-channel" });
    });

    it("refuses with the reason when neither way is there, or the account drops while sending", async () => {
      const reason = /The effects of .* work over the LAN or the Govee account, and neither is there/;
      const none = setup({ broker: false });
      await expect(none.router.sendCommand(strip({ lanIp: undefined }), "effect", ORDER)).rejects.toThrow(reason);
      const dropped = setup();
      dropped.broker.client.publishCommand = () => false;
      await expect(dropped.router.sendCommand(strip({ lanIp: undefined }), "effect", ORDER)).rejects.toThrow(reason);
      expect(none.cloud.calls).toEqual([]);
    });

    it("refuses with the one way a model takes, where it takes one only", async () => {
      const account = setup({ quirks: { brokenLanFrames: true }, broker: false });
      await expect(account.router.sendCommand(strip(), "effect", ORDER)).rejects.toThrow(
        /The effects of .* work over the Govee account only, and it is not connected/,
      );
      const lan = setup({ quirks: { brokenBrokerCommands: true } });
      await expect(lan.router.sendCommand(strip({ lanIp: undefined }), "effect", ORDER)).rejects.toThrow(
        /The effects of .* work over the LAN only, and the light was not found there/,
      );
      expect([account, lan].map(way => [way.lan.calls, way.broker.published, way.cloud.calls])).toEqual([
        [[], [], []],
        [[], [], []],
      ]);
    });
  });

  it("a broker that is down from the start is skipped in the decision", () => {
    const { router } = cloudRouter();
    router.setBrokerClient(makeBroker(false).client);
    expect(router.resolveTransport(makeDevice({ lanIp: undefined, iotTopic: TOPIC }), "power").kind).toBe("cloud");
  });
});

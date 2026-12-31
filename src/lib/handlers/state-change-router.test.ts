import { vi } from "vitest";

// state-change-router pulls device-manager → capability-mapper → i18n →
// @iobroker/adapter-core, whose import-time controller lookup process.exits
// outside a js-controller.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: vi.fn((key: string) => ({ en: key })),
    translate: vi.fn((key: string) => key),
  },
}));
// The router calls the Cloud-state reload and the manual sync directly — observed here, run in their own suites.
vi.mock("./cloud-state-loader", () => ({ loadCloudStates: vi.fn(() => Promise.resolve()) }));
vi.mock("./cloud-retry-handler", () => ({ syncDevicesManually: vi.fn(() => Promise.resolve(true)) }));

import {
  handleGenericCapabilityCommand,
  findDeviceForState,
  handleManualSegmentsChange,
  onStateChange,
  resolveWrittenValue,
  sendTargetTemperatureCommand,
  sendWorkModeCommand,
  type StateChangeRouterAdapter,
} from "./state-change-router";
import { sendMusicCommand } from "./music-command";
import { loadCloudStates } from "./cloud-state-loader";
import { syncDevicesManually } from "./cloud-retry-handler";
import devicesFile from "../../../devices.json";
import type { DeviceEntry } from "../device-catalog";
import type { MusicEffect } from "../music-codes";
import type { GoveeDevice } from "../types";
import { CloudControlRejected } from "../govee-cloud-client";
import { createTestDevice, mockLog } from "../../../test/test-helpers";
import { GOVEE_CAP_TYPE } from "../govee-constants";
import { DeviceIdRegistry } from "../device-id";
import { DeviceRegistry } from "../device-registry";
import { GroupFanoutHandler } from "../group-fanout";
import { shownTemperatureUnit, type TemperatureUnit } from "../temperature";

const NS = "govee-smart.0";

interface Rig {
  adapter: StateChangeRouterAdapter;
  warns: string[];
  commands: Array<{ device: string; command: string; value: unknown }>;
  capCommands: Array<{ device: string; type: string; instance: string; value: unknown }>;
  acks: Array<{ id: string; val: unknown }>;
  fanOuts: Array<{ suffix: string; value: unknown }>;
  snapshotCalls: string[];
  refreshCalls: string[];
  loadCloudStatesCalls: number[];
  manualApplied: Array<{ mode: boolean; indices?: number[] }>;
  persisted: GoveeDevice[];
  asked: Array<[string, number | undefined]>;
  /** Devices asked over LAN after a failure. */
  askedAfterFailure: string[];
  lanMusic: Array<{ ip: string; code: number; sensitivity: number; color?: { r: number; g: number; b: number } }>;
  objects: Map<string, unknown>;
  states: Map<string, ioBroker.StateValue>;
  syncCalls: number[];
  setSendFailure(fn: () => Error | null): void;
  setFanOutResult(v: boolean): void;
}

function makeRig(
  devices: GoveeDevice[],
  opts: { refreshChanged?: boolean; refreshRan?: boolean; catalog?: Record<string, DeviceEntry> } = {},
): Rig {
  const warns: string[] = [];
  const commands: Array<{ device: string; command: string; value: unknown }> = [];
  const capCommands: Array<{ device: string; type: string; instance: string; value: unknown }> = [];
  const acks: Array<{ id: string; val: unknown }> = [];
  const fanOuts: Array<{ suffix: string; value: unknown }> = [];
  const snapshotCalls: string[] = [];
  const refreshCalls: string[] = [];
  const loadCloudStatesCalls: number[] = [];
  const manualApplied: Array<{ mode: boolean; indices?: number[] }> = [];
  const persisted: GoveeDevice[] = [];
  const lanMusic: Array<{
    ip: string;
    code: number;
    sensitivity: number;
    color?: { r: number; g: number; b: number };
  }> = [];
  const syncCalls: number[] = [];
  const asked: Array<[string, number | undefined]> = [];
  const askedAfterFailure: string[] = [];
  const objects = new Map<string, unknown>();
  const states = new Map<string, ioBroker.StateValue>();
  let sendFailure: () => Error | null = () => null;
  let fanOutResult = true; // group fan-out reached a member (ack-worthy) by default

  const adapter = {
    log: {
      ...mockLog,
      warn: (m: string) => warns.push(m),
    },
    namespace: NS,
    unloading: false,
    deviceRegistry: new DeviceRegistry({ data: { devices: opts.catalog ?? {} } }),
    deviceManager: {
      getDevices: () => devices,
      getDiagnostics: () => ({ addLog: () => undefined }),
      // The real rule without the registry: learned value, else 0 (no caps in these fixtures).
      physicalSegmentCount: (device: GoveeDevice) => device.segmentCount ?? 0,
      // No light in these fixtures has a broker route (K18) — the LAN or the Cloud carried every command.
      transportUsed: () => undefined,
      sendCommand: (device: GoveeDevice, command: string, value: unknown) => {
        const err = sendFailure();
        if (err) {
          return Promise.reject(err);
        }
        commands.push({ device: device.deviceId, command, value });
        // The router's own rule for the LAN colour temperature (2000–9000 K).
        return Promise.resolve(
          command === "colorTemperature" && typeof value === "number" ? Math.max(2000, Math.min(9000, value)) : value,
        );
      },
      sendCapabilityCommand: (device: GoveeDevice, type: string, instance: string, value: unknown) => {
        // Honours setSendFailure like sendCommand does: since the 2026-09-12
        // audit this method REJECTS when the cloud channel is missing, and the
        // router's ack must depend on that.
        const err = sendFailure();
        if (err) {
          return Promise.reject(err);
        }
        capCommands.push({ device: device.deviceId, type, instance, value });
        return Promise.resolve();
      },
      refreshSceneDataForDevice: (deviceId: string) => {
        refreshCalls.push(deviceId);
        return Promise.resolve({ ran: opts.refreshRan ?? true, changed: opts.refreshChanged ?? false });
      },
      persistDeviceToCache: (device: GoveeDevice) => {
        persisted.push(device);
      },
      askAfterMusic: (device: GoveeDevice, after?: number) => asked.push([device.deviceId, after]),
      askAfterFailure: (device: GoveeDevice) => askedAfterFailure.push(device.deviceId),
      syncSegmentCount: (device: GoveeDevice) => device.segmentCount ?? 0,
      generateDiagnostics: (d: GoveeDevice) => ({ adapter: "iobroker.govee-smart", sku: d.sku }),
    } as never,
    stateManager: {
      devicePrefix: (d: GoveeDevice) =>
        d.sku === "BaseGroup" ? `groups.basegroup_${d.deviceId}` : `devices.${d.sku.toLowerCase()}_0011`,
      // The manual-segment update rebuilds the segment tree with the flags it just set.
      rebuildSegments: (d: GoveeDevice) => {
        manualApplied.push({ mode: d.manualMode === true, indices: d.manualSegments });
        return Promise.resolve();
      },
      showTemperatureUnit: (_id: string, d: GoveeDevice, step: (unit: TemperatureUnit) => Promise<void>) =>
        step(shownTemperatureUnit(d)),
      carriedTemperatureUnit: (_id: string, d: GoveeDevice) => shownTemperatureUnit(d),
    } as never,
    snapshotHandler: {
      // Saving and deleting reject when the device object does not take the list.
      save: (_d: GoveeDevice, name: string) => {
        const err = sendFailure();
        return err ? Promise.reject(err) : Promise.resolve(snapshotCalls.push(`save:${name}`));
      },
      // Honours setSendFailure: the restore replays sendCommand calls, and since
      // 2026-09-14 those reject when the router cannot place the command.
      restore: (_d: GoveeDevice, val: unknown) => {
        const err = sendFailure();
        if (err) {
          return Promise.reject(err);
        }
        return Promise.resolve(snapshotCalls.push(`restore:${String(val)}`));
      },
      delete: (_d: GoveeDevice, name: string) => {
        const err = sendFailure();
        return err ? Promise.reject(err) : Promise.resolve(snapshotCalls.push(`delete:${name}`));
      },
    } as never,
    groupFanout: {
      fanOut: (_g: GoveeDevice, suffix: string, value: unknown): Promise<boolean> => {
        fanOuts.push({ suffix, value });
        return Promise.resolve(fanOutResult);
      },
    } as never,
    lanClient: {
      // The LAN listener is bound — a LAN light's devStatus answer confirms its four values (GV-13).
      isListening: () => true,
      setMusicMode: (
        ip: string,
        effect: MusicEffect,
        sensitivity: number,
        color?: { r: number; g: number; b: number },
      ) => {
        const err = sendFailure();
        if (err) {
          return Promise.reject(err);
        }
        lanMusic.push({ ip, code: effect.code, sensitivity, ...(color ? { color } : {}) });
        return Promise.resolve();
      },
    } as never,
    getStateAsync: (id: string) =>
      Promise.resolve(states.has(id) ? ({ val: states.get(id), ack: true } as ioBroker.State) : null),
    setState: (id: string, state: unknown) => {
      acks.push({ id, val: (state as { val: unknown }).val });
      return Promise.resolve();
    },
    getObjectAsync: (id: string) => Promise.resolve(structuredClone(objects.get(id) ?? null)),
  } as unknown as StateChangeRouterAdapter;
  vi.mocked(loadCloudStates).mockReset();
  vi.mocked(loadCloudStates).mockImplementation(() => {
    loadCloudStatesCalls.push(1);
    return Promise.resolve();
  });
  vi.mocked(syncDevicesManually).mockReset();
  vi.mocked(syncDevicesManually).mockImplementation(() => {
    syncCalls.push(1);
    return Promise.resolve(true);
  });
  return {
    adapter,
    warns,
    commands,
    capCommands,
    acks,
    fanOuts,
    snapshotCalls,
    refreshCalls,
    loadCloudStatesCalls,
    manualApplied,
    persisted,
    lanMusic,
    asked,
    askedAfterFailure,
    objects,
    states,
    syncCalls,
    setSendFailure: fn => {
      sendFailure = fn;
    },
    setFanOutResult: v => {
      fanOutResult = v;
    },
  };
}

function write(rig: Rig, fullId: string, val: ioBroker.StateValue): Promise<void> {
  return onStateChange(rig.adapter, fullId, { val, ack: false } as ioBroker.State);
}

const device = createTestDevice(); // sku H6160 → prefix devices.h6160_0011
const PREFIX = `devices.h6160_0011`;
const id = (suffix: string): string => `${NS}.${PREFIX}.${suffix}`;

// A music_setting capability advertising the given per-mode device values in
// order. The dropdown is index-based (0 = "---" sentinel), so state index N
// maps to values[N-1] — the value actually sent to the device.
function musicSettingCap(values: number[]): GoveeDevice["capabilities"][number] {
  return {
    type: GOVEE_CAP_TYPE.MUSIC_SETTING,
    instance: "musicMode",
    parameters: {
      dataType: "STRUCT",
      fields: [
        { fieldName: "musicMode", options: values.map((v, i) => ({ name: `Mode${i}`, value: v })) },
        { fieldName: "sensitivity", range: { min: 0, max: 100, precision: 1 } },
        { fieldName: "autoColor" },
      ],
    },
  };
}

// Test device that also advertises music modes (the default light caps lack them).
function musicDevice(values: number[], overrides: Partial<GoveeDevice> = {}): GoveeDevice {
  const base = createTestDevice(overrides);
  return { ...base, capabilities: [...base.capabilities, musicSettingCap(values)] };
}

// Music device with NAMED modes: over LAN the name decides which effect goes out.
function musicDeviceNamed(modes: { name: string; value: number }[], overrides: Partial<GoveeDevice> = {}): GoveeDevice {
  const base = createTestDevice(overrides);
  const cap = {
    type: GOVEE_CAP_TYPE.MUSIC_SETTING,
    instance: "musicMode",
    parameters: {
      dataType: "STRUCT",
      fields: [
        { fieldName: "musicMode", options: modes },
        { fieldName: "sensitivity", range: { min: 0, max: 100, precision: 1 } },
        { fieldName: "autoColor" },
      ],
    },
  } as GoveeDevice["capabilities"][number];
  return { ...base, capabilities: [...base.capabilities, cap] };
}

// The modes of a strip as Govee's API lists them for an H61BE — over LAN Energic is effect 0x05, Separation 0x32.
const STRIP_MODES = [
  "Energic",
  "Rhythm",
  "Spectrum",
  "Rolling",
  "Separation",
  "Hopping",
  "PianoKeys",
  "Fountain",
  "DayAndNight",
  "Sprouting",
  "Shiny",
].map((name, i) => ({ name, value: i + 1 }));

// Captured from the H7127 export (issue #47). Govee groups the modeValue
// options BY MODE: gearMode carries the three levels, Custom and Auto carry
// none and declare a defaultValue instead.
function workModeCap(): GoveeDevice["capabilities"][number] {
  return {
    type: GOVEE_CAP_TYPE.WORK_MODE,
    instance: "workMode",
    parameters: {
      dataType: "STRUCT",
      fields: [
        {
          fieldName: "workMode",
          dataType: "ENUM",
          options: [
            { name: "gearMode", value: 1 },
            { name: "Custom", value: 2 },
            { name: "Auto", value: 3 },
          ],
        },
        {
          fieldName: "modeValue",
          dataType: "ENUM",
          options: [
            {
              name: "gearMode",
              options: [
                { name: "Sleep", value: 1 },
                { name: "Low", value: 2 },
                { name: "High", value: 3 },
              ],
            },
            { name: "Custom", defaultValue: 0 },
            { name: "Auto", defaultValue: 0 },
          ],
        },
      ],
    },
  };
}

/**
 * An appliance, not a light: no LAN, cloud + mqtt only.
 */
function workModeDevice(): GoveeDevice {
  const base = createTestDevice({
    type: "devices.types.air_purifier",
    lanIp: undefined,
    lastLanReplyAt: undefined,
    channels: { lan: false, mqtt: true, cloud: true },
  });
  return { ...base, capabilities: [workModeCap()] };
}

/**
 * issue47-fixtures/list-devices-issue4-H7131-H7121.json (H7131 space heater).
 *
 * @param unitDefault The `unit` field's declared default, or none at all
 */
function heaterDevice(unitDefault?: string): GoveeDevice {
  const base = createTestDevice({
    type: "devices.types.heater",
    lanIp: undefined,
    lastLanReplyAt: undefined,
    channels: { lan: false, mqtt: false, cloud: true },
  });
  const fields: unknown[] = [
    { fieldName: "temperature", dataType: "INTEGER", range: { min: 5, max: 30, precision: 1 }, required: true },
  ];
  if (unitDefault) {
    fields.push({
      fieldName: "unit",
      defaultValue: unitDefault,
      dataType: "ENUM",
      options: [
        { name: "Celsius", value: "Celsius" },
        { name: "Fahrenheit", value: "Fahrenheit" },
      ],
      required: true,
    });
  }
  const cap = {
    type: GOVEE_CAP_TYPE.TEMPERATURE_SETTING,
    instance: "targetTemperature",
    parameters: { dataType: "STRUCT", fields },
  } as GoveeDevice["capabilities"][number];
  return { ...base, capabilities: [cap] };
}

describe("sendWorkModeCommand", () => {
  it("sends one struct carrying BOTH fields, not the bare dropdown key (issue #47)", async () => {
    const dev = workModeDevice();
    const rig = makeRig([dev]);
    rig.states.set(id("control.work_mode"), "1");
    rig.states.set(id("control.mode_value"), "1");
    const sent = await sendWorkModeCommand(rig.adapter, dev, PREFIX, "control.mode_value", "2");
    expect(sent).toBe("2");
    expect(rig.capCommands).toEqual([
      {
        device: dev.deviceId,
        type: GOVEE_CAP_TYPE.WORK_MODE,
        instance: "workMode",
        value: { workMode: 1, modeValue: 2 },
      },
    ]);
  });

  it("sends modeValue 0 for a mode that declares no levels", async () => {
    const dev = workModeDevice();
    const rig = makeRig([dev]);
    rig.states.set(id("control.work_mode"), "1");
    rig.states.set(id("control.mode_value"), "2");
    await sendWorkModeCommand(rig.adapter, dev, PREFIX, "control.work_mode", "3");
    expect(rig.capCommands[0].value).toEqual({ workMode: 3, modeValue: 0 });
  });

  it("sends nothing and confirms nothing when the device has no work_mode capability", async () => {
    const dev = createTestDevice();
    const rig = makeRig([dev]);
    const sent = await sendWorkModeCommand(rig.adapter, dev, PREFIX, "control.work_mode", "3");
    expect(sent).toBeNull();
    expect(rig.capCommands).toEqual([]);
    expect(rig.warns.join(" ")).toContain("work mode");
  });
});

describe("onStateChange — work-mode routing branch", () => {
  it("acks control.work_mode only after the struct went out (issue #47)", async () => {
    const dev = workModeDevice();
    const rig = makeRig([dev]);
    rig.states.set(id("control.mode_value"), "1");
    await write(rig, id("control.work_mode"), "3");
    expect(rig.capCommands).toHaveLength(1);
    expect(rig.acks).toEqual([{ id: id("control.work_mode"), val: "3" }]);
  });

  it("confirms the level that went out where the mode's range cut the written one", async () => {
    const dev = workModeDevice();
    const [cap] = dev.capabilities;
    (cap.parameters as { fields: unknown[] }).fields = [
      { fieldName: "workMode", dataType: "ENUM", options: [{ name: "Auto", value: 3 }] },
      { fieldName: "modeValue", dataType: "ENUM", options: [{ name: "Auto", range: { min: 40, max: 80 } }] },
    ];
    const rig = makeRig([dev]);
    rig.states.set(id("control.work_mode"), "3");
    await write(rig, id("control.mode_value"), 100);
    expect(rig.capCommands[0].value).toEqual({ workMode: 3, modeValue: 80 });
    expect(rig.acks).toEqual([{ id: id("control.mode_value"), val: 80 }]);
  });

  it("confirms a level written as text as the number that went out", async () => {
    const dev = workModeDevice();
    const [cap] = dev.capabilities;
    (cap.parameters as { fields: unknown[] }).fields = [
      { fieldName: "workMode", dataType: "ENUM", options: [{ name: "Auto", value: 3 }] },
      { fieldName: "modeValue", dataType: "ENUM", options: [{ name: "Auto", range: { min: 40, max: 80 } }] },
    ];
    const rig = makeRig([dev]);
    rig.objects.set(id("control.mode_value"), { common: { type: "number" } });
    rig.states.set(id("control.work_mode"), "3");
    await write(rig, id("control.mode_value"), "50");
    expect(rig.capCommands[0].value).toEqual({ workMode: 3, modeValue: 50 });
    expect(rig.acks).toEqual([{ id: id("control.mode_value"), val: 50 }]);
  });

  it("does not ack when no mode could be resolved", async () => {
    const dev = workModeDevice();
    const rig = makeRig([dev]);
    await write(rig, id("control.work_mode"), "nonsense");
    expect(rig.capCommands).toEqual([]);
    expect(rig.acks).toEqual([]);
  });
});

/**
 * Gives the heater of `heaterDevice` the range of a device that counts in °F.
 *
 * @param dev the heater
 */
function fahrenheitRange(dev: GoveeDevice): void {
  const params = dev.capabilities.find(c => c.instance === "targetTemperature")?.parameters as {
    fields: Array<{ fieldName: string; range?: { min: number; max: number; precision: number } }>;
  };
  params.fields[0].range = { min: 41, max: 95, precision: 1 };
}

describe("sendTargetTemperatureCommand", () => {
  it("sends a struct with the unit the device's own field declares", async () => {
    const dev = heaterDevice("Celsius");
    const rig = makeRig([dev]);
    expect(await sendTargetTemperatureCommand(rig.adapter, dev, PREFIX, "control.target_temperature", 22)).toEqual({
      ack: 22,
      unit: "°C",
    });
    expect(rig.capCommands[0].value).toEqual({ temperature: 22, unit: "Celsius" });
  });

  it("converts the written value into the unit the device declares, and confirms it in the shown one (GV-11)", async () => {
    const fahrenheit = heaterDevice("Fahrenheit");
    fahrenheit.temperatureUnit = "°C";
    fahrenheitRange(fahrenheit);
    const rig = makeRig([fahrenheit]);
    await write(rig, id("control.target_temperature"), 25);
    expect(rig.capCommands[0].value).toEqual({ temperature: 77, unit: "Fahrenheit" });
    expect(rig.acks).toEqual([{ id: id("control.target_temperature"), val: 25 }]);

    const celsius = heaterDevice("Celsius");
    celsius.temperatureUnit = "°F";
    const other = makeRig([celsius]);
    await write(other, id("control.target_temperature"), 77);
    expect(other.capCommands[0].value).toEqual({ temperature: 25, unit: "Celsius" });
    expect(other.acks).toEqual([{ id: id("control.target_temperature"), val: 77 }]);
  });

  it("refuses the write when the device declares no unit — none is invented, nothing goes out (GV-11)", async () => {
    const dev = heaterDevice();
    const rig = makeRig([dev]);
    expect(await sendTargetTemperatureCommand(rig.adapter, dev, PREFIX, "control.target_temperature", 22)).toBeNull();
    expect(rig.capCommands).toEqual([]);
    expect(rig.warns.join(" ")).toContain("names no unit");
  });

  it("sends in the unit Govee names only beside the value (GV-11)", async () => {
    const dev = heaterDevice();
    fahrenheitRange(dev);
    dev.targetTemperatureUnit = "°F";
    const rig = makeRig([dev]);
    await write(rig, id("control.target_temperature"), 25);
    expect(rig.capCommands[0].value).toEqual({ temperature: 77 });
    expect(rig.acks).toEqual([{ id: id("control.target_temperature"), val: 25 }]);
  });

  it("a wish the adapter itself wrote in the new unit is no command", async () => {
    const dev = heaterDevice("Celsius");
    const rig = makeRig([dev]);
    const state = { val: 72, ack: false, ts: 1, lc: 1, from: `system.adapter.${NS}` } as ioBroker.State;
    await onStateChange(rig.adapter, id("control.target_temperature"), state);
    expect(rig.capCommands).toEqual([]);
    await onStateChange(rig.adapter, id("control.target_temperature"), {
      ...state,
      val: 22,
      from: "system.adapter.admin.0",
    });
    expect(rig.capCommands).toHaveLength(1);
  });

  it("clamps into the range the device declares — and acks the clamped value (N45)", async () => {
    const dev = heaterDevice("Celsius");
    const rig = makeRig([dev]);
    expect(await sendTargetTemperatureCommand(rig.adapter, dev, PREFIX, "control.target_temperature", 99)).toEqual({
      ack: 30,
      unit: "°C",
    });
    expect(rig.capCommands[0].value).toEqual({ temperature: 30, unit: "Celsius" });
  });

  it("reports false for a non-numeric write", async () => {
    const dev = heaterDevice("Celsius");
    const rig = makeRig([dev]);
    expect(
      await sendTargetTemperatureCommand(rig.adapter, dev, PREFIX, "control.target_temperature", "warm"),
    ).toBeNull();
    expect(rig.capCommands).toEqual([]);
  });

  it("acks control.target_temperature through onStateChange only after the send", async () => {
    const dev = heaterDevice("Celsius");
    const rig = makeRig([dev]);
    await write(rig, id("control.target_temperature"), 22);
    expect(rig.capCommands).toHaveLength(1);
    expect(rig.acks).toEqual([{ id: id("control.target_temperature"), val: 22 }]);
  });

  it("confirms in the unit the datapoint carries once the command is out — changed in the app meanwhile (GV-11)", async () => {
    const dev = heaterDevice("Celsius");
    const rig = makeRig([dev]);
    rig.setSendFailure(() => {
      dev.temperatureUnit = "°F";
      return null;
    });
    await write(rig, id("control.target_temperature"), 22);
    expect(rig.capCommands[0].value).toEqual({ temperature: 22, unit: "Celsius" });
    expect(rig.acks).toEqual([{ id: id("control.target_temperature"), val: 71.6 }]);
  });
});

describe("findDeviceForState", () => {
  it("resolves a state path to its owning device via prefix match", () => {
    const rig = makeRig([device]);
    expect(findDeviceForState(rig.adapter, `${PREFIX}.control.power`)).toBe(device);
  });

  it("sends a command to the device that owns the tree when two devices of one SKU end alike (3.0.0)", () => {
    // Until 2.41.0 both shared `devices.h61be_525f` and the first one listed got every command.
    const ids = new DeviceIdRegistry();
    const first = createTestDevice({ sku: "H61BE", deviceId: "AB:CD:EF:12:34:56:52:5F" });
    const second = createTestDevice({ sku: "H61BE", deviceId: "11:22:33:44:55:66:52:5F" });
    const rig = makeRig([first, second]);
    (rig.adapter as { stateManager: unknown }).stateManager = {
      devicePrefix: (d: GoveeDevice) => ids.prefixFor(d.sku, d.deviceId),
    };
    expect(findDeviceForState(rig.adapter, "devices.h61be-525f.control.power")).toBe(first);
    expect(findDeviceForState(rig.adapter, "devices.h61be-112233445566525f.control.power")).toBe(second);
  });

  it("returns undefined for foreign paths and while managers are missing", () => {
    const rig = makeRig([device]);
    expect(findDeviceForState(rig.adapter, "devices.other_9999.control.power")).toBeUndefined();
    (rig.adapter as { deviceManager: unknown }).deviceManager = null;
    expect(findDeviceForState(rig.adapter, `${PREFIX}.control.power`)).toBeUndefined();
  });
});

describe("resolveWrittenValue (number-OR-name dual input, Pattern 45)", () => {
  function withStates(rig: Rig, stateId: string, map: Record<string, string>): void {
    rig.objects.set(stateId, { common: { states: map } });
  }

  function withCommon(rig: Rig, stateId: string, common: Record<string, unknown>): void {
    rig.objects.set(stateId, { common });
  }

  it("passes a numeric write through when the datapoint is a number carrying a stale map", async () => {
    // Upgrade path (issue #47): mode_value WAS a dropdown, Task 2 turns it into
    // a number, and extendObject leaves the old map on the object.
    const rig = makeRig([device]);
    withCommon(rig, id("control.mode_value"), { type: "number", states: { null: "DIY" }, min: 1, max: 4 });
    expect(await resolveWrittenValue(rig.adapter, id("control.mode_value"), 3)).toEqual({ val: 3, ok: true });
  });

  it("still resolves a real dropdown against its map", async () => {
    const rig = makeRig([device]);
    withCommon(rig, id("control.mode_value"), { type: "mixed", states: { 0: "---", 1: "Sleep", 2: "Low" } });
    expect(await resolveWrittenValue(rig.adapter, id("control.mode_value"), "low")).toEqual({ val: "2", ok: true });
  });

  it("Govee's own word reaches the entry the system language labels — scripts written against 3.0.x", async () => {
    // The I18n stub resolves a label to its key: the dropdown shows the translation of Auto/gearMode.
    const rig = makeRig([device]);
    withCommon(rig, id("control.work_mode"), { type: "mixed", states: { 1: "optManual", 3: "optAuto", 9: "optFan" } });
    expect(await resolveWrittenValue(rig.adapter, id("control.work_mode"), "Auto")).toEqual({ val: "3", ok: true });
    expect(await resolveWrittenValue(rig.adapter, id("control.work_mode"), "gearMode")).toEqual({
      val: "1",
      ok: true,
    });
    // A heater labels its gearMode as the heating mode — Govee's word still reaches it.
    withCommon(rig, id("control.work_mode"), { type: "mixed", states: { 1: "optHeat", 3: "optAuto" } });
    expect(await resolveWrittenValue(rig.adapter, id("control.work_mode"), "gearMode")).toEqual({
      val: "1",
      ok: true,
    });
  });

  it("still rejects an unknown value on a real dropdown", async () => {
    const rig = makeRig([device]);
    withCommon(rig, id("control.mode_value"), { type: "mixed", states: { 0: "---", 1: "Sleep" } });
    expect(await resolveWrittenValue(rig.adapter, id("control.mode_value"), "Turbo")).toEqual({
      ok: false,
      reason: "Unknown dropdown value",
    });
  });

  it("resolves numeric, numeric-string and case-insensitive label input to the SAME canonical key", async () => {
    const rig = makeRig([device]);
    withStates(rig, id("scenes.light_scene"), { 0: "---", 1: "Aurora", 2: "Movie" });
    expect(await resolveWrittenValue(rig.adapter, id("scenes.light_scene"), 1)).toEqual({ val: "1", ok: true });
    expect(await resolveWrittenValue(rig.adapter, id("scenes.light_scene"), "2")).toEqual({ val: "2", ok: true });
    expect(await resolveWrittenValue(rig.adapter, id("scenes.light_scene"), "aurora")).toEqual({
      val: "1",
      ok: true,
    });
  });

  it("passes a dropdown's reset sentinels (0/'0'/'') through", async () => {
    const rig = makeRig([device]);
    withStates(rig, id("scenes.light_scene"), { 1: "Aurora" });
    expect(await resolveWrittenValue(rig.adapter, id("scenes.light_scene"), 0)).toEqual({ val: 0, ok: true });
    expect(await resolveWrittenValue(rig.adapter, id("scenes.light_scene"), "")).toEqual({ val: "", ok: true });
  });

  it("passes non-dropdown states through unchanged (no common.states)", async () => {
    const rig = makeRig([device]);
    expect(await resolveWrittenValue(rig.adapter, id("control.brightness"), 50)).toEqual({ val: 50, ok: true });
  });

  it("flags unknown dropdown input as ok=false so the caller can warn and skip", async () => {
    const rig = makeRig([device]);
    withStates(rig, id("scenes.light_scene"), { 0: "---", 1: "Aurora" });
    expect(await resolveWrittenValue(rig.adapter, id("scenes.light_scene"), "Nonexistent")).toEqual({
      ok: false,
      reason: "Unknown dropdown value",
    });
  });
});

describe("onStateChange — early gates", () => {
  it("ignores ack=true echoes (our own writes must not loop back into commands)", async () => {
    const rig = makeRig([device]);
    await onStateChange(rig.adapter, id("control.power"), { val: true, ack: true } as ioBroker.State);
    expect(rig.commands).toHaveLength(0);
  });

  it("ignores writes while the adapter is unloading", async () => {
    const rig = makeRig([device]);
    (rig.adapter as { unloading: boolean }).unloading = true;
    await write(rig, id("control.power"), true);
    expect(rig.commands).toHaveLength(0);
  });

  it("ignores paths outside devices.*/groups.* and unknown devices", async () => {
    const rig = makeRig([device]);
    await write(rig, `${NS}.info.connection`, true);
    await write(rig, `${NS}.devices.unknown_9999.control.power`, true);
    expect(rig.commands).toHaveLength(0);
  });

  it("warns and drops a write with an unknown dropdown value (never sends a garbage command)", async () => {
    const rig = makeRig([device]);
    rig.objects.set(id("scenes.light_scene"), { common: { states: { 0: "---", 1: "Aurora" } } });
    await write(rig, id("scenes.light_scene"), "DoesNotExist");
    expect(rig.warns.some(w => w.includes("Unknown dropdown value"))).toBe(true);
    expect(rig.commands).toHaveLength(0);
  });
});

describe("onStateChange — command dispatch + ack ownership", () => {
  it("sends the command; a LAN light's power is left to its devStatus report, not acked here (GV-13)", async () => {
    const rig = makeRig([device]);
    await write(rig, id("control.power"), true);
    expect(rig.commands).toEqual([{ device: device.deviceId, command: "power", value: true }]);
    expect(rig.acks.filter(a => a.id === id("control.power"))).toEqual([]);
  });

  it("sends the command, then acks with the resolved value where no report confirms it (GV-13)", async () => {
    const cloudOnly = createTestDevice({
      lanIp: undefined,
      lastLanReplyAt: undefined,
      channels: { lan: false, mqtt: false, cloud: true },
    });
    const rig = makeRig([cloudOnly]);
    await write(rig, id("control.power"), true);
    expect(rig.acks).toContainEqual({ id: id("control.power"), val: true });
  });

  it("does NOT ack when the command send throws — a failed command must not look applied", async () => {
    const rig = makeRig([device]);
    rig.setSendFailure(() => new Error("LAN unreachable"));
    await write(rig, id("control.power"), true);
    expect(rig.acks).toHaveLength(0);
    expect(rig.warns.some(w => w.includes("Command failed"))).toBe(true);
  });

  it("does NOT ack a command Govee refused because the device is offline — holding it is the device manager's job, not an ack (2.39.0)", async () => {
    const rig = makeRig([device]);
    rig.setSendFailure(
      () => new CloudControlRejected("Cloud control rejected for H6160/x/powerSwitch: code=400 — Device is offline."),
    );
    await write(rig, id("control.power"), true);
    expect(rig.acks).toHaveLength(0);
    expect(rig.warns.filter(w => w.includes("Command failed"))).toHaveLength(1);
  });

  it("power-off resets ALL mode dropdowns (off device has no active mode)", async () => {
    const rig = makeRig([device]);
    rig.states.set(id("scenes.light_scene"), "2");
    await write(rig, id("control.power"), false);
    expect(rig.acks).toContainEqual({ id: id("scenes.light_scene"), val: "0" });
  });

  it("a dropdown reset to '0' acks WITHOUT sending a command", async () => {
    const rig = makeRig([device]);
    await write(rig, id("scenes.light_scene"), "0");
    expect(rig.commands).toHaveLength(0);
    expect(rig.acks).toContainEqual({ id: id("scenes.light_scene"), val: "0" });
  });

  it("a scene speed that is no number is refused, not confirmed (GV-13)", async () => {
    const own = structuredClone(device);
    const rig = makeRig([own]);
    await write(rig, id("scenes.scene_speed"), "fast");
    expect(own.sceneSpeed).toBeUndefined();
    expect(rig.acks).toHaveLength(0);
    expect(rig.warns).toHaveLength(1);
  });

  it("a scene speed written as text is confirmed as the number that is used", async () => {
    const own = structuredClone(device);
    const rig = makeRig([own]);
    rig.objects.set(id("scenes.scene_speed"), { common: { type: "number" } });
    await write(rig, id("scenes.scene_speed"), "2");
    expect(own.sceneSpeed).toBe(2);
    expect(rig.acks).toEqual([{ id: id("scenes.scene_speed"), val: 2 }]);
  });

  it.each(["false", "0", 0, false])(
    "switching off written as %j ends the shown modes like the switch does",
    async off => {
      const rig = makeRig([device]);
      rig.objects.set(id("control.power"), { common: { type: "boolean" } });
      rig.states.set(id("scenes.light_scene"), "3");
      rig.states.set(id("music.music_mode"), "2");
      await write(rig, id("control.power"), off);
      expect(rig.commands.map(c => c.value)).toEqual([false]);
      expect(rig.acks.map(a => a.id)).toEqual(
        expect.arrayContaining([id("scenes.light_scene"), id("music.music_mode")]),
      );
    },
  );

  it("a switch and a number of a capability go out and are confirmed in the type of their datapoint", async () => {
    const rig = makeRig([device]);
    const cap = (type: string, capType: string, instance: string): unknown => ({
      common: { type },
      native: { capabilityType: `devices.capabilities.${capType}`, capabilityInstance: instance },
    });
    rig.objects.set(id("control.night_light"), cap("boolean", "toggle", "nightlightToggle"));
    rig.objects.set(id("control.humidity"), cap("number", "range", "humidity"));
    await write(rig, id("control.night_light"), "false");
    await write(rig, id("control.humidity"), "50");
    expect(rig.capCommands.map(c => c.value)).toEqual([false, 50]);
    expect(rig.acks.map(a => a.val)).toEqual([false, 50]);
  });

  it("the manual segment mode written as the text 'false' is switched off, not on", async () => {
    const own = structuredClone(device);
    const rig = makeRig([own]);
    rig.objects.set(id("segments.manual_mode"), { common: { type: "boolean" } });
    own.manualSegments = [0, 1];
    await write(rig, id("segments.manual_mode"), "false");
    expect(rig.manualApplied).toEqual([{ mode: false, indices: undefined }]);
  });

  it.each([
    ["boolean", "maybe"],
    ["number", "bright"],
    ["number", true],
  ])("a value a %s datapoint cannot carry (%j) is refused with one warning", async (type, written) => {
    const rig = makeRig([device]);
    rig.objects.set(id("control.power"), { common: { type } });
    await write(rig, id("control.power"), written);
    expect(rig.commands).toEqual([]);
    expect(rig.acks).toEqual([]);
    expect(rig.warns).toHaveLength(1);
  });

  it("sceneSpeed is stored on the device + persisted to cache (applies on next activation, no command)", async () => {
    // Own device instance: the shared `device` fixture must not carry a
    // sceneSpeed into the tests that run after this one.
    const own = createTestDevice();
    const rig = makeRig([own]);
    await write(rig, id("scenes.scene_speed"), 3);
    expect(own.sceneSpeed).toBe(3);
    expect(rig.persisted).toContain(own);
    expect(rig.commands).toHaveLength(0);
    expect(device.sceneSpeed).toBeUndefined();
  });
});

describe("onStateChange — group fan-out", () => {
  it("a group switched off with the text 'false' ends its shown scene too", async () => {
    const group = createTestDevice({
      sku: "BaseGroup",
      deviceId: "1311",
      groupMembers: [{ sku: device.sku, deviceId: device.deviceId }],
    });
    const rig = makeRig([group, device]);
    const at = (suffix: string): string => `${NS}.groups.basegroup_1311.${suffix}`;
    rig.objects.set(at("control.power"), { common: { type: "boolean" } });
    rig.states.set(at("scenes.light_scene"), "3");
    await write(rig, at("control.power"), "false");
    expect(rig.fanOuts).toEqual([{ suffix: "control.power", value: false }]);
    expect(rig.acks.map(a => a.id)).toEqual([at("control.power"), at("scenes.light_scene")]);
  });

  it("routes BaseGroup writes through the fan-out handler and acks the group state", async () => {
    const group = createTestDevice({
      sku: "BaseGroup",
      deviceId: "1311",
      groupMembers: [{ sku: device.sku, deviceId: device.deviceId }],
    });
    const rig = makeRig([group, device]);
    const groupId = `${NS}.groups.basegroup_1311.control.power`;
    await write(rig, groupId, true);
    expect(rig.fanOuts).toEqual([{ suffix: "control.power", value: true }]);
    expect(rig.acks).toContainEqual({ id: groupId, val: true });
    expect(rig.commands).toHaveLength(0); // fan-out owns member dispatch
  });

  it("does NOT ack a group command when the fan-out reached no member (L3/A6)", async () => {
    const group = createTestDevice({
      sku: "BaseGroup",
      deviceId: "1311",
      groupMembers: [{ sku: device.sku, deviceId: device.deviceId }],
    });
    const rig = makeRig([group, device]);
    rig.setFanOutResult(false); // no reachable member / every member send failed
    const groupId = `${NS}.groups.basegroup_1311.control.power`;
    await write(rig, groupId, true);
    expect(rig.fanOuts).toHaveLength(1); // fan-out was attempted
    expect(rig.acks.find(a => a.id === groupId)).toBeUndefined(); // but NOT falsely acked
  });

  it("choosing a scene of a group sets the group's music mode to --- (K17)", async () => {
    const group = createTestDevice({
      sku: "BaseGroup",
      deviceId: "1311",
      groupMembers: [{ sku: device.sku, deviceId: device.deviceId }],
    });
    const rig = makeRig([group, device]);
    const at = (suffix: string): string => `${NS}.groups.basegroup_1311.${suffix}`;
    rig.states.set(at("music.music_mode"), "2");
    rig.objects.set(at("scenes.light_scene"), { common: { type: "string", states: { 0: "---", 1: "Aurora" } } });
    await write(rig, at("scenes.light_scene"), "1");
    expect(rig.acks).toContainEqual({ id: at("music.music_mode"), val: "0" });
  });

  it("a group switched off ends its scene too — the same reset rule as a device (audit DRY-4)", async () => {
    const group = createTestDevice({
      sku: "BaseGroup",
      deviceId: "1311",
      groupMembers: [{ sku: device.sku, deviceId: device.deviceId }],
    });
    const rig = makeRig([group, device]);
    const scene = `${NS}.groups.basegroup_1311.scenes.light_scene`;
    rig.states.set(scene, "2");
    await write(rig, `${NS}.groups.basegroup_1311.control.power`, false);
    expect(rig.acks).toContainEqual({ id: scene, val: "0" });
  });
});

describe("onStateChange — local snapshots", () => {
  it("snapshot_save: trims the name, saves, and clears the text field", async () => {
    const rig = makeRig([device]);
    await write(rig, id("snapshots.snapshot_save"), "  Abend  ");
    expect(rig.snapshotCalls).toEqual(["save:Abend"]);
    expect(rig.acks).toContainEqual({ id: id("snapshots.snapshot_save"), val: "" });
  });

  it("snapshot_local: restores on a real index, plain ack on the '0' reset", async () => {
    const rig = makeRig([device]);
    await write(rig, id("snapshots.snapshot_local"), "2");
    expect(rig.snapshotCalls).toEqual(["restore:2"]);

    rig.snapshotCalls.length = 0;
    await write(rig, id("snapshots.snapshot_local"), "0");
    expect(rig.snapshotCalls).toHaveLength(0);
    expect(rig.acks).toContainEqual({ id: id("snapshots.snapshot_local"), val: "0" });
  });

  it("snapshot_local: a restore the router cannot send is not acked — one 'Command failed' warn", async () => {
    // The restore sat outside the router's try/catch: a rejected replay used to
    // surface as "onStateChange crashed" from main's boundary (F9, 2026-09-14).
    const rig = makeRig([device]);
    rig.setSendFailure(() => new Error("No channel available for H6160"));
    await write(rig, id("snapshots.snapshot_local"), "2");
    expect(rig.acks).toHaveLength(0);
    expect(rig.warns).toHaveLength(1);
    expect(rig.warns[0]).toMatch(/Command failed .*No channel available/);
  });

  it("snapshot_delete: deletes by trimmed name and clears the field", async () => {
    const rig = makeRig([device]);
    await write(rig, id("snapshots.snapshot_delete"), "Abend ");
    expect(rig.snapshotCalls).toEqual(["delete:Abend"]);
    expect(rig.acks).toContainEqual({ id: id("snapshots.snapshot_delete"), val: "" });
  });

  it.each(["snapshot_save", "snapshot_delete"])(
    "%s that failed is not confirmed and keeps the typed name — one 'Command failed' warn (GV-13)",
    async state => {
      const rig = makeRig([device]);
      rig.setSendFailure(() => new Error("snapshot list not written: db down"));
      await write(rig, id(`snapshots.${state}`), "Abend");
      expect(rig.acks).toHaveLength(0);
      expect(rig.warns).toHaveLength(1);
      expect(rig.warns[0]).toMatch(/Command failed .*db down/);
    },
  );
});

describe("onStateChange — per-device cloud refresh", () => {
  it("refreshes scene data and reloads cloud states only when something changed", async () => {
    const changed = makeRig([device], { refreshChanged: true });
    await write(changed, id("snapshots.refresh_cloud"), true);
    expect(changed.refreshCalls).toEqual([device.deviceId]);
    expect(changed.loadCloudStatesCalls).toHaveLength(1);
    // Button always resets so the next click works
    expect(changed.acks).toContainEqual({ id: id("snapshots.refresh_cloud"), val: false });

    const unchanged = makeRig([device], { refreshChanged: false });
    await write(unchanged, id("snapshots.refresh_cloud"), true);
    expect(unchanged.loadCloudStatesCalls).toHaveLength(0);
    expect(unchanged.acks).toContainEqual({ id: id("snapshots.refresh_cloud"), val: false });
  });

  it("a refresh Govee did not answer stays unconfirmed, with one warning (GV-13)", async () => {
    const rig = makeRig([device], { refreshRan: false });
    await write(rig, id("snapshots.refresh_cloud"), true);
    expect(rig.refreshCalls).toEqual([device.deviceId]);
    expect(rig.acks.find(a => a.id === id("snapshots.refresh_cloud"))).toBeUndefined();
    expect(rig.warns).toHaveLength(1);
    expect(rig.warns[0]).toMatch(/Refresh cloud data for .* failed/);
  });
});

describe("onStateChange — manual segments (ack ownership stays in the handler)", () => {
  it("routes manual_mode/manual_list to the handler WITHOUT an outer ack (a parse-reject must not resurrect)", async () => {
    const rig = makeRig([device]);
    await write(rig, id("segments.manual_mode"), true);
    expect(rig.manualApplied.length).toBeGreaterThan(0);
    expect(rig.acks.find(a => a.id === id("segments.manual_mode"))).toBeUndefined();
  });
});

describe("onStateChange — generic capability routing", () => {
  it("routes unmapped states via native.capabilityType/Instance and acks on success", async () => {
    const rig = makeRig([device]);
    rig.objects.set(id("control.oscillation_toggle"), {
      native: { capabilityType: "devices.capabilities.toggle", capabilityInstance: "oscillationToggle" },
    });
    await write(rig, id("control.oscillation_toggle"), true);
    expect(rig.capCommands).toEqual([
      { device: device.deviceId, type: "devices.capabilities.toggle", instance: "oscillationToggle", value: true },
    ]);
    expect(rig.acks).toContainEqual({ id: id("control.oscillation_toggle"), val: true });
  });

  it("silently ignores writable states without command mapping or capability metadata (debug-only)", async () => {
    const rig = makeRig([device]);
    await write(rig, id("control.mystery_state"), 42);
    expect(rig.capCommands).toHaveLength(0);
    expect(rig.warns).toHaveLength(0);
  });

  // Audit 2026-09-12 (F1): without a cloud channel the command router used to
  // return silently, and this path acked the state as if the command had gone
  // out — indistinguishable from success for the user, and no entry in the
  // diagnostics report either. The ack must depend on the send.
  it("does not ack when the capability command could not be sent", async () => {
    const rig = makeRig([device]);
    rig.objects.set(id("control.oscillation_toggle"), {
      native: { capabilityType: "devices.capabilities.toggle", capabilityInstance: "oscillationToggle" },
    });
    rig.setSendFailure(() => new Error("No Cloud connection for Fan (H7102)/oscillationToggle"));
    await write(rig, id("control.oscillation_toggle"), true);
    expect(rig.acks).toEqual([]);
    expect(rig.warns.some(w => w.includes("Command failed"))).toBe(true);
  });
});

describe("handleManualSegmentsChange", () => {
  it("valid list → manual mode ON with parsed indices", async () => {
    const rig = makeRig([device]);
    const dev = createTestDevice({ segmentCount: 15, manualMode: true });
    await handleManualSegmentsChange(rig.adapter, dev, "segments.manual_list", "0-2,5");
    expect(rig.manualApplied).toEqual([{ mode: true, indices: [0, 1, 2, 5] }]);
  });

  it("invalid list → manual mode is DISABLED so the rejected value cannot survive", async () => {
    const rig = makeRig([device]);
    const dev = createTestDevice({ segmentCount: 15, manualMode: true });
    await handleManualSegmentsChange(rig.adapter, dev, "segments.manual_list", "99-1");
    expect(rig.manualApplied).toEqual([{ mode: false, indices: undefined }]);
    expect(rig.warns.some(w => w.includes("manual_list invalid"))).toBe(true);
  });

  it("a strip nothing has measured yet takes a list up to the protocol limit", async () => {
    const rig = makeRig([device]);
    const dev = createTestDevice({ segmentCount: undefined, manualMode: true });
    await handleManualSegmentsChange(rig.adapter, dev, "segments.manual_list", "0-2,5");
    expect(rig.manualApplied).toEqual([{ mode: true, indices: [0, 1, 2, 5] }]);
  });

  it("toggle off → contiguous strip restored", async () => {
    const rig = makeRig([device]);
    const dev = createTestDevice({ segmentCount: 15, manualMode: true, manualSegments: [0, 1] });
    await handleManualSegmentsChange(rig.adapter, dev, "segments.manual_mode", false);
    expect(rig.manualApplied).toEqual([{ mode: false, indices: undefined }]);
  });
});

describe("sendMusicCommand", () => {
  it("mode 0 / unset skips the command entirely", async () => {
    const rig = makeRig([device]);
    await sendMusicCommand(rig.adapter, device, PREFIX, "music.music_mode", 0);
    expect(rig.lanMusic).toHaveLength(0);
    expect(rig.capCommands).toHaveLength(0);
  });

  it("the '---' sentinel (index 0) sends nothing even on a device WITH music modes", async () => {
    // The plain `device` above has no music library, so it would skip for that
    // reason alone — a device with real options is what makes this test bite.
    const lanDev = musicDeviceNamed(STRIP_MODES);
    const rig = makeRig([lanDev]);
    await sendMusicCommand(rig.adapter, lanDev, PREFIX, "music.music_mode", 0);
    expect(rig.lanMusic).toHaveLength(0);
    expect(rig.capCommands).toHaveLength(0);

    // Index 1 on the same device DOES send — proves the guard is the only
    // thing holding the sentinel back.
    await sendMusicCommand(rig.adapter, lanDev, PREFIX, "music.music_mode", 1);
    expect(rig.lanMusic).toHaveLength(1);
  });

  it("LAN: the effect goes out under its own code with the sensitivity, not under the API's number", async () => {
    const lanDev = musicDeviceNamed(STRIP_MODES);
    const rig = makeRig([lanDev]);
    rig.states.set(id("music.music_sensitivity"), 40);
    rig.states.set(id("music.music_auto_color"), true);
    rig.states.set(id("control.color_rgb"), "#ff0000");
    await sendMusicCommand(rig.adapter, lanDev, PREFIX, "music.music_mode", 5); // Separation, API value 5
    expect(rig.lanMusic).toEqual([{ ip: lanDev.lanIp, code: 0x32, sensitivity: 40 }]);
    expect(rig.capCommands).toHaveLength(0);
  });

  it("LAN: with auto colour off the effect takes the light's colour", async () => {
    const lanDev = musicDeviceNamed(STRIP_MODES);
    const rig = makeRig([lanDev]);
    rig.states.set(id("music.music_auto_color"), false);
    rig.states.set(id("control.color_rgb"), "#ff8000");
    await sendMusicCommand(rig.adapter, lanDev, PREFIX, "music.music_mode", 3); // Spectrum
    expect(rig.lanMusic).toEqual([{ ip: lanDev.lanIp, code: 0x04, sensitivity: 100, color: { r: 255, g: 128, b: 0 } }]);
  });

  it("LAN: with auto colour on an effect with a colour field keeps the light's own colours", async () => {
    const lanDev = musicDeviceNamed(STRIP_MODES);
    const rig = makeRig([lanDev]);
    rig.states.set(id("music.music_auto_color"), true);
    rig.states.set(id("control.color_rgb"), "#ff8000");
    await sendMusicCommand(rig.adapter, lanDev, PREFIX, "music.music_mode", 3); // Spectrum
    expect(rig.lanMusic).toEqual([{ ip: lanDev.lanIp, code: 0x04, sensitivity: 100 }]);
  });

  it("LAN: auto colour off for an effect whose frame has no colour field goes over the API", async () => {
    const lanDev = musicDeviceNamed(STRIP_MODES);
    const rig = makeRig([lanDev]);
    rig.states.set(id("music.music_mode"), 8); // Fountain
    rig.states.set(id("control.color_rgb"), "#ff8000");
    expect(await sendMusicCommand(rig.adapter, lanDev, PREFIX, "music.music_auto_color", false)).not.toBeNull();
    expect(rig.lanMusic).toHaveLength(0);
    expect(rig.capCommands.map(c => c.value)).toEqual([{ musicMode: 8, sensitivity: 100, autoColor: 0 }]);
  });

  it("a music mode chosen while a colour is still being sent stays, one chosen before the colour becomes ---", async () => {
    // CI 51336808424: colour and power off went out over LAN, the music mode written 3 ms later waited for the API — and
    // their reset confirmed it as "---".
    for (const [musicAt, expected] of [
      [1003, []],
      [997, [{ id: id("music.music_mode"), val: "0" }]],
    ] as const) {
      const lanDev = { ...musicDevice([3, 5]), lanIp: "192.168.1.50" };
      const rig = makeRig([lanDev]);
      const adapter = rig.adapter as unknown as { getStateAsync: (id: string) => Promise<ioBroker.State | null> };
      adapter.getStateAsync = stateId =>
        Promise.resolve(
          stateId === id("music.music_mode")
            ? { val: "1", ack: false, ts: musicAt, lc: musicAt, from: "system.adapter.admin.0" }
            : null,
        );
      await onStateChange(rig.adapter, id("control.color_rgb"), {
        val: "#123456",
        ack: false,
        ts: 1000,
      } as ioBroker.State);
      expect(rig.commands).toHaveLength(1);
      expect(rig.acks.filter(a => a.id === id("music.music_mode"))).toEqual(expected);
    }
  });

  it("LAN: a model whose catalog entry routes its music there goes over the API", async () => {
    const lanDev = musicDeviceNamed(STRIP_MODES);
    const rig = makeRig([lanDev], {
      catalog: {
        [lanDev.sku]: {
          name: "Strip",
          type: "light",
          status: "seed",
          quirks: { transportOverrides: { music: "cloud" } },
        },
      },
    });
    rig.states.set(id("music.music_auto_color"), true);
    expect(await sendMusicCommand(rig.adapter, lanDev, PREFIX, "music.music_mode", 2)).not.toBeNull();
    expect(rig.lanMusic).toHaveLength(0);
    expect(rig.capCommands.map(c => c.value)).toEqual([{ musicMode: 2, sensitivity: 100, autoColor: 1 }]);
  });

  it("LAN: a light that ignores frames there gets its music over the API", async () => {
    const lanDev = musicDeviceNamed(STRIP_MODES);
    const rig = makeRig([lanDev], {
      catalog: {
        [lanDev.sku]: { name: "Strip", type: "light", status: "seed", quirks: { brokenLanFrames: true } },
      },
    });
    rig.states.set(id("music.music_auto_color"), true);
    expect(await sendMusicCommand(rig.adapter, lanDev, PREFIX, "music.music_mode", 2)).not.toBeNull();
    expect(rig.lanMusic).toHaveLength(0);
    expect(rig.capCommands.map(c => c.value)).toEqual([{ musicMode: 2, sensitivity: 100, autoColor: 1 }]);
  });

  it("LAN light with a mode list no lamp type is known by: over the API", async () => {
    const lanDev = musicDevice([1, 2, 3]);
    const rig = makeRig([lanDev]);
    rig.states.set(id("music.music_auto_color"), true);
    expect(await sendMusicCommand(rig.adapter, lanDev, PREFIX, "music.music_mode", 2)).not.toBeNull();
    expect(rig.lanMusic).toHaveLength(0);
    expect(rig.capCommands.map(c => c.value)).toEqual([{ musicMode: 2, sensitivity: 100, autoColor: 1 }]);
  });

  it("cloud-only device: combines mode + sibling sensitivity/autoColor into ONE STRUCT call", async () => {
    const cloudDev = musicDevice([1, 2, 3, 4, 5, 6], { deviceId: "CC:01", lanIp: undefined });
    const rig = makeRig([cloudDev]);
    rig.states.set(`${NS}.${PREFIX}.music.music_sensitivity`, 60);
    rig.states.set(`${NS}.${PREFIX}.music.music_auto_color`, true);
    // 1-based SKU: dropdown index 5 → options[4].value = 5 (unchanged behaviour).
    await sendMusicCommand(rig.adapter, cloudDev, PREFIX, "music.music_mode", 5);
    expect(rig.capCommands).toHaveLength(1);
    expect(rig.capCommands[0].value).toEqual({ musicMode: 5, sensitivity: 60, autoColor: 1 });
  });

  it("0-based SKU: dropdown index 1 sends device value 0 — the first mode is reachable (A1)", async () => {
    // h612f-class: options start at value 0. Old code keyed the dropdown by the
    // device value, so value 0 collided with the "---" sentinel/skip and the
    // first mode was unreachable. Index-based: index 1 → options[0].value = 0,
    // and the skip is gated on the INDEX (0), not the resolved value.
    const dev = musicDevice([0, 1, 2], { deviceId: "MM:00", lanIp: undefined });
    const rig = makeRig([dev]);
    rig.states.set(`${NS}.${PREFIX}.music.music_sensitivity`, 50);
    rig.states.set(`${NS}.${PREFIX}.music.music_auto_color`, false);
    await sendMusicCommand(rig.adapter, dev, PREFIX, "music.music_mode", 1);
    expect(rig.capCommands).toHaveLength(1);
    expect(rig.capCommands[0].value).toEqual({ musicMode: 0, sensitivity: 50, autoColor: 0 });
  });

  it("0-based SKU: index 3 maps to the last device value 2 (A1 round-trip)", async () => {
    const dev = musicDevice([0, 1, 2], { deviceId: "MM:01", lanIp: undefined });
    const rig = makeRig([dev]);
    rig.states.set(`${NS}.${PREFIX}.music.music_sensitivity`, 70);
    rig.states.set(`${NS}.${PREFIX}.music.music_auto_color`, true);
    await sendMusicCommand(rig.adapter, dev, PREFIX, "music.music_mode", 3);
    expect(rig.capCommands[0].value).toEqual({ musicMode: 2, sensitivity: 70, autoColor: 1 });
  });

  it("index past the option list is ignored (no command)", async () => {
    const dev = musicDevice([0, 1, 2], { deviceId: "MM:02", lanIp: undefined });
    const rig = makeRig([dev]);
    await sendMusicCommand(rig.adapter, dev, PREFIX, "music.music_mode", 9);
    expect(rig.capCommands).toHaveLength(0);
    expect(rig.lanMusic).toHaveLength(0);
  });

  it("LAN: a sensitivity written while a mode runs goes out with that mode and is confirmed", async () => {
    const lanDev = musicDeviceNamed(STRIP_MODES);
    const rig = makeRig([lanDev]);
    rig.states.set(id("music.music_mode"), "2"); // Rhythm
    rig.states.set(id("music.music_auto_color"), true);
    await write(rig, id("music.music_sensitivity"), 80);
    expect(rig.lanMusic).toEqual([{ ip: lanDev.lanIp, code: 0x03, sensitivity: 80 }]);
    expect(rig.acks).toContainEqual({ id: id("music.music_sensitivity"), val: 80 });
    expect(rig.warns).toEqual([]);
  });

  it("does NOT ack a music write while no mode is selected", async () => {
    const rig = makeRig([musicDevice([1, 2, 3])]);
    // music_mode unset → sendMusicCommand bails on the sentinel path. The
    // sentinel ack in the router covers a write TO music_mode itself, not a
    // sensitivity write made while nothing is playing.
    await write(rig, id("music.music_sensitivity"), 80);
    expect(rig.lanMusic).toHaveLength(0);
    expect(rig.capCommands).toEqual([]);
    expect(rig.acks).toEqual([]);
  });
});

describe("onStateChange — music routing branch", () => {
  it("LAN: a sensitivity of 100 is confirmed as the 99 that went out, over the API as written", async () => {
    const lanDev = musicDeviceNamed(STRIP_MODES);
    const cloudDev = musicDeviceNamed(STRIP_MODES, { lanIp: undefined });
    for (const [dev, confirmed] of [
      [lanDev, 99],
      [cloudDev, 100],
    ] as const) {
      const rig = makeRig([dev]);
      rig.states.set(id("music.music_mode"), "2"); // Rhythm
      rig.states.set(id("music.music_auto_color"), true);
      await write(rig, id("music.music_sensitivity"), 100);
      expect(rig.acks).toContainEqual({ id: id("music.music_sensitivity"), val: confirmed });
    }
  });

  it("the light is asked for its status after a music command — later after one over the API, never without a topic", async () => {
    const run = async (extra: Partial<GoveeDevice>, modes = STRIP_MODES): Promise<unknown[]> => {
      const dev = musicDeviceNamed(modes, extra);
      const rig = makeRig([dev]);
      rig.states.set(id("music.music_auto_color"), true);
      await write(rig, id("music.music_mode"), 2);
      expect(rig.lanMusic.length + rig.capCommands.length).toBe(1);
      return rig.asked.map(([, after]) => after);
    };
    expect(await run({ iotTopic: "GD/strip" })).toEqual([undefined]);
    expect(await run({ iotTopic: "GD/strip", lanIp: undefined })).toEqual([5000]);
    expect(await run({})).toEqual([]);
    // no report can name a mode whose code nobody knows, so there is nothing to ask for
    expect(await run({ iotTopic: "GD/strip" }, STRIP_MODES.slice(0, 4))).toEqual([]);
  });

  it("a music frame that could not be sent stays unconfirmed, and the light is asked once over the way it has", async () => {
    for (const [extra, account, lan] of [
      [{ iotTopic: "GD/strip" }, 1, 0],
      [{}, 0, 1],
    ] as const) {
      const rig = makeRig([musicDeviceNamed(STRIP_MODES, extra)]);
      rig.setSendFailure(() => new Error("send ENETUNREACH"));
      await write(rig, id("music.music_mode"), 1);
      expect(rig.acks).toEqual([]);
      expect(rig.warns.join()).toContain("send ENETUNREACH");
      expect(rig.asked).toHaveLength(account);
      expect(rig.askedAfterFailure).toHaveLength(lan);
    }
  });

  it("music_mode write sends the music command, acks, and resets the OTHER mode dropdowns", async () => {
    const rig = makeRig([musicDeviceNamed(STRIP_MODES)]);
    rig.states.set(id("scenes.light_scene"), "2"); // active scene to be reset
    await write(rig, id("music.music_mode"), 1);
    expect(rig.lanMusic).toHaveLength(1); // LAN device → setMusicMode path
    expect(rig.acks).toContainEqual({ id: id("music.music_mode"), val: 1 });
    expect(rig.acks).toContainEqual({ id: id("scenes.light_scene"), val: "0" });
  });

  it("music_mode reset to 0 acks WITHOUT sending a command", async () => {
    const rig = makeRig([device]);
    await write(rig, id("music.music_mode"), 0);
    expect(rig.lanMusic).toHaveLength(0);
    expect(rig.capCommands).toHaveLength(0);
    expect(rig.acks).toContainEqual({ id: id("music.music_mode"), val: 0 });
  });

  it("control.scene reset (0) acks WITHOUT firing a spurious preset-scene command (L4)", async () => {
    const rig = makeRig([device]);
    await write(rig, id("control.scene"), 0);
    expect(rig.commands.find(c => c.command === "scene")).toBeUndefined();
    expect(rig.acks).toContainEqual({ id: id("control.scene"), val: 0 });
  });

  it("control.scene deselect (empty) acks WITHOUT firing a command (L4)", async () => {
    const rig = makeRig([device]);
    await write(rig, id("control.scene"), "");
    expect(rig.commands.find(c => c.command === "scene")).toBeUndefined();
  });

  it("music_sensitivity routes through the shared music command without resetting dropdowns", async () => {
    const cloudDev = musicDevice([1, 2, 3, 4, 5, 6], { deviceId: "CC:02", lanIp: undefined });
    const rig = makeRig([cloudDev]);
    rig.states.set(`${NS}.${PREFIX}.music.music_mode`, 5); // stored index 5 → device value 5
    rig.states.set(id("scenes.light_scene"), "2");
    await write(rig, id("music.music_sensitivity"), 80);
    expect(rig.capCommands).toHaveLength(1);
    expect((rig.capCommands[0].value as { sensitivity: number }).sensitivity).toBe(80);
    // sensitivity is a tweak, not a mode switch — no dropdown reset
    expect(rig.acks.find(a => a.id === id("scenes.light_scene"))).toBeUndefined();
  });
});

describe("onStateChange — manual device sync button (BUG-1)", () => {
  it("syncs devices and resets the button on write true", async () => {
    const rig = makeRig([device]);
    await onStateChange(rig.adapter, `${NS}.info.manualSyncDevices`, { val: true, ack: false } as ioBroker.State);
    expect(rig.syncCalls).toEqual([1]);
    expect(rig.acks).toContainEqual({ id: `${NS}.info.manualSyncDevices`, val: false });
  });

  it("a sync that failed leaves the button unconfirmed (GV-13)", async () => {
    const rig = makeRig([device]);
    vi.mocked(syncDevicesManually).mockImplementation(() => Promise.resolve(false));
    await onStateChange(rig.adapter, `${NS}.info.manualSyncDevices`, { val: true, ack: false } as ioBroker.State);
    expect(rig.acks.filter(a => a.id === `${NS}.info.manualSyncDevices`)).toEqual([]);
  });

  it("ignores an ack'd echo (no sync)", async () => {
    const rig = makeRig([device]);
    await onStateChange(rig.adapter, `${NS}.info.manualSyncDevices`, { val: true, ack: true } as ioBroker.State);
    expect(rig.syncCalls).toEqual([]);
  });
});

describe("onStateChange — the diagnostics button is gone", () => {
  it("a write to the old diag.export id is not routed anywhere", async () => {
    // Removed in 2.31.0: the export runs from the admin card, which hands the
    // file over in the same press. A leftover datapoint on an upgraded install
    // (deleted by `migrateLegacyDiagnostics`, but a script could still write the
    // id) must not resurrect the path — it would build a report nobody receives.
    const rig = makeRig([device]);
    await write(rig, id("diag.export"), true);
    expect(rig.acks.some(a => a.id === id("diag.lastExport"))).toBe(false);
    // Nothing at all happens: no report, and no ack that would make the write
    // look accepted. Re-adding the branch would show up here as a lastExport ack.
    expect(rig.acks).toEqual([]);
  });
});

describe("a mode dropdown sends the value Govee declared, not the text key (audit M16)", () => {
  // issue47-fixtures/list-devices-issue4-H7131-H7121.json — H7131 `nightlightScene`
  // declares integer option values; the dropdown keys them as text ("3").
  const nightlight = {
    type: "devices.capabilities.mode",
    instance: "nightlightScene",
    parameters: {
      dataType: "ENUM",
      options: [
        { name: "Flame", value: 1 },
        { name: "Rainbow", value: 2 },
        { name: "Rhythm", value: 3 },
        { name: "Easy", value: 4 },
        { name: "Sleep", value: 5 },
      ],
    },
  } as GoveeDevice["capabilities"][number];

  it('"3" goes out as 3 and the datapoint keeps its key', async () => {
    const dev = { ...heaterDevice(), capabilities: [nightlight] };
    const rig = makeRig([dev]);
    rig.objects.set(id("control.nightlight_scene"), {
      native: { capabilityType: nightlight.type, capabilityInstance: nightlight.instance },
    });
    await handleGenericCapabilityCommand(
      rig.adapter,
      dev,
      id("control.nightlight_scene"),
      "control.nightlight_scene",
      "3",
    );
    expect(rig.capCommands).toEqual([
      { device: dev.deviceId, type: nightlight.type, instance: "nightlightScene", value: 3 },
    ]);
    expect(rig.acks).toContainEqual({ id: id("control.nightlight_scene"), val: "3" });
  });

  it("a written option label resolves too; an undeclared key passes unchanged", async () => {
    const dev = { ...heaterDevice(), capabilities: [nightlight] };
    const rig = makeRig([dev]);
    rig.objects.set(id("control.nightlight_scene"), {
      native: { capabilityType: nightlight.type, capabilityInstance: nightlight.instance },
    });
    await handleGenericCapabilityCommand(
      rig.adapter,
      dev,
      id("control.nightlight_scene"),
      "control.nightlight_scene",
      "Sleep",
    );
    await handleGenericCapabilityCommand(
      rig.adapter,
      dev,
      id("control.nightlight_scene"),
      "control.nightlight_scene",
      "9",
    );
    expect(rig.capCommands.map(c => c.value)).toEqual([5, "9"]);
  });
});

describe("the datapoint confirms what went out, not what was written (audit N19)", () => {
  it("a colour temperature the LAN clamps is acked with the clamped value (LAN listener down: no devStatus confirms it)", async () => {
    const dev = createTestDevice({ lanIp: "192.168.1.42" });
    const rig = makeRig([dev]);
    (rig.adapter.lanClient as unknown as { isListening: () => boolean }).isListening = () => false;
    await onStateChange(rig.adapter, `govee-smart.0.${PREFIX}.control.color_temperature`, {
      val: 1500,
      ack: false,
    } as ioBroker.State);
    expect(rig.acks).toContainEqual({ id: `govee-smart.0.${PREFIX}.control.color_temperature`, val: 2000 });
  });
});

describe("the heater's auto stop travels in the temperature STRUCT (audit C-O2, N45)", () => {
  // issue47-fixtures/list-devices-issue4-H7131-H7121.json — H7131, fields verbatim.
  function h7131(): GoveeDevice {
    const base = createTestDevice({
      type: "devices.types.heater",
      lanIp: undefined,
      lastLanReplyAt: undefined,
      channels: { lan: false, mqtt: false, cloud: true },
    });
    const cap = {
      type: GOVEE_CAP_TYPE.TEMPERATURE_SETTING,
      instance: "targetTemperature",
      parameters: {
        dataType: "STRUCT",
        fields: [
          {
            fieldName: "autoStop",
            defaultValue: 0,
            dataType: "ENUM",
            options: [
              { name: "Auto Stop", value: 1 },
              { name: "Maintain", value: 0 },
            ],
            required: false,
          },
          { fieldName: "temperature", dataType: "INTEGER", range: { min: 5, max: 30, precision: 1 }, required: true },
          {
            fieldName: "unit",
            defaultValue: "Celsius",
            dataType: "ENUM",
            options: [
              { name: "Celsius", value: "Celsius" },
              { name: "Fahrenheit", value: "Fahrenheit" },
            ],
            required: true,
          },
        ],
      },
    } as GoveeDevice["capabilities"][number];
    return { ...base, capabilities: [cap] };
  }

  it("a temperature write carries the auto stop the dropdown holds", async () => {
    const dev = h7131();
    const rig = makeRig([dev]);
    rig.states.set(id("control.auto_stop"), "1");
    await write(rig, id("control.target_temperature"), 22);
    expect(rig.capCommands[0].value).toEqual({ temperature: 22, unit: "Celsius", autoStop: 1 });
  });

  it("an auto-stop write goes out with the current target temperature and acks its key", async () => {
    const dev = h7131();
    const rig = makeRig([dev]);
    rig.states.set(id("control.target_temperature"), 20);
    await write(rig, id("control.auto_stop"), "0");
    expect(rig.capCommands[0].value).toEqual({ temperature: 20, unit: "Celsius", autoStop: 0 });
    expect(rig.acks).toEqual([{ id: id("control.auto_stop"), val: "0" }]);
  });

  it("an auto-stop write without a known target temperature sends nothing and acks nothing", async () => {
    const dev = h7131();
    const rig = makeRig([dev]);
    await write(rig, id("control.auto_stop"), "1");
    expect(rig.capCommands).toEqual([]);
    expect(rig.acks).toEqual([]);
  });

  it("an undeclared auto-stop key is refused", async () => {
    const dev = h7131();
    const rig = makeRig([dev]);
    rig.states.set(id("control.target_temperature"), 20);
    await write(rig, id("control.auto_stop"), "7");
    expect(rig.capCommands).toEqual([]);
    expect(rig.acks).toEqual([]);
    // Refused with its own reason — not a crash on the missing send result.
    expect(rig.warns.filter(w => w.includes("no auto-stop option"))).toHaveLength(1);
    expect(rig.warns.some(w => w.includes("Command failed"))).toBe(false);
  });

  it("a temperature above the declared range is acked with what went out (N45)", async () => {
    const dev = h7131();
    const rig = makeRig([dev]);
    await write(rig, id("control.target_temperature"), 99);
    expect(rig.capCommands[0].value).toMatchObject({ temperature: 30 });
    expect(rig.acks).toEqual([{ id: id("control.target_temperature"), val: 30 }]);
  });
});

describe("group music end to end — fan-out plus the real music sender (audit M5)", () => {
  // Declared music modes, verbatim: #44 (H6076, 0-based) and #41 (H61E5, 1-based).
  const musicCap = (names: string[], base: number): GoveeDevice["capabilities"][number] => ({
    type: GOVEE_CAP_TYPE.MUSIC_SETTING,
    instance: "musicMode",
    parameters: {
      dataType: "STRUCT",
      fields: [
        { fieldName: "musicMode", dataType: "ENUM", options: names.map((name, i) => ({ name, value: i + base })) },
      ],
    },
  });
  const cloudMember = (deviceId: string, cap: GoveeDevice["capabilities"][number]): GoveeDevice => ({
    ...createTestDevice({ deviceId, lanIp: undefined, channels: { lan: false, mqtt: false, cloud: true } }),
    capabilities: [cap],
  });

  it("each member receives ITS value for the group's mode", async () => {
    const h6076 = cloudMember(
      "AABBCCDDEEFF6076",
      musicCap(
        [
          "Energic",
          "Dynamic",
          "Calm",
          "Bounce",
          "Hopping",
          "Strike",
          "Vibrate",
          "Skittles",
          "Torch",
          "CandyCrush",
          "Fusion",
          "Luminous",
          "Separation",
        ],
        0,
      ),
    );
    const h61e5 = cloudMember(
      "AABBCCDDEEFF61E5",
      musicCap(
        [
          "Energic",
          "Rhythm",
          "Spectrum",
          "Rolling",
          "Separation",
          "Hopping",
          "PianoKeys",
          "Fountain",
          "DayAndNight",
          "Sprouting",
          "Shiny",
        ],
        1,
      ),
    );
    const rig = makeRig([h6076, h61e5]);
    const group = {
      ...createTestDevice({ sku: "BaseGroup", deviceId: "1234567" }),
      groupMembers: [
        { sku: h6076.sku, deviceId: h6076.deviceId },
        { sku: h61e5.sku, deviceId: h61e5.deviceId },
      ],
    };
    const handler = new GroupFanoutHandler({
      log: mockLog,
      namespace: "govee-smart.0",
      getDevices: () => [h6076, h61e5],
      sendCommand: () => Promise.resolve(),
      devicePrefix: d => `devices.${d.deviceId.toLowerCase()}`,
      stateToCommand: suffix => (suffix === "music.music_mode" ? "music" : undefined),
      awaitsReport: () => false,
      getObject: () => Promise.resolve({ common: { states: { 0: "---", 1: "Separation" } } } as never),
      sendMusicCommand: async (device, prefix, suffix, value) =>
        (await sendMusicCommand(rig.adapter, device, prefix, suffix, value)) !== null,
    });
    expect(await handler.fanOut(group, "music.music_mode", "1")).toBe(true);
    expect(rig.capCommands.map(c => [c.device, (c.value as { musicMode: number }).musicMode])).toEqual([
      [h6076.deviceId, 12],
      [h61e5.deviceId, 5],
    ]);
  });
});

describe("a failed command says in words what went wrong (issue #51)", () => {
  const dns = (): Error =>
    Object.assign(new Error("getaddrinfo EAI_AGAIN openapi.api.govee.com"), {
      code: "EAI_AGAIN",
      hostname: "openapi.api.govee.com",
    });
  const READABLE = "openapi.api.govee.com could not be resolved — DNS problem on this host?";

  it("a plain command", async () => {
    const rig = makeRig([device]);
    rig.setSendFailure(dns);
    await write(rig, id("control.power"), true);
    expect(rig.warns).toEqual([expect.stringContaining(READABLE)]);
  });

  it("a capability command", async () => {
    const rig = makeRig([device]);
    rig.objects.set(id("control.oscillation_toggle"), {
      native: { capabilityType: "devices.capabilities.toggle", capabilityInstance: "oscillationToggle" },
    });
    rig.setSendFailure(dns);
    await write(rig, id("control.oscillation_toggle"), true);
    expect(rig.warns).toEqual([expect.stringContaining(READABLE)]);
  });

  it("a local snapshot restore", async () => {
    const rig = makeRig([device]);
    rig.setSendFailure(dns);
    await write(rig, id("snapshots.snapshot_local"), "2");
    expect(rig.warns).toEqual([expect.stringContaining(READABLE)]);
  });
});

describe("a setting of the laser and aurora projector (issue #91)", () => {
  const MODES = ["scenes.light_scene", "scenes.diy_scene", "snapshots.snapshot_cloud", "music.music_mode"];

  it("goes out as its own command, waits for the report and ends the running scene (GV-13, K17)", async () => {
    const rig = makeRig([device]);
    (rig.adapter.deviceManager as unknown as { transportUsed: () => string }).transportUsed = () => "broker";
    MODES.forEach(mode => rig.states.set(id(mode), "3"));
    await write(rig, id("laser.power"), true);
    expect(rig.commands.map(c => [c.command, c.value])).toEqual([["projector:laser.power", true]]);
    expect(rig.acks.map(a => a.id).sort()).toEqual(MODES.map(id).sort());
    expect(rig.acks.every(a => a.val === "0")).toBe(true);
  });

  it("a choice is taken by its label too, and a refused value leaves the scene alone", async () => {
    const rig = makeRig([device]);
    rig.objects.set(id("aurora.color_change"), { common: { type: "string", states: { 1: "Fade", 2: "Breathe" } } });
    await write(rig, id("aurora.color_change"), "Breathe");
    expect(rig.commands.map(c => [c.command, c.value])).toEqual([["projector:aurora.color_change", "2"]]);
    rig.acks.length = 0;
    rig.states.set(id("scenes.light_scene"), "3");
    rig.setSendFailure(() => new Error("laser.brightness does not take 0"));
    await write(rig, id("laser.brightness"), 0);
    expect(rig.acks).toEqual([]);
    expect(rig.warns).toEqual([expect.stringContaining("laser.brightness does not take 0")]);
  });
});

describe("the effect datapoints of a light", () => {
  const MODES = ["scenes.light_scene", "scenes.diy_scene", "snapshots.snapshot_cloud", "music.music_mode"];
  const catalog: Record<string, DeviceEntry> = {
    [device.sku]: { ...(devicesFile.devices.H612F as unknown as DeviceEntry) },
  };

  it("a chosen effect is confirmed by the clean send and ends every other mode (GV-13, K17)", async () => {
    const rig = makeRig([device], { catalog });
    MODES.forEach(mode => rig.states.set(id(mode), "3"));
    await write(rig, id("effects.effect"), "1");
    expect(rig.commands.map(c => c.command)).toEqual(["effect"]);
    expect(rig.acks[0]).toEqual({ id: id("effects.effect"), val: "1" });
    expect(
      rig.acks
        .slice(1)
        .map(a => a.id)
        .sort(),
    ).toEqual(MODES.map(id).sort());
  });

  it("a new speed and the --- entry end no other mode", async () => {
    const rig = makeRig([device], { catalog });
    MODES.forEach(mode => rig.states.set(id(mode), "3"));
    await write(rig, id("effects.effect_speed"), 20);
    await write(rig, id("effects.effect"), "0");
    expect(rig.commands).toEqual([]);
    expect(rig.acks).toEqual([
      { id: id("effects.effect_speed"), val: 20 },
      { id: id("effects.effect"), val: "0" },
    ]);
  });

  it("what cannot be read or sent stays unconfirmed, says why and leaves the running scene", async () => {
    const rig = makeRig([device], { catalog });
    rig.states.set(id("scenes.light_scene"), "3");
    await write(rig, id("effects.command"), "Sunset");
    rig.setSendFailure(() => new Error("neither is there"));
    await write(rig, id("effects.effect"), "1");
    expect(rig.acks).toEqual([]);
    expect(rig.warns).toEqual([
      expect.stringContaining('"Sunset" is no effect of this light'),
      expect.stringContaining("neither is there"),
    ]);
  });
});

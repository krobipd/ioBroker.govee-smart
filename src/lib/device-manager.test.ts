import { vi } from "vitest";

vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: vi.fn((key: string) => ({ en: key })),
    translate: vi.fn((key: string) => key),
  },
}));

import { DeviceManager } from "./device-manager";
import {
  isDevicePushFresh,
  isLanDriven,
  parseMqttSegmentData,
  plausibleSegmentCount,
  readDevicePushAt,
  readReportedReachability,
  resolveDeviceReachability,
  resolveSegmentCount as resolveSegmentCountRaw,
} from "./device-manager/lookups";
import {
  CLOUD_APPLIANCE_DAILY_LIMIT,
  CLOUD_LIMITS,
  CLOUD_ONLINE_EVIDENCE_TTL_MS,
  STATUS_REQUEST_INTERVAL_MS,
  CLOUD_REACHABILITY_REFRESH_MS,
  LAN_CAPABLE_MEMORY_MS,
  LAN_STATUS_REFRESH_MS,
} from "./timing-constants";
import { buildCapabilitiesFromAppEntry } from "./device-manager/mapping";
import type { AppDeviceEntry } from "./govee-api-client";
import { HttpError } from "./http-client";
import { goveeDeviceToCached } from "./device-manager/cache";
import { applianceBudget, limiterDeviceKey, RateLimiter } from "./rate-limiter";
import { DeviceRegistry } from "./device-registry";
import { CommandRouter } from "./command-router";
import { mockLog, mockTimers } from "../../test/test-helpers";
import type {
  CloudDevice,
  CloudCapability,
  CloudStateCapability,
  DeviceState,
  GoveeDevice,
  LanDevice,
  MqttStatusUpdate,
} from "./types";
import type { MqttSegmentData } from "./device-manager/lookups";
import { DeviceIdRegistry } from "./device-id";
import { ExcludedDevices } from "./excluded-devices";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** A catalog with no entries — tests that don't care about quirks. */
const emptyRegistry = (): DeviceRegistry => new DeviceRegistry({ data: { devices: {} } });
/** The catalog the constructed modules read — reassigned per suite where quirks matter. */
let registry: DeviceRegistry = emptyRegistry();
/**
 * resolveSegmentCount against the suite's current catalog.
 *
 * @param device Device whose segment count is resolved
 */
const resolveSegmentCount = (device: GoveeDevice): number => resolveSegmentCountRaw(device, registry);

/**
 * Quirk-dependent tests (e.g. the diagnostics body for H6141) need the
 * seed-status entries to be active. Real-world default has them off.
 * beforeEach so other test files cannot leak a reset between cases.
 *
 * createTestDevice / lightCapabilities stay local on purpose: this suite pins
 * the colon-less device id + the map key `H6160_aabbccddeeff0011` in dozens of
 * places, and its capability fixtures carry no segment ranges (the segment
 * tests set the count explicitly).
 */
const QUIRK_TEST_REGISTRY = {
  devices: {
    H6141: { name: "LED Strip", type: "light", status: "seed", quirks: { brokenPlatformApi: true } },
    // A seed WITHOUT quirks — the shape of the 486 models imported from homebridge-govee in 2.33.0.
    H6001: { name: "Smart Light", type: "light", status: "seed" },
    H5179: { name: "Thermometer", type: "sensor", status: "verified" },
    H7127: { name: "Air Purifier", type: "air_purifier", status: "reported" },
    H61BE: { name: "LED Strip", type: "light", status: "verified" },
    H6056: { name: "LED Strip", type: "light", status: "verified" },
    H70D1: { name: "LED Strip", type: "light", status: "verified" },
    // H9999 is a SYNTHETIC test SKU (not in devices.json) — only exercises the segmentCount quirk.
    H9999: { name: "Segment Quirk Strip", type: "light", status: "verified", quirks: { segmentCount: 5 } },
    // Synthetic too: a quirk past the bitmask (57+) that resolveSegmentCount ignores.
    H9998: { name: "Implausible Quirk Strip", type: "light", status: "verified", quirks: { segmentCount: 80 } },
    H9997: {
      name: "One-surface Lamp",
      type: "light",
      status: "verified",
      quirks: { ignoredCloudCapabilities: ["segmentedColorRgb"] },
    },
  },
};

/** The catalogue names the H7127's push decoder (GV-01: the model is adapted through the catalogue). */
const pushRegistry = (): DeviceRegistry =>
  new DeviceRegistry({
    data: {
      devices: {
        H7127: {
          name: "Air Purifier",
          type: "air_purifier",
          status: "reported",
          quirks: { pushDecoder: "h7127-purifier" },
        },
      },
    },
  });

function lightCapabilities(): CloudCapability[] {
  return [
    { type: "devices.capabilities.on_off", instance: "powerSwitch", parameters: { dataType: "ENUM" } },
    {
      type: "devices.capabilities.range",
      instance: "brightness",
      parameters: { dataType: "INTEGER", range: { min: 0, max: 100, precision: 1 } },
    },
    { type: "devices.capabilities.color_setting", instance: "colorRgb", parameters: { dataType: "INTEGER" } },
    {
      type: "devices.capabilities.color_setting",
      instance: "colorTemperatureK",
      parameters: { dataType: "INTEGER", range: { min: 2000, max: 9000, precision: 1 } },
    },
    { type: "devices.capabilities.dynamic_scene", instance: "lightScene", parameters: { dataType: "STRUCT" } },
    { type: "devices.capabilities.dynamic_scene", instance: "snapshot", parameters: { dataType: "STRUCT" } },
    { type: "devices.capabilities.dynamic_scene", instance: "diyScene", parameters: { dataType: "STRUCT" } },
    {
      type: "devices.capabilities.segment_color_setting",
      instance: "segmentedColorRgb",
      parameters: { dataType: "STRUCT" },
    },
    {
      type: "devices.capabilities.segment_color_setting",
      instance: "segmentedBrightness",
      parameters: { dataType: "STRUCT" },
    },
  ];
}

function createTestDevice(overrides: Partial<GoveeDevice> = {}): GoveeDevice {
  return {
    sku: "H6160",
    deviceId: "AABBCCDDEEFF0011",
    name: "Test Light",
    type: "devices.types.light",
    lanIp: "192.168.1.100",
    capabilities: lightCapabilities(),
    scenes: [
      { name: "Sunset", value: { id: 1, paramId: "abc" } },
      { name: "Rainbow", value: { id: 2, paramId: "def" } },
    ],
    diyScenes: [{ name: "MyDIY", value: { id: 100, paramId: "xyz" } }],
    snapshots: [
      { name: "Snap1", value: 3782580 },
      { name: "Snap2", value: 3782581 },
    ],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    segmentCount: 15,
    state: { online: true },
    channels: { lan: true, mqtt: true, cloud: true },
    ...overrides,
  };
}

interface CallRecord {
  method: string;
  args: unknown[];
}

function createCallTracker(): { calls: CallRecord[]; track: (method: string) => (...args: unknown[]) => unknown } {
  const calls: CallRecord[] = [];
  return {
    calls,
    track:
      (method: string) =>
      (...args: unknown[]) => {
        calls.push({ method, args });
        return true;
      },
  };
}

/**
 * A 20-byte status frame `aa <fn> 00…` with a valid checksum.
 *
 * @param fn Function byte (0x05 opens a full status report, 0x11/0x41 follow the A5 run)
 */
function buildStatusFrame(fn: number): string {
  const bytes = new Uint8Array(20);
  bytes[0] = 0xaa;
  bytes[1] = fn;
  let xor = 0;
  for (let i = 0; i < 19; i++) {
    xor ^= bytes[i];
  }
  bytes[19] = xor;
  return Buffer.from(bytes).toString("base64");
}

/**
 * The shape of a FULL status report as every recorded push has it: an `aa 05`
 * frame, the A5 run, an `aa 11` frame. Only such a push may lower a count.
 *
 * @param a5 The A5 packets
 */
function inStatusReport(a5: string[]): string[] {
  return [buildStatusFrame(0x05), ...a5, buildStatusFrame(0x11)];
}

/**
 * Build a 20-byte AA A5 packet with 4 segment slots
 *
 * @param packetNum Packet sequence number written to byte 2
 * @param slots Up to four [brightness, r, g, b] segment slots
 */
function buildAaA5Packet(packetNum: number, slots: Array<[number, number, number, number]>): string {
  const bytes = new Uint8Array(20);
  bytes[0] = 0xaa;
  bytes[1] = 0xa5;
  bytes[2] = packetNum;
  for (let i = 0; i < slots.length && i < 4; i++) {
    bytes[3 + i * 4] = slots[i][0]; // brightness
    bytes[4 + i * 4] = slots[i][1]; // r
    bytes[5 + i * 4] = slots[i][2]; // g
    bytes[6 + i * 4] = slots[i][3]; // b
  }
  // XOR checksum
  let xor = 0;
  for (let i = 0; i < 19; i++) {
    xor ^= bytes[i];
  }
  bytes[19] = xor;
  return Buffer.from(bytes).toString("base64");
}

describe("DeviceManager", () => {
  beforeEach(() => {
    registry = new DeviceRegistry({ data: QUIRK_TEST_REGISTRY as never });
  });
  afterEach(() => {
    registry = emptyRegistry();
  });

  let dm: DeviceManager;

  beforeEach(() => {
    dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
  });

  describe("handleLanDiscovery", () => {
    it("an address that answers for another light is taken from the one that had it (homebridge-govee #1377)", () => {
      dm.handleLanDiscovery({ ip: "192.168.1.70", device: "AABBCCDDEEFF0070", sku: "H6160" });
      dm.handleLanDiscovery({ ip: "192.168.1.70", device: "AABBCCDDEEFF0071", sku: "H61BE" });
      const [moved, owner] = dm.getDevices();
      expect([moved.lanIp, owner.lanIp]).toEqual([undefined, "192.168.1.70"]);
      expect(dm.deviceByLanIp("192.168.1.70")?.sku, "its status goes to the light that sent it").toBe("H61BE");
      dm.handleLanDiscovery({ ip: "192.168.1.71", device: "AABBCCDDEEFF0070", sku: "H6160" });
      expect(dm.getDevices().map(d => d.lanIp)).toEqual(["192.168.1.71", "192.168.1.70"]);
    });

    it("should add a new LAN-only device", () => {
      const lanDevice: LanDevice = {
        ip: "192.168.1.100",
        device: "AA:BB:CC:DD:EE:FF:00:11",
        sku: "H6160",
      };

      dm.handleLanDiscovery(lanDevice);
      const devices = dm.getDevices();
      expect(devices).toHaveLength(1);
      expect(devices[0].sku).toBe("H6160");
      expect(devices[0].name).toBe("H6160_0011");
      expect(devices[0].lanIp).toBe("192.168.1.100");
      expect(devices[0].channels.lan).toBe(true);
    });

    it("should create unique names for devices with same SKU", () => {
      const lanDevice1: LanDevice = {
        ip: "192.168.1.100",
        device: "AA:BB:CC:DD:EE:FF:00:11",
        sku: "H61BE",
      };
      const lanDevice2: LanDevice = {
        ip: "192.168.1.101",
        device: "11:22:33:44:55:66:77:88",
        sku: "H61BE",
      };

      dm.handleLanDiscovery(lanDevice1);
      dm.handleLanDiscovery(lanDevice2);

      const devices = dm.getDevices();
      expect(devices).toHaveLength(2);
      expect(devices[0].name).not.toBe(devices[1].name);
      expect(devices[0].name).toBe("H61BE_0011");
      expect(devices[1].name).toBe("H61BE_7788");
    });

    it("should update LAN IP for existing device", () => {
      // Pre-populate from "cloud"
      const lanDevice1: LanDevice = {
        ip: "192.168.1.100",
        device: "AABBCCDDEEFF0011",
        sku: "H6160",
      };

      dm.handleLanDiscovery(lanDevice1);
      expect(dm.getDevices()[0].lanIp).toBe("192.168.1.100");

      // Same device, new IP
      const lanDevice2: LanDevice = { ...lanDevice1, ip: "192.168.1.200" };
      dm.handleLanDiscovery(lanDevice2);

      const devices = dm.getDevices();
      expect(devices).toHaveLength(1);
      expect(devices[0].lanIp).toBe("192.168.1.200");
    });

    it("should flip cache-loaded matched device from offline to online + emit onDeviceUpdate", () => {
      // Simulate a device pre-loaded from cache via SkuCache. loadFromCache
      // always sets state.online=false (sku-cache.ts does not persist the
      // runtime online flag), so the matched-branch of handleLanDiscovery
      // is the only place that can flip it to true on next discovery.
      const mockCache = {
        loadAll: () =>
          [
            {
              sku: "H6160",
              deviceId: "AABBCCDDEEFF0011",
              name: "cached H6160",
              type: "devices.types.light",
              capabilities: [],
              scenes: [],
              diyScenes: [],
              snapshots: [],
              sceneLibrary: [],
              musicLibrary: [],
              diyLibrary: [],
              skuFeatures: null,
              lastSeenOnNetwork: 0,
            },
          ] as never,
        save: () => {},
        pruneStale: () => 0,
        clear: () => {},
      };
      dm.setSkuCache(mockCache as never);
      dm.loadFromCache();
      expect(dm.getDevices()[0].state.online).toBe(false);

      let updateCount = 0;
      let lastUpdate: Partial<DeviceState> | null = null;
      dm.setCallbacks({
        onUpdate: (_dev, state) => {
          updateCount++;
          lastUpdate = state;
        },
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });

      // First Discovery — must flip online to true and emit one update
      dm.handleLanDiscovery({ ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H6160" });
      expect(dm.getDevices()[0].state.online).toBe(true);
      expect(updateCount).toBe(1);
      expect(lastUpdate).toEqual({ online: true });

      // Second Discovery — must NOT emit again (idempotent)
      dm.handleLanDiscovery({ ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H6160" });
      expect(updateCount).toBe(1);
    });

    it("should fire onLanDeviceReady when cloud-known device gets LAN IP for the first time", () => {
      (dm as any).mergeCloudDevices([
        {
          sku: "H607C",
          device: "AA:BB:CC:DD:EE:FF:00:22",
          deviceName: "Floor Lamp 2",
          type: "devices.types.light",
          capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch", parameters: {} }],
        },
      ]);
      const device = dm.getDevices().find(d => d.sku === "H607C");
      expect(device).toBeDefined();
      expect(device!.lanIp).toBeUndefined();

      let lanReadyCount = 0;
      dm.setCallbacks({
        onUpdate: () => {},
        onLanDeviceReady: () => {
          lanReadyCount++;
        },
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });

      dm.handleLanDiscovery({ ip: "192.168.1.50", device: "AABBCCDDEEFF0022", sku: "H607C" });
      expect(lanReadyCount).toBe(1);
      expect(device!.lanIp).toBe("192.168.1.50");

      dm.handleLanDiscovery({ ip: "192.168.1.50", device: "AABBCCDDEEFF0022", sku: "H607C" });
      expect(lanReadyCount).toBe(1);
    });

    it("a device renamed in the Govee app counts as a change of the list — its tree gets the new name", () => {
      // fleet suite D22: after a restart the cache builds the tree with the old name; only a changed list rebuilds it
      const entry = (deviceName: string): Record<string, unknown> => ({
        sku: "H607C",
        device: "AA:BB:CC:DD:EE:FF:00:22",
        deviceName,
        type: "devices.types.light",
        capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch", parameters: {} }],
      });
      expect((dm as any).mergeCloudDevices([entry("Floor Lamp 2")])).toBe(true);
      expect((dm as any).mergeCloudDevices([entry("Floor Lamp 2")])).toBe(false);
      expect((dm as any).mergeCloudDevices([entry("Reading Lamp")])).toBe(true);
      expect(dm.getDevices().find(d => d.sku === "H607C")!.name).toBe("Reading Lamp");
    });

    it("a device type the cloud changes counts as a change of the list and is taken over; a missing type keeps the old", () => {
      const entry = (type: string | undefined): Record<string, unknown> => ({
        sku: "H607C",
        device: "AA:BB:CC:DD:EE:FF:00:22",
        deviceName: "Floor Lamp 2",
        type,
        capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch", parameters: {} }],
      });
      expect((dm as any).mergeCloudDevices([entry("devices.types.light")])).toBe(true);
      expect((dm as any).mergeCloudDevices([entry("devices.types.socket")])).toBe(true);
      expect(dm.getDevices().find(d => d.sku === "H607C")!.type).toBe("devices.types.socket");
      expect((dm as any).mergeCloudDevices([entry(undefined)])).toBe(false);
      expect(dm.getDevices().find(d => d.sku === "H607C")!.type).toBe("devices.types.socket");
    });
  });

  describe("handleMqttStatus", () => {
    it("should update device state from MQTT", () => {
      const lanDevice: LanDevice = {
        ip: "192.168.1.100",
        device: "AABBCCDDEEFF0011",
        sku: "H6160",
      };
      dm.handleLanDiscovery(lanDevice);

      let updatedState: Partial<DeviceState> | null = null;
      dm.setCallbacks({
        onUpdate: (_dev, state) => {
          updatedState = state;
        },
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });

      const update: MqttStatusUpdate = {
        sku: "H6160",
        device: "AABBCCDDEEFF0011",
        state: {
          onOff: 1,
          brightness: 75,
          color: { r: 255, g: 128, b: 0 },
          colorTemInKelvin: 0,
        },
      };

      dm.handleMqttStatus(update);
      expect(updatedState).not.toBeNull();
      expect(updatedState!.power).toBe(true);
      expect(updatedState!.brightness).toBe(75);
      expect(updatedState!.colorRgb).toBe("#ff8000");
    });

    it("should ignore unknown devices", () => {
      let updateCalled = false;
      dm.setCallbacks({
        onUpdate: () => {
          updateCalled = true;
        },
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });

      dm.handleMqttStatus({
        sku: "UNKNOWN",
        device: "0000000000000000",
        state: { onOff: 1 },
      });

      expect(updateCalled).toBe(false);
    });
  });

  describe("LAN lookup and status requests", () => {
    const discover = (): boolean =>
      dm.handleLanDiscovery({ ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H6160" });

    it("finds the device by its LAN address — and nothing for another address", () => {
      discover();
      expect(dm.deviceByLanIp("192.168.1.100")?.sku).toBe("H6160");
      expect(dm.deviceByLanIp("192.168.1.101")).toBeUndefined();
    });

    it("without the account broker every scan reply asks", () => {
      discover();
      expect(dm.claimLanStatusRequest("192.168.1.100", false, 1_000_000)).toBe(true);
      expect(dm.claimLanStatusRequest("192.168.1.100", false, 1_000_001)).toBe(true);
    });

    it("with the broker a light is asked once per refresh window, and the request is stamped", () => {
      discover();
      const t0 = 1_000_000;
      expect(dm.claimLanStatusRequest("192.168.1.100", true, t0)).toBe(true);
      expect(dm.deviceByLanIp("192.168.1.100")?.lastLanStatusAskedAt).toBe(t0);
      expect(dm.claimLanStatusRequest("192.168.1.100", true, t0 + LAN_STATUS_REFRESH_MS - 1)).toBe(false);
      expect(dm.claimLanStatusRequest("192.168.1.100", true, t0 + LAN_STATUS_REFRESH_MS)).toBe(true);
    });

    it("a fresh devStatus answer counts as a read — no request until it ages", () => {
      discover();
      const light = dm.deviceByLanIp("192.168.1.100")!;
      light.lastLanStatusAt = 5_000_000;
      expect(dm.claimLanStatusRequest("192.168.1.100", true, 5_000_000 + 10)).toBe(false);
    });
  });

  describe("handleLanStatus", () => {
    it("should update device by IP", () => {
      const lanDevice: LanDevice = {
        ip: "192.168.1.100",
        device: "AABBCCDDEEFF0011",
        sku: "H6160",
      };
      dm.handleLanDiscovery(lanDevice);

      let updatedState: Partial<DeviceState> | null = null;
      dm.setCallbacks({
        onUpdate: (_dev, state) => {
          updatedState = state;
        },
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });

      dm.handleLanStatus("192.168.1.100", {
        onOff: 0,
        brightness: 50,
        color: { r: 0, g: 255, b: 0 },
        colorTemInKelvin: 0,
      });

      expect(updatedState).not.toBeNull();
      expect(updatedState!.power).toBe(false);
      expect(updatedState!.brightness).toBe(50);
      expect(updatedState!.colorRgb).toBe("#00ff00");
      // RGB mode: the colour temperature has no value (GV-32)
      expect(updatedState!.colorTemperature).toBeNull();

      // colour-temperature mode: Govee's colour is a placeholder, not the light's colour
      dm.handleLanStatus("192.168.1.100", {
        onOff: 1,
        brightness: 50,
        color: { r: 0, g: 0, b: 0 },
        colorTemInKelvin: 4000,
      });
      expect(updatedState!.colorTemperature).toBe(4000);
      expect(updatedState!.colorRgb).toBeNull();
    });

    it("a report writes only what it carries — a missing field keeps the datapoint (GV-13, GV-32)", () => {
      const updates: Array<{ state: Partial<DeviceState>; powerFlipped: boolean }> = [];
      dm.setCallbacks({
        onUpdate: (_dev, state, ctx) => {
          updates.push({ state, powerFlipped: ctx?.powerFlipped === true });
        },
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });
      dm.handleLanDiscovery({ ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H6160" });
      const none = { onOff: null, brightness: null, color: null, colorTemInKelvin: null };
      const color = { r: 0, g: 255, b: 0 };
      dm.handleLanStatus("192.168.1.100", { onOff: 1, brightness: 50, color, colorTemInKelvin: 0 });
      updates.length = 0;

      dm.handleLanStatus("192.168.1.100", { ...none, brightness: 70 });
      // The colour mode needs both fields — one alone decides nothing.
      dm.handleLanStatus("192.168.1.100", { ...none, onOff: 1, color });
      dm.handleLanStatus("192.168.1.100", { ...none, onOff: 0, colorTemInKelvin: 4000 });
      expect(updates).toEqual([
        { state: { brightness: 70 }, powerFlipped: false },
        { state: { power: true }, powerFlipped: false },
        { state: { power: false }, powerFlipped: true },
      ]);
    });

    it("should ignore unknown IP addresses", () => {
      let updateCalled = false;
      dm.setCallbacks({
        onUpdate: () => {
          updateCalled = true;
        },
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });

      dm.handleLanStatus("10.0.0.1", {
        onOff: 1,
        brightness: 50,
        color: { r: 255, g: 255, b: 255 },
        colorTemInKelvin: 4000,
      });

      expect(updateCalled).toBe(false);
    });
  });

  describe("sendCommand — channel routing", () => {
    it("should route to LAN when LAN is available", async () => {
      const tracker = createCallTracker();
      const mockLan = {
        setPower: tracker.track("setPower"),
        setBrightness: tracker.track("setBrightness"),
        setColor: tracker.track("setColor"),
        setColorTemperature: tracker.track("setColorTemperature"),
        requestStatus: tracker.track("requestStatus"),
      };
      dm.setLanClient(mockLan as any);

      const device = createTestDevice();
      // Inject device into internal map
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);

      await dm.sendCommand(device, "power", true);
      // The command, then ONE read-back of the light (audit B5 — the test
      // timers fire at once, the adapter asks LAN_STATUS_AFTER_COMMAND_MS later).
      expect(tracker.calls).toHaveLength(2);
      expect(tracker.calls[0].method).toBe("setPower");
      expect(tracker.calls[0].args).toEqual(["192.168.1.100", true]);
      expect(tracker.calls[1]).toEqual({ method: "requestStatus", args: ["192.168.1.100"] });
    });

    it("should route brightness to LAN", async () => {
      const tracker = createCallTracker();
      const mockLan = {
        setPower: tracker.track("setPower"),
        setBrightness: tracker.track("setBrightness"),
        setColor: tracker.track("setColor"),
        setColorTemperature: tracker.track("setColorTemperature"),
        requestStatus: (): void => undefined,
      };
      dm.setLanClient(mockLan as any);

      const device = createTestDevice();
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);

      await dm.sendCommand(device, "brightness", 75);
      expect(tracker.calls[0].method).toBe("setBrightness");
      expect(tracker.calls[0].args).toEqual(["192.168.1.100", 75]);
    });

    it("should route colorRgb to LAN with parsed RGB values", async () => {
      const tracker = createCallTracker();
      const mockLan = {
        setPower: tracker.track("setPower"),
        setBrightness: tracker.track("setBrightness"),
        setColor: tracker.track("setColor"),
        setColorTemperature: tracker.track("setColorTemperature"),
        requestStatus: (): void => undefined,
      };
      dm.setLanClient(mockLan as any);

      const device = createTestDevice();
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);

      await dm.sendCommand(device, "colorRgb", "#ff8000");
      expect(tracker.calls[0].method).toBe("setColor");
      expect(tracker.calls[0].args).toEqual(["192.168.1.100", 255, 128, 0]);
    });

    it("should fall back to Cloud when LAN is not available", async () => {
      const tracker = createCallTracker();
      const mockCloud = {
        controlDevice: (...args: unknown[]) => {
          tracker.calls.push({ method: "controlDevice", args });
          return Promise.resolve();
        },
      };
      dm.setCloudClient(mockCloud as any);

      const device = createTestDevice({
        lanIp: undefined,
        channels: { lan: false, mqtt: false, cloud: true },
      });
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);

      await dm.sendCommand(device, "power", true);
      expect(tracker.calls).toHaveLength(1);
      expect(tracker.calls[0].method).toBe("controlDevice");
      // Cloud receives: sku, deviceId, capType, capInstance, value(1 for on)
      expect(tracker.calls[0].args[0]).toBe("H6160");
      expect(tracker.calls[0].args[1]).toBe("AABBCCDDEEFF0011");
      expect(tracker.calls[0].args[4]).toBe(1); // power on = 1
    });

    it("removes a cloud-only light no longer in the account after the debounce, keeps LAN-present ones", async () => {
      const deleted = createTestDevice({
        sku: "H61BE",
        deviceId: "DEADBEEF01",
        name: "Sold Light",
        lanIp: undefined,
        channels: { lan: false, mqtt: false, cloud: true },
      });
      const lanKept = createTestDevice({
        sku: "H6160",
        deviceId: "AABBCCDDEEFF0011",
        channels: { lan: true, mqtt: false, cloud: true },
      });
      (dm as any).devices.set((dm as any).deviceKey("H61BE", "DEADBEEF01"), deleted);
      (dm as any).devices.set((dm as any).deviceKey("H6160", "AABBCCDDEEFF0011"), lanKept);
      dm.accountReconcileEnabled = true; // main enables this once lanScanDone
      dm.setCloudClient({
        getDevices: () =>
          Promise.resolve([
            {
              sku: "H5100",
              device: "PRESENT0001",
              deviceName: "Present Light",
              type: "devices.types.light",
              capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
            },
          ]),
      } as any);

      // Pass 1 — debounce: one miss, device NOT yet removed (transient guard).
      await dm.loadFromCloud();
      expect(dm.getDevices().map(d => d.deviceId)).toContain("DEADBEEF01");
      expect(deleted.accountMissCount).toBe(1);

      // Pass 2 — second consecutive miss crosses the threshold → removed.
      await dm.loadFromCloud();
      const ids = dm.getDevices().map(d => d.deviceId);
      expect(ids).not.toContain("DEADBEEF01"); // account-deleted light → removed
      expect(ids).toContain("AABBCCDDEEFF0011"); // LAN-present → kept (LAN-first)
    });

    it("does not reconcile before accountReconcileEnabled (LAN-scan window guard)", async () => {
      const cloudOnly = createTestDevice({
        sku: "H61BE",
        deviceId: "DEADBEEF02",
        lanIp: undefined,
        channels: { lan: false, mqtt: false, cloud: true },
      });
      (dm as any).devices.set((dm as any).deviceKey("H61BE", "DEADBEEF02"), cloudOnly);
      // accountReconcileEnabled stays false (default)
      dm.setCloudClient({
        getDevices: () =>
          Promise.resolve([
            {
              sku: "H5100",
              device: "PRESENT0001",
              type: "devices.types.light",
              capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
            },
          ]),
      } as any);
      await dm.loadFromCloud();
      await dm.loadFromCloud();
      expect(dm.getDevices().map(d => d.deviceId)).toContain("DEADBEEF02");
      expect(cloudOnly.accountMissCount ?? 0).toBe(0); // gated → never touched
    });

    it("loadFromCloud classifies a 429 as rate-limited with the Retry-After delay (L29)", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      dm2.setCloudClient({
        getDevices: () => Promise.reject(new HttpError("Rate limited", 429, { "retry-after": "30" })),
      } as any);
      expect(await dm2.loadFromCloud()).toMatchObject({ ok: false, reason: "rate-limited", retryAfterMs: 30000 });
    });

    it("loadFromCloud classifies a 401 with a non-'auth' body as auth-failed — no retry loop on a bad key (L29)", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      dm2.setCloudClient({ getDevices: () => Promise.reject(new HttpError("Access denied", 401, {})) } as any);
      expect(await dm2.loadFromCloud()).toMatchObject({ ok: false, reason: "auth-failed" });
    });

    it("a 429 warns ONCE and names the Retry-After wait, not the transient 5 minutes (M7, 3.1.0)", async () => {
      const warns: string[] = [];
      const log = { ...mockLog, warn: (m: string) => void warns.push(m) } as ioBroker.Logger;
      const dm2 = new DeviceManager(log, mockTimers, registry, new DeviceIdRegistry());
      dm2.setCloudClient({
        getDevices: () => Promise.reject(new HttpError("Rate limited", 429, { "retry-after": "120" })),
      } as any);
      await dm2.loadFromCloud();
      await dm2.loadFromCloud();
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain("retrying in 120 s");
      expect(warns[0]).not.toContain("5 min");
    });

    it("a rejected key is no warning here — the registry names it once with what to do (M7, 3.1.0)", async () => {
      const warns: string[] = [];
      const log = { ...mockLog, warn: (m: string) => void warns.push(m) } as ioBroker.Logger;
      const dm2 = new DeviceManager(log, mockTimers, registry, new DeviceIdRegistry());
      dm2.setCloudClient({ getDevices: () => Promise.reject(new HttpError("Access denied", 403, {})) } as any);
      expect(await dm2.loadFromCloud()).toMatchObject({ ok: false, reason: "auth-failed" });
      expect(warns).toEqual([]);
    });

    it("loadFromCloud classifies a generic network error as transient (L29)", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      dm2.setCloudClient({ getDevices: () => Promise.reject(new Error("network boom")) } as any);
      expect(await dm2.loadFromCloud()).toMatchObject({ ok: false, reason: "transient" });
    });

    it("an empty list next to a known device is retried ONCE, then accepted (2.40.0)", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      const known = createTestDevice({ sku: "H61BE", deviceId: "DEADBEEF03" });
      (dm2 as any).devices.set((dm2 as any).deviceKey("H61BE", "DEADBEEF03"), known);
      dm2.setCloudClient({ getDevices: () => Promise.resolve([]) } as any);
      expect(await dm2.loadFromCloud()).toEqual({ ok: false, reason: "transient" });
      expect(await dm2.loadFromCloud()).toEqual({ ok: true });
    });

    it("an empty list with a non-empty App-API list counts as evidence too", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      (dm2 as any).lastAppList = { ok: true, keys: new Set(["h5179:aabb"]) };
      dm2.setCloudClient({ getDevices: () => Promise.resolve([]) } as any);
      expect(await dm2.loadFromCloud()).toEqual({ ok: false, reason: "transient" });
    });

    it("an empty list of an account nothing else knows is a valid account — ok at once", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      dm2.setCloudClient({ getDevices: () => Promise.resolve([]) } as any);
      expect(await dm2.loadFromCloud()).toEqual({ ok: true });
    });

    it("a non-empty list re-arms the one retry for a later empty list", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      const known = createTestDevice({ sku: "H61BE", deviceId: "DEADBEEF04" });
      (dm2 as any).devices.set((dm2 as any).deviceKey("H61BE", "DEADBEEF04"), known);
      const lists: unknown[][] = [
        [],
        [
          {
            sku: "H61BE",
            device: "DEADBEEF04",
            type: "devices.types.light",
            capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
          },
        ],
        [],
      ];
      dm2.setCloudClient({ getDevices: () => Promise.resolve(lists.shift()) } as any);
      expect(await dm2.loadFromCloud()).toEqual({ ok: false, reason: "transient" });
      expect(await dm2.loadFromCloud()).toEqual({ ok: true });
      expect(await dm2.loadFromCloud()).toEqual({ ok: false, reason: "transient" });
    });

    it("loadGroupMembers returns false without an api client / without a bearer token (L29)", async () => {
      const noClient = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      expect(await noClient.loadGroupMembers()).toBe(false);
      const noBearer = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      noBearer.setApiClient({ hasBearerToken: () => false } as any);
      expect(await noBearer.loadGroupMembers()).toBe(false);
    });

    it("removes a BaseGroup deleted from the account after the debounce (non-empty group list)", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      const deletedGroup = createTestDevice({
        sku: "BaseGroup",
        deviceId: "9001",
        name: "Old Group",
        lanIp: undefined,
        channels: { lan: false, mqtt: false, cloud: false },
      });
      (dm2 as any).devices.set((dm2 as any).deviceKey("BaseGroup", "9001"), deletedGroup);
      dm2.accountReconcileEnabled = true;
      // Group list is non-empty (a different group still exists) but the deleted
      // group is absent → reconcilable via the group authority, evicted after N.
      dm2.setApiClient({
        hasBearerToken: () => true,
        fetchGroupMembers: () => Promise.resolve([{ groupId: 8888, devices: [] }]),
      } as any);

      await dm2.loadGroupMembers(); // pass 1 → miss 1, kept
      expect(dm2.getDevices().map(d => d.deviceId)).toContain("9001");
      expect(deletedGroup.accountMissCount).toBe(1);

      await dm2.loadGroupMembers(); // pass 2 → miss 2 → evicted
      expect(dm2.getDevices().map(d => d.deviceId)).not.toContain("9001");
    });

    it("should route lightScene via ptReal when scene is in library", async () => {
      const tracker = createCallTracker();
      const mockLan = {
        setPower: tracker.track("setPower"),
        setBrightness: tracker.track("setBrightness"),
        setColor: tracker.track("setColor"),
        setColorTemperature: tracker.track("setColorTemperature"),
        setScene: tracker.track("setScene"),
        requestStatus: (): void => undefined,
      };
      dm.setLanClient(mockLan as any);

      const device = createTestDevice({
        sceneLibrary: [
          { name: "Sunset", sceneCode: 42, scenceParam: "AQID" },
          { name: "Aurora", sceneCode: 99 },
        ],
      });
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);

      // Select scene index 1 = "Sunset" → matches library entry
      await dm.sendCommand(device, "lightScene", "1");
      expect(tracker.calls).toHaveLength(1);
      expect(tracker.calls[0].method).toBe("setScene");
      expect(tracker.calls[0].args).toEqual(["192.168.1.100", 42, "AQID", undefined, undefined]); // no scene type, no scene encoding → 02
    });

    it("should match ptReal by base name (strip -A/-B suffix)", async () => {
      const tracker = createCallTracker();
      const mockLan = {
        setPower: tracker.track("setPower"),
        setBrightness: tracker.track("setBrightness"),
        setColor: tracker.track("setColor"),
        setColorTemperature: tracker.track("setColorTemperature"),
        setScene: tracker.track("setScene"),
        requestStatus: (): void => undefined,
      };
      dm.setLanClient(mockLan as any);

      const device = createTestDevice({
        scenes: [{ name: "Aurora-B", value: { id: 1 } }],
        sceneLibrary: [{ name: "Aurora", sceneCode: 215 }],
      });
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);

      // "Aurora-B" → base name "Aurora" → matches library
      await dm.sendCommand(device, "lightScene", "1");
      expect(tracker.calls).toHaveLength(1);
      expect(tracker.calls[0].method).toBe("setScene");
      expect(tracker.calls[0].args).toEqual(["192.168.1.100", 215, "", undefined, undefined]);
    });

    it("should fall back to Cloud for lightScene not in library", async () => {
      const lanTracker = createCallTracker();
      const mockLan = {
        setPower: lanTracker.track("setPower"),
        setBrightness: lanTracker.track("setBrightness"),
        setColor: lanTracker.track("setColor"),
        setColorTemperature: lanTracker.track("setColorTemperature"),
        setScene: lanTracker.track("setScene"),
        requestStatus: (): void => undefined,
      };
      dm.setLanClient(mockLan as any);

      const cloudTracker = createCallTracker();
      const mockCloud = {
        controlDevice: (...args: unknown[]) => {
          cloudTracker.calls.push({ method: "controlDevice", args });
          return Promise.resolve();
        },
      };
      dm.setCloudClient(mockCloud as any);

      const device = createTestDevice({
        sceneLibrary: [{ name: "Aurora", sceneCode: 99 }],
      });
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);

      // Select scene index 1 = "Sunset" → NOT in library (library only has "Aurora")
      await dm.sendCommand(device, "lightScene", "1");
      // LAN setScene should NOT be called
      expect(lanTracker.calls).toHaveLength(0);
      // Cloud should be called
      expect(cloudTracker.calls).toHaveLength(1);
      expect(cloudTracker.calls[0].method).toBe("controlDevice");
    });

    it("should route segment color via LAN ptReal (after forcing color mode)", async () => {
      const lanTracker = createCallTracker();
      const mockLan = {
        setPower: lanTracker.track("setPower"),
        setColor: lanTracker.track("setColor"),
        setSegmentColor: lanTracker.track("setSegmentColor"),
        setSegmentBrightness: lanTracker.track("setSegmentBrightness"),
        requestStatus: (): void => undefined,
      };
      dm.setLanClient(mockLan as any);

      const cloudTracker = createCallTracker();
      const mockCloud = {
        controlDevice: (...args: unknown[]) => {
          cloudTracker.calls.push({ method: "controlDevice", args });
          return Promise.resolve();
        },
      };
      dm.setCloudClient(mockCloud as any);

      const device = createTestDevice();
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);

      await dm.sendCommand(device, "segmentColor:3", "#ff0000");
      // v1.7.1: colorwc pre-amble forces color mode before the ptReal burst
      expect(lanTracker.calls.map(c => c.method)).toEqual(["setColor", "setSegmentColor"]);
      const segCall = lanTracker.calls[1];
      expect(segCall.args[0]).toBe("192.168.1.100");
      expect(segCall.args[1]).toBe(255); // R
      expect(segCall.args[2]).toBe(0); // G
      expect(segCall.args[3]).toBe(0); // B
      // Cloud should NOT be called
      expect(cloudTracker.calls).toHaveLength(0);
    });

    it("should route segment brightness via LAN ptReal (after forcing color mode)", async () => {
      const lanTracker = createCallTracker();
      const mockLan = {
        setPower: lanTracker.track("setPower"),
        setColor: lanTracker.track("setColor"),
        setSegmentColor: lanTracker.track("setSegmentColor"),
        setSegmentBrightness: lanTracker.track("setSegmentBrightness"),
        requestStatus: (): void => undefined,
      };
      dm.setLanClient(mockLan as any);

      const device = createTestDevice();
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);

      await dm.sendCommand(device, "segmentBrightness:5", 50);
      expect(lanTracker.calls.map(c => c.method)).toEqual(["setColor", "setSegmentBrightness"]);
      expect(lanTracker.calls[1].args[1]).toBe(50);
    });

    // Regression: v1.6.0-1.6.2 shipped with sendCommand(segmentBatch, object)
    // crashing at parseSegmentBatch → cmd.split. Wizard passes objects directly.
    it("should accept pre-parsed object for segmentBatch (wizard path)", async () => {
      const lanTracker = createCallTracker();
      const mockLan = {
        setPower: lanTracker.track("setPower"),
        setColor: lanTracker.track("setColor"),
        setSegmentColor: lanTracker.track("setSegmentColor"),
        setSegmentBrightness: lanTracker.track("setSegmentBrightness"),
        requestStatus: (): void => undefined,
      };
      dm.setLanClient(mockLan as any);

      const device = createTestDevice();
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);

      // This is how the detection wizard + restoreWizardBaseline call it
      await dm.sendCommand(device, "segmentBatch", {
        segments: [0, 1, 2],
        color: 0xff0000,
        brightness: 80,
      });

      // Must not throw, must call LAN setSegmentColor + setSegmentBrightness
      const colorCalls = lanTracker.calls.filter(c => c.method === "setSegmentColor");
      const brightCalls = lanTracker.calls.filter(c => c.method === "setSegmentBrightness");
      expect(colorCalls).toHaveLength(1);
      expect(colorCalls[0].args[4]).toEqual([0, 1, 2]);
      expect(brightCalls).toHaveLength(1);
      expect(brightCalls[0].args[1]).toBe(80);
    });

    it("sendCommand(segmentBatch, null/undefined) sends nothing and is refused, not confirmed", async () => {
      // Internal callers (wizard, restore) hand over objects; a null/undefined
      // value carries no segments — no LAN frame, and a rejection (principle 5)
      // instead of a silent success.
      const lanTracker = createCallTracker();
      dm.setLanClient({
        setColor: lanTracker.track("setColor"),
        setSegmentColor: lanTracker.track("setSegmentColor"),
        setSegmentBrightness: lanTracker.track("setSegmentBrightness"),
        // the one question after a refused command (GV-13)
        requestStatus: () => {},
      } as any);
      const device = createTestDevice();
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);
      await expect(dm.sendCommand(device, "segmentBatch", null)).rejects.toThrow(/invalid segment batch/);
      await expect(dm.sendCommand(device, "segmentBatch", undefined)).rejects.toThrow(/invalid segment batch/);
      expect(lanTracker.calls).toHaveLength(0);
    });

    it("should fall back to Cloud for segment color without LAN", async () => {
      const cloudTracker = createCallTracker();
      const mockCloud = {
        controlDevice: (...args: unknown[]) => {
          cloudTracker.calls.push({ method: "controlDevice", args });
          return Promise.resolve();
        },
      };
      dm.setCloudClient(mockCloud as any);

      const device = createTestDevice({ lanIp: undefined });
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);

      await dm.sendCommand(device, "segmentColor:0", "#00ff00");
      expect(cloudTracker.calls).toHaveLength(1);
    });

    it("should route snapshot via LAN ptReal when BLE data available", async () => {
      const lanTracker = createCallTracker();
      const mockLan = {
        setPower: lanTracker.track("setPower"),
        sendPtReal: lanTracker.track("sendPtReal"),
        requestStatus: (): void => undefined,
      };
      dm.setLanClient(mockLan as any);

      const device = createTestDevice({
        snapshotBleCmds: [
          { name: "Snap1", cmds: [["cGFja2V0MQ==", "cGFja2V0Mg=="]] },
          { name: "Snap2", cmds: [] }, // no BLE data
        ],
      });
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);

      await dm.sendCommand(device, "snapshot", 1);
      expect(lanTracker.calls).toHaveLength(1);
      expect(lanTracker.calls[0].method).toBe("sendPtReal");
      expect(lanTracker.calls[0].args[1]).toEqual(["cGFja2V0MQ==", "cGFja2V0Mg=="]);
    });

    it("should fall back to Cloud for snapshot without BLE data", async () => {
      const lanTracker = createCallTracker();
      const mockLan = {
        setPower: lanTracker.track("setPower"),
        sendPtReal: lanTracker.track("sendPtReal"),
        requestStatus: (): void => undefined,
      };
      dm.setLanClient(mockLan as any);

      const cloudTracker = createCallTracker();
      const mockCloud = {
        controlDevice: (...args: unknown[]) => {
          cloudTracker.calls.push({ method: "controlDevice", args });
          return Promise.resolve();
        },
      };
      dm.setCloudClient(mockCloud as any);

      const device = createTestDevice({
        snapshotBleCmds: [
          { name: "Snap1", cmds: [] },
          { name: "Snap2", cmds: [] },
        ], // no BLE data
      });
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);

      await dm.sendCommand(device, "snapshot", 1);
      expect(lanTracker.calls).toHaveLength(0);
      expect(cloudTracker.calls).toHaveLength(1);
    });

    it("should route gradient toggle via LAN ptReal", async () => {
      const lanTracker = createCallTracker();
      const mockLan = {
        setPower: lanTracker.track("setPower"),
        setBrightness: lanTracker.track("setBrightness"),
        setColor: lanTracker.track("setColor"),
        setColorTemperature: lanTracker.track("setColorTemperature"),
        setGradient: lanTracker.track("setGradient"),
        setScene: lanTracker.track("setScene"),
        requestStatus: (): void => undefined,
      };
      dm.setLanClient(mockLan as any);

      const device = createTestDevice();
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);

      await dm.sendCommand(device, "gradientToggle", true);
      expect(lanTracker.calls).toHaveLength(1);
      expect(lanTracker.calls[0].method).toBe("setGradient");
      expect(lanTracker.calls[0].args[1]).toBe(true);
    });
  });

  describe("toCloudValue — value conversions", () => {
    let device: GoveeDevice;

    beforeEach(() => {
      device = createTestDevice();
    });

    it("should convert power true to 1", () => {
      const result = (dm as any).commandRouter.toCloudValue(device, "power", true);
      expect(result).toBe(1);
    });

    it("should convert power false to 0", () => {
      const result = (dm as any).commandRouter.toCloudValue(device, "power", false);
      expect(result).toBe(0);
    });

    it("should pass brightness through unchanged", () => {
      const result = (dm as any).commandRouter.toCloudValue(device, "brightness", 75);
      expect(result).toBe(75);
    });

    it("should convert colorRgb hex to packed integer", () => {
      const result = (dm as any).commandRouter.toCloudValue(device, "colorRgb", "#ff8000");
      expect(result).toBe(0xff8000);
    });

    it("should convert black color", () => {
      const result = (dm as any).commandRouter.toCloudValue(device, "colorRgb", "#000000");
      expect(result).toBe(0);
    });

    it("should convert white color", () => {
      const result = (dm as any).commandRouter.toCloudValue(device, "colorRgb", "#ffffff");
      expect(result).toBe(0xffffff);
    });

    it("should resolve lightScene index to scene value", () => {
      const result = (dm as any).commandRouter.toCloudValue(device, "lightScene", "1");
      expect(result).toEqual({ id: 1, paramId: "abc" }); // Sunset
    });

    it("should resolve lightScene index 2", () => {
      const result = (dm as any).commandRouter.toCloudValue(device, "lightScene", "2");
      expect(result).toEqual({ id: 2, paramId: "def" }); // Rainbow
    });

    it("refuses an invalid lightScene index (N21)", () => {
      expect(() => (dm as any).commandRouter.toCloudValue(device, "lightScene", "99")).toThrow("invalid scene index");
    });

    it("should resolve snapshot index to integer value", () => {
      const result = (dm as any).commandRouter.toCloudValue(device, "snapshot", "1");
      expect(result).toBe(3782580);
    });

    it("should resolve snapshot index 2", () => {
      const result = (dm as any).commandRouter.toCloudValue(device, "snapshot", "2");
      expect(result).toBe(3782581);
    });

    it("should resolve diyScene index", () => {
      const result = (dm as any).commandRouter.toCloudValue(device, "diyScene", "1");
      expect(result).toEqual({ id: 100, paramId: "xyz" });
    });

    it("should convert segmentColor to struct", () => {
      const result = (dm as any).commandRouter.toCloudValue(device, "segmentColor:3", "#ff0000");
      expect(result).toEqual({ segment: [3], rgb: 0xff0000 });
    });

    it("should convert segmentBrightness to struct", () => {
      const result = (dm as any).commandRouter.toCloudValue(device, "segmentBrightness:5", 80);
      expect(result).toEqual({ segment: [5], brightness: 80 });
    });

    it("should pass unknown commands through", () => {
      const result = (dm as any).commandRouter.toCloudValue(device, "unknownCommand", 42);
      expect(result).toBe(42);
    });
  });

  describe("parseSegmentBatch", () => {
    let device: GoveeDevice;

    beforeEach(() => {
      device = createTestDevice({ segmentCount: 15 });
    });

    it("should parse range with color and brightness", () => {
      const result = (dm as any).commandRouter.parseSegmentBatch(device, "1-5:#ff0000:20");
      expect(result).not.toBeNull();
      expect(result.segments).toEqual([1, 2, 3, 4, 5]);
      expect(result.color).toBe(0xff0000);
      expect(result.brightness).toBe(20);
    });

    it("should parse 'all' keyword", () => {
      const result = (dm as any).commandRouter.parseSegmentBatch(device, "all:#00ff00:50");
      expect(result.segments).toHaveLength(15);
      expect(result.segments[0]).toBe(0);
      expect(result.segments[14]).toBe(14);
      expect(result.color).toBe(0x00ff00);
      expect(result.brightness).toBe(50);
    });

    it("should parse comma-separated indices", () => {
      const result = (dm as any).commandRouter.parseSegmentBatch(device, "0,3,7:#0000ff");
      expect(result.segments).toEqual([0, 3, 7]);
      expect(result.color).toBe(0x0000ff);
      expect(result.brightness).toBeUndefined();
    });

    it("should parse brightness only (empty color)", () => {
      const result = (dm as any).commandRouter.parseSegmentBatch(device, "all::50");
      expect(result.segments).toHaveLength(15);
      expect(result.color).toBeUndefined();
      expect(result.brightness).toBe(50);
    });

    it("should parse color without # prefix", () => {
      const result = (dm as any).commandRouter.parseSegmentBatch(device, "0:ff8000");
      expect(result.color).toBe(0xff8000);
    });

    it("should clamp segments to segmentCount", () => {
      const result = (dm as any).commandRouter.parseSegmentBatch(device, "10-20:#ff0000");
      // Only 10-14 should be included (segmentCount=15)
      expect(result.segments).toEqual([10, 11, 12, 13, 14]);
    });

    it("should return null for empty command", () => {
      const result = (dm as any).commandRouter.parseSegmentBatch(device, "");
      expect(result).toBeNull();
    });

    it("should return null when no color or brightness given", () => {
      const result = (dm as any).commandRouter.parseSegmentBatch(device, "1-5");
      expect(result).toBeNull();
    });

    it("should return null for invalid segment indices", () => {
      const result = (dm as any).commandRouter.parseSegmentBatch(device, "abc:#ff0000");
      expect(result).toBeNull();
    });

    it("should handle mixed ranges and indices", () => {
      const result = (dm as any).commandRouter.parseSegmentBatch(device, "0,3-5,10:#ffffff");
      expect(result.segments).toEqual([0, 3, 4, 5, 10]);
    });

    describe("manual segment override", () => {
      it("should honor manualSegments for 'all'", () => {
        device.manualMode = true;
        device.manualSegments = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
        const result = (dm as any).commandRouter.parseSegmentBatch(device, "all:#ff0000");
        expect(result).not.toBeNull();
        expect(result.segments).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      });

      it("should honor non-contiguous manualSegments for 'all'", () => {
        device.manualMode = true;
        device.manualSegments = [0, 1, 2, 5, 6, 7]; // gap at 3,4
        const result = (dm as any).commandRouter.parseSegmentBatch(device, "all:#00ff00");
        expect(result.segments).toEqual([0, 1, 2, 5, 6, 7]);
      });

      it("should filter out invalid indices when manual mode active", () => {
        device.manualMode = true;
        device.manualSegments = [0, 1, 2, 5, 6]; // user says 3,4,7..14 not physical
        const result = (dm as any).commandRouter.parseSegmentBatch(device, "0-14:#0000ff");
        expect(result.segments).toEqual([0, 1, 2, 5, 6]);
      });

      it("should return null if no valid indices after filtering", () => {
        device.manualMode = true;
        device.manualSegments = [0, 1, 2];
        const result = (dm as any).commandRouter.parseSegmentBatch(device, "10-14:#ff0000");
        expect(result).toBeNull();
      });

      it("should fall back to segmentCount when manualMode=false", () => {
        device.manualMode = false;
        device.manualSegments = [0, 1, 2]; // list ignored when mode off
        const result = (dm as any).commandRouter.parseSegmentBatch(device, "all:#ff0000");
        expect(result.segments).toHaveLength(15);
      });
    });

    describe("non-string input guards (wizard/internal callers)", () => {
      it("parseSegmentBatch returns null for object input (defensive)", () => {
        const result = (dm as any).commandRouter.parseSegmentBatch(device, {
          segments: [0, 1],
          color: 0xff0000,
        } as any);
        expect(result).toBeNull();
      });

      it("parseSegmentBatch returns null for null/undefined", () => {
        expect((dm as any).commandRouter.parseSegmentBatch(device, null)).toBeNull();
        expect((dm as any).commandRouter.parseSegmentBatch(device, undefined)).toBeNull();
      });

      it("coerceParsedBatch accepts valid object", () => {
        const result = (dm as any).commandRouter.coerceParsedBatch({
          segments: [0, 1, 2],
          color: 0xff0000,
          brightness: 50,
        });
        expect(result).toEqual({
          segments: [0, 1, 2],
          color: 0xff0000,
          brightness: 50,
        });
      });

      it("coerceParsedBatch clamps brightness to 0-100", () => {
        const result = (dm as any).commandRouter.coerceParsedBatch({
          segments: [0],
          brightness: 150,
        });
        expect(result.brightness).toBe(100);
      });

      it("coerceParsedBatch rejects empty segments", () => {
        expect((dm as any).commandRouter.coerceParsedBatch({ segments: [], color: 0 })).toBeNull();
      });

      it("coerceParsedBatch rejects missing segments field", () => {
        expect((dm as any).commandRouter.coerceParsedBatch({ color: 0 })).toBeNull();
      });

      it("coerceParsedBatch rejects non-object", () => {
        expect((dm as any).commandRouter.coerceParsedBatch("string")).toBeNull();
        expect((dm as any).commandRouter.coerceParsedBatch(null)).toBeNull();
        expect((dm as any).commandRouter.coerceParsedBatch(42)).toBeNull();
      });

      it("coerceParsedBatch filters non-numeric segment entries", () => {
        const result = (dm as any).commandRouter.coerceParsedBatch({
          segments: [0, "bad", -1, 2, NaN, 3],
          color: 0,
        });
        expect(result.segments).toEqual([0, 2, 3]);
      });

      it("coerceParsedBatch requires at least color or brightness", () => {
        expect((dm as any).commandRouter.coerceParsedBatch({ segments: [0, 1] })).toBeNull();
      });
    });
  });

  describe("findCapabilityForCommand", () => {
    let device: GoveeDevice;

    beforeEach(() => {
      device = createTestDevice();
    });

    it("should find on_off for power", () => {
      const result = (dm as any).commandRouter.findCapabilityForCommand(device, "power");
      expect(result).toBeDefined();
      expect(result.type).toBe("devices.capabilities.on_off");
    });

    it("should find range brightness for brightness", () => {
      const result = (dm as any).commandRouter.findCapabilityForCommand(device, "brightness");
      expect(result).toBeDefined();
      expect(result.instance).toBe("brightness");
    });

    it("should find colorRgb for colorRgb", () => {
      const result = (dm as any).commandRouter.findCapabilityForCommand(device, "colorRgb");
      expect(result).toBeDefined();
      expect(result.instance).toBe("colorRgb");
    });

    it("should find colorTemperatureK for colorTemperature", () => {
      const result = (dm as any).commandRouter.findCapabilityForCommand(device, "colorTemperature");
      expect(result).toBeDefined();
      expect(result.instance).toContain("colorTem");
    });

    it("should find dynamic_scene lightScene for lightScene", () => {
      const result = (dm as any).commandRouter.findCapabilityForCommand(device, "lightScene");
      expect(result).toBeDefined();
      expect(result.instance).toBe("lightScene");
    });

    it("should find dynamic_scene snapshot for snapshot", () => {
      const result = (dm as any).commandRouter.findCapabilityForCommand(device, "snapshot");
      expect(result).toBeDefined();
      expect(result.instance).toBe("snapshot");
    });

    it("should find dynamic_scene diyScene for diyScene", () => {
      const result = (dm as any).commandRouter.findCapabilityForCommand(device, "diyScene");
      expect(result).toBeDefined();
      expect(result.instance).toBe("diyScene");
    });

    it("should find segmentedColorRgb for segmentColor", () => {
      const result = (dm as any).commandRouter.findCapabilityForCommand(device, "segmentColor:0");
      expect(result).toBeDefined();
      expect(result.type).toContain("segment_color_setting");
      expect(result.instance).toBe("segmentedColorRgb");
    });

    it("should find segmentedBrightness for segmentBrightness", () => {
      const result = (dm as any).commandRouter.findCapabilityForCommand(device, "segmentBrightness:3");
      expect(result).toBeDefined();
      expect(result.type).toContain("segment_color_setting");
      expect(result.instance).toBe("segmentedBrightness");
    });

    it("should return undefined for unknown commands", () => {
      const result = (dm as any).commandRouter.findCapabilityForCommand(device, "unknownCommand");
      expect(result).toBeUndefined();
    });

    it("should return undefined for device without capabilities", () => {
      const emptyDevice = createTestDevice({ capabilities: [] });
      const result = (dm as any).commandRouter.findCapabilityForCommand(emptyDevice, "power");
      expect(result).toBeUndefined();
    });

    it("should not throw when capabilities is non-array", () => {
      const badDevice = createTestDevice({
        capabilities: undefined as unknown as CloudCapability[],
      });
      expect(() => (dm as any).commandRouter.findCapabilityForCommand(badDevice, "power")).not.toThrow();
      const result = (dm as any).commandRouter.findCapabilityForCommand(badDevice, "power");
      expect(result).toBeUndefined();
    });

    it("should skip malformed capability entries", () => {
      const badDevice = createTestDevice({
        capabilities: [
          null,
          { type: null, instance: "foo" },
          { type: "devices.capabilities.on_off", instance: 42 },
          { type: "devices.capabilities.on_off", instance: "powerSwitch", parameters: { dataType: "ENUM" } },
        ] as unknown as CloudCapability[],
      });
      expect(() => (dm as any).commandRouter.findCapabilityForCommand(badDevice, "power")).not.toThrow();
      const result = (dm as any).commandRouter.findCapabilityForCommand(badDevice, "power");
      expect(result).toBeDefined();
      expect(result.instance).toBe("powerSwitch");
    });
  });

  describe("Drift: malformed cloud device list", () => {
    it("mergeCloudDevices should skip devices with non-string sku", () => {
      const bad = [
        { sku: null, device: "abc", deviceName: "x", type: "devices.types.light", capabilities: [] },
        { sku: "H6160", device: "good123", deviceName: "Good", type: "devices.types.light", capabilities: [] },
      ];
      expect(() => (dm as any).mergeCloudDevices(bad)).not.toThrow();
      (dm as any).mergeCloudDevices(bad);
      const devices = dm.getDevices();
      const skus = devices.map(d => d.sku);
      expect(skus).toContain("H6160");
      expect(skus).not.toContain(null);
    });

    it("mergeCloudDevices should skip devices with non-string device id", () => {
      const bad = [{ sku: "H6160", device: 123, deviceName: "x", type: "devices.types.light", capabilities: [] }];
      expect(() => (dm as any).mergeCloudDevices(bad)).not.toThrow();
      expect(dm.getDevices()).toEqual([]); // really skipped, not added under a garbage id
    });

    it("mergeCloudDevices should not throw when capabilities is non-array", () => {
      const bad = [{ sku: "H6160", device: "abc", deviceName: "x", type: "devices.types.light", capabilities: "oops" }];
      expect(() => (dm as any).mergeCloudDevices(bad)).not.toThrow();
      const dev = dm.getDevices().find(d => d.sku === "H6160");
      expect(dev, "the device is kept — only the broken capability list is normalised").toBeDefined();
      expect(dev!.capabilities).toEqual([]);
    });

    it("mergeCloudDevices should not throw when cloudDevices is non-array", () => {
      expect(() => (dm as any).mergeCloudDevices(null)).not.toThrow();
      expect(() => (dm as any).mergeCloudDevices(undefined)).not.toThrow();
      expect(() => (dm as any).mergeCloudDevices({} as any)).not.toThrow();
    });

    it("mergeCloudDevices should skip null entries", () => {
      const bad = [
        null,
        undefined,
        { sku: "H6160", device: "abc", deviceName: "x", type: "devices.types.light", capabilities: [] },
      ];
      expect(() => (dm as any).mergeCloudDevices(bad)).not.toThrow();
    });

    it("mergeCloudDevices should not create a phantom device for a SameModeGroup pseudo-entry", () => {
      // Govee's OpenAPI /user/devices returns app device-groups as pseudo-devices
      // (sku "BaseGroup" or "SameModeGroup"). We support BaseGroup (member fan-out
      // resolved via the app-API group list), but a SameModeGroup has no member-
      // resolution path here — merging it verbatim would build a generic light out
      // of its capabilities and leave an orphaned control tree that never works.
      const list = [
        {
          sku: "SameModeGroup",
          device: "9100",
          deviceName: "Living Room Same Mode",
          type: "devices.types.light",
          capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch", state: { value: 0 } }],
        },
        { sku: "H6160", device: "real123", deviceName: "Real Strip", type: "devices.types.light", capabilities: [] },
      ];
      (dm as any).mergeCloudDevices(list);
      const skus = dm.getDevices().map(d => d.sku);
      expect(skus).toContain("H6160");
      expect(skus).not.toContain("SameModeGroup");
    });

    it("a group of the app under its number (GeneralGroup, homebridge-govee #1435) is no device either", () => {
      (dm as any).mergeCloudDevices([
        {
          sku: "GeneralGroup",
          device: "8077750",
          deviceName: "Group",
          type: "devices.types.light",
          capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
        },
      ]);
      expect(dm.getDevices().map(d => d.sku)).not.toContain("GeneralGroup");
    });

    it("a Feature Hub group (DreamViewScenic) is no device either (M6)", () => {
      // homebridge-govee device-merge.js GROUP_SKUS; #1357: every Feature Hub group is DreamViewScenic.
      (dm as any).mergeCloudDevices([
        {
          sku: "DreamViewScenic",
          device: "9200",
          deviceName: "Feature Hub",
          type: "devices.types.light",
          capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
        },
        { sku: "H6160", device: "real124", deviceName: "Real Strip", type: "devices.types.light", capabilities: [] },
      ]);
      const skus = dm.getDevices().map(d => d.sku);
      expect(skus).toContain("H6160");
      expect(skus).not.toContain("DreamViewScenic");
    });
  });

  describe("handleMqttStatus — an appliance's own status push (issue #47)", () => {
    it("an appliance's status push reaches the datapoint pipe decoded (H7127, issue #47 — local first)", () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, pushRegistry(), new DeviceIdRegistry());
      dm2.handleLanDiscovery({ ip: "192.168.1.97", device: "AABBCCDDEEFF0097", sku: "H7127" });
      const dev = dm2.getDevices()[0];
      dev.type = "devices.types.air_purifier";
      dev.lanIp = undefined;
      dev.capabilities = [
        {
          type: "devices.capabilities.work_mode",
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
                required: true,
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
                required: true,
              },
            ],
          },
        },
        { type: "devices.capabilities.property", instance: "filterLifeTime" },
        { type: "devices.capabilities.property", instance: "airQuality" },
      ];
      // The state after the drain: the tree exists, pushes go straight through.
      dm2.releaseHeldPushes();
      const received: Array<{ instance?: string; value: unknown }> = [];
      dm2.setOnCloudCapabilities((_, caps) =>
        caps.forEach(c => received.push({ instance: c.instance, value: c.state?.value })),
      );
      dm2.handleMqttStatus({
        sku: "H7127",
        device: "AABBCCDDEEFF0097",
        cmd: "status",
        transaction: "o_1789018372832",
        state: { onOff: 0 },
        op: {
          command: [
            "qhcAAAAAAAAAAAAAAAAAAAAAAL0=",
            "qhkA//8GAEkAAAAAAAAAAAAAAPw=",
            "qhIAAAAAAAAAAAAAAAAAAAAAALg=",
            "qiYAAAAAAAAAAAAAAAAAAAAAAIw=",
            "qgUAAQAAAAAAAAAAAAAAAAAAAK4=",
            "qgUBAQAAAAAAAAAAAAAAAAAAAK8=",
            "qgUCAAMACgAKAgAKAAoB/////60=",
            "qgUDAAAOAAAAAAAAAAAAAAAAAKI=",
            "qhYA/////wAAAAAAAAAAAAAAALw=",
            "qggAAAAAAAAAAAAAAAAAAAAAAKI=",
          ],
        },
      });
      expect(received).toEqual([
        { instance: "workMode", value: { workMode: 1, modeValue: 1 } },
        { instance: "filterLifeTime", value: 73 },
      ]);
      expect(dev.state.power, "the packet's own onOff still lands as before").toBe(false);
      // a push that carries the mode reports mode and level itself — only that report confirms them (GV-13)
      expect(dev.pushReports).toEqual(expect.arrayContaining(["control.mode_value", "control.work_mode"]));
    });

    it("a report without a level confirms the mode alone — the level keeps its other ways (GV-13)", () => {
      const fans = new DeviceRegistry({
        data: {
          devices: { H7107: { name: "Fan", type: "fan", status: "seed", quirks: { pushDecoder: "h7107-fan" } } },
        },
      });
      const dm2 = new DeviceManager(mockLog, mockTimers, fans, new DeviceIdRegistry());
      dm2.handleLanDiscovery({ ip: "192.168.1.97", device: "AABBCCDDEEFF0097", sku: "H7107" });
      const fan = dm2.getDevices()[0];
      fan.capabilities = [
        {
          type: "devices.capabilities.work_mode",
          instance: "workMode",
          parameters: {
            dataType: "STRUCT",
            fields: [
              { fieldName: "workMode", dataType: "ENUM", options: [{ name: "Normal", value: 1 }] },
              { fieldName: "modeValue", dataType: "INTEGER", range: { min: 1, max: 12, precision: 1 } },
            ],
          },
        },
      ] as CloudCapability[];
      const report = (...frames: number[][]): void =>
        dm2.handleMqttStatus({
          sku: "H7107",
          device: "AABBCCDDEEFF0097",
          cmd: "status",
          op: {
            command: frames.map(head => {
              const bytes = Buffer.alloc(20);
              bytes.set(head);
              bytes[19] = head.reduce((xor, byte) => xor ^ byte, 0);
              return bytes.toString("base64");
            }),
          },
        });
      report([0xaa, 0x05, 0x00, 0x01]);
      expect(fan.pushReports).toEqual(["control.work_mode"]);
      report([0xaa, 0x05, 0x00, 0x01], [0xaa, 0x05, 0x01, 0x07]);
      expect(fan.pushReports).toEqual(["control.mode_value", "control.work_mode"]);
    });

    it("a lamp's own report of its parts reaches their switches, and only that report confirms them from then on", () => {
      const parts = new DeviceRegistry({
        data: {
          devices: {
            H1252: {
              name: "Ceiling Light",
              type: "light",
              status: "seed",
              quirks: { partSwitches: ["mainLightToggle", "backgroundLightToggle"] },
            },
          },
        },
      });
      const dm2 = new DeviceManager(mockLog, mockTimers, parts, new DeviceIdRegistry());
      dm2.handleLanDiscovery({ ip: "192.168.1.96", device: "AABBCCDDEEFF0096", sku: "H1252" });
      const dev = dm2.getDevices()[0];
      dev.capabilities = [
        { type: "devices.capabilities.toggle", instance: "mainLightToggle" },
        { type: "devices.capabilities.toggle", instance: "backgroundLightToggle" },
      ] as CloudCapability[];
      dm2.releaseHeldPushes();
      const received: Array<{ instance?: string; value: unknown }> = [];
      dm2.setOnCloudCapabilities((_, caps) =>
        caps.forEach(c => received.push({ instance: c.instance, value: c.state?.value })),
      );
      const frame = Buffer.alloc(20);
      frame.set([0xaa, 0x30, 0x01, 0x00]);
      frame[19] = 0xaa ^ 0x30 ^ 0x01;
      dm2.handleMqttStatus({
        sku: "H1252",
        device: "AABBCCDDEEFF0096",
        cmd: "status",
        op: { command: [frame.toString("base64")] },
      });
      expect(received).toEqual([
        { instance: "mainLightToggle", value: 1 },
        { instance: "backgroundLightToggle", value: 0 },
      ]);
      expect(dev.pushReports).toEqual(["control.background_light_toggle", "control.main_light_toggle"]);
    });

    it("a lamp whose parts report in a frame of their own reaches its switches too (H60B2, homebridge-govee #1395)", () => {
      const heads = ["light1Toggle", "light2Toggle", "light3Toggle"];
      const lamps = new DeviceRegistry({
        data: {
          devices: {
            H60B2: {
              name: "Tree Floor Lamp",
              type: "light",
              status: "seed",
              quirks: { partSwitches: heads, partSwitchEncoding: "h60b2" },
            },
          },
        },
      });
      const dm2 = new DeviceManager(mockLog, mockTimers, lamps, new DeviceIdRegistry());
      dm2.handleLanDiscovery({ ip: "192.168.1.98", device: "AABBCCDDEEFF0098", sku: "H60B2" });
      dm2.getDevices()[0].capabilities = heads.map(instance => ({
        type: "devices.capabilities.toggle",
        instance,
      }));
      dm2.releaseHeldPushes();
      const received: unknown[] = [];
      dm2.setOnCloudCapabilities((_, caps) => caps.forEach(c => received.push([c.instance, c.state?.value])));
      const frame = Buffer.alloc(20);
      frame.set([0xaa, 0x36, 0x01, 0x00, 0x01]);
      frame[19] = 0xaa ^ 0x36;
      dm2.handleMqttStatus({
        sku: "H60B2",
        device: "AABBCCDDEEFF0098",
        cmd: "status",
        op: { command: [frame.toString("base64")] },
      });
      expect(received).toEqual([
        ["light1Toggle", 1],
        ["light2Toggle", 0],
        ["light3Toggle", 1],
      ]);
    });

    it("the projector's own report keeps its settings and hands them on once the tree stands (H7073, issue #91)", () => {
      const report = [
        "qgUEZAAAAAAAAAAAAAAAAAAAAM8=",
        "qhEAHg8PAP8yAAAAAAAAAAAAAGg=",
        "rAACAAkDBQE5AQEBATIBCgEKZM8=",
        "rP8BMgIA/wAAAP8AAAAAAAAAAGI=",
      ];
      const projectors = new DeviceRegistry({
        data: {
          devices: {
            H7073: { name: "Projector", type: "light", status: "seed", quirks: { projector: true } },
            H7074: { name: "No Quirk", type: "light", status: "seed" },
          },
        },
      });
      const dm2 = new DeviceManager(mockLog, mockTimers, projectors, new DeviceIdRegistry());
      const reported: string[] = [];
      dm2.onProjectorReport = d => reported.push(d.sku);
      const push = (sku: string, command: string[]): void =>
        dm2.handleMqttStatus({ sku, device: `AABBCCDDEEFF${sku.slice(1)}`, cmd: "status", op: { command } });
      for (const sku of ["H7073", "H7074"]) {
        dm2.handleLanDiscovery({ ip: `192.168.1.${sku.slice(3)}`, device: `AABBCCDDEEFF${sku.slice(1)}`, sku });
        push(sku, report);
      }
      const [projector, other] = dm2.getDevices();
      expect(projector.projectorBlock).toEqual([
        1, 57, 1, 1, 1, 1, 50, 1, 10, 1, 10, 100, 1, 50, 2, 0, 255, 0, 0, 0, 255,
      ]);
      expect(projector.pushReports).toEqual(expect.arrayContaining(["laser.power", "aurora.colors"]));
      expect(other.projectorBlock, "without the quirk the frames mean nothing").toBeUndefined();
      expect(reported, "nothing is written before the tree stands").toEqual([]);

      dm2.releaseHeldPushes();
      expect(reported).toEqual(["H7073"]);
      push("H7073", report.slice(0, 3));
      expect(reported, "a report with a missing frame changes nothing").toEqual(["H7073"]);
      expect(projector.projectorBlock).toHaveLength(21);
      push("H7073", report);
      expect(reported).toEqual(["H7073", "H7073"]);
    });

    it("a light that names its music mode teaches the datapoints it carries; before the tree stands the newest report waits", () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, pushRegistry(), new DeviceIdRegistry());
      dm2.handleLanDiscovery({ ip: "192.168.1.97", device: "AABBCCDDEEFF0097", sku: "H70B1" });
      const dev = dm2.getDevices()[0];
      const names = ["MeteorShower", "Crossing", "DreamColor", "FloatingMist", "Spectrum", "FallingSand"];
      dev.capabilities = [
        {
          type: "devices.capabilities.music_setting",
          instance: "musicMode",
          parameters: {
            dataType: "STRUCT",
            fields: [
              { fieldName: "musicMode", options: names.map((name, i) => ({ name, value: i + 1 })) },
              { fieldName: "sensitivity", range: { min: 0, max: 100, precision: 1 } },
              { fieldName: "autoColor" },
            ],
          },
        } as never,
      ];
      const reported: unknown[] = [];
      dm2.onMusicReport = (d, report) => reported.push([d.sku, report]);
      const push = (command: string[], onOff = 1): void =>
        dm2.handleMqttStatus({ sku: "H70B1", device: dev.deviceId, cmd: "status", state: { onOff }, op: { command } });
      push(["qgUVAQAAAAAAAAAAAAAAAAAAALs="]); // colour mode
      expect(dev.pushReports).toEqual(["control.power"]);
      push(["qgUTZmMAAP8AAAAAAAAAAAAAAEY="], 0);
      push(["qgUTZmMAAP8AAAAAAAAAAAAAAEY="]);
      // Dream Color has no colour field, so this light never confirms the colour choice
      expect(dev.pushReports).toEqual(["control.power", "music.music_mode", "music.music_sensitivity"]);
      expect(reported).toEqual([]);

      const lit = ["H70B1", { mode: "3", sensitivity: 99, lit: true }];
      dm2.handleLanDiscovery({ ip: "192.168.1.98", device: "AABBCCDDEEFF0098", sku: "H6160" }); // reported no music
      dm2.releaseHeldPushes();
      expect(reported).toEqual([lit]);
      push(["qgUTZmMAAP8AAAAAAAAAAAAAAEY="], 0);
      expect(reported).toEqual([lit, ["H70B1", { mode: "3", sensitivity: 99, lit: false }]]);
    });

    it("a push that arrives before the state tree exists is held — and applied once the tree is released, newest packet only", () => {
      // Same device as above, but the adapter has not finished its state
      // creation yet (stateTreeReady is false — the default). Applying the
      // push now would write filter_life_time into control.* (no channel known
      // yet) and warn "has no existing object". Dropping it would lose the
      // device's only live word if the start-up seed read fails.
      const dm2 = new DeviceManager(mockLog, mockTimers, pushRegistry(), new DeviceIdRegistry());
      dm2.handleLanDiscovery({ ip: "192.168.1.98", device: "AABBCCDDEEFF0098", sku: "H7127" });
      const dev = dm2.getDevices()[0];
      dev.type = "devices.types.air_purifier";
      dev.lanIp = undefined;
      dev.capabilities = [{ type: "devices.capabilities.property", instance: "filterLifeTime" }];
      const received: unknown[] = [];
      dm2.setOnCloudCapabilities((_, caps) =>
        caps.forEach(c => received.push({ instance: c.instance, value: c.state?.value })),
      );
      const packet = (frame: string): never =>
        ({
          sku: "H7127",
          device: "AABBCCDDEEFF0098",
          cmd: "status",
          transaction: "o_1789018372832",
          state: { onOff: 0 },
          op: { command: [frame] },
        }) as never;
      dm2.handleMqttStatus(packet("qhkA//8GAEgAAAAAAAAAAAAAAP0=")); // filter 72 %
      dm2.handleMqttStatus(packet("qhkA//8GAEkAAAAAAAAAAAAAAPw=")); // filter 73 % — the newer one
      expect(received, "nothing is written before the tree exists").toEqual([]);
      expect(dev.state.power, "the packet's own onOff is applied regardless").toBe(false);

      dm2.releaseHeldPushes();
      expect(received, "the last held packet is applied on release, not both").toEqual([
        { instance: "filterLifeTime", value: 73 },
      ]);

      dm2.releaseHeldPushes();
      expect(received, "a second release applies nothing — the hold is cleared").toHaveLength(1);

      dm2.handleMqttStatus(packet("qhkA//8GAEgAAAAAAAAAAAAAAP0="));
      expect(received, "after the release a push is applied immediately").toHaveLength(2);
    });
  });

  describe("handleMqttStatus — edge cases", () => {
    function setupDevice(): void {
      const lanDevice: LanDevice = {
        ip: "192.168.1.100",
        device: "AABBCCDDEEFF0011",
        sku: "H6160",
      };
      dm.handleLanDiscovery(lanDevice);
    }

    it("should handle partial state update (power only)", () => {
      setupDevice();
      let updatedState: Partial<DeviceState> | null = null;
      dm.setCallbacks({
        onUpdate: (_dev, state) => {
          updatedState = state;
        },
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });

      dm.handleMqttStatus({
        sku: "H6160",
        device: "AABBCCDDEEFF0011",
        state: { onOff: 0 },
      });
      expect(updatedState).not.toBeNull();
      expect(updatedState!.power).toBe(false);
      expect(updatedState!.brightness).toBeUndefined();
      expect(updatedState!.colorRgb).toBeUndefined();
    });

    it("should handle color temperature from MQTT", () => {
      setupDevice();
      let updatedState: Partial<DeviceState> | null = null;
      dm.setCallbacks({
        onUpdate: (_dev, state) => {
          updatedState = state;
        },
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });

      dm.handleMqttStatus({
        sku: "H6160",
        device: "AABBCCDDEEFF0011",
        state: { colorTemInKelvin: 5000 },
      });
      expect(updatedState!.colorTemperature).toBe(5000);
    });

    it("should set mqtt channel to true on status update", () => {
      setupDevice();
      dm.setCallbacks({
        onUpdate: () => {},
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });

      dm.handleMqttStatus({
        sku: "H6160",
        device: "AABBCCDDEEFF0011",
        state: { onOff: 1 },
      });

      const device = dm.getDevices()[0];
      expect(device.channels.mqtt).toBe(true);
    });

    it("should handle empty state object", () => {
      setupDevice();
      let updatedState: Partial<DeviceState> | null = null;
      dm.setCallbacks({
        onUpdate: (_dev, state) => {
          updatedState = state;
        },
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });

      dm.handleMqttStatus({
        sku: "H6160",
        device: "AABBCCDDEEFF0011",
      });
      // For Lights, handleMqttStatus no longer carries online=true — MQTT-push
      // is not a valid info.online source (broker buffering risk). The callback
      // still fires (other state could be updated) but with an empty/sparse
      // state object when nothing else came in.
      expect(updatedState).not.toBeNull();
      expect(updatedState!.online).toBeUndefined();
    });

    it("should coerce string brightness from spoofed Govee push", () => {
      setupDevice();
      let updatedState: Partial<DeviceState> | null = null;
      dm.setCallbacks({
        onUpdate: (_dev, state) => {
          updatedState = state;
        },
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });
      // Govee occasionally sends `brightness: "50"` (string) — the adapter must
      // coerce it to 50 (number) via coerceFiniteNumber and not propagate the
      // string unchanged into the number-typed state.
      dm.handleMqttStatus({
        sku: "H6160",
        device: "AABBCCDDEEFF0011",
        state: { brightness: "50" as unknown as number },
      });
      expect(updatedState).not.toBeNull();
      expect(updatedState!.brightness).toBe(50);
      expect(typeof updatedState!.brightness).toBe("number");
    });

    it("should drop completely garbage brightness (NaN, object, null)", () => {
      setupDevice();
      let updatedState: Partial<DeviceState> | null = null;
      dm.setCallbacks({
        onUpdate: (_dev, state) => {
          updatedState = state;
        },
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });
      dm.handleMqttStatus({
        sku: "H6160",
        device: "AABBCCDDEEFF0011",
        state: { brightness: "NaN" as unknown as number, onOff: "garbage" as unknown as number },
      });
      // Lights: MQTT-push does not write online (LAN-only resolver owns it).
      // Garbage brightness/power are still rejected by coerce — both undefined.
      expect(updatedState).not.toBeNull();
      expect(updatedState!.online).toBeUndefined();
      expect(updatedState!.brightness).toBeUndefined();
      expect(updatedState!.power).toBeUndefined();
    });

    it("should drop colorTemInKelvin=0 (Govee 'no colortemp mode' marker)", () => {
      setupDevice();
      let updatedState: Partial<DeviceState> | null = null;
      dm.setCallbacks({
        onUpdate: (_dev, state) => {
          updatedState = state;
        },
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });
      dm.handleMqttStatus({
        sku: "H6160",
        device: "AABBCCDDEEFF0011",
        state: { colorTemInKelvin: 0 },
      });
      expect(updatedState).not.toBeNull();
      expect(updatedState!.colorTemperature).toBeUndefined();
    });
  });

  describe("handleLanStatus — edge cases", () => {
    function setupDevice(): void {
      const lanDevice: LanDevice = {
        ip: "192.168.1.100",
        device: "AABBCCDDEEFF0011",
        sku: "H6160",
      };
      dm.handleLanDiscovery(lanDevice);
    }

    it("should handle zero brightness", () => {
      setupDevice();
      let updatedState: Partial<DeviceState> | null = null;
      dm.setCallbacks({
        onUpdate: (_dev, state) => {
          updatedState = state;
        },
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });

      dm.handleLanStatus("192.168.1.100", {
        onOff: 1,
        brightness: 0,
        color: { r: 0, g: 0, b: 0 },
        colorTemInKelvin: 0,
      });
      expect(updatedState!.brightness).toBe(0);
    });

    it("should handle colorTemInKelvin 0 as no color temp", () => {
      setupDevice();
      let updatedState: Partial<DeviceState> | null = null;
      dm.setCallbacks({
        onUpdate: (_dev, state) => {
          updatedState = state;
        },
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });

      dm.handleLanStatus("192.168.1.100", {
        onOff: 1,
        brightness: 50,
        color: { r: 255, g: 0, b: 0 },
        colorTemInKelvin: 0,
      });
      // colorTemInKelvin 0 means RGB mode: the colour temperature datapoint has no value (GV-32), never its old one
      expect(updatedState!.colorTemperature).toBeNull();
      expect(updatedState!.colorRgb).toBe("#ff0000");
    });
  });

  describe("sendCommand — DIY scene", () => {
    it("goes through the API, also on a light with a LAN address and a library entry of that name", async () => {
      const lanTracker = createCallTracker();
      dm.setLanClient({
        sendPtReal: lanTracker.track("sendPtReal"),
        requestStatus: (): void => undefined,
      } as any);
      const cloudTracker = createCallTracker();
      dm.setCloudClient({ controlDevice: cloudTracker.track("controlDevice") } as any);

      const device = createTestDevice({
        diyScenes: [{ name: "MyDIY", value: { id: 100, paramId: "xyz" } }],
        diyLibrary: [{ name: "MyDIY", diyCode: 50, scenceParam: "ABCD" }],
      });
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);

      await dm.sendCommand(device, "diyScene", "1");
      expect(lanTracker.calls).toEqual([]);
      expect(cloudTracker.calls).toHaveLength(1);
      expect(cloudTracker.calls[0].args.at(-1)).toEqual({ id: 100, paramId: "xyz" });
    });
  });

  describe("sendCommand — colorTemperature via LAN", () => {
    it("should route colorTemperature to LAN", async () => {
      const tracker = createCallTracker();
      const mockLan = {
        setPower: tracker.track("setPower"),
        setBrightness: tracker.track("setBrightness"),
        setColor: tracker.track("setColor"),
        setColorTemperature: tracker.track("setColorTemperature"),
        requestStatus: (): void => undefined,
      };
      dm.setLanClient(mockLan as any);

      const device = createTestDevice();
      (dm as any).devices.set("H6160_aabbccddeeff0011", device);

      await dm.sendCommand(device, "colorTemperature", 4500);
      expect(tracker.calls).toHaveLength(1);
      expect(tracker.calls[0].method).toBe("setColorTemperature");
      expect(tracker.calls[0].args).toEqual(["192.168.1.100", 4500]);
    });
  });

  describe("sendCommand — no channel available", () => {
    it("should warn when no channel is available", async () => {
      const warnings: string[] = [];
      const warnLog: ioBroker.Logger = {
        debug: () => {},
        info: () => {},
        warn: (msg: string) => {
          warnings.push(msg);
        },
        error: () => {},
        silly: () => {},
        level: "debug",
      };
      const noDm = new DeviceManager(warnLog, mockTimers, registry, new DeviceIdRegistry());

      const device = createTestDevice({
        lanIp: undefined,
        channels: { lan: false, mqtt: false, cloud: false },
      });
      (noDm as any).devices.set("H6160_aabbccddeeff0011", device);

      // A command with nowhere to go is REFUSED with the reason (F9, 2026-09-14)
      // — it used to resolve, and the caller acked it. The single warn is the
      // state-change router's; the manager itself stays quiet.
      await expect(noDm.sendCommand(device, "power", true)).rejects.toThrow(/No channel available/);
      expect(warnings).toHaveLength(0);
    });
  });

  describe("the diagnostics body", () => {
    it("should include all device data in diagnostics export", async () => {
      const device = createTestDevice({
        sceneLibrary: [
          { name: "Sunset", sceneCode: 42, speedInfo: { supSpeed: true, speedIndex: 0, config: "[{},{}]" } },
        ],
        musicLibrary: [{ name: "Energic", musicCode: 1, mode: 0 }],
        diyLibrary: [{ name: "MyDIY", diyCode: 10 }],
      });

      // adapter, version and time come from the fleet frame (ReportJobs) — the collector builds the body
      const result = await dm.getDiagnostics().generate(device, "1.0.1");
      expect((result.device as any).sku).toBe("H6160");
      expect((result.device as any).channels).toEqual({ lan: true, mqtt: true, cloud: true });
      expect((result.scenes as any).count).toBe(2);
      // the names stand in the entries — a second list of them was a copy (#57)
      expect((result.scenes as any).entries.map((e: { name: string }) => e.name)).toEqual(["Sunset", "Rainbow"]);
      expect((result.scenes as any).names).toBeUndefined();
      expect((result.sceneLibrary as any).count).toBe(1);
      // v2.9.1 — sceneLibrary now exports full entries (incl. scenceParam +
      // speedInfo). Old shape projected `speedSupported: boolean` only.
      expect((result.sceneLibrary as any).entries[0].speedInfo.supSpeed).toBe(true);
      expect((result.musicLibrary as any).count).toBe(1);
      expect((result.diyLibrary as any).count).toBe(1);
      expect(result.quirks).toBeNull(); // H6160 has no quirks
      expect(result.state).toEqual({ online: true });
    });

    it("should include quirks for known SKU", async () => {
      const device = createTestDevice({ sku: "H6141" });
      const result = await dm.getDiagnostics().generate(device, "1.0.1");
      expect((result.quirks as any).brokenPlatformApi).toBe(true);
    });
  });

  describe("toCloudValue — bounds checks", () => {
    const device = createTestDevice();

    // Until 2.40.0 every one of these handed the raw value on to Govee (N21).
    it("refuses a NaN diyScene index", () => {
      expect(() => (dm as any).commandRouter.toCloudValue(device, "diyScene", "abc")).toThrow("invalid scene index");
    });

    it("refuses a zero snapshot index", () => {
      expect(() => (dm as any).commandRouter.toCloudValue(device, "snapshot", "0")).toThrow("invalid snapshot index");
    });

    it("refuses an out-of-range snapshot index", () => {
      expect(() => (dm as any).commandRouter.toCloudValue(device, "snapshot", "999")).toThrow("invalid snapshot index");
    });

    it("refuses an invalid segment index", () => {
      expect(() => (dm as any).commandRouter.toCloudValue(device, "segmentColor:-1", "#ff0000")).toThrow(
        "invalid segment index",
      );
    });

    it("refuses a NaN segment brightness index", () => {
      expect(() => (dm as any).commandRouter.toCloudValue(device, "segmentBrightness:abc", 50)).toThrow(
        "invalid segment index",
      );
    });
  });

  describe("parseMqttSegmentData", () => {
    it("a single lit segment stays — the filler rule needs a segment before it to compare with", () => {
      const packet = buildAaA5Packet(1, [
        [50, 10, 10, 10],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
      ]);
      expect(parseMqttSegmentData([packet]).segments).toEqual([{ index: 0, brightness: 50, r: 10, g: 10, b: 10 }]);
    });

    it("reads at most 512 entries of op.command — a packet behind them is not looked at (SEC-GC1)", () => {
      const packet = buildAaA5Packet(1, [
        [100, 255, 0, 0],
        [50, 0, 255, 0],
        [75, 0, 0, 255],
        [1, 128, 128, 128],
      ]);
      expect(parseMqttSegmentData([...Array<string>(511).fill(""), packet]).segments).toHaveLength(4);
      expect(parseMqttSegmentData([...Array<string>(512).fill(""), packet]).segments).toHaveLength(0);
    });

    it("rejects a packet whose XOR checksum does not match (spoofed / corrupt)", () => {
      const good = buildAaA5Packet(1, [
        [100, 255, 0, 0],
        [50, 0, 255, 0],
        [75, 0, 0, 255],
        [1, 128, 128, 128],
      ]);
      expect(parseMqttSegmentData([good]).segments).toHaveLength(4);

      // Flip the checksum byte only — everything else stays a valid packet, so
      // an unchecked parser would happily persist a wrong segment count.
      const bytes = Buffer.from(good, "base64");
      bytes[19] = bytes[19] ^ 0xff;
      expect(parseMqttSegmentData([bytes.toString("base64")]).segments).toHaveLength(0);

      // A flipped payload byte invalidates the checksum too.
      const tampered = Buffer.from(good, "base64");
      tampered[5] = tampered[5] ^ 0x0f;
      expect(parseMqttSegmentData([tampered.toString("base64")]).segments).toHaveLength(0);
    });

    it("should parse single AA A5 packet with 4 segments", () => {
      const pkt = buildAaA5Packet(1, [
        [100, 255, 0, 0], // seg 0: brightness 100, red
        [50, 0, 255, 0], // seg 1: brightness 50, green
        [75, 0, 0, 255], // seg 2: brightness 75, blue
        [1, 128, 128, 128], // seg 3: brightness 1 (not padding), grey
      ]);
      const result = parseMqttSegmentData([pkt]).segments;
      expect(result).toHaveLength(4);
      expect(result[0]).toEqual({ index: 0, brightness: 100, r: 255, g: 0, b: 0 });
      expect(result[1]).toEqual({ index: 1, brightness: 50, r: 0, g: 255, b: 0 });
      expect(result[2]).toEqual({ index: 2, brightness: 75, r: 0, g: 0, b: 255 });
      expect(result[3]).toEqual({ index: 3, brightness: 1, r: 128, g: 128, b: 128 });
    });

    it("should parse multiple packets and compute correct segment indices", () => {
      const pkt1 = buildAaA5Packet(1, [
        [100, 255, 0, 0],
        [100, 0, 255, 0],
        [100, 0, 0, 255],
        [100, 255, 255, 0],
      ]);
      const pkt2 = buildAaA5Packet(2, [
        [80, 10, 20, 30],
        [60, 40, 50, 60],
        [40, 70, 80, 90],
        [20, 100, 110, 120],
      ]);
      const result = parseMqttSegmentData([pkt1, pkt2]).segments;
      expect(result).toHaveLength(8);
      // Packet 2 starts at segment index 4
      expect(result[4]).toEqual({ index: 4, brightness: 80, r: 10, g: 20, b: 30 });
      expect(result[7]).toEqual({ index: 7, brightness: 20, r: 100, g: 110, b: 120 });
    });

    it("dedupes/caps packets so a flood can't explode the segments list (SEC-GC1)", () => {
      const nz: [number, number, number, number] = [100, 10, 20, 30]; // non-zero → not trailing-trimmed
      const dup = buildAaA5Packet(1, [nz, nz, nz, nz]);
      const flood = Array.from({ length: 5000 }, () => dup); // 5000 duplicate packet-1's
      const result = parseMqttSegmentData(flood).segments;
      expect(result.length).toBeLessThanOrEqual(20); // deduped, not 5000×4
      expect(result).toHaveLength(4); // one packet-1 = 4 segments
    });

    it("still parses all 5 distinct packets after the dedupe/cap (SEC-GC1 no regression)", () => {
      const nz: [number, number, number, number] = [50, 1, 2, 3];
      const msg = [1, 2, 3, 4, 5].map(n => buildAaA5Packet(n, [nz, nz, nz, nz]));
      expect(parseMqttSegmentData(msg).segments).toHaveLength(20);
    });

    it("should trim trailing all-zero padding slots from the final packet", () => {
      // Packet with 2 real segments + 2 padding slots (Govee often pads
      // a short final packet to 4 slots with zero bytes). The parser
      // must NOT advertise 4 segments here — only 2.
      const pkt = buildAaA5Packet(1, [
        [100, 255, 0, 0],
        [50, 0, 255, 0],
        [0, 0, 0, 0], // padding
        [0, 0, 0, 0], // padding
      ]);
      const result = parseMqttSegmentData([pkt]).segments;
      expect(result).toHaveLength(2);
      expect(result[0].index).toBe(0);
      expect(result[1].index).toBe(1);
    });

    it("should keep zero-slots that have real data AFTER them", () => {
      // A lit segment followed by an unlit (genuine) segment followed
      // by a lit one — the middle zero slot must not be trimmed.
      const pkt = buildAaA5Packet(1, [
        [100, 255, 0, 0],
        [0, 0, 0, 0], // genuine off segment
        [100, 0, 255, 0],
        [1, 128, 128, 128], // non-padding last
      ]);
      const result = parseMqttSegmentData([pkt]).segments;
      expect(result).toHaveLength(4);
      expect(result[1]).toEqual({ index: 1, brightness: 0, r: 0, g: 0, b: 0 });
    });

    it("should ignore non-AA-A5 packets", () => {
      const modeBytes = new Uint8Array(20);
      modeBytes[0] = 0xaa;
      modeBytes[1] = 0x05;
      modeBytes[2] = 0x15;
      const modePkt = Buffer.from(modeBytes).toString("base64");

      const segPkt = buildAaA5Packet(1, [
        [100, 255, 0, 0],
        [50, 0, 255, 0],
        [75, 128, 128, 128],
        [1, 1, 1, 1],
      ]);
      const result = parseMqttSegmentData([modePkt, segPkt]).segments;
      expect(result).toHaveLength(4);
      expect(result[0].index).toBe(0);
    });

    it("should return empty array for empty commands", () => {
      const result = parseMqttSegmentData([]).segments;
      expect(result).toHaveLength(0);
    });

    it("should skip packets with invalid packet number", () => {
      const bytes = new Uint8Array(20);
      bytes[0] = 0xaa;
      bytes[1] = 0xa5;
      bytes[2] = 6; // invalid: must be 1-5
      const pkt = Buffer.from(bytes).toString("base64");
      const result = parseMqttSegmentData([pkt]).segments;
      expect(result).toHaveLength(0);
    });

    it("should skip packets shorter than 20 bytes", () => {
      const shortBytes = new Uint8Array(10);
      shortBytes[0] = 0xaa;
      shortBytes[1] = 0xa5;
      shortBytes[2] = 1;
      const pkt = Buffer.from(shortBytes).toString("base64");
      const result = parseMqttSegmentData([pkt]).segments;
      expect(result).toHaveLength(0);
    });

    it("should decode all 5 packets for a 20-segment strip", () => {
      // 0x64 = 100 decimal brightness, warm white: FF CA 91
      const pkts = [];
      for (let p = 1; p <= 5; p++) {
        pkts.push(
          buildAaA5Packet(p, [
            [0x64, 0xff, 0xca, 0x91],
            [0x64, 0xff, 0xca, 0x91],
            [0x64, 0xff, 0xca, 0x91],
            [0x64, 0xff, 0xca, 0x91],
          ]),
        );
      }
      const result = parseMqttSegmentData(pkts).segments;
      expect(result).toHaveLength(20);
      expect(result[0].index).toBe(0);
      expect(result[19].index).toBe(19);
      for (const seg of result) {
        expect(seg.brightness).toBe(100);
        expect(seg.r).toBe(255);
        expect(seg.g).toBe(202);
        expect(seg.b).toBe(145);
      }
    });

    // Drift guards — MQTT payload structure could change unexpectedly.
    it("should return [] for non-array commands input", () => {
      const result = parseMqttSegmentData(null as unknown as string[]).segments;
      expect(result).toEqual([]);
    });

    it("should return [] for undefined commands input", () => {
      const result = parseMqttSegmentData(undefined as unknown as string[]).segments;
      expect(result).toEqual([]);
    });

    it("should return [] for object instead of array", () => {
      const result = parseMqttSegmentData({} as unknown as string[]).segments;
      expect(result).toEqual([]);
    });

    it("should skip non-string entries in commands array", () => {
      const goodPkt = buildAaA5Packet(1, [
        [0x50, 0xff, 0x00, 0x00],
        [0x10, 0x00, 0xff, 0x00],
        [0x10, 0x00, 0x00, 0xff],
        [0x10, 0xff, 0xff, 0x00],
      ]);
      const result = parseMqttSegmentData([
        null as unknown as string,
        42 as unknown as string,
        goodPkt,
        {} as unknown as string,
      ]).segments;
      expect(result.length).toBe(4);
      expect(result[0].index).toBe(0);
      expect(result[0].r).toBe(255);
    });

    it("strips a >100 padding slot and reports complete (H6076: 7 real + 1 junk)", () => {
      // The H6076 has 7 segments; the 8th slot in packet 2 is filler with an
      // impossible brightness (0x92 = 146). It must be stripped and the result
      // flagged complete — the device ended its list, so 7 is authoritative.
      const real: [number, number, number, number] = [100, 255, 206, 146];
      const pkt1 = buildAaA5Packet(1, [real, real, real, real]);
      const pkt2 = buildAaA5Packet(2, [real, real, real, [146, 100, 100, 100]]);
      const { segments, complete } = parseMqttSegmentData(inStatusReport([pkt1, pkt2]));
      expect(segments).toHaveLength(7);
      expect(segments[6].index).toBe(6);
      expect(complete).toBe(true);
      // The same packets without the surrounding report prove nothing about the end.
      expect(parseMqttSegmentData([pkt1, pkt2]).complete).toBe(false);
    });

    it("does NOT strip a >100 slot mid-list — trailing-only (no mid-list filter)", () => {
      const pkt = buildAaA5Packet(1, [
        [100, 1, 2, 3],
        [146, 4, 5, 6], // impossible brightness in the MIDDLE — must stay
        [100, 7, 8, 9],
        [50, 10, 11, 12], // valid trailing → nothing gets stripped
      ]);
      const { segments, complete } = parseMqttSegmentData([pkt]);
      expect(segments).toHaveLength(4);
      expect(segments[1].brightness).toBe(146);
      expect(complete).toBe(false); // nothing stripped → not authoritative
    });

    it("reports NOT complete for a full packet with no padding (may be truncated)", () => {
      const pkt = buildAaA5Packet(1, [
        [100, 1, 1, 1],
        [100, 2, 2, 2],
        [100, 3, 3, 3],
        [100, 4, 4, 4],
      ]);
      const { segments, complete } = parseMqttSegmentData([pkt]);
      expect(segments).toHaveLength(4);
      expect(complete).toBe(false);
    });
  });

  describe("handleMqttStatus — segment state sync", () => {
    it("should call onMqttSegmentUpdate when op.command contains AA A5 packets", () => {
      const lanDevice: LanDevice = { ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H6160" };
      dm.handleLanDiscovery(lanDevice);

      // Match segmentCount to what this packet reports (2), so the push takes
      // the per-segment-sync path rather than a count change (which would skip
      // the sync to rebuild first — that path has its own dedicated tests).
      const device = dm.getDevices()[0];
      device.segmentCount = 2;

      // The state after the start: the tree exists, a push goes straight through.
      dm.releaseHeldPushes();
      let segmentUpdates: MqttSegmentData[] | null = null;
      dm.setCallbacks({
        onUpdate: () => {},
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });
      dm.onMqttSegmentUpdate = (_dev, segs) => {
        segmentUpdates = segs;
      };

      // Build an AA A5 packet
      const bytes = new Uint8Array(20);
      bytes[0] = 0xaa;
      bytes[1] = 0xa5;
      bytes[2] = 1;
      bytes[3] = 100;
      bytes[4] = 255;
      bytes[5] = 0;
      bytes[6] = 0; // seg 0
      bytes[7] = 50;
      bytes[8] = 0;
      bytes[9] = 255;
      bytes[10] = 0; // seg 1
      let xor = 0;
      for (let i = 0; i < 19; i++) {
        xor ^= bytes[i];
      }
      bytes[19] = xor;
      const pkt = Buffer.from(bytes).toString("base64");

      dm.handleMqttStatus({
        sku: "H6160",
        device: "AABBCCDDEEFF0011",
        state: { onOff: 1 },
        op: { command: [pkt] },
      });

      expect(segmentUpdates).not.toBeNull();
      // Trailing zero slots (slots 2-3) are trimmed as packet padding.
      expect(segmentUpdates).toHaveLength(2);
      expect(segmentUpdates![0]).toEqual({ index: 0, brightness: 100, r: 255, g: 0, b: 0 });
      expect(segmentUpdates![1]).toEqual({ index: 1, brightness: 50, r: 0, g: 255, b: 0 });
    });

    it("should discover segmentCount and call onSegmentCountChanged on first AA A5", () => {
      const lanDevice: LanDevice = { ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H6160" };
      dm.handleLanDiscovery(lanDevice);
      // Device starts with segmentCount undefined — LAN-only, no Cloud data yet

      let grownDevice: GoveeDevice | null = null;
      dm.setCallbacks({
        onUpdate: () => {},
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });
      dm.onSegmentCountChanged = d => {
        grownDevice = d;
      };
      dm.onMqttSegmentUpdate = () => {
        /* we're testing the bump path */
      };

      // Single AA A5 packet with 2 visible segments
      const bytes = new Uint8Array(20);
      bytes[0] = 0xaa;
      bytes[1] = 0xa5;
      bytes[2] = 1;
      bytes[3] = 100;
      bytes[4] = 255;
      bytes[5] = 0;
      bytes[6] = 0; // seg 0
      bytes[7] = 50;
      bytes[8] = 0;
      bytes[9] = 255;
      bytes[10] = 0; // seg 1
      let xor = 0;
      for (let i = 0; i < 19; i++) {
        xor ^= bytes[i];
      }
      bytes[19] = xor;
      const pkt = Buffer.from(bytes).toString("base64");

      dm.handleMqttStatus({
        sku: "H6160",
        device: "AABBCCDDEEFF0011",
        op: { command: [pkt] },
      });

      expect(grownDevice).not.toBeNull();
      expect(dm.getDevices()[0].segmentCount).toBe(2);
    });

    it("should grow segmentCount when MQTT reports more than Cloud said", () => {
      const lanDevice: LanDevice = { ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H61BE" };
      dm.handleLanDiscovery(lanDevice);
      const device = dm.getDevices()[0];
      // Cloud says 15, simulate that starting state
      device.segmentCount = 15;

      let grownDevice: GoveeDevice | null = null;
      dm.setCallbacks({
        onUpdate: () => {},
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });
      dm.onSegmentCountChanged = d => {
        grownDevice = d;
      };

      // Build 5 AA A5 packets = 20 segments total
      const packets: string[] = [];
      for (let p = 1; p <= 5; p++) {
        const b = new Uint8Array(20);
        b[0] = 0xaa;
        b[1] = 0xa5;
        b[2] = p;
        for (let slot = 0; slot < 4; slot++) {
          b[3 + slot * 4] = 50; // brightness
          b[3 + slot * 4 + 1] = 255; // r
        }
        let xor = 0;
        for (let i = 0; i < 19; i++) {
          xor ^= b[i];
        }
        b[19] = xor;
        packets.push(Buffer.from(b).toString("base64"));
      }

      dm.handleMqttStatus({
        sku: "H61BE",
        device: "AABBCCDDEEFF0011",
        op: { command: packets },
      });

      expect(grownDevice).not.toBeNull();
      expect(dm.getDevices()[0].segmentCount).toBe(20);
      // the report names who taught the count
      expect(dm.getDevices()[0].segmentCountOrigin).toBe("push");
    });

    it("a push that names more segments than the protocol addresses teaches nothing (56 slots, 19 packets carry 76)", () => {
      dm.handleLanDiscovery({ ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H61BE" });
      const device = dm.getDevices()[0];
      device.segmentCount = 15;
      const rebuilt: number[] = [];
      const written: number[] = [];
      dm.onSegmentCountChanged = d => {
        rebuilt.push(d.segmentCount!);
      };
      dm.onMqttSegmentUpdate = (_d, segments) => {
        written.push(segments.length);
      };
      const lit: [number, number, number, number] = [50, 255, 0, 0];
      const push = (packets: number): void =>
        dm.handleMqttStatus({
          sku: "H61BE",
          device: "AABBCCDDEEFF0011",
          op: { command: Array.from({ length: packets }, (_, i) => buildAaA5Packet(i + 1, [lit, lit, lit, lit])) },
        });

      push(15); // 60 slots
      push(19); // 76 slots
      expect(device.segmentCount).toBe(15);
      expect(rebuilt).toEqual([]);
      expect(written).toEqual([]);

      push(14); // 56 slots — the last count the protocol addresses
      expect(device.segmentCount).toBe(56);
      expect(rebuilt).toEqual([56]);
    });

    it("shrinks segmentCount when a COMPLETE push proves Cloud over-reported (H6076 15→7)", () => {
      const lanDevice: LanDevice = { ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H6076" };
      dm.handleLanDiscovery(lanDevice);
      dm.getDevices()[0].segmentCount = 15; // Cloud's lie for the H6076
      dm.setCallbacks({
        onUpdate: () => {},
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });
      let changed: GoveeDevice | null = null;
      dm.onSegmentCountChanged = d => {
        changed = d;
      };
      dm.onMqttSegmentUpdate = () => {};

      // 7 real segments (4 + 3) + a padding slot with brightness 146 > 100.
      const real: [number, number, number, number] = [100, 255, 206, 146];
      const pkt1 = buildAaA5Packet(1, [real, real, real, real]);
      const pkt2 = buildAaA5Packet(2, [real, real, real, [146, 100, 100, 100]]);

      dm.handleMqttStatus({ sku: "H6076", device: "AABBCCDDEEFF0011", op: { command: inStatusReport([pkt1, pkt2]) } });

      expect(changed).not.toBeNull();
      expect(dm.getDevices()[0].segmentCount).toBe(7);
    });

    it("does NOT shrink on an incomplete push — a 20-slot cap can't prove a 30-strip is only 20", () => {
      const lanDevice: LanDevice = { ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H61BE" };
      dm.handleLanDiscovery(lanDevice);
      dm.getDevices()[0].segmentCount = 30; // a genuine 30-segment strip
      dm.setCallbacks({
        onUpdate: () => {},
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });
      let changed: GoveeDevice | null = null;
      dm.onSegmentCountChanged = d => {
        changed = d;
      };
      dm.onMqttSegmentUpdate = () => {};

      // 5 full packets = 20 valid slots, NO padding → complete=false → grow-only.
      const packets = [1, 2, 3, 4, 5].map(p =>
        buildAaA5Packet(p, [
          [50, 255, 0, 0],
          [50, 255, 0, 0],
          [50, 255, 0, 0],
          [50, 255, 0, 0],
        ]),
      );

      dm.handleMqttStatus({ sku: "H61BE", device: "AABBCCDDEEFF0011", op: { command: packets } });

      expect(changed).toBeNull(); // must NOT rebuild — segments 20-29 would be deleted
      expect(dm.getDevices()[0].segmentCount).toBe(30);
    });

    it("a segmentCount quirk locks the count — even a complete packet can't change it", () => {
      const lanDevice: LanDevice = { ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H9999" };
      dm.handleLanDiscovery(lanDevice);
      dm.getDevices()[0].segmentCount = 5; // the quirk-locked value
      dm.setCallbacks({
        onUpdate: () => {},
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });
      let changed: GoveeDevice | null = null;
      dm.onSegmentCountChanged = d => {
        changed = d;
      };
      dm.onMqttSegmentUpdate = () => {};

      // A complete push reporting 7 real segments — would normally grow 5→7,
      // but the segmentCount quirk is a hard override and must win.
      const real: [number, number, number, number] = [100, 255, 206, 146];
      const pkt1 = buildAaA5Packet(1, [real, real, real, real]);
      const pkt2 = buildAaA5Packet(2, [real, real, real, [146, 100, 100, 100]]);

      dm.handleMqttStatus({ sku: "H9999", device: "AABBCCDDEEFF0011", op: { command: [pkt1, pkt2] } });

      expect(changed).toBeNull(); // quirk-locked — no rebuild
      expect(dm.getDevices()[0].segmentCount).toBe(5);
    });

    it("a light that is one surface has no segments, whatever the cache, a manual list or a report says (#126)", () => {
      dm.handleLanDiscovery({ ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H9997" });
      const lamp = dm.getDevices()[0];
      lamp.segmentCount = 15;
      lamp.manualSegments = [0, 1, 2];
      const seen: string[] = [];
      dm.onSegmentCountChanged = () => seen.push("count");
      dm.onMqttSegmentUpdate = () => seen.push("segments");
      dm.releaseHeldPushes();
      const real: [number, number, number, number] = [100, 255, 206, 146];
      const page = buildAaA5Packet(1, [real, real, real, real]);

      dm.handleMqttStatus({ sku: "H9997", device: "AABBCCDDEEFF0011", op: { command: [page] } });

      expect(seen).toEqual([]);
      expect(lamp.pushReports ?? []).not.toContain("segments");
      expect(dm.syncSegmentCount(lamp)).toBe(0);
      expect(dm.physicalSegmentCount(lamp)).toBe(0);
    });

    it("a report about nothing but segments the user marked as cut off says nothing", () => {
      dm.handleLanDiscovery({ ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H9998" });
      const strip = dm.getDevices()[0];
      strip.segmentCount = 15;
      strip.manualMode = true;
      const seen: number[][] = [];
      dm.onMqttSegmentUpdate = (_, segments) => seen.push(segments.map(s => s.index));
      dm.releaseHeldPushes();
      const real: [number, number, number, number] = [100, 255, 206, 146];
      const page = buildAaA5Packet(1, [real, real, real, real]);
      for (const kept of [[1, 9], [9]]) {
        strip.manualSegments = kept;
        dm.handleMqttStatus({ sku: "H9998", device: "AABBCCDDEEFF0011", op: { command: [page] } });
      }
      expect(seen).toEqual([[1]]);
    });

    it("a quirk resolveSegmentCount ignores (past the bitmask) locks nothing — one validity rule (YAGNI-6)", () => {
      const lanDevice: LanDevice = { ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H9998" };
      dm.handleLanDiscovery(lanDevice);
      dm.getDevices()[0].segmentCount = 5;
      dm.setCallbacks({
        onUpdate: () => {},
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });
      let changed: GoveeDevice | null = null;
      dm.onSegmentCountChanged = d => {
        changed = d;
      };
      dm.onMqttSegmentUpdate = () => {};
      expect(resolveSegmentCount({ sku: "H9998", segmentCount: 5 } as GoveeDevice)).toBe(5);

      const real: [number, number, number, number] = [100, 255, 206, 146];
      const pkt1 = buildAaA5Packet(1, [real, real, real, real]);
      const pkt2 = buildAaA5Packet(2, [real, real, real, [146, 100, 100, 100]]);
      dm.handleMqttStatus({ sku: "H9998", device: "AABBCCDDEEFF0011", op: { command: [pkt1, pkt2] } });

      expect(changed).not.toBeNull(); // the push grows the strip like on any device without a quirk
      expect(dm.getDevices()[0].segmentCount).toBe(7);
    });

    it("resolveSegmentCount: a segmentCount quirk hard-overrides a cached value", () => {
      expect(resolveSegmentCount({ sku: "H9999", segmentCount: 15 } as GoveeDevice)).toBe(5);
    });

    it("resolveSegmentCount: without a quirk, falls back to the cached value", () => {
      expect(resolveSegmentCount({ sku: "H61BE", segmentCount: 12 } as GoveeDevice)).toBe(12);
    });

    it("resolveSegmentCount: a learned/lowered count wins over Cloud caps (no shrink→rebuild flip-flop)", () => {
      // After a downward correction device.segmentCount=7 while the Cloud caps
      // still advertise 15. The rebuild (state-manager) consumes resolveSegmentCount,
      // which must return 7 — not re-derive 15 — else every status packet would
      // shrink-then-rebuild-to-15 forever, churning the state tree.
      const device = {
        sku: "H61BE",
        segmentCount: 7,
        capabilities: [
          {
            type: "devices.capabilities.segment_color_setting",
            instance: "segmentedBrightness",
            parameters: { fields: [{ fieldName: "segment", elementRange: { min: 0, max: 14 } }] },
          },
        ],
      } as unknown as GoveeDevice;
      expect(resolveSegmentCount(device)).toBe(7);
    });

    it("holds segment values that arrive before the state tree exists — the newest per segment is applied on release", () => {
      dm.handleLanDiscovery({ ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H61BE" });
      dm.getDevices()[0].segmentCount = 8;
      const received: Array<[number, number]> = [];
      dm.onMqttSegmentUpdate = (_dev, segs) =>
        received.push(...segs.map((s): [number, number] => [s.index, s.brightness]));
      const packet = (packetNum: number, brightness: number): string => {
        const bytes = Buffer.alloc(20);
        bytes.set([0xaa, 0xa5, packetNum]);
        for (let slot = 0; slot < 4; slot++) {
          bytes.set([brightness, 255, 0, 0], 3 + slot * 4);
        }
        bytes[19] = bytes.subarray(0, 19).reduce((x, b) => x ^ b, 0);
        return bytes.toString("base64");
      };
      const push = (...command: string[]): void =>
        dm.handleMqttStatus({ sku: "H61BE", device: "AABBCCDDEEFF0011", op: { command } });
      push(packet(1, 40), packet(2, 40));
      push(packet(2, 60)); // a push can carry one packet alone (#49)
      expect(received, "nothing is written before the tree exists").toEqual([]);

      dm.releaseHeldPushes();
      expect(received).toEqual([
        [0, 40],
        [1, 40],
        [2, 40],
        [3, 40],
        [4, 60],
        [5, 60],
        [6, 60],
        [7, 60],
      ]);

      received.length = 0;
      dm.releaseHeldPushes();
      expect(received, "a second release applies nothing").toEqual([]);
      push(packet(1, 80));
      expect(received, "after the release a push is applied immediately").toHaveLength(4);
    });

    it("should not call onMqttSegmentUpdate when no AA A5 packets in command", () => {
      const lanDevice: LanDevice = { ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H6160" };
      dm.handleLanDiscovery(lanDevice);
      const device = dm.getDevices()[0];
      device.segmentCount = 15;

      let called = false;
      dm.setCallbacks({
        onUpdate: () => {},
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });
      dm.onMqttSegmentUpdate = () => {
        called = true;
      };

      // AA 05 mode packet (not AA A5)
      const bytes = new Uint8Array(20);
      bytes[0] = 0xaa;
      bytes[1] = 0x05;
      bytes[2] = 0x15;
      const pkt = Buffer.from(bytes).toString("base64");

      dm.handleMqttStatus({
        sku: "H6160",
        device: "AABBCCDDEEFF0011",
        op: { command: [pkt] },
      });

      expect(called).toBe(false);
    });
  });
});

describe("resolveSegmentCount", () => {
  function segCap(instance: string, segmentMax: number): CloudCapability {
    return {
      type: "devices.capabilities.segment_color_setting",
      instance,
      parameters: {
        dataType: "STRUCT",
        fields: [
          {
            fieldName: "segment",
            dataType: "Array",
            elementRange: { min: 0, max: segmentMax },
          },
        ],
      },
    };
  }

  function deviceWith(caps: CloudCapability[], segmentCount?: number): GoveeDevice {
    return {
      sku: "H6160",
      deviceId: "AABBCCDDEEFF0011",
      name: "T",
      type: "devices.types.light",
      capabilities: caps,
      scenes: [],
      diyScenes: [],
      snapshots: [],
      sceneLibrary: [],
      musicLibrary: [],
      diyLibrary: [],
      skuFeatures: null,
      segmentCount,
      state: { online: true },
      channels: { lan: false, mqtt: false, cloud: false },
    };
  }

  it("returns device.segmentCount when already set (cache wins)", () => {
    const device = deviceWith([segCap("segmentedColorRgb", 14)], 20);
    expect(resolveSegmentCount(device)).toBe(20);
  });

  it("ignores a Cloud capability advertising more slots than the protocol has (API boundary)", () => {
    // A lying capability is a malformed field, not a bigger strip.
    expect(resolveSegmentCount(deviceWith([segCap("segmentedColorRgb", 4999), segCap("segmentedBrightness", 9)]))).toBe(
      10,
    );
    expect(resolveSegmentCount(deviceWith([segCap("segmentedColorRgb", 4999)]))).toBe(0);
  });

  it("ignores an implausible stored count (corrupt cache) and falls back to the capabilities", () => {
    const device = deviceWith([segCap("segmentedColorRgb", 14)], 1_000_000_000);
    expect(resolveSegmentCount(device)).toBe(15);
  });

  it("plausibleSegmentCount accepts 1..56 and rejects everything else", () => {
    expect(plausibleSegmentCount(1)).toBe(1);
    expect(plausibleSegmentCount(56)).toBe(56);
    for (const bad of [0, -1, 57, 1_000_000_000, 2.5, NaN, Infinity, "5", null, undefined]) {
      expect(plausibleSegmentCount(bad)).toBeUndefined();
    }
  });

  it("returns 0 when no segment capability and no learned count", () => {
    const device = deviceWith([]);
    expect(resolveSegmentCount(device)).toBe(0);
  });

  it("uses min of positive capability counts (H70D1: brightness=10, colorRgb=15 → 10)", () => {
    // This is the Icicle-lights case — one cap honest, other inflated.
    const device = deviceWith([
      segCap("segmentedBrightness", 9), // 10 segments
      segCap("segmentedColorRgb", 14), // 15 segments (lie)
    ]);
    expect(resolveSegmentCount(device)).toBe(10);
  });

  it("ignores caps without positive count", () => {
    const device = deviceWith([
      segCap("segmentedBrightness", -1), // 0 segments
      segCap("segmentedColorRgb", 14), // 15 segments
    ]);
    expect(resolveSegmentCount(device)).toBe(15);
  });

  it("defensive: handles non-array capabilities", () => {
    const device = {
      ...deviceWith([]),
      capabilities: null as unknown as CloudCapability[],
    };
    expect(resolveSegmentCount(device)).toBe(0);
  });

  it("defensive: handles cap without parameters", () => {
    const device = deviceWith([
      {
        type: "devices.capabilities.segment_color_setting",
        instance: "x",
      },
    ]);
    expect(resolveSegmentCount(device)).toBe(0);
  });

  it("defensive: handles non-segment field names", () => {
    const device = deviceWith([
      {
        type: "devices.capabilities.segment_color_setting",
        instance: "x",
        parameters: {
          dataType: "STRUCT",
          fields: [
            {
              fieldName: "brightness",
              elementRange: { min: 0, max: 100 },
            },
          ],
        },
      },
    ]);
    expect(resolveSegmentCount(device)).toBe(0);
  });
});

describe("DeviceManager — loadFromCache merge", () => {
  // Same registry setup as the outer DeviceManager block — without it,
  // getDeviceTier() returns "unknown" for every SKU and the v2.1.0
  // tier-based unknown-SKU warning fires on every LAN-discovered device,
  // breaking the warn-counter assertions in the pollAppApi suite.
  beforeEach(() => {
    registry = new DeviceRegistry({ data: QUIRK_TEST_REGISTRY as never });
  });
  afterEach(() => {
    registry = emptyRegistry();
  });

  /**
   * Regression test for v1.7.6 bug: when a device is already present in
   * the device-map via LAN discovery (the normal case on every adapter
   * start, because LAN scan runs before cache load), the existing-branch
   * merge dropped segmentCount, manualMode and manualSegments. Every
   * restart threw away the wizard/MQTT-learned segment state and fell
   * back to Cloud's min-advertised count.
   *
   * @param entries Cached device entries the mock hands back from loadAll()
   */
  function makeMockSkuCache(entries: Array<Record<string, unknown>>): {
    loadAll: () => never;
    save: () => void;
    pruneStale: () => number;
    clear: () => void;
  } {
    return {
      loadAll: () => entries as never,
      save: () => {},
      pruneStale: () => 0,
      clear: () => {},
    };
  }

  it("merges segmentCount + manualMode + manualSegments into existing LAN-discovered device", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    // Simulate LAN discovery — device gets created without segment data.
    dm.handleLanDiscovery({
      sku: "H61BE",
      device: "AA:BB:CC:DD:EE:FF:12:34",
      ip: "192.168.1.50",
    });

    const cached = [
      {
        sku: "H61BE",
        deviceId: "AA:BB:CC:DD:EE:FF:12:34",
        name: "Eating Room",
        type: "devices.types.light",
        capabilities: lightCapabilities(),
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        segmentCount: 22,
        manualMode: true,
        manualSegments: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18],
        scenesChecked: true,
        cachedAt: Date.now(),
      },
    ];
    dm.setSkuCache(makeMockSkuCache(cached) as never);

    dm.loadFromCache();

    const [device] = dm.getDevices();
    expect(device.sku).toBe("H61BE");
    expect(device.segmentCount).toBe(22);
    expect(device.manualMode).toBe(true);
    expect(device.manualSegments).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
  });

  it("a cache restore alone does NOT make the device population known", () => {
    // The cache is a SNAPSHOT of the last session, not a completeness proof —
    // it is written one file per device, so holding some of them is the normal
    // state after any growth whose write did not land. Treating it as
    // knowledge lets the object reaper delete exactly the devices the cache
    // does not hold: measured 2026-09-07 on the real adapter with 5 of 15
    // devices cached and the cloud answering HTTP 500, it removed 10 device
    // trees — 132 of 249 objects. Only an account list answers the question.
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const cached = [
      {
        sku: "H61BE",
        deviceId: "AA:BB:CC:DD:EE:FF:12:34",
        name: "Eating Room",
        type: "devices.types.light",
        capabilities: lightCapabilities(),
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        scenesChecked: true,
        cachedAt: Date.now(),
      },
    ];
    dm.setSkuCache(makeMockSkuCache(cached) as never);

    // The return value says "cloud refetch not needed" — for a light it is
    // false either way. What matters here is that the device IS in the map.
    dm.loadFromCache();
    expect(dm.getDevices()).toHaveLength(1);
    expect(dm.hasKnownPopulation()).toBe(false);
  });

  it("never restores a SameModeGroup pseudo-device from an older cache", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const cached = [
      {
        sku: "SameModeGroup",
        deviceId: "9100",
        name: "Living Room Same Mode",
        type: "devices.types.light",
        capabilities: lightCapabilities(),
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        scenesChecked: true,
        cachedAt: Date.now(),
      },
      {
        sku: "H6102",
        deviceId: "00:11:22:33:44:55:66:88",
        name: "Real Light",
        type: "devices.types.light",
        capabilities: lightCapabilities(),
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        scenesChecked: true,
        cachedAt: Date.now(),
      },
    ];
    dm.setSkuCache(makeMockSkuCache(cached) as never);

    dm.loadFromCache();

    const skus = dm.getDevices().map(d => d.sku);
    expect(skus).toContain("H6102");
    expect(skus).not.toContain("SameModeGroup");
  });

  it("never restores a DreamViewScenic pseudo-device from an older cache (M6)", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const entry = (sku: string, deviceId: string): Record<string, unknown> => ({
      sku,
      deviceId,
      name: sku,
      type: "devices.types.light",
      capabilities: lightCapabilities(),
      scenes: [],
      diyScenes: [],
      snapshots: [],
      sceneLibrary: [],
      musicLibrary: [],
      diyLibrary: [],
      skuFeatures: null,
      scenesChecked: true,
      cachedAt: Date.now(),
    });
    dm.setSkuCache(
      makeMockSkuCache([entry("DreamViewScenic", "9200"), entry("H6102", "00:11:22:33:44:55:66:89")]) as never,
    );
    dm.loadFromCache();
    expect(dm.getDevices().map(d => d.sku)).toEqual(["H6102"]);
  });

  /**
   * An installation without a single light never runs a Cloud load on start:
   * loadFromCache() returns true and main.ts skips cloudInit entirely, so
   * mergeCloudDevices — the only other place that raises channels.cloud —
   * never runs that session. The cache branch that CREATES a device (no LAN
   * discovery, i.e. every cloud-only appliance and sensor) left the flag at
   * false while its LAN-discovered sibling one branch up derived it from the
   * capabilities. The device was in the account, had capabilities, and was
   * still dropped by every cloud consumer: no state load, no reachability
   * renewal, and `resolveTransport` answered skip/no-channel — it could not
   * be switched at all until the user pressed "sync devices".
   */
  it("keeps a cache-restored cloud-only device controllable when the account has no light", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const cached = [
      {
        sku: "H7126",
        deviceId: "AA:BB:CC:DD:EE:FF:00:11",
        name: "Air Purifier",
        type: "devices.types.air_purifier",
        capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        scenesChecked: true,
        cachedAt: Date.now(),
      },
    ];
    dm.setSkuCache(makeMockSkuCache(cached) as never);

    // No light in the cache — the adapter treats the cache as sufficient and
    // makes no Cloud call for the rest of the session.
    expect(dm.loadFromCache()).toBe(true);

    const [device] = dm.getDevices();
    expect(device.lanIp).toBeUndefined();
    expect(device.channels.cloud).toBe(true);

    // The consequence the user feels: the appliance is still switchable.
    const router = new CommandRouter(mockLog, mockTimers, registry);
    router.setCloudClient({ sendCommand: () => Promise.resolve() } as never);
    expect(router.resolveTransport(device, "power").kind).toBe("cloud");
  });

  it("leaves merged fields undefined when cache entry has none (no segment data ever captured)", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    dm.handleLanDiscovery({
      sku: "H6102",
      device: "00:11:22:33:44:55:66:77",
      ip: "192.168.1.51",
    });

    const cached = [
      {
        sku: "H6102",
        deviceId: "00:11:22:33:44:55:66:77",
        name: "Plain Light",
        type: "devices.types.light",
        capabilities: lightCapabilities(),
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        scenesChecked: true,
        cachedAt: Date.now(),
        // no segmentCount / manualMode / manualSegments
      },
    ];
    dm.setSkuCache(makeMockSkuCache(cached) as never);

    dm.loadFromCache();

    const [device] = dm.getDevices();
    expect(device.segmentCount).toBe(undefined);
    expect(device.manualMode).toBe(undefined);
    expect(device.manualSegments).toBe(undefined);
  });

  describe("buildCapabilitiesFromAppEntry", () => {
    it("synthesises sensor caps from a complete H5179 lastData payload", () => {
      const entry: AppDeviceEntry = {
        sku: "H5179",
        device: "AA:BB:CC:DD:EE:FF",
        deviceName: "Wohnzimmer",
        lastData: {
          online: true,
          tem: 2370, // 23.70 °C
          hum: 4290, // 42.90 % RH
          lastTime: 1776704461000,
        },
        settings: {
          battery: 87,
        },
      };
      const caps = buildCapabilitiesFromAppEntry(entry);
      expect(caps).toHaveLength(4);
      expect(caps[0]).toEqual({
        type: "devices.capabilities.online",
        instance: "online",
        state: { value: true },
      });
      expect(caps[1]).toEqual({
        type: "devices.capabilities.property",
        instance: "sensorTemperature",
        state: { value: 23.7 },
        ts: 1776704461000, // the reading's own measurement time (D9)
      });
      expect(caps[2]).toEqual({
        type: "devices.capabilities.property",
        instance: "sensorHumidity",
        state: { value: 42.9 },
        ts: 1776704461000,
      });
      // settings.battery has no measurement time of its own.
      expect(caps[3]).toEqual({
        type: "devices.capabilities.property",
        instance: "battery",
        state: { value: 87 },
      });
    });

    it("returns empty array when lastData is missing", () => {
      const entry: AppDeviceEntry = {
        sku: "H5179",
        device: "AA:BB:CC:DD:EE:FF",
        deviceName: "x",
      };
      expect(buildCapabilitiesFromAppEntry(entry)).toEqual([]);
    });

    it("prefers lastData.battery over settings.battery", () => {
      const entry: AppDeviceEntry = {
        sku: "H5179",
        device: "AA:BB:CC:DD:EE:FF",
        deviceName: "x",
        lastData: { battery: 50 },
        settings: { battery: 99 },
      };
      const caps = buildCapabilitiesFromAppEntry(entry);
      expect(caps).toHaveLength(1);
      expect(caps[0].state?.value).toBe(50);
    });

    it("falls back to settings.battery when lastData has none", () => {
      const entry: AppDeviceEntry = {
        sku: "H5179",
        device: "AA:BB:CC:DD:EE:FF",
        deviceName: "x",
        lastData: { tem: 2000 },
        settings: { battery: 75 },
      };
      const caps = buildCapabilitiesFromAppEntry(entry);
      const battery = caps.find(c => c.instance === "battery");
      expect(battery?.state?.value).toBe(75);
    });

    it("ignores non-finite tem/hum values defensively", () => {
      const entry: AppDeviceEntry = {
        sku: "H5179",
        device: "AA:BB:CC:DD:EE:FF",
        deviceName: "x",
        lastData: { tem: NaN, hum: Infinity, online: false },
      };
      const caps = buildCapabilitiesFromAppEntry(entry);
      expect(caps).toHaveLength(1);
      expect(caps[0].instance).toBe("online");
    });

    it("derives online=true from fresh readings even when Govee reports online:false (ISSUE-2 / H5109)", () => {
      const now = 1_800_000_000_000;
      const entry: AppDeviceEntry = {
        sku: "H5109",
        device: "AA:BB:CC:DD:00:00:00:15:FF:FF:00:14:FF:FF:00:1A",
        deviceName: "Pool",
        // Govee's gateway sensors report online:false while readings keep flowing.
        lastData: { online: false, tem: 3197, lastTime: now - 5 * 60 * 1000 },
        settings: { uploadRate: 10 }, // 10-min upload → 30-min freshness window
      };
      const caps = buildCapabilitiesFromAppEntry(entry, now);
      const onlineCap = caps.find(c => c.instance === "online");
      expect(onlineCap?.state?.value).toBe(true);
    });

    it("keeps online=false when the last reading is stale (past the freshness window)", () => {
      const now = 1_800_000_000_000;
      const entry: AppDeviceEntry = {
        sku: "H5109",
        device: "AA:BB:CC:DD:00:00:00:15:FF:FF:00:14:FF:FF:00:1A",
        deviceName: "Pool",
        lastData: { online: false, tem: 3197, lastTime: now - 60 * 60 * 1000 }, // 60 min ago
        settings: { uploadRate: 10 },
      };
      const caps = buildCapabilitiesFromAppEntry(entry, now);
      const onlineCap = caps.find(c => c.instance === "online");
      expect(onlineCap?.state?.value).toBe(false);
    });

    it("does not fabricate online-ness without a reading timestamp", () => {
      const now = 1_800_000_000_000;
      const entry: AppDeviceEntry = {
        sku: "H5109",
        device: "AA:BB:CC:DD:00:00:00:15:FF:FF:00:14:FF:FF:00:1A",
        deviceName: "Pool",
        lastData: { online: false, tem: 3197 }, // no lastTime
        settings: { uploadRate: 10 },
      };
      const caps = buildCapabilitiesFromAppEntry(entry, now);
      const onlineCap = caps.find(c => c.instance === "online");
      expect(onlineCap?.state?.value).toBe(false);
    });

    it("suppresses a phantom humidity cap for a temp-only sensor (hum:0, no humidity capability) — #31", () => {
      const entry: AppDeviceEntry = {
        sku: "H5109",
        device: "AA:BB:CC:DD:00:00:00:15:FF:FF:00:14:FF:FF:00:1A",
        deviceName: "Pool",
        lastData: { tem: 3197, hum: 0, battery: 100 }, // hum:0 = Govee's "no humidity sensor" sentinel
      };
      const caps = buildCapabilitiesFromAppEntry(entry, 1_800_000_000_000, /* hasHumidityCapability */ false);
      expect(caps.find(c => c.instance === "sensorHumidity")).toBeUndefined();
      // temperature + battery must still come through
      expect(caps.find(c => c.instance === "sensorTemperature")).toBeDefined();
      expect(caps.find(c => c.instance === "battery")).toBeDefined();
    });

    it("keeps humidity for a real hygrometer even at a transient 0 reading (has humidity capability)", () => {
      const entry: AppDeviceEntry = {
        sku: "H5179",
        device: "AA:BB:CC:DD:EE:FF",
        deviceName: "x",
        lastData: { tem: 2000, hum: 0 },
      };
      const caps = buildCapabilitiesFromAppEntry(entry, 1_800_000_000_000, /* hasHumidityCapability */ true);
      expect(caps.find(c => c.instance === "sensorHumidity")?.state?.value).toBe(0);
    });

    it("keeps a non-zero humidity reading even without a declared capability (defensive)", () => {
      const entry: AppDeviceEntry = {
        sku: "H5179",
        device: "AA:BB:CC:DD:EE:FF",
        deviceName: "x",
        lastData: { hum: 4500 }, // 45 %
      };
      const caps = buildCapabilitiesFromAppEntry(entry, 1_800_000_000_000, false);
      expect(caps.find(c => c.instance === "sensorHumidity")?.state?.value).toBe(45);
    });
  });

  describe("pollAppApi", () => {
    function makeApiMock(opts: { hasBearer?: boolean; entries?: AppDeviceEntry[]; throws?: boolean }): unknown {
      return {
        hasBearerToken: () => opts.hasBearer ?? true,
        fetchDeviceList: () => {
          if (opts.throws) {
            return Promise.reject(new Error("App API down"));
          }
          return Promise.resolve(opts.entries ?? []);
        },
      };
    }

    it("returns 0 without an api client", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      expect(await dm2.pollAppApi()).toBe(0);
    });

    it("returns 0 when bearer token missing", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      dm2.setApiClient(makeApiMock({ hasBearer: false }) as never);
      expect(await dm2.pollAppApi()).toBe(0);
    });

    it("ignores app entries for unknown devices even when known devices exist (L24)", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      // A KNOWN device so the registry isn't empty — the unknown entry must be
      // ignored on identity, not via an empty-registry early return.
      dm2.handleLanDiscovery({ ip: "192.168.1.50", device: "AABBCCDDEEFF0001", sku: "H5179" });
      dm2.getDevices()[0].type = "devices.types.thermometer"; // pollAppApi gates on non-light
      dm2.setApiClient(
        makeApiMock({
          entries: [
            {
              sku: "H5179",
              device: "AA:BB:CC:DD:EE:FF", // different id → unknown
              deviceName: "Unknown",
              lastData: { tem: 2000 },
            },
          ],
        }) as never,
      );
      expect(await dm2.pollAppApi()).toBe(0); // unknown entry ignored despite a known device present
    });

    it("a 401 from the App API asks for a fresh bearer; any other failure does not (audit 2026-09-24 M1)", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      dm2.handleLanDiscovery({ ip: "192.168.1.50", device: "AABBCCDDEEFF0001", sku: "H5179" });
      dm2.getDevices()[0].type = "devices.types.thermometer";
      const refresh = vi.fn();
      dm2.setBearerRefresher(refresh);
      let failure: Error = new HttpError("Govee rejected the device list: status=401 — please login", 401, {}, "");
      dm2.setApiClient({ hasBearerToken: () => true, fetchDeviceList: () => Promise.reject(failure) } as never);
      await dm2.pollAppApi();
      expect(refresh).toHaveBeenCalledTimes(1);
      failure = new Error("socket hang up");
      await dm2.pollAppApi();
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it("gateway is sticky — set when gatewayInfo is present, never cleared on a poll that omits it", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      const dev = createTestDevice({
        sku: "H5109",
        deviceId: "AABBCCDDEEFF0002",
        type: "devices.types.thermometer",
        lanIp: undefined,
      });
      (dm2 as any).devices.set((dm2 as any).deviceKey("H5109", "AABBCCDDEEFF0002"), dev);

      // Poll 1: Govee reports the gateway.
      dm2.setApiClient(
        makeApiMock({
          entries: [
            {
              sku: "H5109",
              device: "AABBCCDDEEFF0002",
              deviceName: "Pool",
              lastData: { tem: 2341 },
              settings: { gatewayInfo: { sku: "H5042", bleName: "ihoment_H5042_C0DE" } },
            },
          ],
        }) as never,
      );
      await dm2.pollAppApi();
      expect(dev.gateway).toBe("H5042 (ihoment_H5042_C0DE)");

      // Poll 2: a flaky/partial response omits gatewayInfo — the gateway must
      // NOT be cleared (set-only, so no create/delete churn on the object tree).
      dm2.setApiClient(
        makeApiMock({
          entries: [
            {
              sku: "H5109",
              device: "AABBCCDDEEFF0002",
              deviceName: "Pool",
              lastData: { tem: 2350 },
              settings: { uploadRate: 10 },
            },
          ],
        }) as never,
      );
      await dm2.pollAppApi();
      expect(dev.gateway).toBe("H5042 (ihoment_H5042_C0DE)");
    });

    it("removes a sold sensor absent from the App-API account list after the debounce (reported H5179 bug)", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      // A cache-restored, sold thermometer: no LAN, not in any account list.
      const sold = createTestDevice({
        sku: "H5179",
        deviceId: "SOLD0001",
        name: "Sold Thermo",
        type: "devices.types.thermometer",
        lanIp: undefined,
        channels: { lan: false, mqtt: false, cloud: false },
      });
      (dm2 as any).devices.set((dm2 as any).deviceKey("H5179", "SOLD0001"), sold);
      dm2.accountReconcileEnabled = true;
      // App-API returns a DIFFERENT still-owned sensor → list non-empty (ok=true),
      // the sold sensor is absent → reconcilable via the App-API authority.
      dm2.setApiClient(
        makeApiMock({
          entries: [{ sku: "H5075", device: "OWNED0001", deviceName: "Kept", lastData: { online: true, tem: 2100 } }],
        }) as never,
      );

      await dm2.pollAppApi(); // pass 1 → miss 1, kept
      expect(dm2.getDevices().map(d => d.deviceId)).toContain("SOLD0001");
      expect(sold.accountMissCount).toBe(1);

      await dm2.pollAppApi(); // pass 2 → miss 2 → evicted
      expect(dm2.getDevices().map(d => d.deviceId)).not.toContain("SOLD0001");
    });

    it("forwards synthetic caps for known devices via onCloudCapabilities", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      dm2.handleLanDiscovery({
        ip: "192.168.1.50",
        device: "AABBCCDDEEFF0001",
        sku: "H5179",
      });
      // pollAppApi gates on a non-light device type — flip the type
      // since LAN-discovery defaults to "devices.types.light".
      const devices = dm2.getDevices();
      devices[0].type = "devices.types.thermometer";
      const seen: Array<{ device: GoveeDevice; caps: unknown[] }> = [];
      dm2.setOnCloudCapabilities((device, caps) => {
        seen.push({ device, caps });
      });
      dm2.setApiClient(
        makeApiMock({
          entries: [
            {
              sku: "H5179",
              device: "AABBCCDDEEFF0001",
              deviceName: "Wohnzimmer",
              lastData: { online: true, tem: 2150, hum: 4500 },
            },
          ],
        }) as never,
      );
      expect(await dm2.pollAppApi()).toBe(1);
      expect(seen).toHaveLength(1);
      expect(seen[0].caps).toHaveLength(3);
    });

    it("flips a sensor to info.online via data-freshness even when Govee reports offline (ISSUE-2)", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      dm2.handleLanDiscovery({ ip: "192.168.1.51", device: "AABBCCDDEEFF1109", sku: "H5109" });
      const dev = dm2.getDevices()[0];
      dev.type = "devices.types.thermometer";
      dev.state.online = false; // currently flagged offline (the bug)
      const updates: Array<Partial<DeviceState>> = [];
      dm2.setCallbacks({
        onUpdate: (_d, patch) => updates.push(patch),
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });
      dm2.setApiClient(
        makeApiMock({
          entries: [
            {
              sku: "H5109",
              device: "AABBCCDDEEFF1109",
              deviceName: "Pool",
              lastData: { online: false, tem: 3197, lastTime: Date.now() - 5 * 60 * 1000 },
              settings: { uploadRate: 10 },
            },
          ],
        }) as never,
      );
      expect(await dm2.pollAppApi()).toBe(1);
      expect(dev.state.online).toBe(true); // final info.online through applyOnlineCap
      expect(updates.some(u => u.online === true)).toBe(true); // propagated to main → info.online
    });

    it("keeps a sensor offline when its last reading is stale (ISSUE-2 negative)", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      dm2.handleLanDiscovery({ ip: "192.168.1.52", device: "AABBCCDDEEFF110A", sku: "H5109" });
      const dev = dm2.getDevices()[0];
      dev.type = "devices.types.thermometer";
      dev.state.online = true; // currently online
      dm2.setApiClient(
        makeApiMock({
          entries: [
            {
              sku: "H5109",
              device: "AABBCCDDEEFF110A",
              deviceName: "Pool",
              lastData: { online: false, tem: 3197, lastTime: Date.now() - 60 * 60 * 1000 },
              settings: { uploadRate: 10 },
            },
          ],
        }) as never,
      );
      expect(await dm2.pollAppApi()).toBe(1);
      expect(dev.state.online).toBe(false); // stale readings → genuinely offline
    });

    describe("temperatures (GV-11)", () => {
      const TEMPERATURE = { type: "devices.capabilities.property", instance: "sensorTemperature" };
      function rig(sku: string): {
        dm: DeviceManager;
        dev: GoveeDevice;
        poll(settings: AppDeviceEntry["settings"], tem?: number): Promise<unknown>;
        missing: boolean[];
        builds: Array<string | undefined>;
      } {
        const dm2 = new DeviceManager(mockLog, mockTimers, new DeviceRegistry(), new DeviceIdRegistry());
        dm2.handleLanDiscovery({ ip: "192.168.1.53", device: "AABBCCDDEEFF110B", sku });
        const dev = dm2.getDevices()[0];
        dev.type = "devices.types.thermometer";
        dev.capabilities = [TEMPERATURE];
        const missing: boolean[] = [];
        const builds: Array<string | undefined> = [];
        dm2.onTemperatureMissing = (_device, willReport) => missing.push(willReport);
        dm2.onCloudDataReady = device => builds.push(device.temperatureUnit);
        return {
          dm: dm2,
          dev,
          missing,
          builds,
          poll: (settings, tem) => {
            const lastData = { online: true, lastTime: Date.now(), ...(tem === undefined ? {} : { tem }) };
            dm2.setApiClient(
              makeApiMock({
                entries: [{ sku, device: "AABBCCDDEEFF110B", deviceName: "Pool", lastData, settings }],
              }) as never,
            );
            return dm2.pollAppApi();
          },
        };
      }

      it("a device deleted and taken back in the same run is told again — its datapoint is a new one", async () => {
        const { dm: dm2, poll, missing } = rig("H5179");
        await poll({ fahOpen: true });
        expect(missing).toHaveLength(1);
        await poll({ fahOpen: true });
        expect(missing).toHaveLength(1);
        dm2.forgetDeletedDevice("H5179", "AABBCCDDEEFF110B");
        dm2.handleLanDiscovery({ ip: "192.168.1.53", device: "AABBCCDDEEFF110B", sku: "H5179" });
        Object.assign(dm2.getDevices()[0], { type: "devices.types.thermometer", capabilities: [TEMPERATURE] });
        await poll({ fahOpen: true });
        expect(missing).toHaveLength(2);
      });

      it("a device without a temperature is not built for a unit, and nothing is missing at it", async () => {
        const { dev, poll, builds, missing } = rig("H5179");
        dev.capabilities = [];
        await poll({ fahOpen: true });
        expect(dev.temperatureUnit).toBe("°F");
        expect(builds).toEqual([]);
        expect(missing).toEqual([]);
      });

      it("takes the unit from the account's settings and builds the device again only when the shown unit changes", async () => {
        const { dev, poll, builds } = rig("H5179");
        await poll({ fahOpen: false }, 3050);
        expect(dev.temperatureUnit).toBe("°C");
        expect(builds, "°C was shown before").toEqual([]);
        await poll({ fahOpen: true }, 3050);
        await poll({ fahOpen: true }, 3050);
        await poll({}, 3050);
        expect(dev.temperatureUnit, "an entry without the setting changes nothing").toBe("°F");
        expect(builds).toEqual(["°F"]);
      });

      it("takes the calibration from the account's settings — for the listed reading and the device's own reports", async () => {
        const { dm: dm2, dev, poll } = rig("H5140");
        const shown: unknown[] = [];
        dm2.setOnCloudCapabilities((_device, caps) => {
          shown.push(...caps.filter(c => c.instance === "sensorTemperature").map(c => c.state?.value));
        });
        await poll({ temCali: 50 }, 2620);
        await poll({}, undefined);
        expect(dev.temperatureCalibration, "an entry without the setting changes nothing").toBe(0.5);
        dm2.handleMqttStatus({
          sku: "H5140",
          device: "AABBCCDDEEFF110B",
          op: { command: ["qgpSCJoQOwPkhwEAAAAAAAAAACo="] },
        });
        dm2.releaseHeldPushes();
        expect(shown).toEqual([26.7, 21.8]);
      });

      it("the account's settings say nothing about a kettle, which reports its own", async () => {
        const { dev, poll } = rig("H7175");
        await poll({ fahOpen: true });
        expect(dev.temperatureUnit).toBeUndefined();
      });

      it("takes the unit Govee names beside a target temperature whose capability names none — once, and keeps it", () => {
        const { dm: dm2, dev, builds } = rig("H7135");
        const saved = vi.spyOn(dm2 as unknown as { saveDevicesToCache(): void }, "saveDevicesToCache");
        const type = "devices.capabilities.temperature_setting";
        const range = { min: 41, max: 95, precision: 1 };
        const answer = (value: unknown): CloudStateCapability[] => [
          { type, instance: "targetTemperature", state: { value } },
        ];
        expect(dm2.noteTargetUnit(dev, answer({ temperature: 77, unit: "Fahrenheit" })), "no such capability").toBe(
          false,
        );
        dev.capabilities = [
          { type, instance: "targetTemperature", parameters: { dataType: "INTEGER", range, unit: "unit.celsius" } },
        ];
        expect(dm2.noteTargetUnit(dev, answer({ temperature: 77, unit: "Fahrenheit" })), "declares its own").toBe(
          false,
        );
        dev.capabilities = [{ type, instance: "targetTemperature", parameters: { dataType: "INTEGER", range } }];
        expect(dm2.noteTargetUnit(dev, answer({ temperature: 77 })), "nobody names one").toBe(false);
        expect(dev.targetTemperatureUnit).toBeUndefined();
        expect([builds.length, saved.mock.calls.length]).toEqual([0, 0]);
        for (const value of [{ temperature: 77, unit: "Fahrenheit" }, { temperature: 78, unit: "Fahrenheit" }, 79]) {
          expect(dm2.noteTargetUnit(dev, answer(value))).toBe(true);
        }
        expect(dev.targetTemperatureUnit).toBe("°F");
        expect([builds.length, saved.mock.calls.length]).toEqual([1, 1]);
      });

      it("names a device without a reading once, and never one the account has delivered a reading of", async () => {
        const without = rig("H5220");
        await without.poll({});
        await without.poll({});
        expect(without.missing).toEqual([false]);
        const kettle = rig("H7175");
        await kettle.poll({});
        expect(kettle.missing).toEqual([true]);
        const proven = rig("H5179");
        await proven.poll({}, 2300);
        await proven.poll({});
        expect(proven.dev.temperatureReported).toBe(true);
        expect(proven.missing).toEqual([]);
      });

      it("names a device the account's list leaves out — an empty list and a failed call name none", async () => {
        const { dm, missing } = rig("H5179");
        const answer = (entries: AppDeviceEntry[] | Error): Promise<unknown> => {
          dm.setApiClient({
            hasBearerToken: () => true,
            fetchDeviceList: () => (entries instanceof Error ? Promise.reject(entries) : Promise.resolve(entries)),
          } as never);
          return dm.pollAppApi();
        };
        await answer(new Error("socket hang up"));
        await answer([]);
        expect(missing).toEqual([]);
        await answer([{ sku: "H5109", device: "AABBCCDDEEFF110C", deviceName: "Pool", lastData: {} }]);
        expect(missing).toEqual([false]);
      });
    });

    it("returns 0 on fetch error and does not throw", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      // device must need App-API for fetch to be attempted
      dm2.handleLanDiscovery({ ip: "192.168.1.99", device: "AABBCCDDEEFF0099", sku: "H5179" });
      dm2.getDevices()[0].type = "devices.types.thermometer";
      dm2.setApiClient(makeApiMock({ throws: true }) as never);
      expect(await dm2.pollAppApi()).toBe(0);
    });

    function appApiRig(fail: () => Error | null): { dm2: DeviceManager; warnings: string[] } {
      const warnings: string[] = [];
      const trackingLog = {
        ...mockLog,
        warn: (msg: string) => warnings.push(msg),
      };
      const dm2 = new DeviceManager(trackingLog, mockTimers, registry, new DeviceIdRegistry());
      dm2.handleLanDiscovery({ ip: "192.168.1.97", device: "AABBCCDDEEFF0097", sku: "H5179" });
      dm2.getDevices()[0].type = "devices.types.thermometer";
      dm2.setApiClient({
        hasBearerToken: () => true,
        fetchDeviceList: () => {
          const err = fail();
          return err ? Promise.reject(err) : Promise.resolve([]);
        },
      } as never);
      return { dm2, warnings };
    }

    it("a failure Govee answered warns once, a repeat stays on debug, a success makes it loud again", async () => {
      let failing = true;
      const { dm2, warnings } = appApiRig(() =>
        failing ? Object.assign(new Error("HTTP 400"), { statusCode: 400 }) : null,
      );
      await dm2.pollAppApi();
      expect(warnings, "first failure warns").toHaveLength(1);
      await dm2.pollAppApi();
      expect(warnings, "repeated same-kind failure stays at debug").toHaveLength(1);

      // Success in between resets the once-slot.
      failing = false;
      await dm2.pollAppApi();
      failing = true;
      await dm2.pollAppApi();
      expect(warnings, "failure after success warns again").toHaveLength(2);
    });

    it("a dropped connection (ECONNRESET) is a state, not a line — never a warning", async () => {
      const { dm2, warnings } = appApiRig(() => new Error("ECONNRESET"));
      await dm2.pollAppApi();
      await dm2.pollAppApi();
      expect(warnings).toEqual([]);
    });
  });

  describe("handleOpenApiEvent", () => {
    it("ignores events for unknown devices", () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      let called = 0;
      dm2.setOnCloudCapabilities(() => {
        called++;
      });
      dm2.handleOpenApiEvent({
        sku: "H5179",
        device: "ZZ:ZZ:ZZ:ZZ:ZZ:ZZ",
        capabilities: [{ type: "x", instance: "y", state: { value: 1 } }],
      });
      expect(called).toBe(0);
    });

    it("forwards caps to onCloudCapabilities for known devices", () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      dm2.handleLanDiscovery({
        ip: "192.168.1.51",
        device: "AABBCCDDEEFF0002",
        sku: "H5179",
      });
      const seen: unknown[][] = [];
      dm2.setOnCloudCapabilities((_, caps) => seen.push(caps));
      dm2.handleOpenApiEvent({
        sku: "H5179",
        device: "AABBCCDDEEFF0002",
        capabilities: [{ type: "devices.capabilities.event", instance: "lackWaterEvent", state: { value: 1 } }],
      });
      expect(seen).toHaveLength(1);
      expect((seen[0] as Array<{ instance: string }>)[0].instance).toBe("lackWaterEvent");
    });

    it("ignores malformed input defensively", () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      let called = 0;
      dm2.setOnCloudCapabilities(() => {
        called++;
      });
      // Empty, missing fields, non-array caps, empty caps
      dm2.handleOpenApiEvent({} as never);
      dm2.handleOpenApiEvent({ sku: 1 as never, device: "x", capabilities: [] });
      dm2.handleOpenApiEvent({ sku: "H5179", device: "x", capabilities: null as never });
      dm2.handleOpenApiEvent({ sku: "H5179", device: "x", capabilities: [] });
      expect(called).toBe(0);
    });
  });

  describe("applyOnlineCap — a statement and an arrival go to different slots", () => {
    /** A cloud-driven, non-Light device the online-cap path is not gated away from. */
    const cloudDrivenDevice = (): { dm: DeviceManager; dev: GoveeDevice } => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      dm2.handleLanDiscovery({ ip: "192.168.1.90", device: "AABBCCDDEEFF0090", sku: "H7130" });
      const dev = dm2.getDevices()[0];
      dev.type = "devices.types.heater";
      dev.lanIp = undefined;
      return { dm: dm2, dev };
    };

    it("an explicit online capability is recorded as Govee's own statement", () => {
      const { dm: dm2, dev } = cloudDrivenDevice();
      dm2.applyCloudStateOnline(dev, [
        { type: "devices.capabilities.online", instance: "online", state: { value: true } },
      ]);
      expect(dev.state.cloudReportedOnline).toBe(true);
      expect(typeof dev.state.cloudReportedOnlineAt).toBe("number");
      expect(dev.state.cloudLivenessAt, "a statement is not filed as a mere arrival").toBeUndefined();
    });

    it("a capability list without an online entry is filed as an arrival, never as a report", () => {
      // This is the line that used to read `online = true` and then stamp it
      // into the report slot: a guess, indistinguishable from Govee's word.
      const { dm: dm2, dev } = cloudDrivenDevice();
      dm2.applyCloudStateOnline(dev, [
        { type: "devices.capabilities.on_off", instance: "powerSwitch", state: { value: 1 } },
      ]);
      expect(dev.state.cloudReportedOnline, "no statement was made").toBeUndefined();
      expect(dev.state.cloudReportedOnlineAt).toBeUndefined();
      expect(typeof dev.state.cloudLivenessAt).toBe("number");
      expect(dev.state.online, "an arrival still raises the device's own flag").toBe(true);
    });

    it("a later arrival can no longer undo a reported offline", () => {
      const { dm: dm2, dev } = cloudDrivenDevice();
      dm2.applyCloudStateOnline(dev, [
        { type: "devices.capabilities.online", instance: "online", state: { value: false } },
      ]);
      expect(resolveDeviceReachability(dev)).toMatchObject({ online: false, decidedBy: "cloudReport" });

      dm2.applyCloudStateOnline(dev, [
        { type: "devices.capabilities.on_off", instance: "powerSwitch", state: { value: 1 } },
      ]);
      expect(dev.state.cloudReportedOnline, "the statement survives the packet").toBe(false);
      expect(resolveDeviceReachability(dev)).toMatchObject({ online: false, decidedBy: "cloudReport" });
    });

    it("an empty capability list changes nothing at all", () => {
      const { dm: dm2, dev } = cloudDrivenDevice();
      dm2.applyCloudStateOnline(dev, []);
      expect(dev.state.cloudReportedOnline).toBeUndefined();
      expect(dev.state.cloudLivenessAt).toBeUndefined();
    });

    it("a polled offline does not overwrite a device that spoke for itself minutes ago (#46)", () => {
      const { dm: dm2, dev } = cloudDrivenDevice();
      // A light without any local trace — the H600D shape (the fixture's LAN
      // discovery would otherwise make a light LAN-driven and skip the cap).
      dev.type = "devices.types.light";
      dev.lastLanSeenAt = undefined;
      dev.lastLanReplyAt = undefined;
      dev.state.devicePushAt = Date.now() - 3 * 60_000;
      dev.state.cloudReportedOnline = true;
      dev.state.cloudReportedOnlineAt = dev.state.devicePushAt;
      dm2.applyCloudStateOnline(dev, [
        { type: "devices.capabilities.online", instance: "online", state: { value: false } },
      ]);
      expect(
        dev.state.cloudReportedOnline,
        "Govee's list flag is measured to stick — the device's own push holds",
      ).toBe(true);
      expect(resolveDeviceReachability(dev)).toMatchObject({ online: true, decidedBy: "cloudReport" });
    });

    it("once the device has been silent for the evidence window, the polled offline is applied", () => {
      const { dm: dm2, dev } = cloudDrivenDevice();
      dev.state.devicePushAt = Date.now() - (CLOUD_ONLINE_EVIDENCE_TTL_MS + 1);
      dev.state.cloudReportedOnline = true;
      dev.state.cloudReportedOnlineAt = Date.now() - 60_000;
      dm2.applyCloudStateOnline(dev, [
        { type: "devices.capabilities.online", instance: "online", state: { value: false } },
      ]);
      expect(dev.state.cloudReportedOnline).toBe(false);
    });

    it("names who delivered each piece of evidence — the report tells them apart (#56/#57, 2026-10-18)", async () => {
      // Two 3.2.1 reports called a device's own status push "Govee reported it explicitly (an `online` capability)":
      // the slot has five writers, and the report named the slot. Each writer now leaves its name beside its evidence.
      const { dm: dm2, dev } = cloudDrivenDevice();
      const report = (): unknown => [dev.state.cloudReportedBy, resolveDeviceReachability(dev).source];

      dm2.applyCloudStateOnline(dev, [
        { type: "devices.capabilities.online", instance: "online", state: { value: true } },
      ]);
      expect(report()).toEqual(["stateRead", "stateRead"]);

      dm2.handleOpenApiEvent({
        sku: "H7130",
        device: dev.deviceId,
        capabilities: [{ type: "devices.capabilities.online", instance: "online", state: { value: true } }],
      });
      expect(report()).toEqual(["cloudEvent", "cloudEvent"]);

      // the device's own status packet — no word on reachability in it, the H6199 shape of #57
      dm2.handleMqttStatus({
        sku: "H7130",
        device: dev.deviceId,
        cmd: "status",
        transaction: `y_${Date.now()}081`,
        state: { onOff: 0, brightness: 100 },
      });
      expect(report()).toEqual(["devicePush", "devicePush"]);

      dm2.handleMqttStatus({ sku: "H7130", device: dev.deviceId, cmd: "online", state: { connected: "true" } });
      expect(report()).toEqual(["accountOnline", "accountOnline"]);

      dev.state.devicePushAt = undefined;
      dm2.setApiClient({
        hasBearerToken: () => true,
        fetchDeviceList: () =>
          Promise.resolve([{ sku: "H7130", device: dev.deviceId, deviceName: "x", lastData: { online: true } }]),
      } as never);
      await dm2.pollAppApi();
      expect(report()).toEqual(["appList", "appList"]);
    });

    it("the first H6199 generation: a Kelvin beside a plain colour is no colour temperature (#135)", () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, new DeviceRegistry(), new DeviceIdRegistry());
      const dev = createTestDevice({ sku: "H6199", lanIp: undefined, iotTopic: "GD/abc", accountHardware: "1.00.01" });
      (dm2 as any).devices.set("h6199", dev);
      const updates: Array<Partial<DeviceState>> = [];
      dm2.setCallbacks({
        onUpdate: (_d, state) => updates.push(state),
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });
      const push = (r: number, g: number, b: number, colorTemInKelvin: number): Partial<DeviceState> => {
        const state = { onOff: 1, brightness: 250, color: { r, g, b }, colorTemInKelvin, mode: 11 };
        dm2.handleMqttStatus({ sku: "H6199", device: dev.deviceId, cmd: "status", state });
        return updates[updates.length - 1];
      };
      // the six colours of the report, each with the Kelvin the lamp put beside it
      expect(push(255, 0, 0, 2000)).toMatchObject({ colorRgb: "#ff0000", colorTemperature: null, brightness: 99 });
      expect(push(0, 255, 0, 2000)).toMatchObject({ colorRgb: "#00ff00", colorTemperature: null });
      expect(push(0, 255, 255, 2000)).toMatchObject({ colorRgb: "#00ffff", colorTemperature: null });
      expect(push(255, 255, 255, 2000)).toMatchObject({ colorRgb: "#ffffff", colorTemperature: null });
      expect(push(229, 233, 255, 8000)).toMatchObject({ colorRgb: "#e5e9ff", colorTemperature: 8000 });
      expect(push(217, 225, 255, 9000)).toMatchObject({ colorRgb: "#d9e1ff", colorTemperature: 9000 });
    });

    it("a status push names the colour mode — the other datapoint has no value, a null is never learned (GV-32)", () => {
      // The H6199 of #57: a light without a local interface, its account push as the report carried it.
      const { dm: dm2, dev } = cloudDrivenDevice();
      dev.type = "devices.types.light";
      dev.iotTopic = "GD/abc";
      const updates: Array<Partial<DeviceState>> = [];
      dm2.setCallbacks({
        onUpdate: (_d, state) => updates.push(state),
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });
      const push = (state: Record<string, unknown>): Partial<DeviceState> => {
        dm2.handleMqttStatus({ sku: "H7130", device: dev.deviceId, cmd: "status", state });
        return updates[updates.length - 1];
      };
      // RGB mode: 255/0/0 with Kelvin 0 — the colour temperature has no value, and is not learned as reported
      expect(push({ onOff: 1, brightness: 100, color: { r: 255, g: 0, b: 0 }, colorTemInKelvin: 0 })).toMatchObject({
        colorRgb: "#ff0000",
        colorTemperature: null,
      });
      expect(dev.pushReports).toContain("control.color_rgb");
      expect(dev.pushReports).not.toContain("control.color_temperature");
      // colour-temperature mode: 255/255/255 with 6667 K — Govee's colour is a placeholder
      expect(
        push({ onOff: 1, brightness: 100, color: { r: 255, g: 255, b: 255 }, colorTemInKelvin: 6667 }),
      ).toMatchObject({ colorRgb: null, colorTemperature: 6667 });
      // the app's colour temperature as RGB (#57 16:26:15): both carry their value
      expect(push({ color: { r: 255, g: 223, b: 184 }, colorTemInKelvin: 0 })).toMatchObject({
        colorRgb: "#ffdfb8",
        colorTemperature: 4500,
      });
      // a brightness echo carries no colour — it decides no mode
      const echo = push({ brightness: 98 });
      expect(echo).not.toHaveProperty("colorRgb");
      expect(echo).not.toHaveProperty("colorTemperature");
      // a colour without the Kelvin field is taken over, and it decides no mode either
      const bare = push({ color: { r: 0, g: 0, b: 255 } });
      expect(bare).toMatchObject({ colorRgb: "#0000ff" });
      expect(bare).not.toHaveProperty("colorTemperature");
    });

    it("a payload without a word on reachability names its source too", () => {
      const { dm: dm2, dev } = cloudDrivenDevice();
      dm2.applyCloudStateOnline(dev, [
        { type: "devices.capabilities.on_off", instance: "powerSwitch", state: { value: 1 } },
      ]);
      expect(dev.state.cloudLivenessBy).toBe("stateRead");
      expect(resolveDeviceReachability(dev)).toMatchObject({ decidedBy: "cloudLiveness", source: "stateRead" });
    });

    it("a polled online is applied regardless — the guard only shields against a downgrade", () => {
      const { dm: dm2, dev } = cloudDrivenDevice();
      dev.state.devicePushAt = Date.now() - 60_000;
      dm2.applyCloudStateOnline(dev, [
        { type: "devices.capabilities.online", instance: "online", state: { value: true } },
      ]);
      expect(dev.state.cloudReportedOnline).toBe(true);
      expect(dev.state.cloudReportedOnlineAt).toBeGreaterThan(dev.state.devicePushAt);
    });
  });

  describe("applyOnlineCap (Pkt 12 — info.online for App-API + OpenAPI-MQTT)", () => {
    it("flips device.state.online when App-API delivers online:true", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      dm2.handleLanDiscovery({ ip: "192.168.1.81", device: "AABBCCDDEEFF0081", sku: "H5179" });
      const dev = dm2.getDevices()[0];
      dev.type = "devices.types.thermometer";
      dev.state.online = false;

      const updates: Array<Partial<DeviceState>> = [];
      dm2.setCallbacks({
        onUpdate: (_, s) => updates.push(s),
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });

      const apiClient = {
        hasBearerToken: () => true,
        fetchDeviceList: () =>
          Promise.resolve([
            {
              sku: "H5179",
              device: "AABBCCDDEEFF0081",
              lastData: { online: true, tem: 2150, hum: 4500 },
            },
          ]),
      };
      dm2.setApiClient(apiClient as never);
      await dm2.pollAppApi();

      expect(dev.state.online).toBe(true);
      expect(
        updates.some(u => u.online === true),
        "onDeviceUpdate fires for online flip",
      ).toBe(true);
    });

    it("flips device.state.online when App-API delivers online:false", async () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      dm2.handleLanDiscovery({ ip: "192.168.1.82", device: "AABBCCDDEEFF0082", sku: "H5179" });
      const dev = dm2.getDevices()[0];
      dev.type = "devices.types.thermometer";
      dev.state.online = true;

      const updates: Array<Partial<DeviceState>> = [];
      dm2.setCallbacks({
        onUpdate: (_, s) => updates.push(s),
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });

      const apiClient = {
        hasBearerToken: () => true,
        fetchDeviceList: () =>
          Promise.resolve([
            {
              sku: "H5179",
              device: "AABBCCDDEEFF0082",
              lastData: { online: false, tem: 2150 },
            },
          ]),
      };
      dm2.setApiClient(apiClient as never);
      await dm2.pollAppApi();

      expect(dev.state.online).toBe(false);
      expect(
        updates.some(u => u.online === false),
        "onDeviceUpdate fires for offline flip",
      ).toBe(true);
    });

    it("OpenAPI-MQTT events drive info.online via applyOnlineCap", () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      dm2.handleLanDiscovery({ ip: "192.168.1.83", device: "AABBCCDDEEFF0083", sku: "H5179" });
      const dev = dm2.getDevices()[0];
      // H5179 is a thermometer — LAN-Discovery defaults type to Light because
      // Cloud-data hasn't arrived yet. In the real flow mergeCloudDevices
      // updates the type before pollAppApi/handleOpenApiEvent fire. Simulate
      // that here so applyOnlineCap actually runs (it's gated to non-Lights).
      dev.type = "devices.types.thermometer";
      dev.state.online = false;

      const updates: Array<Partial<DeviceState>> = [];
      dm2.setCallbacks({
        onUpdate: (_, s) => updates.push(s),
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });

      dm2.handleOpenApiEvent({
        sku: "H5179",
        device: "AABBCCDDEEFF0083",
        capabilities: [
          { type: "devices.capabilities.online", instance: "online", state: { value: true } },
          { type: "devices.capabilities.event", instance: "lackWaterEvent", state: { value: 1 } },
        ],
      });

      expect(dev.state.online).toBe(true);
      expect(
        updates.some(u => u.online === true),
        "onDeviceUpdate fires for OpenAPI-MQTT online",
      ).toBe(true);
    });

    it("treats data-without-online-flag as online (matches LAN/MQTT convention)", () => {
      const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      dm2.handleLanDiscovery({ ip: "192.168.1.84", device: "AABBCCDDEEFF0084", sku: "H5179" });
      const dev = dm2.getDevices()[0];
      // Same as above — set non-Light type so applyOnlineCap is not skipped.
      dev.type = "devices.types.thermometer";
      dev.state.online = false;

      const updates: Array<Partial<DeviceState>> = [];
      dm2.setCallbacks({
        onUpdate: (_, s) => updates.push(s),
        onLanDeviceReady: () => {},
        onCloudDataReady: () => {},
        onGroupMembersReady: () => {},
      });

      dm2.handleOpenApiEvent({
        sku: "H5179",
        device: "AABBCCDDEEFF0084",
        // No `online` cap — just a sensor reading. LAN/MQTT treat
        // "fresh data arrived" as implicit online; do the same here.
        capabilities: [
          { type: "devices.capabilities.property", instance: "sensorTemperature", state: { value: 21.5 } },
        ],
      });

      expect(dev.state.online).toBe(true);
      expect(updates.some(u => u.online === true)).toBe(true);
    });
  });
});

/**
 * Issue #13 (tukey42): snapshots created in the Govee Home app were stuck on
 * the cached value because `loadDeviceScenes` gated the /user/devices
 * capability fallback on `device.snapshots.length === 0`. After a cache load
 * that condition was never true again. v2.7.0 reorders the snapshot path so
 * /user/devices capabilities are the authoritative source whenever
 * /device/scenes comes back empty.
 */
describe("DeviceManager — loadDeviceScenes snapshot resolution (Issue #13)", () => {
  let dm: DeviceManager;
  beforeEach(() => {
    registry = new DeviceRegistry({ data: QUIRK_TEST_REGISTRY as never });
    dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
  });
  afterEach(() => {
    registry = emptyRegistry();
  });

  function snapCap(options: Array<{ name: string; value: number }>): CloudCapability {
    return {
      type: "devices.capabilities.dynamic_scene",
      instance: "snapshot",
      parameters: { dataType: "ENUM", options },
    };
  }

  // The loadDeviceScenes/loadDeviceLibraries behaviour tests moved to
  // device-manager/library-loader.test.ts with the M12 extraction.
  it("refreshSceneDataForDevice refetches /user/devices before re-running loadDeviceScenes", async () => {
    // Fix B: without this call, the manual refresh used stale capabilities
    // from the in-memory device — meaning the snapshot fallback in
    // loadDeviceScenes couldn't see new entries from the Govee app.
    const device = createTestDevice({
      snapshots: [{ name: "OldSnap", value: 100 }],
    });
    (dm as any).devices.set("H6160_aabbccddeeff0011", device);

    let getDevicesCallCount = 0;
    let getScenesCallCount = 0;
    const mockCloud = {
      getDevices: () => {
        getDevicesCallCount++;
        // Simulate /user/devices delivering an updated capability list with
        // the new snapshot the user just created.
        return Promise.resolve([
          {
            sku: "H6160",
            device: "AABBCCDDEEFF0011",
            deviceName: "Test Light",
            type: "devices.types.light",
            capabilities: [
              ...lightCapabilities(),
              snapCap([
                { name: "OldSnap", value: 100 },
                { name: "NewSnap", value: 200 },
              ]),
            ],
          },
        ]);
      },
      getScenes: () => {
        getScenesCallCount++;
        return Promise.resolve({ lightScenes: [], diyScenes: [], snapshots: [] });
      },
      getDiyScenes: () => Promise.resolve([]),
    };
    dm.setCloudClient(mockCloud as any);

    const { changed, ran } = await dm.refreshSceneDataForDevice("AABBCCDDEEFF0011");

    expect(ran).toBe(true);
    expect(getDevicesCallCount, "getDevices must be called by refreshSceneDataForDevice").toBe(1);
    expect(getScenesCallCount, "getScenes must be called after device-list refresh").toBe(1);
    expect(device.snapshots.map(s => s.name)).toEqual(["OldSnap", "NewSnap"]);
    expect(changed).toBe(true);
  });

  it("a refresh whose device list Govee did not answer has not run — the button stays unconfirmed (GV-13)", async () => {
    const device = createTestDevice();
    (dm as any).devices.set("H6160_aabbccddeeff0011", device);
    dm.setCloudClient({
      getDevices: () => Promise.reject(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" })),
      getScenes: () => Promise.resolve({ lightScenes: [], diyScenes: [], snapshots: [] }),
      getDiyScenes: () => Promise.resolve([]),
    } as any);
    expect((await dm.refreshSceneDataForDevice("AABBCCDDEEFF0011")).ran).toBe(false);
  });

  it("a refresh whose scene list Govee did not answer has not run — the button stays unconfirmed (GV-13)", async () => {
    // Until the upstream sighting of 2026-10-20 a failed scene list counted as answered: the button was confirmed.
    const device = createTestDevice();
    (dm as any).devices.set("H6160_aabbccddeeff0011", device);
    dm.setCloudClient({
      getDevices: () =>
        Promise.resolve([{ sku: "H6160", device: "AABBCCDDEEFF0011", deviceName: "Test Light", capabilities: [] }]),
      getScenes: () => Promise.reject(new HttpError("HTTP 503", 503, {})),
      getDiyScenes: () => Promise.resolve([]),
    } as never);
    expect((await dm.refreshSceneDataForDevice("AABBCCDDEEFF0011")).ran).toBe(false);
  });

  it("a refresh whose list of own scenes Govee did not answer has not run either (GV-13)", async () => {
    // The button is pressed for exactly that list: a scene just built in the app. Until 3.3.0 the failure was a debug line.
    const device = createTestDevice();
    (dm as any).devices.set("H6160_aabbccddeeff0011", device);
    dm.setCloudClient({
      getDevices: () =>
        Promise.resolve([{ sku: "H6160", device: "AABBCCDDEEFF0011", deviceName: "Test Light", capabilities: [] }]),
      getScenes: () => Promise.resolve({ lightScenes: [], diyScenes: [], snapshots: [] }),
      getDiyScenes: () => Promise.reject(new HttpError("HTTP 503", 503, {})),
    } as never);
    expect((await dm.refreshSceneDataForDevice("AABBCCDDEEFF0011")).ran).toBe(false);
    expect(device.scenesChecked, "the scene list itself was answered").toBe(true);
  });

  it("a refresh without the Cloud or for an unknown device has not run", async () => {
    expect(await dm.refreshSceneDataForDevice("AABBCCDDEEFF0011")).toEqual({ ran: false, changed: false });
    dm.setCloudClient({ getDevices: () => Promise.resolve([]) } as any);
    expect(await dm.refreshSceneDataForDevice("FFFFFFFFFFFFFFFF")).toEqual({ ran: false, changed: false });
  });

  it("the refresh button does not remember an empty library when the call never ran", async () => {
    // The button's own job stamps `librariesCheckedAt` — the seven-day memo of
    // an empty answer. A call the limiter dropped is not an answer; stamping it
    // would keep the user from ever getting the library (issue #13's trap).
    const device = createTestDevice({ sceneLibrary: [], librariesCheckedAt: undefined });
    (dm as any).devices.set("H6160_aabbccddeeff0011", device);
    dm.setRateLimiter({
      executeTracked: () => Promise.reject(new Error("dropped")),
      tryExecute: () => Promise.resolve(false),
      stop: () => {},
    } as never);
    dm.setCloudClient({
      getDevices: () =>
        Promise.resolve([{ sku: "H6160", device: "AABBCCDDEEFF0011", deviceName: "Test Light", capabilities: [] }]),
      getScenes: () => Promise.resolve({ lightScenes: [], diyScenes: [], snapshots: [] }),
      getDiyScenes: () => Promise.resolve([]),
    } as never);
    dm.setApiClient({
      hasBearerToken: () => true,
      fetchSceneLibrary: () => Promise.resolve([]),
      fetchMusicLibrary: () => Promise.resolve([]),
      fetchDiyLibrary: () => Promise.resolve([]),
      fetchSkuFeatures: () => Promise.resolve(null),
      fetchSnapshots: () => Promise.resolve([]),
    } as never);
    await dm.refreshSceneDataForDevice("AABBCCDDEEFF0011");
    expect(device.librariesCheckedAt, "a call that never ran is not an answer").toBeUndefined();
  });
});

describe("DeviceManager — the App API as a Govee server (GV-16)", () => {
  it("a list call that misses Govee reports it and is no cloud path; an answer reports Govee and is one", async () => {
    const dm = new DeviceManager(mockLog, mockTimers, emptyRegistry(), new DeviceIdRegistry());
    (dm as any).devices.set(
      "k",
      createTestDevice({ lanIp: undefined, channels: { lan: false, mqtt: true, cloud: true } }),
    );
    const contacts: Array<[boolean, string | undefined]> = [];
    dm.setGoveeContactHook((reached, reason) => contacts.push([reached, reason]));
    let fail = true;
    dm.setApiClient({
      hasBearerToken: () => true,
      fetchDeviceList: () =>
        fail
          ? Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }))
          : Promise.resolve([]),
    } as any);
    await dm.pollAppApi();
    expect(contacts).toEqual([[false, "connect ECONNREFUSED"]]);
    expect(dm.appApiAnswered()).toBe(false);
    fail = false;
    await dm.pollAppApi();
    expect(contacts.at(-1)).toEqual([true, undefined]);
    expect(dm.appApiAnswered()).toBe(true);
  });
});

describe("DeviceManager — internal logic helpers", () => {
  it("physicalSegmentCount answers the settled strip length — quirk, learned value, capability", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    expect(dm.physicalSegmentCount(createTestDevice({ segmentCount: 12 }))).toBe(12);
    expect(dm.physicalSegmentCount(createTestDevice({ segmentCount: undefined, capabilities: [] }))).toBe(0);
  });

  it("removeDevice deletes the device and returns its deviceId, or null if absent", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const device = createTestDevice({ sku: "H61BE", deviceId: "AA:BB:CC:DD" });
    const key = (dm as any).deviceKey("H61BE", "AA:BB:CC:DD");
    (dm as any).devices.set(key, device);
    expect(dm.removeDevice("H61BE", "AA:BB:CC:DD")).toBe("AA:BB:CC:DD");
    expect((dm as any).devices.has(key)).toBe(false);
    expect(dm.removeDevice("H61BE", "AA:BB:CC:DD")).toBeNull(); // already gone
  });

  it("getErrorCategorySnapshot mirrors the per-source error trackers", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    expect(dm.getErrorCategorySnapshot()).toEqual({ deviceManager: null, appApi: null, groupMembers: null });
    (dm as any).lastErrorCategory = "TIMEOUT";
    (dm as any).lastAppApiErrorCategory = "RATE_LIMIT";
    expect(dm.getErrorCategorySnapshot()).toEqual({
      deviceManager: "TIMEOUT",
      appApi: "RATE_LIMIT",
      groupMembers: null,
    });
  });
});

describe("DeviceManager — invariants without a test (mutation audit)", () => {
  beforeEach(() => {
    registry = new DeviceRegistry({ data: QUIRK_TEST_REGISTRY as never });
  });
  afterEach(() => {
    registry = emptyRegistry();
  });

  it("binds a LAN reply to a same-SKU device only when exactly one candidate exists", () => {
    const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    // Two cloud-only devices of the same SKU: the discovery frame's deviceId
    // matches neither, so a SKU fallback would bind the wrong one.
    const a = createTestDevice({ sku: "H61BE", deviceId: "AAAA0001", name: "Strip A", lanIp: undefined });
    const b = createTestDevice({ sku: "H61BE", deviceId: "BBBB0002", name: "Strip B", lanIp: undefined });
    (dm2 as any).devices.set((dm2 as any).deviceKey("H61BE", "AAAA0001"), a);
    (dm2 as any).devices.set((dm2 as any).deviceKey("H61BE", "BBBB0002"), b);

    dm2.handleLanDiscovery({ ip: "192.168.1.50", device: "CC:CC:CC:CC:CC:CC:00:03", sku: "H61BE" });

    expect(a.lanIp).toBeUndefined();
    expect(b.lanIp).toBeUndefined();
    // Unmatched frame → a NEW device record, never a hijacked existing one.
    expect(dm2.getDevices()).toHaveLength(3);

    // With exactly one candidate the fallback is allowed to bind.
    const dm3 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const only = createTestDevice({ sku: "H61BE", deviceId: "AAAA0001", lanIp: undefined });
    (dm3 as any).devices.set((dm3 as any).deviceKey("H61BE", "AAAA0001"), only);
    dm3.handleLanDiscovery({ ip: "192.168.1.50", device: "CC:CC:CC:CC:CC:CC:00:03", sku: "H61BE" });
    expect(only.lanIp).toBe("192.168.1.50");
    expect(dm3.getDevices()).toHaveLength(1);
  });

  it("ignores Cloud entries without capabilities (stale/deleted registrations)", async () => {
    const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    dm2.setCloudClient({
      getDevices: () =>
        Promise.resolve([
          {
            sku: "H5100",
            device: "REAL0001",
            deviceName: "Real Light",
            type: "devices.types.light",
            capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
          },
          // Govee /user/devices also returns historical registrations of devices
          // the user deleted — they carry an empty capability list.
          {
            sku: "H6160",
            device: "GHOST0001",
            deviceName: "Deleted Light",
            type: "devices.types.light",
            capabilities: [],
          },
          { sku: "H6160", device: "GHOST0002", deviceName: "No caps at all", type: "devices.types.light" },
        ]),
    } as never);

    await dm2.loadFromCloud();
    const ids = dm2.getDevices().map(d => d.deviceId);
    expect(ids).toEqual(["REAL0001"]);
  });

  it("an empty Cloud device list never counts as a valid account list", async () => {
    const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const cloudOnly = createTestDevice({
      sku: "H61BE",
      deviceId: "DEADBEEF03",
      lanIp: undefined,
      channels: { lan: false, mqtt: false, cloud: true },
    });
    (dm2 as any).devices.set((dm2 as any).deviceKey("H61BE", "DEADBEEF03"), cloudOnly);
    dm2.accountReconcileEnabled = true;
    let pruneCalls = 0;
    dm2.setSkuCache({
      loadAll: () => [],
      save: () => {},
      pruneStale: () => {
        pruneCalls++;
        return 0;
      },
    } as never);
    // Govee answers HTTP 200 with an empty body on hiccups — treating that as
    // "your account is empty" would delete every device and prune the cache.
    dm2.setCloudClient({ getDevices: () => Promise.resolve([]) } as never);

    await dm2.loadFromCloud();
    await dm2.loadFromCloud();

    expect(dm2.getDevices().map(d => d.deviceId)).toContain("DEADBEEF03");
    expect(cloudOnly.accountMissCount ?? 0).toBe(0);
    expect(pruneCalls).toBe(0);
  });

  it("prunes the cache only after a plausible non-empty Cloud response", async () => {
    const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    let pruneCalls = 0;
    dm2.setSkuCache({
      loadAll: () => [],
      save: () => {},
      pruneStale: () => {
        pruneCalls++;
        return 0;
      },
    } as never);
    dm2.setCloudClient({
      getDevices: () =>
        Promise.resolve([
          {
            sku: "H5100",
            device: "PRESENT0001",
            type: "devices.types.light",
            capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
          },
        ]),
    } as never);
    await dm2.loadFromCloud();
    expect(pruneCalls).toBe(1);
  });

  it("a Cloud online flag never overrides a LAN-capable light", () => {
    const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const lanLight = createTestDevice({ sku: "H61BE", deviceId: "AABBCCDDEEFF0011", lanIp: "192.168.1.100" });
    lanLight.state.online = true;
    const cloudLight = createTestDevice({ sku: "H6056", deviceId: "CCDD00000001", lanIp: undefined });
    cloudLight.state.online = true;
    (dm2 as any).devices.set((dm2 as any).deviceKey("H61BE", "AABBCCDDEEFF0011"), lanLight);
    (dm2 as any).devices.set((dm2 as any).deviceKey("H6056", "CCDD00000001"), cloudLight);

    const offlineEvent = (sku: string, device: string): never =>
      ({
        sku,
        device,
        capabilities: [{ type: "devices.capabilities.online", instance: "online", state: { value: false } }],
      }) as never;

    // Govee's cloud cache lags real LAN reachability — a false "offline" must
    // not reach a light we can talk to directly.
    dm2.handleOpenApiEvent(offlineEvent("H61BE", "AABBCCDDEEFF0011"));
    expect(lanLight.state.online).toBe(true);

    // A cloud-only light has no other truth source, so it must follow.
    dm2.handleOpenApiEvent(offlineEvent("H6056", "CCDD00000001"));
    expect(cloudLight.state.online).toBe(false);
  });

  it("an unchanged online state fires no update (no group-reachability churn)", () => {
    const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const sensor = createTestDevice({
      sku: "H5179",
      deviceId: "EEFF00000001",
      type: "devices.types.thermometer",
      lanIp: undefined,
    });
    sensor.state.online = true;
    (dm2 as any).devices.set((dm2 as any).deviceKey("H5179", "EEFF00000001"), sensor);
    const updates: unknown[] = [];
    dm2.onDeviceUpdate = (_d, s) => updates.push(s);

    const onlineEvent = {
      sku: "H5179",
      device: "EEFF00000001",
      capabilities: [{ type: "devices.capabilities.online", instance: "online", state: { value: true } }],
    } as never;
    dm2.handleOpenApiEvent(onlineEvent);
    expect(updates).toHaveLength(0);
    expect(sensor.lastSeenOnNetwork).toBeGreaterThan(0);

    // A real transition still reports.
    sensor.state.online = false;
    dm2.handleOpenApiEvent(onlineEvent);
    expect(updates).toEqual([{ online: true }]);
  });

  it("a repeated LAN discovery of an already-online device reports no transition", () => {
    const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const updates: unknown[] = [];
    dm2.onDeviceUpdate = (_d, s) => updates.push(s);
    const frame = { ip: "192.168.1.100", device: "AA:BB:CC:DD:EE:FF:00:11", sku: "H61BE" };

    dm2.handleLanDiscovery(frame);
    const dev = dm2.getDevices()[0];
    dev.state.online = false;
    updates.length = 0;

    dm2.handleLanDiscovery(frame); // offline → online: one transition
    expect(updates).toEqual([{ online: true }]);

    updates.length = 0;
    dm2.handleLanDiscovery(frame); // already online: silent
    dm2.handleLanDiscovery(frame);
    expect(updates).toHaveLength(0);
  });

  it("a devStatus reply carries `online` only on a real offline→online flip", () => {
    const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const dev = createTestDevice({ sku: "H61BE", deviceId: "AABBCCDDEEFF0011", lanIp: "192.168.1.100" });
    dev.state.online = false;
    (dm2 as any).devices.set((dm2 as any).deviceKey("H61BE", "AABBCCDDEEFF0011"), dev);
    const patches: Partial<DeviceState>[] = [];
    dm2.onDeviceUpdate = (_d, s) => patches.push(s);
    const reply = { onOff: 1, brightness: 50, color: { r: 255, g: 0, b: 0 }, colorTemInKelvin: 0 };

    dm2.handleLanStatus("192.168.1.100", reply);
    expect(patches).toHaveLength(1);
    expect(patches[0].online).toBe(true); // the flip is reported

    // Steady LAN: every further poll reply would otherwise carry online:true
    // and trigger a group-reachability pass + per-group write on each poll.
    dm2.handleLanStatus("192.168.1.100", reply);
    dm2.handleLanStatus("192.168.1.100", reply);
    expect(patches).toHaveLength(3);
    expect(patches[1].online).toBeUndefined();
    expect(patches[2].online).toBeUndefined();
  });

  // Audit 2026-09-12 (F7), reworked 2026-09-14: unlike `online`, `power` has a
  // user-writable twin in the database. The first cut kept `power` out of a
  // reply that matched device.state — and so a lost UDP command (datapoint
  // acked `true`, device still off, device.state still `false`) was never
  // corrected again until the device really flipped. Every reply carries
  // `power` (setStateChangedAsync absorbs the repeat); the TRANSITION travels
  // as a flag so the dropdown reset in onDeviceStateUpdate runs once per
  // switch-off instead of twice a minute per switched-off light.
  it("every devStatus reply carries `power`; the flag marks the real transition", () => {
    const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const dev = createTestDevice({ sku: "H61BE", deviceId: "AABBCCDDEEFF0011", lanIp: "192.168.1.100" });
    dev.state.online = true; // keep `online` out of the patches
    (dm2 as any).devices.set((dm2 as any).deviceKey("H61BE", "AABBCCDDEEFF0011"), dev);
    const patches: Partial<DeviceState>[] = [];
    const flips: Array<boolean | undefined> = [];
    dm2.onDeviceUpdate = (_d, s, changes) => {
      patches.push(s);
      flips.push(changes?.powerFlipped);
    };
    const off = { onOff: 0, brightness: 50, color: { r: 255, g: 0, b: 0 }, colorTemInKelvin: 0 };

    dm2.handleLanStatus("192.168.1.100", off);
    dm2.handleLanStatus("192.168.1.100", off);
    dm2.handleLanStatus("192.168.1.100", off);
    dm2.handleLanStatus("192.168.1.100", { ...off, onOff: 1 });

    // The value is in every patch — a datapoint that drifted from the device
    // (lost command) gets corrected by the very next reply.
    expect(patches.map(p => p.power)).toEqual([false, false, false, true]);
    // The first reply after a start is a transition (device.state.power starts
    // undefined — the cache persists only `online`), the repeats are not.
    expect(flips).toEqual([true, false, false, true]);
  });

  it("skips the App-API poll entirely in a lights-only installation", async () => {
    const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    (dm2 as any).devices.set(
      (dm2 as any).deviceKey("H61BE", "AABBCCDDEEFF0011"),
      createTestDevice({ sku: "H61BE", deviceId: "AABBCCDDEEFF0011" }),
    );
    let fetches = 0;
    dm2.setApiClient({
      hasBearerToken: () => true,
      fetchDeviceList: () => {
        fetches++;
        return Promise.resolve([]);
      },
    } as never);

    expect(await dm2.pollAppApi()).toBe(0);
    expect(fetches).toBe(0); // lights never need the App API — no request at all

    // One sensor is enough to arm the poll.
    (dm2 as any).devices.set(
      (dm2 as any).deviceKey("H5179", "EEFF00000001"),
      createTestDevice({ sku: "H5179", deviceId: "EEFF00000001", type: "devices.types.thermometer" }),
    );
    await dm2.pollAppApi();
    expect(fetches).toBe(1);
  });

  it("re-reports a gateway only when it actually changes", async () => {
    const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const dev = createTestDevice({
      sku: "H5109",
      deviceId: "AABBCCDDEEFF0002",
      type: "devices.types.thermometer",
      lanIp: undefined,
    });
    (dm2 as any).devices.set((dm2 as any).deviceKey("H5109", "AABBCCDDEEFF0002"), dev);
    const rebuilds: string[] = [];
    dm2.onCloudDataReady = d => rebuilds.push(d.deviceId);

    const entry = (bleName: string): unknown => ({
      sku: "H5109",
      device: "AABBCCDDEEFF0002",
      deviceName: "Pool",
      lastData: { tem: 2341 },
      settings: { gatewayInfo: { sku: "H5042", bleName } },
    });
    dm2.setApiClient({
      hasBearerToken: () => true,
      fetchDeviceList: () => Promise.resolve([entry("ihoment_H5042_C0DE")]),
    } as never);

    await dm2.pollAppApi();
    expect(rebuilds).toEqual(["AABBCCDDEEFF0002"]); // first sighting rebuilds
    await dm2.pollAppApi();
    await dm2.pollAppApi();
    expect(rebuilds).toHaveLength(1); // same gateway → no object-tree churn

    dm2.setApiClient({
      hasBearerToken: () => true,
      fetchDeviceList: () => Promise.resolve([entry("ihoment_H5042_9999")]),
    } as never);
    await dm2.pollAppApi();
    expect(rebuilds).toHaveLength(2); // moved to another gateway → rebuild
  });
});

describe("DeviceManager.syncSegmentCount — derives the tree size, stores nothing", () => {
  beforeEach(() => {
    registry = new DeviceRegistry({ data: QUIRK_TEST_REGISTRY as never });
  });
  afterEach(() => {
    registry = emptyRegistry();
  });
  const segCap = (max: number): CloudCapability => ({
    type: "devices.capabilities.segment_color_setting",
    instance: "segmentedColorRgb",
    parameters: { dataType: "STRUCT", fields: [{ fieldName: "segment", elementRange: { min: 0, max } }] },
  });

  it("derives the count from the capabilities without inventing a learned value", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const device = createTestDevice({ segmentCount: undefined, capabilities: [segCap(9)] });
    expect(dm.syncSegmentCount(device)).toBe(10);
    // Nothing MEASURED this strip — the number comes from the capabilities and
    // is re-derived every time, so the learned field stays empty.
    expect(device.segmentCount).toBeUndefined();
  });

  it("a manual list beyond the known range widens the TREE, not the learned count (cut-strip case)", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const device = createTestDevice({ segmentCount: 10, manualMode: true, manualSegments: [0, 5, 13] });
    expect(dm.syncSegmentCount(device)).toBe(14);
    expect(device.segmentCount, "the user's claim is not a measurement").toBe(10);
  });

  it("an implausible stored count is replaced by the capability-derived one, never propagated", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const device = createTestDevice({ segmentCount: 1_000_000_000, capabilities: [segCap(14)] });
    // Every reader runs the stored value through `plausibleSegmentCount`, so a
    // corrupt one can never become the tree size — building a billion segment
    // channels is what that guard exists to prevent.
    expect(dm.syncSegmentCount(device)).toBe(15);
  });

  it("a segmentCount quirk wins over everything the device or the Cloud say", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const device = createTestDevice({ sku: "H9999", segmentCount: 20, capabilities: [segCap(14)] });
    expect(dm.syncSegmentCount(device)).toBe(5);
    expect(device.segmentCount, "the quirk overrules the learned value, it does not overwrite it").toBe(20);
  });

  it("returns 0 for a device without segments", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const device = createTestDevice({ segmentCount: undefined, capabilities: [] });
    expect(dm.syncSegmentCount(device)).toBe(0);
  });

  it("turning manual mode OFF gives the real count back", () => {
    // The manual list used to be folded into the stored count, and the stored
    // count is itself an input to the next settlement — so a list could only
    // ever RAISE the tree. On a strip whose length nothing had measured yet
    // the user's first list became the device's "learned" length for good:
    // correcting it downward, or switching manual mode off entirely, left the
    // extra segment channels standing, persisted to the cache, surviving every
    // restart. `physicalSegmentCap` (the echo filter) was inflated with it.
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const device = createTestDevice({ segmentCount: undefined, capabilities: [] });
    device.manualMode = true;
    device.manualSegments = Array.from({ length: 30 }, (_, i) => i);
    expect(dm.syncSegmentCount(device), "the tree is built for the declared 30").toBe(30);

    device.manualMode = false;
    device.manualSegments = undefined;
    expect(dm.syncSegmentCount(device), "and shrinks back when the claim is withdrawn").toBe(0);
  });

  it("a manual list shrinks the tree again when the user corrects it", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const device = createTestDevice({ segmentCount: undefined, capabilities: [] });
    device.manualMode = true;
    device.manualSegments = Array.from({ length: 30 }, (_, i) => i);
    expect(dm.syncSegmentCount(device)).toBe(30);
    device.manualSegments = [0, 1, 2, 3, 4];
    expect(dm.syncSegmentCount(device)).toBe(5);
  });

  it("the stored count stays the LEARNED length — the manual claim is not folded into it", () => {
    // `physicalSegmentCap` reads this field to filter BLE echo indices above
    // the real strip length, and the cache persists it. A user's claim about a
    // cut strip is not a measurement and must not end up in either.
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const device = createTestDevice({ segmentCount: 10, manualMode: true, manualSegments: [0, 5, 13] });
    expect(dm.syncSegmentCount(device), "the tree covers the declared index 13").toBe(14);
    expect(device.segmentCount, "but the learned length is untouched").toBe(10);
  });
});

describe("DeviceManager.maybeNudgeSeedSku — an untested model says so (GV-25)", () => {
  afterEach(() => {
    registry = emptyRegistry();
  });
  function nudgeDm(): { dm: DeviceManager; warns: string[]; infos: string[] } {
    registry = new DeviceRegistry({ data: QUIRK_TEST_REGISTRY as never });
    const warns: string[] = [];
    const infos: string[] = [];
    const dm = new DeviceManager(
      { ...mockLog, warn: (m: string) => warns.push(m), info: (m: string) => infos.push(m) },
      mockTimers,
      registry,
      new DeviceIdRegistry(),
    );
    return { dm, warns, infos };
  }

  it("a seed model with quirks says it is untested and asks for a report, on info, ONCE per model", () => {
    const { dm, warns, infos } = nudgeDm();
    dm.maybeNudgeSeedSku("H6141", "Strip");
    dm.maybeNudgeSeedSku("h6141", "Strip");
    expect(warns).toEqual([]);
    expect(infos).toEqual([
      "Device Strip (H6141) is untested — please create a diagnostics report in the Expert tab and attach it to a GitHub issue so the model can be confirmed.",
    ]);
  });

  it("a seed WITHOUT quirks gets the same line, and no line names a switch", () => {
    const { dm, warns, infos } = nudgeDm();
    dm.maybeNudgeSeedSku("H6001", "Bulb");
    dm.maybeNudgeSeedSku("H6141", undefined);
    expect(warns).toEqual([]);
    expect(infos).toEqual([
      "Device Bulb (H6001) is untested — please create a diagnostics report in the Expert tab and attach it to a GitHub issue so the model can be confirmed.",
      "Device H6141 is untested — please create a diagnostics report in the Expert tab and attach it to a GitHub issue so the model can be confirmed.",
    ]);
    for (const line of infos) {
      expect(line).not.toMatch(/experimental|switch|toggle/i);
    }
  });

  it("an app group is no model — nobody is asked for a report about it", () => {
    const { dm, warns, infos } = nudgeDm();
    dm.maybeNudgeSeedSku("BaseGroup", "Living room");
    expect(warns).toEqual([]);
    expect(infos).toEqual([]);
  });

  it("verified / reported models stay silent, an unknown model asks for a diag export", () => {
    const { dm, warns, infos } = nudgeDm();
    dm.maybeNudgeSeedSku("H61BE", "Wall");
    dm.maybeNudgeSeedSku("H5179", "Thermo");
    dm.maybeNudgeSeedSku("H7127", "Purifier");
    expect(warns).toEqual([]);
    expect(infos).toEqual([]);
    dm.maybeNudgeSeedSku("HZZZZ", "Mystery");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("not in the supported device list");
    // The hint must name a path that EXISTS. Until 2.31.0 it told the user to
    // trigger `diag.export` — a datapoint removed in that same release, and this
    // assertion pinned the stale wording instead of catching it.
    expect(warns[0]).toContain("Expert tab");
    expect(warns[0]).not.toContain("diag.export");
  });
});

describe("Reachability from the account push (v2.30.0)", () => {
  // Every packet below is a real capture from the four diagnostic reports
  // attached to issues #20/#22/#25/#26 (Joylancer, June 2026).

  describe("readDevicePushAt — the device's own voice, dated by the packet", () => {
    const now = 1_788_604_000_000;

    it("takes the stamp from a status packet's transaction id", () => {
      expect(
        readDevicePushAt(
          { sku: "H600D", device: "d", cmd: "status", transaction: "x_1788603714892008", state: { onOff: 0 } },
          now,
        ),
      ).toBe(1_788_603_714_892);
    });

    it("yields nothing when the packet carries no usable stamp — no shield without the packet's own time", () => {
      // Arrival time would let a retained replay on every reconnect arm a full
      // 30-minute shield (advisor 2026-09-08); without a stamp the old rule stands.
      expect(readDevicePushAt({ sku: "H600D", device: "d", cmd: "status", state: { onOff: 0 } }, now)).toBeUndefined();
      expect(
        readDevicePushAt({ sku: "H600D", device: "d", cmd: "status", transaction: "junk", state: { onOff: 0 } }, now),
      ).toBeUndefined();
    });

    it("a stamp from the future is not trusted either", () => {
      const future = `x_${now + 10 * 60_000}000`;
      expect(
        readDevicePushAt({ sku: "H600D", device: "d", cmd: "status", transaction: future, state: { onOff: 0 } }, now),
      ).toBeUndefined();
    });

    it("only a status packet with state is the device's voice — Govee's own online packet is not", () => {
      expect(readDevicePushAt({ sku: "H600D", device: "d", cmd: "online", state: { connected: "true" } }, now)).toBe(
        undefined,
      );
      expect(readDevicePushAt({ sku: "H600D", device: "d", cmd: "status" }, now)).toBe(undefined);
    });
  });

  describe("isDevicePushFresh — the push proves the device for the evidence window", () => {
    const now = Date.now();

    it("is fresh inside the window and stale beyond it", () => {
      expect(isDevicePushFresh({ devicePushAt: now - 60_000 }, now)).toBe(true);
      expect(isDevicePushFresh({ devicePushAt: now - (CLOUD_ONLINE_EVIDENCE_TTL_MS + 1) }, now)).toBe(false);
    });

    it("no push, no proof", () => {
      expect(isDevicePushFresh({}, now)).toBe(false);
    });
  });

  describe("readReportedReachability — what Govee itself says", () => {
    it("reads the pactType-1 shape: connected as text, in any packet kind", () => {
      // H6199 carries `connected` in all ten of its packets — status, pt, online.
      expect(readReportedReachability({ sku: "H6199", device: "d", cmd: "online", state: { connected: "true" } })).toBe(
        true,
      );
      expect(readReportedReachability({ sku: "H6199", device: "d", cmd: "status", state: { connected: "true" } })).toBe(
        true,
      );
      expect(
        readReportedReachability({ sku: "H6199", device: "d", cmd: "status", state: { connected: "false" } }),
      ).toBe(false);
    });

    it("reads the pactType-2 shape: result as number, ONLY in an online packet", () => {
      // H66A1 sends {cmd:"online", state:{result:1}}.
      expect(readReportedReachability({ sku: "H66A1", device: "d", cmd: "online", state: { result: 1 } })).toBe(true);
      expect(readReportedReachability({ sku: "H66A1", device: "d", cmd: "online", state: { result: 0 } })).toBe(false);
    });

    it("does NOT read result as reachability in a status or ptReal packet", () => {
      // The trap: H6093 carries `result` in all 15 of its status packets and
      // H66A1 in its ptReal packets — there it is an operation result code.
      // Reading it as reachability would turn every command acknowledgement
      // into a liveness claim.
      expect(
        readReportedReachability({ sku: "H6093", device: "d", cmd: "status", state: { result: 1 } }),
      ).toBeUndefined();
      expect(
        readReportedReachability({ sku: "H66A1", device: "d", cmd: "ptReal", state: { result: 1 } }),
      ).toBeUndefined();
    });

    it("treats anything unrecognised as NO evidence, never as reachable", () => {
      expect(readReportedReachability({ sku: "X", device: "d", cmd: "online", state: { result: 2 } })).toBeUndefined();
      expect(
        readReportedReachability({ sku: "X", device: "d", cmd: "online", state: { connected: "unknown" } }),
      ).toBeUndefined();
      expect(readReportedReachability({ sku: "X", device: "d", cmd: "online" })).toBeUndefined();
      expect(readReportedReachability({ sku: "X", device: "d", state: {} })).toBeUndefined();
    });
  });

  describe("isLanDriven — survives the restart, and expires", () => {
    it("a light with a current LAN address is LAN-driven", () => {
      expect(isLanDriven(createTestDevice({ lanIp: "10.0.0.5" }))).toBe(true);
    });

    it("a light that answered locally stays LAN-driven with no address — the restart case", () => {
      // lanIp is re-discovered by scan, so right after a start every light is
      // address-less. Judging by lanIp there would hand it to Govee's stale
      // cloud cache: the 2.29.0 false-green.
      const dev = createTestDevice({ lanIp: undefined, lastLanSeenAt: Date.now() - 60_000 });
      expect(isLanDriven(dev)).toBe(true);
    });

    it("the memory expires so a switched-off local API is not stuck grey forever", () => {
      const dev = createTestDevice({
        lanIp: undefined,
        lastLanSeenAt: Date.now() - (LAN_CAPABLE_MEMORY_MS + 60_000),
      });
      expect(isLanDriven(dev)).toBe(false);
    });

    it("a device that never answered locally is not LAN-driven", () => {
      expect(isLanDriven(createTestDevice({ lanIp: undefined, lastLanSeenAt: undefined }))).toBe(false);
    });
  });

  describe("resolveDeviceReachability — the cap and the expiry", () => {
    it("a heard report counts while fresh", () => {
      const at = Date.now();
      const dev = createTestDevice({
        lanIp: undefined,
        lastLanSeenAt: undefined,
        state: { online: false, cloudReportedOnline: true, cloudReportedOnlineAt: at },
      });
      // The reason travels with the answer since 2.31.0 — the diagnostics report
      // renders it instead of restating the rule by hand, which is how it came
      // to describe a rule the resolver had already left behind.
      expect(resolveDeviceReachability(dev)).toEqual({
        online: true,
        proven: true,
        decidedBy: "cloudReport",
        lastEvidenceAt: at,
      });
    });

    it("the same report is worthless once it has aged out", () => {
      const dev = createTestDevice({
        lanIp: undefined,
        lastLanSeenAt: undefined,
        state: {
          online: false,
          cloudReportedOnline: true,
          cloudReportedOnlineAt: Date.now() - (CLOUD_ONLINE_EVIDENCE_TTL_MS + 60_000),
        },
      });
      expect(resolveDeviceReachability(dev)).toEqual({
        online: false,
        proven: false,
        decidedBy: "noEvidence",
        lastEvidenceAt: null,
      });
    });

    it("a device behind a gateway shows what its gateway shows, whatever is known about itself (GV-24)", () => {
      const at = Date.now();
      for (const online of [true, false]) {
        const gatewayDevice = createTestDevice({
          sku: "H5042",
          type: "devices.types.sensor",
          lanIp: undefined,
          lastLanSeenAt: undefined,
          state: {
            online: !online,
            cloudReportedOnline: online,
            cloudReportedOnlineAt: at,
            cloudReportedBy: "appList",
          },
        });
        const dev = createTestDevice({
          lanIp: undefined,
          lastLanSeenAt: undefined,
          gatewayDevice,
          state: { online: !online, cloudReportedOnline: !online, cloudReportedOnlineAt: at },
        });
        expect(resolveDeviceReachability(dev)).toEqual({
          online,
          proven: true,
          decidedBy: "gateway",
          source: "appList",
          lastEvidenceAt: at,
        });
      }
    });

    it("a fresh delivery with no report of its own proves reachability — upward only", () => {
      const at = Date.now();
      const dev = createTestDevice({
        lanIp: undefined,
        lastLanSeenAt: undefined,
        state: { online: false, cloudLivenessAt: at },
      });
      expect(resolveDeviceReachability(dev)).toEqual({
        online: true,
        proven: true,
        decidedBy: "cloudLiveness",
        lastEvidenceAt: at,
      });
    });

    it("an explicit report beats the mere arrival of a packet — in BOTH directions", () => {
      // The rule the architecture doc has always stated and the code did not
      // enforce: while a statement and an arrival shared one slot, the LAST
      // writer won. An event landing seconds after Govee said "offline"
      // replaced that `false` with `true` for the next 30 minutes.
      const now = Date.now();
      const dev = createTestDevice({
        lanIp: undefined,
        lastLanSeenAt: undefined,
        state: {
          online: true,
          cloudReportedOnline: false,
          cloudReportedOnlineAt: now - 10_000,
          // Arrived AFTER the report, and still loses to it.
          cloudLivenessAt: now,
        },
      });
      expect(resolveDeviceReachability(dev)).toEqual({
        online: false,
        proven: true,
        decidedBy: "cloudReport",
        lastEvidenceAt: now - 10_000,
      });
    });

    it("an expired report falls through to a still-fresh delivery", () => {
      const now = Date.now();
      const dev = createTestDevice({
        lanIp: undefined,
        lastLanSeenAt: undefined,
        state: {
          online: false,
          cloudReportedOnline: true,
          cloudReportedOnlineAt: now - (CLOUD_ONLINE_EVIDENCE_TTL_MS + 60_000),
          cloudLivenessAt: now,
        },
      });
      expect(resolveDeviceReachability(dev)).toMatchObject({ online: true, decidedBy: "cloudLiveness" });
    });

    it("a delivery ages out on the same clock as a report", () => {
      const dev = createTestDevice({
        lanIp: undefined,
        lastLanSeenAt: undefined,
        state: { online: true, cloudLivenessAt: Date.now() - (CLOUD_ONLINE_EVIDENCE_TTL_MS + 60_000) },
      });
      expect(resolveDeviceReachability(dev)).toEqual({
        online: false,
        proven: false,
        decidedBy: "noEvidence",
        lastEvidenceAt: null,
      });
    });

    it("a gateway in the account list nobody said anything about leaves the device behind it unreachable, and unproven", () => {
      const dev = createTestDevice({
        lanIp: undefined,
        lastLanSeenAt: undefined,
        state: { online: true, cloudLivenessAt: Date.now() },
        gatewayDevice: createTestDevice({
          type: "devices.types.sensor",
          lanIp: undefined,
          lastLanSeenAt: undefined,
          state: { online: true, inAccountList: true },
        }),
      });
      expect(resolveDeviceReachability(dev)).toEqual({
        online: false,
        proven: false,
        decidedBy: "gateway",
        lastEvidenceAt: null,
      });
    });
  });
});

describe("refreshExpiringReachability — the renewer for the API-key-only tier", () => {
  /**
   * A cloud-driven light: no local interface, in the account, evidence as old
   * as the caller asks for. The shape of the devices in reports #18–#26.
   *
   * @param evidenceAgeMs How long ago Govee last said anything for this device
   */
  const cloudOnlyLight = (evidenceAgeMs: number): { dm: DeviceManager; dev: GoveeDevice } => {
    const dm2 = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    dm2.handleLanDiscovery({ ip: "192.168.1.95", device: "AABBCCDDEEFF0095", sku: "H6172" });
    const dev = dm2.getDevices()[0];
    dev.lanIp = undefined;
    dev.lastLanSeenAt = undefined;
    dev.lastLanReplyAt = undefined;
    dev.channels.cloud = true;
    dev.state.cloudReportedOnline = true;
    dev.state.cloudReportedOnlineAt = Date.now() - evidenceAgeMs;
    return { dm: dm2, dev };
  };

  /**
   * Cloud client stub that records which devices were read.
   *
   * @param caps What every read answers with
   */
  const recordingCloud = (
    caps: CloudStateCapability[] = [
      { type: "devices.capabilities.online", instance: "online", state: { value: true } },
    ],
  ): { client: unknown; reads: string[] } => {
    const reads: string[] = [];
    return {
      client: {
        getDeviceState: (sku: string, device: string) => {
          reads.push(`${sku}:${device}`);
          return Promise.resolve(caps);
        },
      },
      reads,
    };
  };

  it("records nothing itself — Govee's answer reaches the report through the cloud client's hook, once", async () => {
    // Until 2.39.0 the refresh recorded the parsed capabilities as well: a second
    // entry of another shape in the same slots, halving the endpoint's history.
    const { dm: dm2, dev } = cloudOnlyLight(CLOUD_REACHABILITY_REFRESH_MS + 60_000);
    dm2.setCloudClient(recordingCloud().client as never);
    expect(await dm2.refreshExpiringReachability()).toBe(1);
    const history = (await dm2.getDiagnostics().generate(dev, "2.39.1")).apiHistory as Record<string, unknown>;
    expect(history["/router/api/v1/device/state"]).toBeUndefined();
  });

  it("renews a proof that is about to expire — with no account credentials anywhere", async () => {
    const { dm: dm2, dev } = cloudOnlyLight(CLOUD_REACHABILITY_REFRESH_MS + 60_000);
    const { client, reads } = recordingCloud();
    dm2.setCloudClient(client as never);
    // No apiClient at all: this is the tier where pollAppApi returns 0 before
    // it does anything, which is why the refresh is wired above it.
    expect(await dm2.refreshExpiringReachability()).toBe(1);
    expect(reads).toEqual(["H6172:AABBCCDDEEFF0095"]);
    expect(resolveDeviceReachability(dev)).toMatchObject({ online: true, decidedBy: "cloudReport" });
  });

  it("does nothing while the evidence is still fresh — a healthy install costs no extra call", async () => {
    const { dm: dm2 } = cloudOnlyLight(60_000);
    const { client, reads } = recordingCloud();
    dm2.setCloudClient(client as never);
    expect(await dm2.refreshExpiringReachability()).toBe(0);
    expect(reads).toEqual([]);
  });

  it("skips a LAN-driven light — its answer would be discarded on arrival", async () => {
    const { dm: dm2, dev } = cloudOnlyLight(CLOUD_REACHABILITY_REFRESH_MS + 60_000);
    dev.lanIp = "192.168.1.95";
    const { client, reads } = recordingCloud();
    dm2.setCloudClient(client as never);
    expect(await dm2.refreshExpiringReachability()).toBe(0);
    expect(reads).toEqual([]);
  });

  it("never reads the state of an app group — Govee answers 400 for a group id", async () => {
    const { dm: dm2, dev } = cloudOnlyLight(CLOUD_REACHABILITY_REFRESH_MS + 60_000);
    dev.sku = "BaseGroup";
    dev.deviceId = "9900001";
    const { client, reads } = recordingCloud();
    dm2.setCloudClient(client as never);
    expect(await dm2.refreshExpiringReachability()).toBe(0);
    expect(reads).toEqual([]);
  });

  it("skips a device that is not in the account at all", async () => {
    const { dm: dm2, dev } = cloudOnlyLight(CLOUD_REACHABILITY_REFRESH_MS + 60_000);
    dev.channels.cloud = false;
    const { client, reads } = recordingCloud();
    dm2.setCloudClient(client as never);
    expect(await dm2.refreshExpiringReachability()).toBe(0);
    expect(reads).toEqual([]);
  });

  it("never polls a device that pays from its own daily allowance — its 90 calls are for its commands (#47)", async () => {
    // Every 20 minutes would be 72 of an appliance's 90 calls a day. Today,
    // with the state read returning nothing, an API-key-only install polled
    // every 6 minutes, spent the 90 by 09:00 UTC and then refused the user's
    // own commands until midnight. Its proofs are the state read at start,
    // its status push, a command, and the account list saying online.
    const { dm: dm2, dev } = cloudOnlyLight(CLOUD_REACHABILITY_REFRESH_MS + 60_000);
    dev.type = "devices.types.air_purifier";
    const { client, reads } = recordingCloud();
    dm2.setCloudClient(client as never);
    expect(await dm2.refreshExpiringReachability()).toBe(0);
    expect(reads).toEqual([]);
  });

  it("on an API-key-only install a light without a local API stays reachable while the state read says online, and goes grey the moment it says offline", async () => {
    // The 2.32.0 design, effective for the first time now that the state read
    // returns anything. The bound is Govee's own per-device word: renewed every
    // 20 minutes while it says online, applied at once when it says offline (an
    // answer with no online capability expires after 30 minutes — covered by
    // "a device that answers nothing usable is retried").
    const { dm: dm2, dev } = cloudOnlyLight(CLOUD_REACHABILITY_REFRESH_MS + 60_000);
    const online = recordingCloud();
    dm2.setCloudClient(online.client as never);
    expect(await dm2.refreshExpiringReachability()).toBe(1);
    expect(resolveDeviceReachability(dev)).toMatchObject({ online: true, decidedBy: "cloudReport" });

    dev.state.cloudReportedOnlineAt = Date.now() - (CLOUD_REACHABILITY_REFRESH_MS + 60_000);
    dev.lastReachabilityRefreshAt = undefined;
    const offline = recordingCloud([
      { type: "devices.capabilities.online", instance: "online", state: { value: false } },
    ]);
    dm2.setCloudClient(offline.client as never);
    expect(await dm2.refreshExpiringReachability()).toBe(1);
    expect(resolveDeviceReachability(dev)).toMatchObject({ online: false, decidedBy: "cloudReport" });
  });

  it("a device that answers nothing usable is retried, but not on every tick", async () => {
    // Without the attempt stamp an endpoint that never answers would be polled
    // every two minutes for the life of the adapter.
    const { dm: dm2 } = cloudOnlyLight(CLOUD_REACHABILITY_REFRESH_MS + 60_000);
    const { client, reads } = recordingCloud([]);
    dm2.setCloudClient(client as never);
    expect(await dm2.refreshExpiringReachability()).toBe(1);
    expect(await dm2.refreshExpiringReachability(), "second tick, same minute").toBe(0);
    expect(reads).toHaveLength(1);
  });

  it("is a no-op without a cloud client", async () => {
    const { dm: dm2 } = cloudOnlyLight(CLOUD_REACHABILITY_REFRESH_MS + 60_000);
    expect(await dm2.refreshExpiringReachability()).toBe(0);
  });

  it("a device that never had any evidence is refreshed too", async () => {
    const { dm: dm2, dev } = cloudOnlyLight(0);
    dev.state.cloudReportedOnline = undefined;
    dev.state.cloudReportedOnlineAt = undefined;
    const { client, reads } = recordingCloud();
    dm2.setCloudClient(client as never);
    expect(await dm2.refreshExpiringReachability()).toBe(1);
    expect(reads).toHaveLength(1);
  });
});

describe("Account push drives reachability for devices without a local interface (v2.30.0)", () => {
  /**
   * A device the LAN scan found, then stripped of every local trace — the shape
   * a light without a local interface has.
   *
   * @param dm The manager whose registry holds the device
   */
  function cloudOnlyLight(dm: DeviceManager): GoveeDevice {
    dm.handleLanDiscovery({ ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H6160" });
    const dev = dm.getDevices()[0];
    dev.lanIp = undefined;
    dev.lastLanSeenAt = undefined;
    dev.lastLanReplyAt = undefined;
    dev.state.online = false;
    dev.state.cloudReportedOnline = undefined;
    dev.state.cloudReportedOnlineAt = undefined;
    return dev;
  }

  it("an explicit offline BEATS the packet's own arrival — the order is load-bearing", () => {
    // Without this order the fix would repair the missing-liveness half and make
    // the other half worse: Govee's own "this device is gone" packet would be
    // counted as a sign of life simply because it arrived.
    const dm = new DeviceManager(mockLog, mockTimers, new DeviceRegistry(), new DeviceIdRegistry());
    const dev = cloudOnlyLight(dm);
    dm.handleMqttStatus({
      sku: "H6160",
      device: "AABBCCDDEEFF0011",
      cmd: "online",
      state: { connected: "false" },
    });
    expect(dev.state.online).toBe(false);
    expect(dev.state.cloudReportedOnline).toBe(false);
    expect(dev.state.cloudReportedOnlineAt).toEqual(expect.any(Number));
  });

  it("a packet with no explicit claim still counts as a sign of life", () => {
    const dm = new DeviceManager(mockLog, mockTimers, new DeviceRegistry(), new DeviceIdRegistry());
    const dev = cloudOnlyLight(dm);
    dm.handleMqttStatus({ sku: "H6160", device: "AABBCCDDEEFF0011", cmd: "status", state: { onOff: 1 } });
    expect(dev.state.online).toBe(true);
    expect(dev.state.cloudReportedOnline).toBe(true);
  });

  it("a status push stamps the device's own voice — with the packet's time, not arrival", () => {
    const dm = new DeviceManager(mockLog, mockTimers, new DeviceRegistry(), new DeviceIdRegistry());
    const dev = cloudOnlyLight(dm);
    dm.handleMqttStatus({
      sku: "H6160",
      device: "AABBCCDDEEFF0011",
      cmd: "status",
      transaction: "x_1788603714892008",
      state: { onOff: 1 },
    });
    expect(dev.state.devicePushAt).toBe(1_788_603_714_892);
    expect(dev.state.cloudReportedOnlineAt, "the implicit report carries the same stamp").toBe(1_788_603_714_892);
  });

  it("a replayed old status packet does not paint the device green for the next 30 minutes", () => {
    const dm = new DeviceManager(mockLog, mockTimers, new DeviceRegistry(), new DeviceIdRegistry());
    const dev = cloudOnlyLight(dm);
    const stale = Date.now() - 2 * 60 * 60 * 1000;
    dm.handleMqttStatus({
      sku: "H6160",
      device: "AABBCCDDEEFF0011",
      cmd: "status",
      transaction: `x_${stale}001`,
      state: { onOff: 1 },
    });
    expect(resolveDeviceReachability(dev)).toMatchObject({ online: false, decidedBy: "noEvidence" });
  });

  it("Govee's own online packet never counts as the device's voice", () => {
    const dm = new DeviceManager(mockLog, mockTimers, new DeviceRegistry(), new DeviceIdRegistry());
    const dev = cloudOnlyLight(dm);
    dm.handleMqttStatus({ sku: "H6160", device: "AABBCCDDEEFF0011", cmd: "online", state: { connected: "true" } });
    expect(dev.state.devicePushAt).toBeUndefined();
  });

  it("a status packet that itself says offline does not arm the shield", () => {
    const dm = new DeviceManager(mockLog, mockTimers, new DeviceRegistry(), new DeviceIdRegistry());
    const dev = cloudOnlyLight(dm);
    // The H6199 shape (connected as text in every packet) on the fixture's SKU.
    dm.handleMqttStatus({
      sku: "H6160",
      device: "AABBCCDDEEFF0011",
      cmd: "status",
      transaction: `x_${Date.now() - 1000}001`,
      state: { connected: "false", onOff: 1 },
    });
    expect(dev.state.devicePushAt).toBeUndefined();
    expect(resolveDeviceReachability(dev)).toMatchObject({ online: false, decidedBy: "cloudReport" });
  });

  it("a replayed status packet with an explicit online and an old stamp proves nothing", () => {
    const dm = new DeviceManager(mockLog, mockTimers, new DeviceRegistry(), new DeviceIdRegistry());
    const dev = cloudOnlyLight(dm);
    const stale = Date.now() - 2 * 60 * 60 * 1000;
    dm.handleMqttStatus({
      sku: "H6160",
      device: "AABBCCDDEEFF0011",
      cmd: "status",
      transaction: `x_${stale}001`,
      state: { connected: "true", onOff: 1 },
    });
    expect(dev.state.cloudReportedOnlineAt, "the report is dated by the packet, not by its arrival").toBe(stale);
    expect(resolveDeviceReachability(dev)).toMatchObject({ online: false, decidedBy: "noEvidence" });
  });

  it("Govee's explicit online packet still beats a fresh push — an event is not a poll", () => {
    const dm = new DeviceManager(mockLog, mockTimers, new DeviceRegistry(), new DeviceIdRegistry());
    const dev = cloudOnlyLight(dm);
    dm.handleMqttStatus({ sku: "H6160", device: "AABBCCDDEEFF0011", cmd: "status", state: { onOff: 1 } });
    expect(resolveDeviceReachability(dev).online).toBe(true);
    dm.handleMqttStatus({ sku: "H6160", device: "AABBCCDDEEFF0011", cmd: "online", state: { connected: "false" } });
    expect(resolveDeviceReachability(dev)).toMatchObject({ online: false, decidedBy: "cloudReport" });
  });

  it("a LAN-driven light is untouched by the push, explicit claim or not", () => {
    // krobi 2026-09-03: the local path stays exactly as it is. Govee's cloud
    // cache lags reality, so its word must not reach a local device at all.
    const dm = new DeviceManager(mockLog, mockTimers, new DeviceRegistry(), new DeviceIdRegistry());
    dm.handleLanDiscovery({ ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H6160" });
    const dev = dm.getDevices()[0];
    dev.state.cloudReportedOnline = undefined;
    dm.handleMqttStatus({
      sku: "H6160",
      device: "AABBCCDDEEFF0011",
      cmd: "online",
      state: { connected: "false" },
    });
    expect(dev.state.cloudReportedOnline).toBeUndefined();
  });

  it("the 2-minute account call also runs for a light without a local interface", () => {
    // It is the guaranteed renewer of the reachability proof: the push is
    // event-driven, so a device that just sits there sends nothing and its
    // proof would expire while the device is perfectly fine.
    const dm = new DeviceManager(mockLog, mockTimers, new DeviceRegistry(), new DeviceIdRegistry());
    dm.handleLanDiscovery({ ip: "192.168.1.100", device: "AABBCCDDEEFF0011", sku: "H6160" });
    expect(dm.hasDeviceNeedingAppApi()).toBe(false);
    const dev = dm.getDevices()[0];
    dev.lanIp = undefined;
    dev.lastLanSeenAt = undefined;
    expect(dm.hasDeviceNeedingAppApi()).toBe(true);
  });
});

describe("loadFromCloud — scene loads that the rate limiter queues (issue #46, 2026-09-22)", () => {
  // Measured on the reporter's install (8 cloud-only H600D, 2.31.1 and
  // 2.37.1): the scenes call of a device that did not fit into the minute
  // window ran two minutes later, and NOTHING that ran afterwards persisted
  // or rebuilt — the cache carried `scenes: []` with `scenesChecked: true`,
  // the dropdown stayed at `---`, and every start refetched. The repo's own
  // inventory shows the same for the two hand-built fixture lights.
  const cloudLight = (id: string): CloudDevice => ({
    sku: "H600D",
    device: id,
    deviceName: `Bulb ${id}`,
    type: "devices.types.light",
    capabilities: lightCapabilities(),
  });
  const scenesAnswer = {
    lightScenes: [{ name: "Sunrise", value: { id: 1, paramId: 11 } }],
    diyScenes: [],
    snapshots: [],
  };

  function build(opts: { isUnloading?: () => boolean } = {}): {
    dm: DeviceManager;
    rl: RateLimiter;
    saved: Array<{ deviceId: string; scenes: number; scenesChecked?: boolean }>;
    cloudReady: string[];
    settle: () => Promise<void>;
    scenesCalls: () => number;
  } {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry(), opts.isUnloading);
    // Every device has its own read window since 2.39.0, so the bench holds
    // its own gate over the scene lanes: one free slot → everything after the
    // first scenes call queues until the bench frees the next. The device list
    // runs through the limiter too and passes the gate. (Until 2.40.0 the
    // bench used the day counter; a spent day now refuses instead of queuing,
    // audit A10.)
    // The bench frees the queue itself (settle); the limiter's own wake-up never fires here — mockTimers would fire
    // it at once, inside the call that armed it.
    const rl = new RateLimiter(
      mockLog,
      { ...(mockTimers as object), setTimeout: () => undefined } as never,
      CLOUD_LIMITS,
    );
    const gate = { slots: 1 };
    const listed = (lane: { kind: string }): boolean => lane.kind === "account-list";
    const waitFor = (rl as any).waitFor.bind(rl) as (lane: { kind: string }, budget: unknown) => number | undefined;
    (rl as any).waitFor = (lane: { kind: string }, budget: unknown): number | undefined =>
      gate.slots > 0 || listed(lane) ? waitFor(lane, budget) : 60_000;
    const spend = (rl as any).spend.bind(rl) as (lane: { kind: string }, budget: unknown) => unknown;
    (rl as any).spend = (lane: { kind: string }, budget: unknown): unknown => {
      if (!listed(lane)) {
        gate.slots--;
      }
      return spend(lane, budget);
    };
    dm.setRateLimiter(rl);
    const saved: Array<{ deviceId: string; scenes: number; scenesChecked?: boolean }> = [];
    dm.setSkuCache({
      loadAll: () => [],
      save: (entry: { deviceId: string; scenes: unknown[]; scenesChecked?: boolean }) => {
        saved.push({ deviceId: entry.deviceId, scenes: entry.scenes.length, scenesChecked: entry.scenesChecked });
        return Promise.resolve();
      },
      pruneStale: () => 0,
      clear: () => {},
      evictDevice: () => {},
    } as never);
    const cloudReady: string[] = [];
    dm.setCallbacks({
      onUpdate: () => {},
      onLanDeviceReady: () => {},
      onCloudDataReady: dev => {
        cloudReady.push(dev.deviceId);
      },
      onGroupMembersReady: () => {},
    });
    let scenesCalls = 0;
    dm.setCloudClient({
      getDevices: () => Promise.resolve([cloudLight("BULB000000000001"), cloudLight("BULB000000000002")]),
      getScenes: () => {
        scenesCalls++;
        return Promise.resolve(scenesAnswer);
      },
      getDiyScenes: () => Promise.resolve([]),
    } as any);
    // One minute reset frees ONE slot; a job needs two calls (scenes + DIY
    // scenes), so the bench keeps releasing until every job has settled.
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 20 && (dm as any).pendingSceneLoads.size > 0; i++) {
        gate.slots = 1;
        (rl as any).processQueue();
        await new Promise(r => setTimeout(r, 0));
      }
      await dm.whenSceneLoadsSettled();
    };
    return { dm, rl, saved, cloudReady, settle, scenesCalls: () => scenesCalls };
  }

  it("returns ok while the second light's scenes still wait, then persists AND rebuilds that light once its call ran", async () => {
    const { dm, saved, cloudReady, settle } = build();
    expect(await dm.loadFromCloud()).toEqual({ ok: true });
    const [first, second] = dm.getDevices();
    expect(first.scenes.map(s => s.name)).toEqual(["Sunrise"]); // ran immediately
    expect(second.scenes).toEqual([]); // queued — nothing to show yet
    expect(second.scenesChecked).toBeFalsy(); // not checked until the answer is in
    const rebuildsBefore = cloudReady.filter(id => id === "BULB000000000002").length;

    await settle();

    expect(second.scenes.map(s => s.name)).toEqual(["Sunrise"]);
    expect(second.scenesChecked).toBe(true);
    const persisted = saved.filter(s => s.deviceId === "BULB000000000002");
    expect(persisted.at(-1)).toEqual({ deviceId: "BULB000000000002", scenes: 1, scenesChecked: true });
    // Exactly one rebuild for the late light after its data arrived.
    expect(cloudReady.filter(id => id === "BULB000000000002").length - rebuildsBefore).toBe(1);
  });

  it("a queued call the limiter cancels keeps loadFromCloud ok, persists the light with scenesChecked=false and rebuilds nothing", async () => {
    const { dm, rl, saved, cloudReady, settle, scenesCalls } = build();
    expect(await dm.loadFromCloud()).toEqual({ ok: true });
    const second = dm.getDevices()[1];
    const rebuildsBefore = cloudReady.filter(id => id === "BULB000000000002").length;

    rl.stop(); // rejects every queued tracked call
    await settle();

    expect(scenesCalls()).toBe(1); // the cancelled call never ran
    expect(second.scenes).toEqual([]);
    expect(second.scenesChecked).toBe(false);
    expect(second.librariesCheckedAt).toBeUndefined(); // a question never asked is not "answered empty"
    // Persisted anyway — the capability entry must survive a cloud hiccup —
    // but WITHOUT the checked flag, so the next start fetches again.
    const persisted = saved.filter(s => s.deviceId === "BULB000000000002");
    expect(persisted.at(-1)).toEqual({ deviceId: "BULB000000000002", scenes: 0, scenesChecked: false });
    expect(cloudReady.filter(id => id === "BULB000000000002").length).toBe(rebuildsBefore);
  });

  it("the first device list runs through the limiter too — it counts in the list's window and in the day's", async () => {
    const { dm, rl } = build();
    expect(await dm.loadFromCloud()).toEqual({ ok: true });
    const used = Object.fromEntries(rl.getUsageSnapshot().windows.map(w => [w.lane, w.used]));
    expect(used["openapi-device-list/60s"]).toBe(1);
    expect(rl.getUsageSnapshot().usedToday).toBeGreaterThanOrEqual(1);
  });

  it("a full list window holds the first device list until it has room — nothing goes past the limiter", async () => {
    const { dm, rl } = build();
    (rl as any).limits = {
      ...CLOUD_LIMITS,
      "account-list": [
        { name: "test list", match: {}, limits: [{ max: 0, seconds: 60, per: "account", source: "test cap" }] },
      ],
    };
    let settled = false;
    void dm.loadFromCloud().then(() => (settled = true));
    await new Promise(r => setImmediate(r));
    expect(settled).toBe(false);
    expect(rl.getUsageSnapshot().queueLength).toBe(1);
    rl.stop();
  });

  it("three lights of one SKU share one library fetch per run and each is stamped as checked; a new run fetches again", async () => {
    const { dm, saved, settle } = build();
    const libraryCalls: string[] = [];
    dm.setApiClient({
      hasBearerToken: () => true,
      fetchSceneLibrary: (sku: string) => {
        libraryCalls.push(sku);
        return Promise.resolve([{ name: "Sunrise", sceneCode: 1, scenceParam: "AA==", sceneType: 2 }]);
      },
      fetchMusicLibrary: () => Promise.resolve([]),
      fetchDiyLibrary: () => Promise.resolve([]),
      fetchSkuFeatures: () => Promise.resolve(null),
      fetchSnapshots: () => Promise.resolve([]),
    } as never);
    dm.setCloudClient({
      getDevices: () =>
        Promise.resolve([
          cloudLight("BULB000000000001"),
          cloudLight("BULB000000000002"),
          cloudLight("BULB000000000003"),
        ]),
      getScenes: () => Promise.resolve(scenesAnswer),
      getDiyScenes: () => Promise.resolve([]),
    } as any);
    const before = Date.now();
    await dm.loadFromCloud();
    await settle();
    expect(libraryCalls).toEqual(["H600D"]); // one fetch for three bulbs
    for (const d of dm.getDevices()) {
      expect(d.sceneLibrary.map(s => s.name)).toEqual(["Sunrise"]);
      expect(d.librariesCheckedAt).toBeGreaterThanOrEqual(before);
      expect(saved.some(s => s.deviceId === d.deviceId)).toBe(true);
    }
    await dm.loadFromCloud();
    await settle();
    // The scene library is filled now (kept), the empty ones are remembered → no fetch this run.
    expect(libraryCalls).toEqual(["H600D"]);
    for (const d of dm.getDevices()) {
      d.sceneLibrary = [];
      d.librariesCheckedAt = undefined;
    }
    await dm.loadFromCloud();
    await settle();
    expect(libraryCalls).toEqual(["H600D", "H600D"]); // a new run, a new fetch — still one for the SKU
  });

  it("a library Govee rejects is not stamped as checked, and a rejected token asks for a fresh one (M6, 3.1.0)", async () => {
    const { dm, settle } = build();
    const refresh = vi.fn();
    dm.setBearerRefresher(refresh);
    const pleaseLogin = Object.assign(
      new Error("Govee rejected the music library of H600D: status=401 — please login"),
      {
        statusCode: 401,
      },
    );
    dm.setApiClient({
      hasBearerToken: () => true,
      fetchSceneLibrary: () => Promise.resolve([]),
      fetchMusicLibrary: () => Promise.reject(pleaseLogin),
      fetchDiyLibrary: () => Promise.resolve([]),
      fetchSkuFeatures: () => Promise.resolve(null),
      fetchSnapshots: () => Promise.resolve([]),
    } as never);
    await dm.loadFromCloud();
    await settle();
    for (const d of dm.getDevices()) {
      expect(d.librariesCheckedAt, `${d.deviceId}: a failed answer is no answer`).toBeUndefined();
    }
    expect(refresh).toHaveBeenCalled();
  });

  it("a light that only SHARED a dropped library fetch is not stamped as checked — it never made the call itself", async () => {
    // The second light of a SKU makes NO library call of its own: it awaits
    // the run's memo. Its own calls (scenes) go through fine, so the host's
    // catch never fires — the loader's cancellation report is its only signal
    // that nothing ran. Without it an empty library is remembered for a week.
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    // A limiter that drops exactly ONE App-API call — the run's first, which
    // is the shared scene-library fetch of the first light. Every later call
    // runs, so the SECOND light's own calls all succeed and its host's catch
    // never fires: only the loader's report can tell it that the library it
    // shares was never fetched.
    let appApiCalls = 0;
    dm.setRateLimiter({
      executeTracked: (fn: () => Promise<void>, lane: { kind: string }) => {
        if (lane.kind === "appapi" && appApiCalls++ === 0) {
          return Promise.reject(new Error("dropped"));
        }
        return fn();
      },
      tryExecute: (fn: () => Promise<void>) => fn().then(() => true),
      stop: () => {},
    } as never);
    dm.setSkuCache({
      loadAll: () => [],
      save: () => Promise.resolve(),
      pruneStale: () => 0,
      clear: () => {},
      evictDevice: () => {},
    } as never);
    let libraryCalls = 0;
    dm.setApiClient({
      hasBearerToken: () => true,
      fetchSceneLibrary: () => {
        libraryCalls++;
        return Promise.resolve([{ name: "Sunrise", sceneCode: 1, scenceParam: "AA==" }]);
      },
      fetchMusicLibrary: () => Promise.resolve([]),
      fetchDiyLibrary: () => Promise.resolve([]),
      fetchSkuFeatures: () => Promise.resolve(null),
      fetchSnapshots: () => Promise.resolve([]),
    } as never);
    dm.setCloudClient({
      getDevices: () => Promise.resolve([cloudLight("BULB000000000001"), cloudLight("BULB000000000002")]),
      getScenes: () => Promise.resolve(scenesAnswer),
      getDiyScenes: () => Promise.resolve([]),
    } as never);
    await dm.loadFromCloud();
    await dm.whenSceneLoadsSettled();
    expect(libraryCalls).toBe(0); // the App-API lane never ran
    const devices = dm.getDevices();
    expect(devices).toHaveLength(2);
    for (const d of devices) {
      expect(d.librariesCheckedAt, `${d.deviceId} must not remember an answer it never got`).toBeUndefined();
    }
  });

  it("unloading by the time the queued call ran: no rebuild, but the light is saved unconfirmed (H6)", async () => {
    // The cache is a file, not the closing database. A light missing from it
    // made the next cache start believe the account had no light — no cloud
    // list, and the cleanup removed the trees of the cloud-only lights.
    let unloading = false;
    const { dm, saved, cloudReady, settle } = build({ isUnloading: () => unloading });
    await dm.loadFromCloud();
    const savesBefore = saved.filter(s => s.deviceId === "BULB000000000002").length;
    const rebuildsBefore = cloudReady.filter(id => id === "BULB000000000002").length;

    unloading = true;
    await settle();

    const after = saved.filter(s => s.deviceId === "BULB000000000002");
    expect(after.length).toBe(savesBefore + 1);
    expect(after[after.length - 1].scenesChecked).toBe(false);
    expect(cloudReady.filter(id => id === "BULB000000000002").length).toBe(rebuildsBefore);
  });

  it("only a light gets a scene job — a device of another type spends no Cloud budget on libraries (DRY-11)", async () => {
    const { dm, settle, scenesCalls } = build();
    const plug = { ...cloudLight("PLUG000000000003"), type: "devices.types.socket" };
    (dm as any).cloudClient.getDevices = () => Promise.resolve([plug]);
    await dm.loadFromCloud();
    await settle();
    expect(scenesCalls()).toBe(0);
  });

  it("a scene job that throws still saves its light, unconfirmed (H6)", async () => {
    const { dm, saved, settle } = build();
    (dm as any).loadSceneDataFor = () => Promise.reject(new Error("boom"));
    await dm.loadFromCloud();
    await settle();
    const bulb = saved.filter(s => s.deviceId === "BULB000000000002");
    expect(bulb.length).toBeGreaterThan(0);
    expect(bulb[bulb.length - 1].scenesChecked).toBe(false);
  });
});

describe("requestStaleStatuses — the status request over the account broker (issue #47, 2.39.0)", () => {
  // The account list says `online:false` for every Wi-Fi light and appliance
  // in every recording (81 of 81), and it wins every two minutes. Asking the
  // device itself over the broker — what the app does when it opens — gets a
  // status packet within a second from a device that is there, and silence
  // from one that is not. The packet stamps `devicePushAt`; nothing else in
  // the reachability rules changes.
  function bench(): {
    dm: DeviceManager;
    asked: string[];
    delays: number[];
    add: (id: string, o?: Partial<GoveeDevice>) => GoveeDevice;
  } {
    const asked: string[] = [];
    const delays: number[] = [];
    const timers = {
      setInterval: () => undefined,
      clearInterval: () => undefined,
      clearTimeout: () => undefined,
      delay: () => Promise.resolve(),
      setTimeout: (cb: () => void, ms: number) => {
        delays.push(ms);
        cb();
        return undefined;
      },
    } as never;
    const dm = new DeviceManager(mockLog, timers, registry, new DeviceIdRegistry());
    dm.setStatusRequester(device => {
      asked.push(device.deviceId);
      return true;
    });
    const add = (id: string, o: Partial<GoveeDevice> = {}): GoveeDevice => {
      const d = createTestDevice({
        deviceId: id,
        lanIp: undefined,
        lastLanSeenAt: undefined,
        channels: { lan: false, mqtt: true, cloud: true },
        iotTopic: `GD/${id}`,
        ...o,
      });
      (dm as any).devices.set(`H6160_${id}`, d);
      return d;
    };
    return { dm, asked, delays, add };
  }

  it("asks every device with a topic whose own push is stale, one per second, and none twice inside the interval", () => {
    const { dm, asked, delays, add } = bench();
    const now = Date.now();
    add("AA:01"); // never pushed
    add("AA:02", { state: { online: true, devicePushAt: now - STATUS_REQUEST_INTERVAL_MS - 1 } });
    add("AA:03", { state: { online: true, devicePushAt: now - 60_000 } }); // fresh — no need to ask
    expect(dm.requestStaleStatuses(now)).toBe(2);
    expect(asked).toEqual(["AA:01", "AA:02"]);
    expect(delays).toEqual([0, 1000]);
    expect(dm.requestStaleStatuses(now + 60_000)).toBe(0); // asked a minute ago — wait for the interval
    // An interval later all three are stale — the third one's push has aged past the interval by then.
    expect(dm.requestStaleStatuses(now + STATUS_REQUEST_INTERVAL_MS + 1)).toBe(3);
  });

  it("leaves out LAN-driven lights, groups and devices without a topic", () => {
    const { dm, asked, add } = bench();
    add("BB:01", { lastLanSeenAt: Date.now() - 60_000 }); // LAN decides for this one
    add("BB:02", { iotTopic: undefined });
    add("BB:03", { sku: "BaseGroup" });
    expect(dm.requestStaleStatuses(Date.now())).toBe(0);
    expect(asked).toEqual([]);
  });

  it("hands the requester the catalog's statusCmdVersion — 1 for the seed H6121, 2 for everything else", () => {
    const catalog = {
      devices: {
        H6121: { name: "Smart Light", type: "light", status: "seed", quirks: { statusCmdVersion: 1 } },
        H600D: { name: "Bulb", type: "light", status: "reported" },
      },
    };
    const run = (): Array<[string, number]> => {
      const reg = new DeviceRegistry({ data: catalog as never });
      const timers = {
        setInterval: () => undefined,
        clearInterval: () => undefined,
        clearTimeout: () => undefined,
        delay: () => Promise.resolve(),
        setTimeout: (cb: () => void) => {
          cb();
          return undefined;
        },
      } as never;
      const dm = new DeviceManager(mockLog, timers, reg, new DeviceIdRegistry());
      const seen: Array<[string, number]> = [];
      dm.setStatusRequester((device, cmdVersion) => {
        seen.push([device.sku, cmdVersion]);
        return true;
      });
      for (const sku of ["H6121", "H600D"]) {
        const d = createTestDevice({
          sku,
          deviceId: `${sku}:01`,
          lanIp: undefined,
          lastLanSeenAt: undefined,
          channels: { lan: false, mqtt: true, cloud: true },
          iotTopic: `GD/${sku}`,
        });
        (dm as any).devices.set(`${sku}_01`, d);
      }
      expect(dm.requestStaleStatuses(Date.now())).toBe(2);
      return seen;
    };
    // A correction applies to its model whatever the model's status (GV-25).
    expect(run()).toEqual([
      ["H6121", 1],
      ["H600D", 2],
    ]);
  });

  it("without a requester (no account login) nothing is asked", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const d = createTestDevice({ lanIp: undefined, lastLanSeenAt: undefined, iotTopic: "GD/x" });
    (dm as any).devices.set("H6160_x", d);
    expect(dm.requestStaleStatuses(Date.now())).toBe(0);
  });

  describe("the account list is no proof about a device the adapter can ask itself (GV-09)", () => {
    const ID = "AABBCCDDEEFF0011";
    const MINUTE = 60_000;

    /**
     * A light without a local interface, its account list and its status requests.
     *
     * @param o What the device carries before the first list
     * @param connected Whether the account broker is connected
     */
    function account(
      o: Partial<GoveeDevice> = {},
      connected = true,
    ): {
      dm: DeviceManager;
      d: GoveeDevice;
      broker: { connected: boolean };
      asked: string[];
      online: () => boolean;
      list: (lastData?: AppDeviceEntry["lastData"], settings?: AppDeviceEntry["settings"]) => Promise<void>;
    } {
      const asked: string[] = [];
      const broker = { connected, publishCommand: () => true };
      const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      dm.setBrokerClient(broker);
      dm.setStatusRequester(device => {
        asked.push(device.deviceId);
        return broker.connected;
      });
      const d = createTestDevice({
        deviceId: ID,
        lanIp: undefined,
        lastLanSeenAt: undefined,
        channels: { lan: false, mqtt: true, cloud: true },
        state: { online: false },
        ...o,
      });
      (dm as any).devices.set(`${d.sku}_aabbccddeeff0011`, d);
      return {
        dm,
        d,
        broker,
        asked,
        online: () => resolveDeviceReachability(d).online,
        list: async (lastData, settings = { topic: "GD/own" }) => {
          dm.setApiClient({
            hasBearerToken: () => true,
            fetchDeviceList: () =>
              Promise.resolve([{ sku: d.sku, device: ID, deviceName: "Strip", lastData, settings }]),
          } as never);
          await dm.pollAppApi();
        },
      };
    }

    const saysOnline = (value: boolean): CloudStateCapability[] => [
      { type: "devices.capabilities.online", instance: "online", state: { value } },
    ];

    it("its 'online' is neither a report nor a sign of life, on the first list and on every later one", async () => {
      const { d, online, list } = account();
      for (let i = 0; i < 3; i++) {
        await list({ online: true });
        expect(online()).toBe(false);
      }
      expect(d.state).toEqual({ online: false });
    });

    it("an entry that says nothing about reachability is no sign of life either", async () => {
      const { d, online, list } = account();
      await list({ battery: 80 });
      expect(online()).toBe(false);
      expect(d.state.cloudLivenessAt).toBeUndefined();
    });

    it("it does not renew an older proof: a device that fell silent runs out", async () => {
      const at = Date.now() - 29 * MINUTE;
      const { d, list } = account({
        iotTopic: "GD/own",
        state: { online: true, cloudReportedOnline: true, cloudReportedBy: "stateRead", cloudReportedOnlineAt: at },
      });
      await list({ online: true });
      expect(d.state.cloudReportedOnlineAt).toBe(at);
      expect(resolveDeviceReachability(d, at + CLOUD_ONLINE_EVIDENCE_TTL_MS).online).toBe(false);
    });

    it("a fresh reading in the list counts, whatever the list says beside it — an old one does not", async () => {
      for (const flag of [true, false]) {
        const fresh = account({ iotTopic: "GD/own" });
        await fresh.list({ online: flag, tem: 2100, lastTime: Date.now() - 5 * MINUTE });
        expect(fresh.online(), `fresh, ${flag}`).toBe(true);
        const old = account({ iotTopic: "GD/own" });
        await old.list({ online: flag, tem: 2100, lastTime: Date.now() - 24 * 60 * MINUTE });
        expect(old.online(), `old, ${flag}`).toBe(false);
      }
    });

    it("what comes from the device itself counts: its status packet and the broker's 'online' event", async () => {
      for (const packet of [
        { cmd: "status", transaction: `v_${Date.now()}000`, state: { onOff: 1 } },
        { cmd: "online", state: { result: 1 } },
      ]) {
        const { dm, d, online, list } = account();
        await list({ online: true });
        expect(online()).toBe(false);
        dm.handleMqttStatus({ sku: d.sku, device: ID, ...packet });
        expect(online(), packet.cmd).toBe(true);
      }
    });

    it("the state read is not the account list: its 'online' counts as before", async () => {
      const { dm, d, online, list } = account();
      await list({ online: true });
      dm.applyCloudStateOnline(d, saysOnline(true));
      expect(online()).toBe(true);
    });

    it("where the adapter cannot ask, the list decides as before", async () => {
      const offline = account({}, false);
      await offline.list({ online: true });
      expect(offline.online(), "broker not connected").toBe(true);

      const noAccount = account();
      noAccount.dm.setStatusRequester(null);
      await noAccount.list({ online: true });
      expect(noAccount.online(), "nobody sends requests").toBe(true);

      const noTopic = account();
      await noTopic.list({ online: true }, {});
      expect(noTopic.online(), "no topic").toBe(true);
      await noTopic.list({ online: false }, {});
      expect(noTopic.online(), "no topic, offline").toBe(false);

      const silent = account({}, false);
      await silent.list({ battery: 80 });
      expect(silent.online(), "an entry is a sign of life there").toBe(true);
    });

    it("after a start a reachable device stays reachable until it could be asked, the broker up or not yet", async () => {
      for (const connected of [true, false]) {
        const { dm, d, asked, online, list } = account({}, connected);
        dm.applyCloudStateOnline(d, saysOnline(true));
        await list({ online: false });
        expect(online(), `first list, broker ${connected}`).toBe(true);
        dm.requestStaleStatuses();
        expect(asked).toEqual([ID]);
        await list({ online: false });
        expect(online(), `no answer by the second list, broker ${connected}`).toBe(false);
      }
    });
  });

  describe("a device behind a gateway has no address of its own (GV-24)", () => {
    const LAN = { ip: "192.168.1.77", device: "AABBCCDDEEFF0011", sku: "H5110" };
    const gatewayInfo = { sku: "H5044", device: "11:22:33:44:55:66:77:88" };

    /**
     * An H5110 the light search found before the account list named its gateway.
     *
     * @param settings what the account list says about it, poll by poll
     */
    async function polled(...settings: Array<Record<string, unknown>>): Promise<{ dm: DeviceManager; d: GoveeDevice }> {
      const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      const d = createTestDevice({
        sku: "H5110",
        type: "devices.types.thermometer",
        deviceId: LAN.device,
        lanIp: undefined,
        lastLanSeenAt: undefined,
      });
      (dm as any).devices.set("H5110_aabbccddeeff0011", d);
      expect(dm.handleLanDiscovery(LAN)).toBe(true);
      expect(d.lanIp).toBe(LAN.ip);
      for (const current of settings) {
        dm.setApiClient({
          hasBearerToken: () => true,
          fetchDeviceList: () =>
            Promise.resolve([
              { sku: "H5110", device: LAN.device, deviceName: "Sensor", lastData: {}, settings: current },
            ]),
        } as never);
        await dm.pollAppApi();
      }
      return { dm, d };
    }

    it("the topic beside its gateway is not taken, and an address learned before goes", async () => {
      const { d } = await polled({ topic: "GD/own", gatewayInfo });
      expect(d.gatewayDeviceId).toBe(gatewayInfo.device);
      for (const key of ["lanIp", "iotTopic", "lastLanReplyAt", "lastLanSeenAt"]) {
        expect(d).not.toHaveProperty(key);
      }
      expect(d.channels.lan).toBe(false);
    });

    it("a gateway named only by its model or only by its id counts", async () => {
      for (const only of [{ sku: "H5044" }, { device: gatewayInfo.device }]) {
        const { d } = await polled({ topic: "GD/own", gatewayInfo: only });
        expect(d.iotTopic).toBeUndefined();
        expect(d.lanIp).toBeUndefined();
      }
    });

    it("a topic learned before the gateway goes, and a later answer without the gateway gives none back", async () => {
      const before = await polled({ topic: "GD/own" });
      expect(before.d.iotTopic).toBe("GD/own");
      const { d } = await polled({ topic: "GD/own" }, { gatewayInfo }, { topic: "GD/own" });
      expect(d.iotTopic).toBeUndefined();
    });

    it("its answer to the light search binds no address, and it is asked nothing — a twin of its model still binds", async () => {
      const { dm, d } = await polled({ gatewayInfo });
      expect(dm.handleLanDiscovery(LAN)).toBe(false);
      expect(d.lanIp).toBeUndefined();
      expect(dm.handleLanDiscovery({ ...LAN, ip: "192.168.1.78", device: "AABBCCDDEEFF0099" })).toBe(true);
      expect(d.lanIp).toBeUndefined();
      expect(dm.getDevices().find(x => x.deviceId === "AABBCCDDEEFF0099")?.lanIp).toBe("192.168.1.78");
    });

    it("a later list that leaves its gateway out gives the light search nothing to bind either", async () => {
      const { dm, d } = await polled({ gatewayInfo }, {});
      expect(dm.handleLanDiscovery(LAN)).toBe(false);
      expect(d.lanIp).toBeUndefined();
    });
  });

  it("a later list answer without a topic leaves the known one in place — a partial answer never takes the address away", async () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const d = createTestDevice({ lanIp: undefined, lastLanSeenAt: undefined });
    (dm as any).devices.set("H6160_aabbccddeeff0011", d);
    const entry = (settings: Record<string, unknown> | undefined): AppDeviceEntry => ({
      sku: "H6160",
      device: "AABBCCDDEEFF0011",
      deviceName: "Strip",
      lastData: { online: false },
      settings,
    });
    let current = entry({ topic: "GD/0123456789abcdef0123456789abcdef" });
    dm.setApiClient({
      hasBearerToken: () => true,
      fetchDeviceList: () => Promise.resolve([current]),
    } as never);
    await dm.pollAppApi();
    expect(d.iotTopic).toBe("GD/0123456789abcdef0123456789abcdef");
    current = entry(undefined);
    await dm.pollAppApi();
    expect(d.iotTopic).toBe("GD/0123456789abcdef0123456789abcdef");
    current = entry({ topic: "" });
    await dm.pollAppApi();
    expect(d.iotTopic).toBe("GD/0123456789abcdef0123456789abcdef");
  });

  it("the account list names the hardware generation, and an old light's own brightness arrives as percent (#64)", async () => {
    const old = new DeviceRegistry({
      data: {
        devices: {
          H6199: {
            name: "TV Strip",
            type: "light",
            status: "seed",
            quirks: { accountBrightnessMin: 20 },
          },
        },
      },
    });
    const dm = new DeviceManager(mockLog, mockTimers, old, new DeviceIdRegistry());
    const d = createTestDevice({ sku: "H6199", lanIp: undefined, lastLanSeenAt: undefined });
    (dm as any).devices.set("H6199_aabbccddeeff0011", d);
    let versionHard: string | undefined = "1.00.01";
    dm.setApiClient({
      hasBearerToken: () => true,
      fetchDeviceList: () =>
        Promise.resolve([
          { sku: "H6199", device: "AABBCCDDEEFF0011", deviceName: "TV", versionHard } satisfies AppDeviceEntry,
        ]),
    } as never);
    const report = (brightness: number): number | undefined => {
      dm.handleMqttStatus({ sku: "H6199", device: "AABBCCDDEEFF0011", cmd: "status", state: { onOff: 1, brightness } });
      return d.state.brightness;
    };
    await dm.pollAppApi();
    expect(report(20), "issue #26: the bottom of the scale").toBe(1);
    expect(report(254)).toBe(100);
    versionHard = undefined;
    await dm.pollAppApi();
    expect(d.accountHardware, "a partial answer never takes the generation away").toBe("1.00.01");
    expect(goveeDeviceToCached(d)).not.toHaveProperty("accountHardware");
    versionHard = "3.02.01";
    await dm.pollAppApi();
    expect(report(20), "the later generation of the same model reports percent").toBe(20);
  });

  it("the report gets Govee's entry as it came, not the parser's projection (issue #50)", async () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const d = createTestDevice({ lanIp: undefined, lastLanSeenAt: undefined });
    (dm as any).devices.set("H6160_aabbccddeeff0011", d);
    const withRaw: AppDeviceEntry = {
      sku: "H6160",
      device: "AABBCCDDEEFF0011",
      deviceName: "Strip",
      lastData: { online: false },
      raw: { sku: "H6160", device: "AABBCCDDEEFF0011", deviceExt: { lastDeviceData: { online: false, bat: 87 } } },
    };
    let current: AppDeviceEntry = withRaw;
    dm.setApiClient({ hasBearerToken: () => true, fetchDeviceList: () => Promise.resolve([current]) } as never);
    await dm.pollAppApi();
    const bodyOf = async (): Promise<Record<string, any>> =>
      (
        (await dm.getDiagnostics().generate(d, "2.39.1")).apiHistory as Record<
          string,
          Array<{ body: Record<string, any> }>
        >
      )["/device/rest/devices/v1/list"].at(-1)!.body;
    expect((await bodyOf()).deviceExt.lastDeviceData).toEqual({ online: false, bat: 87 });
    // An entry without the raw copy (a stub, an older client) still records the parsed one.
    current = { ...withRaw, raw: undefined, deviceName: "Strip" };
    await dm.pollAppApi();
    expect((await bodyOf()).lastData).toEqual({ online: false });
  });

  it("the account list hands the device its topic — in memory, never in the cache", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const d = createTestDevice({ lanIp: undefined, lastLanSeenAt: undefined });
    (dm as any).devices.set("H6160_aabbccddeeff0011", d);
    const entry: AppDeviceEntry = {
      sku: "H6160",
      device: "AABBCCDDEEFF0011",
      deviceName: "Strip",
      lastData: { online: false },
      settings: { topic: "GD/0123456789abcdef0123456789abcdef" },
    };
    (dm as any).applyAppEntry?.(d, entry);
    dm.setApiClient({
      hasBearerToken: () => true,
      fetchDeviceList: () => Promise.resolve([entry]),
    } as never);
    return dm.pollAppApi().then(() => {
      expect(d.iotTopic).toBe("GD/0123456789abcdef0123456789abcdef");
      expect(goveeDeviceToCached(d)).not.toHaveProperty("iotTopic");
    });
  });
});

describe("what waits for an account token — libraries and group members (M3/M9, 2.40.0)", () => {
  // Without a token the account endpoints (music/DIY libraries, SKU features,
  // snapshot packets) were "asked" anyway, answered [] by the client itself,
  // and the empty result was stamped for LIBRARY_RECHECK_MS — a week without
  // the libraries on every start whose MQTT login came after the cloud list.
  function bench(): {
    dm: DeviceManager;
    bearer: { on: boolean };
    musicCalls: () => number;
    groupCalls: () => number;
  } {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    const bearer = { on: false };
    let music = 0;
    let groups = 0;
    dm.setCloudClient({
      getDevices: () =>
        Promise.resolve([
          {
            sku: "H600D",
            device: "BULB000000000009",
            deviceName: "Bulb",
            type: "devices.types.light",
            capabilities: lightCapabilities(),
          },
        ]),
      getScenes: () => Promise.resolve({ lightScenes: [], diyScenes: [], snapshots: [] }),
      getDiyScenes: () => Promise.resolve([]),
    } as any);
    dm.setApiClient({
      hasBearerToken: () => bearer.on,
      fetchSceneLibrary: () => Promise.resolve([]),
      fetchMusicLibrary: () => {
        music++;
        return Promise.resolve([{ name: "Energic", musicCode: 1 }]);
      },
      fetchDiyLibrary: () => Promise.resolve([]),
      fetchSkuFeatures: () => Promise.resolve(null),
      fetchSnapshots: () => Promise.resolve([]),
      fetchGroupMembers: () => {
        groups++;
        return Promise.resolve([{ groupId: 1234567, name: "Living room", devices: [] }]);
      },
    } as any);
    return { dm, bearer, musicCalls: () => music, groupCalls: () => groups };
  }

  it("a light loaded without a token is not stamped as checked", async () => {
    const { dm, musicCalls } = bench();
    await dm.loadFromCloud();
    await dm.whenSceneLoadsSettled();
    const [bulb] = dm.getDevices();
    expect(musicCalls()).toBe(0);
    expect(bulb.librariesCheckedAt).toBeUndefined();
    expect(bulb.scenesChecked).toBe(true); // the scenes came from the API key
  });

  it("the first token after the tree exists loads the libraries and stamps them", async () => {
    const { dm, bearer, musicCalls } = bench();
    await dm.loadFromCloud();
    await dm.whenSceneLoadsSettled();
    dm.enableBearerFollowUps(); // no token yet — nothing to do
    expect(musicCalls()).toBe(0);
    bearer.on = true;
    dm.onBearerToken();
    await dm.whenSceneLoadsSettled();
    const [bulb] = dm.getDevices();
    expect(musicCalls()).toBe(1);
    expect(bulb.musicLibrary.map(m => m.name)).toEqual(["Energic"]);
    expect(typeof bulb.librariesCheckedAt).toBe("number");
    // A later token (refresh) has nothing left to load.
    dm.onBearerToken();
    await dm.whenSceneLoadsSettled();
    expect(musicCalls()).toBe(1);
  });

  it("a token before the tree exists waits — enabling the follow-ups runs them", async () => {
    const { dm, bearer, musicCalls } = bench();
    await dm.loadFromCloud();
    await dm.whenSceneLoadsSettled();
    bearer.on = true;
    dm.onBearerToken();
    await dm.whenSceneLoadsSettled();
    expect(musicCalls()).toBe(0);
    dm.enableBearerFollowUps();
    await dm.whenSceneLoadsSettled();
    expect(musicCalls()).toBe(1);
  });

  it("a token that arrives while the light's job runs is used when the job ends", async () => {
    const { dm, bearer, musicCalls } = bench();
    dm.enableBearerFollowUps();
    // The MQTT login answers between the job's token check (start of the
    // libraries) and its end — during the public scene-library call.
    (dm as any).apiClient.fetchSceneLibrary = () => {
      bearer.on = true;
      return Promise.resolve([]);
    };
    await dm.loadFromCloud();
    await dm.whenSceneLoadsSettled();
    expect(musicCalls()).toBe(1);
  });

  it("a known app group whose members were never resolved gets them with the token — once", async () => {
    const { dm, bearer, groupCalls } = bench();
    (dm as any).devices.set(
      (dm as any).deviceKey("BaseGroup", "1234567"),
      createTestDevice({ sku: "BaseGroup", deviceId: "1234567", name: "Living room" }),
    );
    bearer.on = true;
    dm.enableBearerFollowUps();
    await new Promise(r => setTimeout(r, 0));
    expect(groupCalls()).toBe(1);
    dm.onBearerToken(); // the group list answered — a refreshed token asks nothing
    await new Promise(r => setTimeout(r, 0));
    expect(groupCalls()).toBe(1);
  });

  it("the refresh button without a token leaves the light waiting — the first token loads its libraries", async () => {
    const { dm, bearer, musicCalls } = bench();
    await dm.loadFromCloud();
    await dm.whenSceneLoadsSettled();
    dm.enableBearerFollowUps();
    (dm as any).librariesAwaitingBearer.clear(); // only the button's own job may put it back
    await dm.refreshSceneDataForDevice("BULB000000000009");
    expect(musicCalls()).toBe(0);
    bearer.on = true;
    dm.onBearerToken();
    await dm.whenSceneLoadsSettled();
    expect(musicCalls()).toBe(1);
  });

  it("the group list is attributed to app groups only — members, report entries and failures", async () => {
    const { dm, bearer } = bench();
    await dm.loadFromCloud();
    await dm.whenSceneLoadsSettled();
    const group = createTestDevice({ sku: "BaseGroup", deviceId: "1234567", name: "Living room" });
    (dm as any).devices.set((dm as any).deviceKey("BaseGroup", "1234567"), group);
    const [bulb] = dm.getDevices().filter(d => d.sku === "H600D");
    // A light that carries the group's number as its id is still no group.
    const lamp = createTestDevice({ sku: "H600D", deviceId: "1234567", name: "Lamp" });
    (dm as any).devices.set((dm as any).deviceKey("H600D", "1234567"), lamp);
    (dm as any).apiClient.fetchGroupMembers = () =>
      Promise.resolve([
        { groupId: 1234567, name: "Living room", devices: [{ sku: "H600D", deviceId: "BULB000000000009" }] },
      ]);
    bearer.on = true;
    const diag = dm.getDiagnostics();
    const success = vi.spyOn(diag, "recordApiSuccess");
    const failure = vi.spyOn(diag, "recordApiFailure");
    await dm.loadGroupMembers();
    expect(group.groupMembers).toEqual([{ sku: "H600D", deviceId: "BULB000000000009" }]);
    expect(bulb.groupMembers).toBeUndefined();
    expect(lamp.groupMembers).toBeUndefined();
    expect(success.mock.calls.map(c => c[0])).toEqual(["1234567"]);

    (dm as any).apiClient.fetchGroupMembers = () => Promise.reject(new Error("socket hang up"));
    await dm.loadGroupMembers();
    expect(failure.mock.calls.map(c => c[0])).toEqual(["1234567"]);
  });

  it("a token follow-up that throws is logged, never an unhandled rejection", async () => {
    const { dm, bearer } = bench();
    await dm.loadFromCloud();
    await dm.whenSceneLoadsSettled();
    const debugs: string[] = [];
    (dm as any).log = { ...mockLog, debug: (m: string) => debugs.push(m) };
    (dm as any).devices.set(
      (dm as any).deviceKey("BaseGroup", "1234567"),
      createTestDevice({ sku: "BaseGroup", deviceId: "1234567", name: "Living room" }),
    );
    vi.spyOn(dm, "loadGroupMembers").mockRejectedValue(new Error("groups broke"));
    vi.spyOn(dm as any, "loadLibrariesWithBearer").mockRejectedValue(new Error("libraries broke"));
    bearer.on = true;
    dm.enableBearerFollowUps();
    await dm.whenSceneLoadsSettled();
    await new Promise(r => setTimeout(r, 0));
    expect(
      debugs.some(d => d.includes("Group members after the first token failed") && d.includes("groups broke")),
    ).toBe(true);
    expect(debugs.some(d => d.includes("Library load for") && d.includes("libraries broke"))).toBe(true);
  });

  it("no app group — the token asks for no group members", async () => {
    const { dm, bearer, groupCalls } = bench();
    bearer.on = true;
    dm.enableBearerFollowUps();
    await new Promise(r => setTimeout(r, 0));
    expect(groupCalls()).toBe(0);
  });
});

describe("a cache start that lost a light — the account lists protect its tree (H6, 2.40.0)", () => {
  it("names the tree prefix of every device an ok list carries, groups under groups.", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    (dm as any).lastAppList = (dm as any).listSource(true, [
      { sku: "H5179", deviceId: "AA:BB:CC:DD:EE:FF:11:22" },
      { sku: "H600D", deviceId: "AA:BB:CC:DD:EE:FF:00:09" },
    ]);
    (dm as any).lastGroupList = (dm as any).listSource(true, [{ sku: "BaseGroup", deviceId: "1234567" }]);
    expect([...dm.accountListedPrefixes()].sort()).toEqual([
      "devices.h5179-1122",
      "devices.h600d-0009",
      "groups.basegroup-4567",
    ]);
  });

  it("names the tree the adapter's registry gave the device, not one derived again (3.0.0)", () => {
    // The registry kept a long id for this device — the protection must name exactly that tree.
    const dm = new DeviceManager(mockLog, mockTimers, registry, {
      prefixFor: (sku, deviceId) =>
        deviceId === "11:22:33:44:55:66:52:5F" ? "devices.h61be-112233445566525f" : `devices.${sku.toLowerCase()}-x`,
    });
    (dm as any).lastAppList = (dm as any).listSource(true, [{ sku: "H61BE", deviceId: "11:22:33:44:55:66:52:5F" }]);
    expect([...dm.accountListedPrefixes()]).toEqual(["devices.h61be-112233445566525f"]);
  });

  it("a list that did not answer plausibly protects nothing", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    (dm as any).lastAppList = (dm as any).listSource(false, [{ sku: "H600D", deviceId: "AA:BB:CC:DD:EE:FF:00:09" }]);
    expect(dm.accountListedPrefixes().size).toBe(0);
  });

  function gapBench(): { dm: DeviceManager; listCalls: () => number } {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    let calls = 0;
    dm.setCloudClient({
      getDevices: () => {
        calls++;
        return Promise.resolve([
          {
            sku: "H600D",
            device: "AA:BB:CC:DD:EE:FF:00:09",
            deviceName: "Bulb",
            type: "devices.types.light",
            capabilities: lightCapabilities(),
          },
        ]);
      },
      getScenes: () => Promise.resolve({ lightScenes: [], diyScenes: [], snapshots: [] }),
      getDiyScenes: () => Promise.resolve([]),
    } as any);
    (dm as any).lastAppList = (dm as any).listSource(true, [{ sku: "H600D", deviceId: "AA:BB:CC:DD:EE:FF:00:09" }]);
    return { dm, listCalls: () => calls };
  }

  it("reads the Cloud list once when a list names a device the map lacks — the light comes back", async () => {
    const { dm, listCalls } = gapBench();
    expect(dm.reloadForAccountGap()).toBe(true);
    await new Promise(r => setTimeout(r, 0));
    await dm.whenSceneLoadsSettled();
    expect(listCalls()).toBe(1);
    expect(dm.getDevices().map(d => d.sku)).toEqual(["H600D"]);
    // Once per session.
    expect(dm.reloadForAccountGap()).toBe(false);
    expect(listCalls()).toBe(1);
  });

  it("a failed gap reload is not repeated on the next cleanup pass — once per session", async () => {
    const { dm, listCalls } = gapBench();
    (dm as any).cloudClient.getDevices = () => {
      (dm as any).gapCalls = ((dm as any).gapCalls ?? 0) + 1;
      return Promise.reject(new Error("network down"));
    };
    expect(dm.reloadForAccountGap()).toBe(true);
    await new Promise(r => setTimeout(r, 0));
    // The list failed, so no Cloud list is known — the guard alone stops a second call.
    expect(dm.reloadForAccountGap()).toBe(false);
    expect((dm as any).gapCalls).toBe(1);
    expect(listCalls()).toBe(0);
  });

  it("a gap reload that throws is logged, never an unhandled rejection", async () => {
    const { dm } = gapBench();
    const debugs: string[] = [];
    (dm as any).log = { ...mockLog, debug: (m: string) => debugs.push(m) };
    vi.spyOn(dm, "loadFromCloud").mockRejectedValue(new Error("boom"));
    expect(dm.reloadForAccountGap()).toBe(true);
    await new Promise(r => setTimeout(r, 0));
    expect(debugs.some(d => d.includes("account gap failed") && d.includes("boom"))).toBe(true);
  });

  it("no reload once a Cloud list was read this session — its gaps are devices the Cloud does not list", () => {
    const { dm, listCalls } = gapBench();
    (dm as any).lastCloudList = (dm as any).listSource(true, []);
    expect(dm.reloadForAccountGap()).toBe(false);
    expect(listCalls()).toBe(0);
  });

  it("no reload without a Cloud client (no API key)", () => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    (dm as any).lastAppList = (dm as any).listSource(true, [{ sku: "H600D", deviceId: "AA:BB:CC:DD:EE:FF:00:09" }]);
    expect(dm.reloadForAccountGap()).toBe(false);
  });

  it("no reload when the map holds every listed device", () => {
    const { dm, listCalls } = gapBench();
    (dm as any).devices.set(
      (dm as any).deviceKey("H600D", "AA:BB:CC:DD:EE:FF:00:09"),
      createTestDevice({ sku: "H600D", deviceId: "AA:BB:CC:DD:EE:FF:00:09" }),
    );
    expect(dm.reloadForAccountGap()).toBe(false);
    expect(listCalls()).toBe(0);
  });
});

describe("a failed command leaves the value unconfirmed — the device is asked once (issue #51)", () => {
  const cloudLight = (dm: DeviceManager, id = "AABBCCDDEEFF0051", o: Partial<GoveeDevice> = {}): GoveeDevice => {
    const d = createTestDevice({
      deviceId: id,
      lanIp: undefined,
      lastLanSeenAt: undefined,
      channels: { lan: false, mqtt: true, cloud: true },
      ...o,
    });
    // under the key the adapter itself files a device by — only that one is a device it runs (`holds`)
    (dm as any).devices.set((dm as any).deviceKey(d.sku, d.deviceId), d);
    return d;
  };
  const dnsFailure = (): Error =>
    Object.assign(new Error("getaddrinfo EAI_AGAIN openapi.api.govee.com"), { code: "EAI_AGAIN", neverSent: true });

  describe("the mark", () => {
    it("is set by a failed command and cleared by a successful one — a group member goes the same way", async () => {
      const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      let fail = true;
      dm.setCloudClient({
        controlDevice: () => (fail ? Promise.reject(dnsFailure()) : Promise.resolve()),
      } as never);
      const dev = cloudLight(dm);
      await expect(dm.sendCommand(dev, "power", false)).rejects.toThrow("EAI_AGAIN");
      expect(typeof dev.unconfirmedSince).toBe("number");
      fail = false;
      await dm.sendCommand(dev, "power", false);
      expect(dev.unconfirmedSince).toBeUndefined();
    });

    it("is cleared by a status packet carrying the device's state — its real value is in the tree again", () => {
      const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      const dev = cloudLight(dm, "AABBCCDDEEFF0052", { unconfirmedSince: Date.now() - 1000 });
      dm.handleMqttStatus({ sku: dev.sku, device: dev.deviceId, state: { onOff: 1 } });
      expect(dev.unconfirmedSince).toBeUndefined();
    });

    it("survives a packet without state — nothing about the value was said", () => {
      const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      const dev = cloudLight(dm, "AABBCCDDEEFF0053", { unconfirmedSince: Date.now() - 1000 });
      dm.handleMqttStatus({ sku: dev.sku, device: dev.deviceId });
      expect(typeof dev.unconfirmedSince).toBe("number");
    });
  });

  describe("with an account: one status request per failure, past both 10-minute gates", () => {
    function bench(sendOk = true): { dm: DeviceManager; asked: string[]; ok: { value: boolean } } {
      const asked: string[] = [];
      const ok = { value: sendOk };
      const timers = {
        setInterval: () => undefined,
        clearInterval: () => undefined,
        clearTimeout: () => undefined,
        delay: () => Promise.resolve(),
        setTimeout: (cb: () => void) => {
          cb();
          return undefined;
        },
      } as never;
      const dm = new DeviceManager(mockLog, timers, registry, new DeviceIdRegistry());
      dm.setStatusRequester(device => {
        asked.push(device.deviceId);
        return ok.value;
      });
      return { dm, asked, ok };
    }

    it("asks a device that pushed a minute ago and was asked a minute ago — once", () => {
      const { dm, asked } = bench();
      const now = Date.now();
      cloudLight(dm, "AABBCCDDEEFF0054", {
        iotTopic: "GD/54",
        lastStatusRequestAt: now - 60_000,
        unconfirmedSince: now - 1000,
        state: { online: true, devicePushAt: now - 60_000 },
      });
      expect(dm.requestStaleStatuses(now)).toBe(1);
      expect(dm.requestStaleStatuses(now + 1000)).toBe(0); // the same failure is not asked about twice
      expect(asked).toEqual(["AABBCCDDEEFF0054"]);
    });

    it("a new failure is asked about again", () => {
      const { dm, asked } = bench();
      const now = Date.now();
      const dev = cloudLight(dm, "AABBCCDDEEFF0055", {
        iotTopic: "GD/55",
        unconfirmedSince: now - 1000,
        state: { online: true, devicePushAt: now - 60_000 },
      });
      dm.requestStaleStatuses(now);
      dev.unconfirmedSince = now + 5000;
      expect(dm.requestStaleStatuses(now + 6000)).toBe(1);
      expect(asked).toHaveLength(2);
    });

    it("a request the broker could not take is asked again on the next tick", () => {
      const { dm, asked, ok } = bench(false);
      const now = Date.now();
      const dev = cloudLight(dm, "AABBCCDDEEFF0056", {
        iotTopic: "GD/56",
        lastStatusRequestAt: now - 60_000,
        unconfirmedSince: now - 1000,
        state: { online: true, devicePushAt: now - 60_000 },
      });
      dm.requestStaleStatuses(now);
      expect(dev.lastStatusRequestAt).toBe(now - 60_000);
      ok.value = true;
      expect(dm.requestStaleStatuses(now + 120_000)).toBe(1);
      expect(asked).toHaveLength(2);
    });

    it("an unmarked device with a fresh push is still left alone", () => {
      const { dm } = bench();
      const now = Date.now();
      cloudLight(dm, "AABBCCDDEEFF0057", { iotTopic: "GD/57", state: { online: true, devicePushAt: now - 60_000 } });
      expect(dm.requestStaleStatuses(now)).toBe(0);
    });
  });

  describe("without a status path: one cloud state read that writes the values", () => {
    const answer: CloudStateCapability[] = [
      { type: "devices.capabilities.online", instance: "online", state: { value: true } },
      { type: "devices.capabilities.on_off", instance: "powerSwitch", state: { value: 1 } },
    ];
    function bench(read: () => Promise<CloudStateCapability[]> = () => Promise.resolve(answer)): {
      dm: DeviceManager;
      reads: string[];
      written: Array<{ device: string; caps: CloudStateCapability[] }>;
    } {
      const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
      const reads: string[] = [];
      const written: Array<{ device: string; caps: CloudStateCapability[] }> = [];
      dm.setCloudClient({
        getDeviceState: (_sku: string, id: string) => {
          reads.push(id);
          return read();
        },
      } as never);
      dm.setOnCloudStateRead((device, caps) => {
        written.push({ device: device.deviceId, caps });
        return Promise.resolve();
      });
      return { dm, reads, written };
    }
    const fresh = (): Partial<GoveeDevice> => ({
      unconfirmedSince: Date.now() - 1000,
      state: { online: true, cloudReportedOnline: true, cloudReportedOnlineAt: Date.now() - 60_000 },
    });

    it("reads a marked device although its evidence is fresh, writes the values, clears the mark", async () => {
      const { dm, reads, written } = bench();
      const dev = cloudLight(dm, "AABBCCDDEEFF0058", fresh());
      expect(await dm.refreshExpiringReachability()).toBe(1);
      expect(reads).toEqual(["AABBCCDDEEFF0058"]);
      expect(written).toEqual([{ device: "AABBCCDDEEFF0058", caps: answer }]);
      expect(dev.unconfirmedSince).toBeUndefined();
    });

    it("a device the user deleted while its read waited writes nothing and keeps no reachability (2026-12-15)", async () => {
      const running: { dm?: DeviceManager } = {};
      const { dm, written } = bench(() => {
        // the user deletes the device on its card while the read is on the way
        running.dm?.forgetDeletedDevice("H6160", "AABBCCDDEEFF005C");
        return Promise.resolve(answer);
      });
      running.dm = dm;
      const dev = cloudLight(dm, "AABBCCDDEEFF005C", fresh());
      const before = dev.state.cloudReportedOnlineAt;
      expect(await dm.refreshExpiringReachability()).toBe(1);
      expect(written).toEqual([]);
      expect(dev.state.cloudReportedOnlineAt).toBe(before);
    });

    it("an ordinary refresh does not write values — a lagging state could undo a confirmed command", async () => {
      const { dm, written } = bench();
      cloudLight(dm, "AABBCCDDEEFF0059", {
        state: {
          online: true,
          cloudReportedOnline: true,
          cloudReportedOnlineAt: Date.now() - CLOUD_REACHABILITY_REFRESH_MS - 60_000,
        },
      });
      expect(await dm.refreshExpiringReachability()).toBe(1);
      expect(written).toEqual([]);
    });

    it("leaves a device with a topic to the status request when an account broker is wired — no REST budget spent", async () => {
      const { dm, reads } = bench();
      dm.setStatusRequester(() => true);
      cloudLight(dm, "AABBCCDDEEFF005A", { ...fresh(), iotTopic: "GD/5A" });
      expect(await dm.refreshExpiringReachability()).toBe(0);
      expect(reads).toEqual([]);
    });

    it("reads a marked device without a topic even when a broker is wired", async () => {
      const { dm, reads } = bench();
      dm.setStatusRequester(() => true);
      cloudLight(dm, "AABBCCDDEEFF005B", fresh());
      expect(await dm.refreshExpiringReachability()).toBe(1);
      expect(reads).toEqual(["AABBCCDDEEFF005B"]);
    });

    it("a read that never went out keeps the mark, and the five-minute floor still holds", async () => {
      const { dm, reads } = bench(() => Promise.reject(dnsFailure()));
      const dev = cloudLight(dm, "AABBCCDDEEFF005C", fresh());
      expect(await dm.refreshExpiringReachability()).toBe(1);
      expect(typeof dev.unconfirmedSince).toBe("number");
      expect(await dm.refreshExpiringReachability()).toBe(0); // within the floor
      expect(reads).toHaveLength(1);
    });

    it("a LAN-driven light is not read for the mark", async () => {
      const { dm, reads } = bench();
      cloudLight(dm, "AABBCCDDEEFF005D", { ...fresh(), lastLanSeenAt: Date.now() - 60_000 });
      expect(await dm.refreshExpiringReachability()).toBe(0);
      expect(reads).toEqual([]);
    });

    it("a read that reached Govee has asked, also when the answer was an error — the device is not asked again", async () => {
      const { dm, reads } = bench(() => Promise.reject(new HttpError("HTTP 500", 500, {})));
      const dev = cloudLight(dm, "AABBCCDDEEFF005F", fresh());
      expect(await dm.refreshExpiringReachability()).toBe(1);
      expect(dev.unconfirmedSince).toBeUndefined();
      dev.lastReachabilityRefreshAt = undefined;
      expect(await dm.refreshExpiringReachability()).toBe(0);
      expect(reads).toHaveLength(1);
    });

    it("a command that fails while the read is on its way is asked about on its own", async () => {
      const running: { dev?: GoveeDevice } = {};
      const later = Date.now() + 5000;
      const { dm } = bench(() => {
        running.dev!.unconfirmedSince = later;
        return Promise.resolve(answer);
      });
      running.dev = cloudLight(dm, "AABBCCDDEEFF0060", fresh());
      await dm.refreshExpiringReachability();
      expect(running.dev.unconfirmedSince).toBe(later);
    });

    describe("a device with a daily allowance of its own", () => {
      const purifier = (dm: DeviceManager, o: Partial<GoveeDevice> = fresh()): GoveeDevice =>
        cloudLight(dm, "AABBCCDDEEFF0061", { sku: "H7127", type: "devices.types.air_purifier", ...o });
      // Later the same check runs again, with every wait between two reads over.
      const again = (dm: DeviceManager, dev: GoveeDevice): Promise<number> => {
        dev.lastReachabilityRefreshAt = undefined;
        return dm.refreshExpiringReachability();
      };

      it("is asked once after a failed command, the values are written", async () => {
        const { dm, reads, written } = bench();
        const dev = purifier(dm);
        await dm.refreshExpiringReachability();
        await again(dm, dev);
        expect(reads).toEqual(["AABBCCDDEEFF0061"]);
        expect(written).toEqual([{ device: "AABBCCDDEEFF0061", caps: answer }]);
      });

      it("without a failed command is never asked, however old its evidence (#47)", async () => {
        const { dm, reads } = bench();
        const dev = purifier(dm, { state: { online: true, cloudReportedOnlineAt: Date.now() - 86_400_000 } });
        await dm.refreshExpiringReachability();
        await again(dm, dev);
        expect(reads).toEqual([]);
      });

      it("a question Govee answered with an error is spent", async () => {
        const { dm, reads } = bench(() => Promise.reject(new HttpError("HTTP 500", 500, {})));
        const dev = purifier(dm);
        await dm.refreshExpiringReachability();
        await again(dm, dev);
        expect(reads).toHaveLength(1);
      });

      it("a question that never went out for want of a connection is asked later", async () => {
        let connected = false;
        const { dm, reads, written } = bench(() =>
          connected ? Promise.resolve(answer) : Promise.reject(dnsFailure()),
        );
        const dev = purifier(dm);
        await dm.refreshExpiringReachability();
        expect(written).toEqual([]);
        connected = true;
        await again(dm, dev);
        expect(reads).toHaveLength(2);
        expect(written).toHaveLength(1);
      });

      it("a question held back here after a 429 waits until the pause is over, then it is asked", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          let heldMs = 3_600_000;
          const { dm, reads, written } = bench(() =>
            heldMs > 0
              ? Promise.reject(Object.assign(new HttpError("HTTP 429", 429, {}), { heldMs }))
              : Promise.resolve(answer),
          );
          purifier(dm);
          await dm.refreshExpiringReachability();
          vi.setSystemTime(Date.now() + 3_599_000);
          await dm.refreshExpiringReachability();
          expect(reads).toHaveLength(1);
          heldMs = 0;
          vi.setSystemTime(Date.now() + 1_000);
          await dm.refreshExpiringReachability();
          expect(reads).toHaveLength(2);
          expect(written).toHaveLength(1);
        } finally {
          vi.useRealTimers();
        }
      });

      it("the question is booked on the device's allowance; with the allowance spent it does not go out and stays open", async () => {
        let now = 1_800_000_000_000;
        const limiter = new RateLimiter(mockLog, mockTimers, undefined, () => now);
        const { dm, reads } = bench();
        dm.setRateLimiter(limiter);
        const dev = purifier(dm);
        const used = (): number =>
          limiter.getUsageSnapshot().windows.find(w => w.lane.startsWith("appliance-day/"))?.used ?? 0;
        const spend = async (calls: number): Promise<void> => {
          for (let i = 0; i < calls; i++) {
            await limiter.tryExecute(
              () => Promise.resolve(),
              { kind: "device-control", deviceKey: limiterDeviceKey(dev) },
              0,
              applianceBudget(dev),
            );
            now += 60_000;
          }
        };
        await spend(CLOUD_APPLIANCE_DAILY_LIMIT - 1);
        await dm.refreshExpiringReachability();
        expect(reads).toHaveLength(1);
        expect(used()).toBe(CLOUD_APPLIANCE_DAILY_LIMIT);

        dev.unconfirmedSince = Date.now();
        await again(dm, dev);
        expect(reads).toHaveLength(1);
        expect(typeof dev.unconfirmedSince).toBe("number");

        now += 86_400_000;
        await again(dm, dev);
        expect(reads).toHaveLength(2);
      });
    });
  });
});

describe("loadFromCloud — a scene list Govee answers with 429 (homebridge-govee #1362, upstream sighting 2026-10-20)", () => {
  // homebridge-govee 11.39.1 measured it: past a dozen devices Govee answers the start's scene lists with 429, and the
  // tail of the list kept no scene selector until the next restart. Here the call gate holds the host for Retry-After
  // and answers every call in that time with 429 itself — one 429 used to leave every later light without scenes,
  // stamped as checked although Govee never answered.
  const light = (id: string): CloudDevice => ({
    sku: "H600D",
    device: id,
    deviceName: `Bulb ${id}`,
    type: "devices.types.light",
    capabilities: lightCapabilities(),
  });
  const scenesAnswer = {
    lightScenes: [{ name: "Sunrise", value: { id: 1, paramId: 11 } }],
    diyScenes: [],
    snapshots: [],
  };
  function bench(getScenes: () => Promise<unknown>): { dm: DeviceManager; delays: number[] } {
    const delays: number[] = [];
    const timers = {
      setInterval: () => undefined,
      clearInterval: () => undefined,
      setTimeout: () => undefined,
      clearTimeout: () => undefined,
      delay: (ms: number): Promise<void> => {
        delays.push(ms);
        return Promise.resolve();
      },
    };
    const dm = new DeviceManager(
      mockLog,
      timers,
      new DeviceRegistry({ data: { devices: {} } }),
      new DeviceIdRegistry(),
    );
    dm.setCallbacks({
      onUpdate: () => {},
      onLanDeviceReady: () => {},
      onCloudDataReady: () => {},
      onGroupMembersReady: () => {},
    });
    dm.setCloudClient({
      getDevices: () => Promise.resolve([light("BULB000000000001")]),
      getScenes,
      getDiyScenes: () => Promise.resolve([]),
    } as never);
    return { dm, delays };
  }

  it("waits out Govee's Retry-After and asks again, so the light gets its scenes in this run", async () => {
    let calls = 0;
    const { dm, delays } = bench(() => {
      calls++;
      return calls === 1
        ? Promise.reject(new HttpError("HTTP 429", 429, { "retry-after": "7" }))
        : Promise.resolve(scenesAnswer);
    });
    expect(await dm.loadFromCloud()).toEqual({ ok: true });
    await dm.whenSceneLoadsSettled();
    const [bulb] = dm.getDevices();
    expect(calls).toBe(2);
    expect(delays).toContain(7000);
    expect(bulb.scenes.map(s => s.name)).toEqual(["Sunrise"]);
    expect(bulb.scenesChecked).toBe(true);
  });

  it("a scene list Govee never answered is not checked — the next start asks again", async () => {
    let calls = 0;
    const { dm, delays } = bench(() => {
      calls++;
      return Promise.reject(new HttpError("HTTP 503", 503, {}));
    });
    expect(await dm.loadFromCloud()).toEqual({ ok: true });
    await dm.whenSceneLoadsSettled();
    const [bulb] = dm.getDevices();
    expect(calls).toBe(1); // only a rate limit is waited out and asked again
    expect(delays).toEqual([]);
    expect(bulb.scenes).toEqual([]);
    expect(bulb.scenesChecked).toBe(false);
  });

  it("a rate limit that holds through every retry leaves the light unchecked", async () => {
    let calls = 0;
    const { dm } = bench(() => {
      calls++;
      return Promise.reject(new HttpError("HTTP 429", 429, {}));
    });
    expect(await dm.loadFromCloud()).toEqual({ ok: true });
    await dm.whenSceneLoadsSettled();
    expect(calls).toBe(3); // the first ask and two after a wait
    expect(dm.getDevices()[0].scenesChecked).toBe(false);
  });
});

describe("readLibrariesLive — the report's fresh look at Govee (E5)", () => {
  it("asks the Cloud for scenes and DIY scenes and the App API for a light's libraries — and changes nothing", async () => {
    const dm = new DeviceManager(
      mockLog,
      mockTimers,
      new DeviceRegistry({ data: { devices: {} } }),
      new DeviceIdRegistry(),
    );
    const asked: string[] = [];
    const answer = (name: string, value: unknown) => (): Promise<unknown> => {
      asked.push(name);
      return Promise.resolve(value);
    };
    dm.setCloudClient({
      getScenes: answer("scenes", { lightScenes: [], diyScenes: [], snapshots: [] }),
      getDiyScenes: answer("diy-scenes", []),
    } as never);
    dm.setApiClient({
      fetchSceneLibrary: answer("scene-library", [{ name: "Aurora", sceneCode: 1 }]),
      fetchMusicLibrary: answer("music-library", []),
      fetchDiyLibrary: answer("diy-library", []),
      fetchSkuFeatures: answer("features", null),
      fetchSnapshots: answer("snapshots", []),
      hasBearerToken: () => true,
    } as never);
    const device = createTestDevice({ sceneLibrary: [] });
    const live = await dm.readLibrariesLive(device);
    expect(asked).toEqual([
      "scenes",
      "diy-scenes",
      "scene-library",
      "music-library",
      "diy-library",
      "features",
      "snapshots",
    ]);
    expect(live.sceneLibrary).toEqual([{ name: "Aurora", sceneCode: 1 }]);
    // the answer goes into the report only — the device keeps what it had
    expect(device.sceneLibrary).toEqual([]);
  });

  it("an answer that fails stands as its error, the others still come", async () => {
    const dm = new DeviceManager(
      mockLog,
      mockTimers,
      new DeviceRegistry({ data: { devices: {} } }),
      new DeviceIdRegistry(),
    );
    dm.setCloudClient({
      getScenes: () => Promise.reject(new Error("HTTP 503")),
      getDiyScenes: () => Promise.resolve([]),
    } as never);
    const live = await dm.readLibrariesLive(createTestDevice({ type: "devices.types.heater" }));
    expect(live).toEqual({ cloudScenes: { error: expect.stringContaining("503") as string }, cloudDiyScenes: [] });
  });
});

describe("askStatus and the broker read-back — asking a device over the account broker (E1, K18)", () => {
  function bench(unloading = false): {
    dm: DeviceManager;
    asked: Array<{ id: string; version: number }>;
    fire: (i: number) => void;
    cleared: unknown[];
    device: GoveeDevice;
    answer: () => void;
    setAnswer: (v: boolean) => void;
  } {
    const asked: Array<{ id: string; version: number }> = [];
    const pending: Array<() => void> = [];
    const cleared: unknown[] = [];
    let reply = true;
    const timers = {
      setInterval: () => undefined,
      clearInterval: () => undefined,
      delay: () => Promise.resolve(),
      setTimeout: (cb: () => void) => {
        pending.push(cb);
        return pending.length as never;
      },
      clearTimeout: (h: unknown) => {
        cleared.push(h);
      },
    } as never;
    const dm = new DeviceManager(mockLog, timers, registry, new DeviceIdRegistry(), () => unloading);
    dm.setStatusRequester((device, version) => {
      asked.push({ id: device.deviceId, version });
      return reply;
    });
    const device = createTestDevice({
      lanIp: undefined,
      lastLanSeenAt: undefined,
      channels: { lan: false, mqtt: true, cloud: true },
      iotTopic: "GD/abc",
    });
    (dm as any).devices.set(`${device.sku}_${device.deviceId}`, device);
    return {
      dm,
      asked,
      fire: i => pending[i](),
      cleared,
      device,
      answer: () =>
        dm.handleMqttStatus({
          sku: device.sku,
          device: device.deviceId,
          cmd: "status",
          state: { onOff: 1 },
          op: { command: ["qkIwAAAAAAAAAAAAAAAAAAAAANg="] },
          lanAddress: "192.168.1.50",
        }),
      setAnswer: v => {
        reply = v;
      },
    };
  }

  it("a music command is followed by one status request, however many came before it", () => {
    const b = bench();
    b.dm.askAfterMusic(b.device);
    b.dm.askAfterMusic(b.device, 5000);
    expect(b.asked).toEqual([]);
    expect(b.cleared).toEqual([1]);
    b.fire(1);
    expect(b.asked).toEqual([{ id: b.device.deviceId, version: 2 }]);
  });

  it("returns as soon as the device answers, says after how long, and drops its own wait", async () => {
    const b = bench();
    const asking = b.dm.askStatus(b.device, 3000);
    expect(b.asked).toEqual([{ id: b.device.deviceId, version: 2 }]);
    expect(b.device.lastStatusRequestAt).toBeTypeOf("number");
    b.answer();
    const result = await asking;
    expect(result.sent).toBe(true);
    expect(result.answeredAfterMs).toBeTypeOf("number");
    expect(b.cleared).toEqual([1]);
  });

  it("returns the packet the device answered with — its state and frames, never its address", async () => {
    const b = bench();
    const asking = b.dm.askStatus(b.device, 3000);
    b.answer();
    expect((await asking).answer).toEqual({
      cmd: "status",
      state: { onOff: 1 },
      op: { command: ["qkIwAAAAAAAAAAAAAAAAAAAAANg="] },
    });
  });

  it("says nothing was sent when the broker cannot carry it, and waits for nothing", async () => {
    const b = bench();
    b.setAnswer(false);
    await expect(b.dm.askStatus(b.device, 3000)).resolves.toEqual({ sent: false, cmdVersion: 2 });
    expect(b.device.lastStatusRequestAt).toBeUndefined();
  });

  it("a request that did not go out leaves the wait of another one alone, and no timer behind", async () => {
    const b = bench();
    const first = b.dm.askStatus(b.device, 3000);
    b.setAnswer(false);
    await b.dm.askStatus(b.device, 3000);
    expect(() => b.fire(1)).toThrow(); // only the first request waits
    b.answer();
    expect((await first).answeredAfterMs).toBeTypeOf("number");
  });

  it("a device that stays silent is no answer — and a second report asking at the same time still gets its own", async () => {
    const b = bench();
    const first = b.dm.askStatus(b.device, 3000);
    const second = b.dm.askStatus(b.device, 3000);
    b.fire(0); // the first wait runs out
    await expect(first).resolves.toEqual({ sent: true, cmdVersion: 2 });
    b.answer();
    const result = await second;
    expect(result.answeredAfterMs).toBeTypeOf("number");
  });

  it("asks once after a broker command and stamps the request only when it went out", () => {
    const b = bench();
    (b.dm as any).commandRouter.onBrokerReadBack(b.device);
    expect(b.asked).toEqual([{ id: b.device.deviceId, version: 2 }]);
    expect(b.device.lastStatusRequestAt).toBeTypeOf("number");
    const c = bench();
    c.setAnswer(false);
    (c.dm as any).commandRouter.onBrokerReadBack(c.device);
    expect(c.asked).toHaveLength(1);
    expect(c.device.lastStatusRequestAt).toBeUndefined();
  });

  it("asks nothing once the adapter is unloading", () => {
    const b = bench(true);
    (b.dm as any).commandRouter.onBrokerReadBack(b.device);
    expect(b.asked).toEqual([]);
  });
});

describe("a device the user deleted on its card never comes back (yamaha's way, 2026-12-15)", () => {
  const LAMP = { sku: "H6008", deviceId: "AA:BB:CC:DD:EE:FF:12:34" };
  let dir: string;
  let dm: DeviceManager;
  let store: ExcludedDevices;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "govee-dm-excluded-"));
    store = new ExcludedDevices(dir, mockLog);
    store.load();
    store.add({ ...LAMP, tree: "devices.h6008-1234", name: "Desk" });
    dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    dm.setExcludedDevices(store);
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cloudEntry = (sku: string, device: string, deviceName: string): Record<string, unknown> => ({
    sku,
    device,
    deviceName,
    type: "devices.types.light",
    capabilities: lightCapabilities(),
  });

  it("the account's device list skips it and takes every other device", () => {
    (dm as any).mergeCloudDevices([
      cloudEntry(LAMP.sku, "aabbccddeeff1234", "Desk"),
      cloudEntry("H6008", "AA:BB:CC:DD:EE:FF:99:99", "Hall"),
    ]);
    expect(dm.getDevices().map(d => d.name)).toEqual(["Hall"]);
  });

  it("its cache file restores nothing", () => {
    const cached = goveeDeviceToCached(createTestDevice({ ...LAMP, name: "Desk" }));
    dm.setSkuCache({ loadAll: () => [cached], save: () => {}, pruneStale: () => 0, clear: () => {} } as never);
    dm.loadFromCache();
    expect(dm.getDevices()).toEqual([]);
  });

  it("its LAN reply is ignored — and never bound to another light of its model that has no address yet", () => {
    (dm as any).mergeCloudDevices([cloudEntry("H6008", "AA:BB:CC:DD:EE:FF:99:99", "Hall")]);
    expect(dm.handleLanDiscovery({ ip: "192.168.1.60", device: "AABBCCDDEEFF1234", sku: "H6008" })).toBe(false);
    expect(dm.getDevices().map(d => [d.name, d.lanIp ?? null])).toEqual([["Hall", null]]);
    expect(dm.deviceByLanIp("192.168.1.60")).toBeUndefined();
  });

  it("a list that names only the deleted device is no gap — no Cloud list is read for it", () => {
    let calls = 0;
    dm.setCloudClient({
      getDevices: () => {
        calls++;
        return Promise.resolve([]);
      },
    } as any);
    (dm as any).lastAppList = (dm as any).listSource(true, [LAMP]);
    expect(dm.reloadForAccountGap()).toBe(false);
    expect(calls).toBe(0);
  });

  it("the account lists no longer protect its tree — a tree it left behind is cleaned up", () => {
    (dm as any).lastAppList = (dm as any).listSource(true, [
      LAMP,
      { sku: "H600D", deviceId: "AA:BB:CC:DD:EE:FF:00:09" },
    ]);
    expect([...dm.accountListedPrefixes()]).toEqual(["devices.h600d-0009"]);
  });

  it("taken off the list, the same device comes in again", () => {
    store.lift([LAMP.deviceId]);
    expect(dm.handleLanDiscovery({ ip: "192.168.1.60", device: "AABBCCDDEEFF1234", sku: "H6008" })).toBe(true);
    expect(dm.getDevices().map(d => d.lanIp)).toEqual(["192.168.1.60"]);
  });

  it("without a list nothing is deleted", () => {
    const plain = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    expect(plain.isExcluded(LAMP.sku, LAMP.deviceId)).toBe(false);
    expect(plain.handleLanDiscovery({ ip: "192.168.1.60", device: "AABBCCDDEEFF1234", sku: "H6008" })).toBe(true);
  });
});

describe("the ways a device card shows (device manager, 2026-12-15)", () => {
  const LAMP = { sku: "H6008", deviceId: "AA:BB:CC:DD:EE:FF:12:34" };
  const lamp = (o: Partial<GoveeDevice> = {}): GoveeDevice =>
    createTestDevice({ ...LAMP, lanIp: undefined, channels: { lan: false, mqtt: false, cloud: false }, ...o });
  const holding = (device: GoveeDevice): DeviceManager => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    (dm as any).devices.set((dm as any).deviceKey(device.sku, device.deviceId), device);
    return dm;
  };

  it("holds is true only for the very object the map runs — a copy or a dropped device is not held", () => {
    const device = lamp();
    const dm = holding(device);
    expect(dm.holds(device)).toBe(true);
    expect(dm.holds({ ...device })).toBe(false);
    expect(dm.holds(lamp({ deviceId: "AA:BB:CC:DD:EE:FF:99:99" }))).toBe(false);
  });

  it("LAN only with an address of this session", () => {
    expect(holding(lamp({ lanIp: "192.168.1.20" })).waysOf(lamp({ lanIp: "192.168.1.20" })).lan).toBe(true);
    expect(holding(lamp()).waysOf(lamp()).lan).toBe(false);
    expect(holding(lamp({ lanIp: "" })).waysOf(lamp({ lanIp: "" })).lan).toBe(false);
  });

  it("the Govee account: the broker carries the device, or an app or group list that answered names it", () => {
    const pushed = lamp({ channels: { lan: false, mqtt: true, cloud: false } });
    expect(holding(pushed).waysOf(pushed).account).toBe(true);

    const device = lamp();
    const dm = holding(device);
    expect(dm.waysOf(device).account).toBe(false);
    (dm as any).lastAppList = (dm as any).listSource(false, [LAMP]);
    expect(dm.waysOf(device).account).toBe(false);
    (dm as any).lastAppList = (dm as any).listSource(true, [LAMP]);
    expect(dm.waysOf(device).account).toBe(true);

    const group = lamp({ sku: "BaseGroup", deviceId: "1234567" });
    const groups = holding(group);
    (groups as any).lastGroupList = (groups as any).listSource(true, [{ sku: "BaseGroup", deviceId: "1234567" }]);
    expect(groups.waysOf(group).account).toBe(true);
  });

  it("the API: the cloud list that answered decides, before it the cloud channel of a running client", () => {
    const device = lamp({ channels: { lan: false, mqtt: false, cloud: true } });
    const dm = holding(device);
    expect(dm.waysOf(device).api).toBe(false);
    dm.setCloudClient({ getDevices: () => Promise.resolve([]) } as never);
    expect(dm.waysOf(device).api).toBe(true);
    device.channels.cloud = false;
    expect(dm.waysOf(device).api, "a running client alone is no way").toBe(false);
    device.channels.cloud = true;
    (dm as any).lastCloudList = (dm as any).listSource(true, [{ sku: "H6008", deviceId: "AA:BB:CC:DD:EE:FF:99:99" }]);
    expect(dm.waysOf(device).api).toBe(false);
    (dm as any).lastCloudList = (dm as any).listSource(true, [LAMP]);
    expect(dm.waysOf(device).api).toBe(true);
    // A cloud list that did not answer plausibly decides nothing — the client's channel counts again.
    (dm as any).lastCloudList = (dm as any).listSource(false, []);
    expect(dm.waysOf(device).api).toBe(true);
  });
});

describe("forgetting a device the user deleted on its card (device manager, 2026-12-15)", () => {
  const desk = (): GoveeDevice =>
    createTestDevice({ sku: "H6008", deviceId: "AA:BB:CC:DD:EE:FF:12:34", name: "Desk", lanIp: undefined });
  const hall = (): GoveeDevice =>
    createTestDevice({ sku: "H6008", deviceId: "AA:BB:CC:DD:EE:FF:99:99", name: "Hall", lanIp: undefined });
  /**
   * A device manager running the given devices over a cache that writes down what it is asked.
   *
   * @param devices The devices the map holds
   */
  const running = (...devices: GoveeDevice[]): { dm: DeviceManager; cache: string[] } => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    for (const device of devices) {
      (dm as any).devices.set((dm as any).deviceKey(device.sku, device.deviceId), device);
    }
    const cache: string[] = [];
    dm.setSkuCache({
      save: (entry: { deviceId: string }) => {
        cache.push(`save ${entry.deviceId}`);
        return Promise.resolve();
      },
      evictDevice: (sku: string, deviceId: string) => cache.push(`evict ${sku} ${deviceId}`),
    } as never);
    return { dm, cache };
  };

  it("takes it out of the map, its cache file and its diagnostics buffers — the others keep theirs", () => {
    const [gone, kept] = [desk(), hall()];
    const { dm, cache } = running(gone, kept);
    dm.getDiagnostics().addLog(gone.deviceId, "info", "desk line");
    dm.getDiagnostics().addLog(kept.deviceId, "info", "hall line");
    expect(dm.forgetDeletedDevice("H6008", gone.deviceId)).toBe(gone);
    expect(dm.getDevices()).toEqual([kept]);
    expect(cache).toEqual(["evict H6008 AA:BB:CC:DD:EE:FF:12:34"]);
    const buffers = (dm.getDiagnostics() as any).buffers as Map<string, unknown>;
    expect(buffers.has(gone.deviceId)).toBe(false);
    expect(buffers.has(kept.deviceId)).toBe(true);
  });

  it("a device the map does not hold: nothing is touched", () => {
    const kept = hall();
    const { dm, cache } = running(kept);
    dm.getDiagnostics().addLog(kept.deviceId, "info", "hall line");
    expect(dm.forgetDeletedDevice("H6008", "AA:BB:CC:DD:EE:FF:12:34")).toBeNull();
    expect(dm.getDevices()).toEqual([kept]);
    expect(cache).toEqual([]);
    expect(((dm.getDiagnostics() as any).buffers as Map<string, unknown>).has(kept.deviceId)).toBe(true);
  });

  it("the LAN search stops asking its addresses", () => {
    const [gone, kept] = [desk(), hall()];
    const { dm } = running(gone, kept);
    const forgot: string[] = [];
    dm.setLanClient({ forgetDevice: (deviceId: string) => forgot.push(deviceId) } as never);
    dm.forgetDeletedDevice("H6008", gone.deviceId);
    expect(forgot).toEqual(["AA:BB:CC:DD:EE:FF:12:34"]);
  });

  it("a job that outlived its device writes no cache file back — the next start would bring it back", () => {
    const [gone, kept] = [desk(), hall()];
    const { dm, cache } = running(gone, kept);
    dm.forgetDeletedDevice("H6008", gone.deviceId);
    cache.length = 0;
    dm.persistDeviceToCache(gone);
    // a copy is no device the map runs either
    dm.persistDeviceToCache({ ...kept });
    expect(cache).toEqual([]);
    dm.persistDeviceToCache(kept);
    expect(cache).toEqual(["save AA:BB:CC:DD:EE:FF:99:99"]);
  });
});

describe("the address the account knows for a light feeds the LAN search (yamaha's way, 2026-12-15)", () => {
  /**
   * A device manager running one device, whose LAN client writes down every address it is told.
   *
   * @param device The device
   */
  const running = (device: GoveeDevice): { dm: DeviceManager; told: string[] } => {
    const dm = new DeviceManager(mockLog, mockTimers, registry, new DeviceIdRegistry());
    (dm as any).devices.set((dm as any).deviceKey(device.sku, device.deviceId), device);
    const told: string[] = [];
    dm.setLanClient({
      rememberAccountAddress: (deviceId: string, ip: string) => told.push(`${deviceId} ${ip}`),
    } as never);
    return { dm, told };
  };

  it("a light's status push with lanInfo hands its address to the search", () => {
    const light = createTestDevice({ sku: "H6199", deviceId: "AA:BB:CC:DD:EE:FF:00:11", lanIp: undefined });
    const { dm, told } = running(light);
    dm.handleMqttStatus({ sku: "H6199", device: light.deviceId, cmd: "status", lanAddress: "10.2.1.36" });
    expect(told).toEqual(["AA:BB:CC:DD:EE:FF:00:11 10.2.1.36"]);
  });

  it("only a light, only an address of the user's network, only a device the adapter runs", () => {
    const appliance = createTestDevice({
      sku: "H1741",
      deviceId: "AA:BB:CC:DD:EE:FF:00:22",
      type: "devices.types.air_purifier",
      lanIp: undefined,
    });
    const { dm, told } = running(appliance);
    // an appliance speaks no LAN protocol (GV-00)
    dm.handleMqttStatus({ sku: "H1741", device: appliance.deviceId, lanAddress: "192.168.178.33" });
    const light = createTestDevice({ sku: "H6199", deviceId: "AA:BB:CC:DD:EE:FF:00:11", lanIp: undefined });
    (dm as any).devices.set((dm as any).deviceKey(light.sku, light.deviceId), light);
    for (const lanAddress of ["8.8.8.8", "127.0.0.1", "not an address"]) {
      dm.handleMqttStatus({ sku: "H6199", device: light.deviceId, lanAddress });
    }
    dm.handleMqttStatus({ sku: "H6199", device: "11:22:33:44:55:66:77:88", lanAddress: "10.2.1.37" });
    dm.handleMqttStatus({ sku: "H6199", device: light.deviceId });
    expect(told).toEqual([]);
  });
});

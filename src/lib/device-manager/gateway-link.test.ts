import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// device-manager pulls i18n → @iobroker/adapter-core, whose import-time controller lookup exits outside a js-controller.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: key }),
    translate: (key: string) => key,
  },
}));

import { DeviceManager } from "../device-manager";
import { DeviceIdRegistry } from "../device-id";
import { DeviceRegistry } from "../device-registry";
import { parseLastData } from "../govee-api-client";
import { goveeDeviceToCached, mergeCachedIntoLive } from "./cache";
import { noteReading } from "./gateway-link";
import { resolveDeviceReachability } from "./lookups";
import type { GoveeDevice } from "../types";

const log: ioBroker.Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  silly: () => {},
  level: "info",
};
const timers = {
  setInterval: () => undefined,
  clearInterval: () => undefined,
  clearTimeout: () => undefined,
  setTimeout: () => undefined,
  delay: () => Promise.resolve(),
} as never;

function device(sku: string, deviceId: string, type: string, extra: Partial<GoveeDevice>): GoveeDevice {
  return {
    sku,
    deviceId,
    name: sku,
    type,
    capabilities: [],
    scenes: [],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    channels: { lan: false, mqtt: false, cloud: true },
    ...extra,
  } as GoveeDevice;
}

/**
 * The sensor just delivered a reading — on its own evidence it counts as reachable.
 *
 * @param gatewayDeviceId the gateway the sensor names, if any
 */
function sensor(gatewayDeviceId?: string): GoveeDevice {
  return device("H5109", "AA:BB:CC:DD:EE:FF:00:24", "devices.types.thermometer", {
    gatewayDeviceId,
    state: { online: true, cloudLivenessAt: Date.now() - 30_000 },
  });
}

const GATEWAY_ID = "11:22:33:44:55:66:77:88";

/**
 * One poll of the account list — the way the adapter learns that a sensor hangs off a gateway and judges it by it.
 *
 * @param devices the devices the adapter knows
 * @param gatewayNamed whether the account list names the sensor's gateway
 */
async function polled(devices: GoveeDevice[], gatewayNamed: boolean): Promise<void> {
  const dm = new DeviceManager(log, timers, new DeviceRegistry({ data: { devices: {} } }), new DeviceIdRegistry());
  const map = (dm as unknown as { devices: Map<string, GoveeDevice> }).devices;
  devices.forEach(d => map.set(`${d.sku}_${d.deviceId.replace(/:/g, "").toLowerCase()}`, d));
  const entries = devices.map(d => ({
    sku: d.sku,
    device: d.deviceId,
    deviceName: d.name,
    settings: d.sku === "H5109" && gatewayNamed ? { gatewayInfo: { sku: "H5042", device: GATEWAY_ID } } : {},
  }));
  dm.setApiClient({ hasBearerToken: () => true, fetchDeviceList: () => Promise.resolve(entries) } as never);
  await dm.pollAppApi();
}

describe("the gateway a sensor names in the account list", () => {
  it("is linked by its id and shown as text", async () => {
    const s = sensor(undefined);
    await polled([s, device("H5042", GATEWAY_ID, "devices.types.gateway", { state: { online: true } })], true);
    expect(s.gatewayDeviceId).toBe(GATEWAY_ID);
    expect(s.gateway).toContain("H5042");
  });

  it("without one the sensor is judged by its own reading", async () => {
    const alone = sensor(undefined);
    await polled([alone], false);
    expect(alone.gatewayDeviceId).toBeUndefined();
    expect(resolveDeviceReachability(alone).online).toBe(true);
  });

  it("a reading of a device without one is kept nowhere as a gateway's", () => {
    const alone = sensor(undefined);
    noteReading(alone, 1, 2);
    expect(alone.state).not.toHaveProperty("ownReading");
  });
});

const MINUTE = 60_000;
const SENSOR_ID = "AA:BB:CC:DD:EE:FF:00:24";

describe("the reachability of a device behind a gateway (GV-24)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-29T10:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const later = (minutes: number): void => void vi.setSystemTime(Date.now() + minutes * MINUTE);

  /**
   * What the account list carries of a reading.
   *
   * @param minutes how long ago it was measured
   */
  const reading = (minutes: number): Record<string, unknown> => ({
    tem: 2150,
    lastTime: Date.now() - minutes * MINUTE,
  });

  /**
   * A sensor and its gateway, and an account list that can be polled.
   *
   * @param known whether the adapter has a device for the gateway
   */
  function bench(known = true): {
    dm: DeviceManager;
    s: GoveeDevice;
    gw: GoveeDevice;
    poll: (gateway: object | "unlisted", sensor: object, gatewaySettings?: object) => Promise<void>;
    online: (d: GoveeDevice) => boolean;
  } {
    const s = device("H5109", SENSOR_ID, "devices.types.thermometer", { state: { online: false } });
    const gw = device("H5042", GATEWAY_ID, "devices.types.sensor", { state: { online: false } });
    const dm = new DeviceManager(log, timers, new DeviceRegistry({ data: { devices: {} } }), new DeviceIdRegistry());
    const map = (dm as unknown as { devices: Map<string, GoveeDevice> }).devices;
    (known ? [s, gw] : [s]).forEach(d => map.set(`${d.sku}_${d.deviceId.replace(/:/g, "").toLowerCase()}`, d));
    return {
      dm,
      s,
      gw,
      poll: async (gateway, sensorSays, gatewaySettings = {}) => {
        const entry = (d: GoveeDevice, lastData: object, settings: object): object => ({
          sku: d.sku,
          device: d.deviceId,
          deviceName: d.name,
          lastData,
          settings,
        });
        const entries = [
          entry(s, sensorSays, { uploadRate: 10, gatewayInfo: { sku: "H5042", device: GATEWAY_ID } }),
          ...(gateway === "unlisted" ? [] : [entry(gw, gateway, gatewaySettings)]),
        ];
        dm.setApiClient({ hasBearerToken: () => true, fetchDeviceList: () => Promise.resolve(entries) } as never);
        await dm.pollAppApi();
      },
      online: d => resolveDeviceReachability(d).online,
    };
  }

  it("a gateway whose online flag merely stands on true is not reachable, and neither is the sensor", async () => {
    const { s, gw, poll, online } = bench();
    gw.state.online = true;
    await poll({}, { online: false, ...reading(120) });
    expect(online(gw)).toBe(false);
    expect(online(s)).toBe(false);
  });

  it("a fresh reading that came through the gateway proves it, for every device behind it", async () => {
    const { s, gw, poll, online } = bench();
    await poll({ online: false }, { online: false, ...reading(5) });
    expect(resolveDeviceReachability(gw)).toMatchObject({ online: true, decidedBy: "relayedReading" });
    expect(resolveDeviceReachability(s)).toMatchObject({ online: true, decidedBy: "gateway" });
    // an upload every 10 minutes counts as fresh for 30
    await poll({ online: false }, { online: false, ...reading(31) });
    later(26);
    expect(online(gw)).toBe(false);
    expect(online(s)).toBe(false);
  });

  it("Govee's own event that the gateway is gone outranks an older reading, not a newer one", async () => {
    const { dm, s, gw, poll, online } = bench();
    await poll({ online: true }, { online: false, ...reading(5) });
    dm.handleMqttStatus({ sku: gw.sku, device: gw.deviceId, cmd: "online", state: { connected: "false" } });
    expect(online(gw)).toBe(false);
    expect(online(s)).toBe(false);
    later(2);
    dm.handleOpenApiEvent({
      sku: s.sku,
      device: s.deviceId,
      capabilities: [
        { type: "devices.capabilities.property", instance: "sensorHumidity", state: { value: 40 } },
      ] as never,
    });
    expect(online(gw)).toBe(true);
    expect(online(s)).toBe(true);
  });

  it.each(["devices.capabilities.online", "online"])(
    "an event that only names the sensor's reachability proves no gateway (%s)",
    async type => {
      const { dm, s, gw, poll, online } = bench();
      await poll({ online: false }, { online: false });
      dm.handleOpenApiEvent({
        sku: s.sku,
        device: s.deviceId,
        capabilities: [{ type, instance: "online", state: { value: true } }] as never,
      });
      expect(online(gw)).toBe(false);
      expect(online(s)).toBe(false);
    },
  );

  it("the device's own status push proves the gateway too", async () => {
    const { dm, s, gw, poll, online } = bench();
    await poll({ online: false }, { online: false });
    const transaction = `x_${Date.now()}001`;
    dm.handleMqttStatus({ sku: s.sku, device: s.deviceId, cmd: "status", transaction, state: { onOff: 1 } });
    expect(online(gw)).toBe(true);
    expect(online(s)).toBe(true);
  });

  it("a gateway the account list names counts, also where the adapter has no device for it", async () => {
    const { dm, s, poll, online } = bench(false);
    const updates: string[] = [];
    dm.setCallbacks({
      onUpdate: d => updates.push(d.sku),
      onLanDeviceReady: () => {},
      onCloudDataReady: () => {},
      onGroupMembersReady: () => {},
    });
    await poll({ online: true }, { online: false, ...reading(120) });
    expect(online(s)).toBe(true);
    await poll({ online: false }, { online: false, ...reading(120) });
    expect(online(s)).toBe(false);
    // it answers for the sensor and is no device of the adapter
    expect(dm.getDevices().map(d => d.sku)).toEqual(["H5109"]);
    expect(updates).not.toContain("H5042");
    // gone from the list, it answers for nothing any more
    await poll({ online: true }, { online: false });
    await poll("unlisted", { online: false });
    expect(resolveDeviceReachability(s)).toMatchObject({ online: false, decidedBy: "cloudReport" });
  });

  it("what a gateway without a device of its own proved is kept from one list to the next", async () => {
    const { poll, online, s } = bench(false);
    await poll({ online: false }, { online: false, ...reading(5) });
    expect(online(s)).toBe(true);
    // the next list carries no reading — the one before still counts
    await poll({ online: false }, { online: false });
    expect(online(s)).toBe(true);
    later(26);
    expect(online(s)).toBe(false);
  });

  it("an empty account list takes no gateway away", async () => {
    const { dm, s, poll, online } = bench(false);
    await poll({ online: true }, { online: false });
    dm.setApiClient({ hasBearerToken: () => true, fetchDeviceList: () => Promise.resolve([]) } as never);
    await dm.pollAppApi();
    expect(online(s)).toBe(true);
  });

  it("without the gateway in a list, what the list says at the sensor about its gateway counts", async () => {
    const { s, poll, online } = bench(false);
    await poll("unlisted", { online: false, gatewayOnline: true, ...reading(120) });
    expect(resolveDeviceReachability(s)).toMatchObject({ online: true, decidedBy: "gateway", source: "appList" });
    await poll("unlisted", { online: true, gatewayOnline: false, ...reading(120) });
    expect(resolveDeviceReachability(s)).toMatchObject({ online: false, decidedBy: "gateway" });
    // a fresh reading came through the gateway
    await poll("unlisted", { online: false, gatewayOnline: false, ...reading(5) });
    expect(online(s)).toBe(true);
    // and without a word about the gateway the sensor's own evidence decides
    later(31);
    await poll("unlisted", { online: false, ...reading(5) });
    expect(resolveDeviceReachability(s)).toMatchObject({ online: true, decidedBy: "cloudReport" });
  });

  it("a list that says nothing about the gateway leaves what the one before said, and an old reading outranks no refusal", async () => {
    const { s, poll, online } = bench(false);
    await poll("unlisted", { online: false, gatewayOnline: true, ...reading(120) });
    await poll("unlisted", { online: false, ...reading(120) });
    expect(resolveDeviceReachability(s)).toMatchObject({ online: true, decidedBy: "gateway" });
    await poll("unlisted", { online: false, gatewayOnline: false, ...reading(5) });
    expect(online(s)).toBe(true);
    later(26);
    expect(resolveDeviceReachability(s)).toMatchObject({ online: false, decidedBy: "gateway" });
  });

  it("a gateway the adapter knows but the account list leaves out: what the list says about it at the sensor counts", async () => {
    const { s, gw, poll, online } = bench();
    await poll("unlisted", { online: false, gatewayOnline: true, ...reading(120) });
    expect(resolveDeviceReachability(gw)).toMatchObject({
      online: true,
      decidedBy: "relayedReport",
      source: "appList",
    });
    expect(resolveDeviceReachability(s)).toMatchObject({ online: true, decidedBy: "gateway" });
    await poll("unlisted", { online: true, gatewayOnline: false, ...reading(120) });
    expect(online(gw)).toBe(false);
    expect(online(s)).toBe(false);
    // a fresh reading came through the gateway
    await poll("unlisted", { online: false, gatewayOnline: false, ...reading(5) });
    expect(online(gw)).toBe(true);
    expect(online(s)).toBe(true);
  });

  it("that word grows old too", async () => {
    const { s, gw, poll, online } = bench();
    await poll("unlisted", { online: false, gatewayOnline: true, ...reading(120) });
    later(29);
    expect(online(gw)).toBe(true);
    expect(online(s)).toBe(true);
    later(2);
    expect(online(gw)).toBe(false);
    expect(online(s)).toBe(false);
  });

  it("the same gateway without a word about it: the sensor's own evidence decides", async () => {
    const { s, poll } = bench();
    await poll("unlisted", { online: true, ...reading(120) });
    expect(resolveDeviceReachability(s)).toMatchObject({ online: true, decidedBy: "cloudReport" });
    await poll("unlisted", { online: false, ...reading(120) });
    expect(resolveDeviceReachability(s)).toMatchObject({ online: false, decidedBy: "cloudReport" });
  });

  it("a gateway in the account list without a word of its own: what the list says about it at the sensor counts", async () => {
    const { s, gw, poll, online } = bench();
    await poll({}, { online: false, gatewayOnline: true, ...reading(120) });
    expect(online(gw)).toBe(true);
    expect(online(s)).toBe(true);
    // the list's own word about the gateway goes first
    await poll({ online: false }, { online: false, gatewayOnline: true, ...reading(120) });
    expect(online(gw)).toBe(false);
    expect(online(s)).toBe(false);
  });

  it("a gateway in the account list nobody says anything about is not reachable, nor is the sensor", async () => {
    for (const known of [true, false]) {
      const { s, poll } = bench(known);
      await poll({}, { online: true, ...reading(120) });
      expect(resolveDeviceReachability(s)).toMatchObject({ online: false, decidedBy: "gateway" });
    }
  });

  it("gwonline is taken as true/false or 1/0, and as nothing else", () => {
    const read = (value: unknown): unknown => parseLastData(JSON.stringify({ online: false, gwonline: value }));
    expect([true, 1, false, 0].map(read)).toEqual(
      [true, true, false, false].map(gatewayOnline => ({ online: false, gatewayOnline })),
    );
    for (const other of ["true", 2, null]) {
      expect(read(other)).toEqual({ online: false });
    }
  });

  it("without a way to Govee the device is not reachable either, however its gateway stands (GV-16)", async () => {
    const { s, poll } = bench();
    await poll({ online: true }, { online: true, ...reading(1) });
    s.state.noCloudPath = true;
    expect(resolveDeviceReachability(s)).toMatchObject({ online: false, decidedBy: "noCloudPath" });
  });

  it("the answer grows old with the gateway's evidence when the account list stays away", async () => {
    const { s, gw, poll, online } = bench();
    await poll({ online: true }, { online: false, ...reading(120) });
    later(29);
    expect(online(s)).toBe(true);
    later(2);
    expect(online(gw)).toBe(false);
    expect(online(s)).toBe(false);
  });

  it("a gateway that names a gateway itself answers with its own evidence — one step, and no circle", async () => {
    const { s, gw, poll, online } = bench();
    await poll({ online: true }, { online: false }, { gatewayInfo: { sku: s.sku, device: s.deviceId } });
    expect(gw.gatewayDevice).toBe(s);
    expect(online(s)).toBe(true);
    expect(online(gw)).toBe(false);
  });

  it("the link follows the devices: a removed gateway is no longer asked, and none is its own", async () => {
    const { dm, s, gw, poll } = bench();
    await poll({ online: true }, { online: false }, { gatewayInfo: { sku: gw.sku, device: gw.deviceId } });
    expect(s.gatewayDevice).toBe(gw);
    expect(gw.gatewayDevice).toBeUndefined();
    dm.removeDevice(gw.sku, gw.deviceId);
    expect(s.gatewayDevice).toBeUndefined();
  });

  it("the link never reaches the cache, and a cache entry read later leaves it in place", async () => {
    const { s, gw, poll } = bench();
    await poll({ online: true }, { online: false });
    const cached = goveeDeviceToCached(s);
    expect(cached).not.toHaveProperty("gatewayDevice");
    expect(cached).toMatchObject({ gatewayDeviceId: GATEWAY_ID });
    mergeCachedIntoLive(s, cached);
    expect(s.gatewayDevice).toBe(gw);
  });

  it("the cache and Govee's Cloud list are enough for the link, without an account list", async () => {
    const { s, gw, poll } = bench();
    await poll({ online: true }, { online: false });
    const stored = [s, gw].map(d => ({ ...goveeDeviceToCached(d), cachedAt: 1 }));
    const fresh = (): DeviceManager =>
      new DeviceManager(log, timers, new DeviceRegistry({ data: { devices: {} } }), new DeviceIdRegistry());
    const linked = (dm: DeviceManager): string | undefined =>
      dm.getDevices().find(d => d.sku === "H5109")?.gatewayDevice?.sku;
    const cache = (entries: object[]): never =>
      ({
        loadAll: () => entries,
        saveAll: () => {},
        save: () => {},
        pruneStale: () => 0,
        evictDevice: () => {},
      }) as never;

    const both = fresh();
    both.setSkuCache(cache(stored));
    both.loadFromCache();
    expect(linked(both)).toBe("H5042");

    const gatewayFromCloud = fresh();
    gatewayFromCloud.setSkuCache(cache(stored.slice(0, 1)));
    gatewayFromCloud.loadFromCache();
    expect(linked(gatewayFromCloud)).toBeUndefined();
    const capabilities = [{ type: "devices.capabilities.online", instance: "online" }];
    const listed = [s, gw].map(d => ({
      sku: d.sku,
      device: d.deviceId,
      deviceName: d.name,
      type: d.type,
      capabilities,
    }));
    gatewayFromCloud.setCloudClient({ getDevices: () => Promise.resolve(listed) } as never);
    await gatewayFromCloud.loadFromCloud();
    expect(linked(gatewayFromCloud)).toBe("H5042");
  });
});

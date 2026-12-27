// GV-24 — A device behind a Govee gateway is supported only through the gateway; the gateway is its reachability device.
// krobi 2026-09-03 (note): "and gateway devices we support only through the gateway, the gateway is then our online/offline
// device"
import { describe, expect, it, vi } from "vitest";

// device-manager pulls i18n → @iobroker/adapter-core, whose import-time controller lookup exits outside a js-controller.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: key }),
    translate: (key: string) => key,
  },
}));

import { brokerStatusRequester, DeviceManager } from "../lib/device-manager";
import { DeviceIdRegistry } from "../lib/device-id";
import { DeviceRegistry } from "../lib/device-registry";
import { resolveDeviceReachability } from "../lib/device-manager/lookups";
import { GoveeLanClient } from "../lib/govee-lan-client";
import { GoveeMqttClient } from "../lib/govee-mqtt-client";
import type { GoveeDevice } from "../lib/types";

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

/** The sensor just delivered a reading — on its own evidence it counts as reachable. */
function sensor(): GoveeDevice {
  return device("H5109", "AA:BB:CC:DD:EE:FF:00:24", "devices.types.thermometer", {
    state: { online: true, cloudLivenessAt: Date.now() - 30_000 },
  });
}

const GATEWAY_ID = "11:22:33:44:55:66:77:88";

/**
 * One poll of the account list — the way the adapter learns that a sensor hangs off a gateway and judges it by it.
 *
 * @param devices the devices the adapter knows
 */
async function polled(devices: GoveeDevice[]): Promise<void> {
  const dm = new DeviceManager(log, timers, new DeviceRegistry({ data: { devices: {} } }), new DeviceIdRegistry());
  const map = (dm as unknown as { devices: Map<string, GoveeDevice> }).devices;
  devices.forEach(d => map.set(`${d.sku}_${d.deviceId.replace(/:/g, "").toLowerCase()}`, d));
  const entries = devices.map(d => ({
    sku: d.sku,
    device: d.deviceId,
    deviceName: d.name,
    settings: d.sku === "H5109" ? { gatewayInfo: { sku: "H5042", device: GATEWAY_ID } } : {},
  }));
  dm.setApiClient({ hasBearerToken: () => true, fetchDeviceList: () => Promise.resolve(entries) } as never);
  await dm.pollAppApi();
}

/**
 * A precondition of the test, no statement of the rule: it ends the test with a plain error.
 *
 * @param ok whether it holds
 * @param what what was expected
 */
function need(ok: boolean, what: string): void {
  if (!ok) {
    throw new Error(`precondition: ${what}`);
  }
}

/** A switchable device behind a gateway, and one of the same kind that has no gateway. */
const BEHIND = { sku: "H9Q24", id: "AA:BB:CC:DD:EE:FF:00:B0", topic: "GD/behind", ip: "192.168.1.24" };
const ALONE = { sku: "H9Q25", id: "AA:BB:CC:DD:EE:FF:00:A0", topic: "GD/alone", ip: "192.168.1.25" };

/** What went to the two devices themselves. */
interface Sent {
  /** The topics on the account broker something was published on. */
  topics: string[];
  /** The LAN addresses a datagram went to. */
  ips: string[];
}

/**
 * Both devices have addresses of their own: the account names a topic for each, and each answers the LAN search. Then the
 * adapter's periodic status check runs, and the user switches both.
 *
 * @param polls what the account says about the device's gateway, poll by poll
 */
async function addressed(polls: Array<Record<string, unknown>>): Promise<Sent> {
  const sent: Sent = { topics: [], ips: [] };
  const now = {
    ...(timers as object),
    setTimeout: (cb: () => void) => {
      cb();
      return undefined;
    },
  } as never;
  const dm = new DeviceManager(log, now, new DeviceRegistry({ data: { devices: {} } }), new DeviceIdRegistry());
  const mqtt = new GoveeMqttClient("user@example.com", "secret", log, now);
  Object.assign(mqtt, {
    client: { connected: true, publish: (topic: string) => sent.topics.push(topic) },
  });
  const lan = new GoveeLanClient(log, now);
  Object.assign(lan, {
    isListening: () => true,
    sendSocket: {
      send: (_data: Buffer, _from: number, _length: number, _port: number, ip: string, done: (e: null) => void) => {
        sent.ips.push(ip);
        done(null);
      },
    },
  });
  dm.setLanClient(lan);
  dm.setStatusRequester(brokerStatusRequester(() => mqtt));
  dm.setCloudClient({ controlDevice: () => Promise.resolve({ code: 200 }) } as never);
  const pair = [BEHIND, ALONE].map(({ sku, id }) =>
    device(sku, id, "devices.types.socket", {
      state: { online: true },
      capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
    }),
  );
  const held = dm as unknown as { devices: Map<string, GoveeDevice>; deviceKey(sku: string, id: string): string };
  pair.forEach(d => held.devices.set(held.deviceKey(d.sku, d.deviceId), d));
  const found = (): void =>
    [BEHIND, ALONE].forEach(({ sku, id, ip }) => {
      dm.handleLanDiscovery({ sku, device: id, ip });
    });
  found();
  for (const gateway of polls) {
    const entries = [BEHIND, ALONE].map(({ sku, id, topic }) => ({
      sku,
      device: id,
      deviceName: sku,
      lastData: {},
      settings: { topic, ...(sku === BEHIND.sku ? gateway : {}) },
    }));
    dm.setApiClient({ hasBearerToken: () => true, fetchDeviceList: () => Promise.resolve(entries) } as never);
    await dm.pollAppApi();
  }
  found();
  // Without the address on the LAN the status check asks over the account; with it the switch goes over the LAN
  dm.requestStaleStatuses(Date.now());
  for (const d of pair) {
    await dm.sendCommand(d, "power", true);
  }
  return sent;
}

describe("GV-24 the gateway is the reachability device", () => {
  it("the sensor follows the gateway the account names for it: reachable with it, gone with it", async () => {
    const s = sensor();
    const gateway = device("H5042", GATEWAY_ID, "devices.types.gateway", { state: { online: true } });
    await polled([s, gateway]);
    expect(resolveDeviceReachability(s).online).toBe(true);
    gateway.state.online = false;
    await polled([s, gateway]);
    expect(resolveDeviceReachability(s).online).toBe(false);
  });

  for (const [when, polls] of [
    ["", [{ gatewayInfo: { sku: "H5044", device: GATEWAY_ID } }]],
    [", also when a later list leaves its gateway out", [{ gatewayInfo: { sku: "H5044", device: GATEWAY_ID } }, {}]],
  ] as const) {
    it(`a device with a gateway is never asked itself over the account${when}`, async () => {
      const { topics } = await addressed([...polls]);
      need(topics.includes(ALONE.topic), "the device without a gateway was asked");
      expect(topics).not.toContain(BEHIND.topic);
    });

    it(`a device with a gateway never gets a LAN datagram itself${when}`, async () => {
      const { ips } = await addressed([...polls]);
      need(ips.includes(ALONE.ip), "the device without a gateway got its command");
      expect(ips).not.toContain(BEHIND.ip);
    });
  }

  it("a dead gateway makes the sensor behind it not reachable, however fresh its last reading", async () => {
    const s = sensor();
    await polled([s, device("H5042", GATEWAY_ID, "devices.types.gateway", { state: { online: false } })]);
    expect(resolveDeviceReachability(s).online).toBe(false);
  });

  it("behind a live gateway the same sensor is reachable", async () => {
    const s = sensor();
    await polled([s, device("H5042", GATEWAY_ID, "devices.types.gateway", { state: { online: true } })]);
    expect(resolveDeviceReachability(s).online).toBe(true);
  });
});

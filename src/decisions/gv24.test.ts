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

const GATEWAY_ID = "11:22:33:44:55:66:77:88";

/** What the account list says about a device. */
interface Said {
  /** Its own reachability, as Govee puts it. */
  online?: boolean;
  /** A temperature, in hundredths of a degree. */
  tem?: number;
  /** When that was measured. */
  lastTime?: number;
}

/** A sensor and the gateway it hangs off, both in the account list. */
interface Pair {
  /** One poll of the account list. */
  polled(gateway: Said, sensor: Said | undefined): Promise<void>;
  /** What the adapter says about the two. */
  shown(): { gateway: boolean; sensor: boolean };
}

function pair(): Pair {
  const sensor = device("H5109", "AA:BB:CC:DD:EE:FF:00:24", "devices.types.thermometer", { state: { online: false } });
  const gateway = device("H5042", GATEWAY_ID, "devices.types.gateway", { state: { online: false } });
  const dm = new DeviceManager(log, timers, new DeviceRegistry({ data: { devices: {} } }), new DeviceIdRegistry());
  const held = dm as unknown as { devices: Map<string, GoveeDevice>; deviceKey(sku: string, id: string): string };
  [sensor, gateway].forEach(d => held.devices.set(held.deviceKey(d.sku, d.deviceId), d));
  return {
    polled: async (ofGateway, ofSensor) => {
      const entries = [
        {
          sku: sensor.sku,
          device: sensor.deviceId,
          deviceName: sensor.name,
          lastData: ofSensor,
          settings: { gatewayInfo: { sku: gateway.sku, device: GATEWAY_ID } },
        },
        { sku: gateway.sku, device: GATEWAY_ID, deviceName: gateway.name, lastData: ofGateway, settings: {} },
      ];
      dm.setApiClient({ hasBearerToken: () => true, fetchDeviceList: () => Promise.resolve(entries) } as never);
      await dm.pollAppApi();
    },
    shown: () => ({
      gateway: resolveDeviceReachability(gateway).online,
      sensor: resolveDeviceReachability(sensor).online,
    }),
  };
}

/**
 * What the list carries of a reading.
 *
 * @param minutes how long ago it was measured
 */
const measured = (minutes: number): Said => ({ tem: 2150, lastTime: Date.now() - minutes * 60_000 });
const OLD = 120;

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
 * Both devices have addresses of their own: the account names a topic for each — and for the one its gateway —, and each
 * answers the LAN search. Then the adapter's periodic status check runs, and the user switches both.
 */
async function addressed(): Promise<Sent> {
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
  const entries = [BEHIND, ALONE].map(({ sku, id, topic }) => ({
    sku,
    device: id,
    deviceName: sku,
    lastData: {},
    settings: { topic, ...(sku === BEHIND.sku ? { gatewayInfo: { sku: "H5044", device: GATEWAY_ID } } : {}) },
  }));
  dm.setApiClient({ hasBearerToken: () => true, fetchDeviceList: () => Promise.resolve(entries) } as never);
  await dm.pollAppApi();
  found();
  // Without the address on the LAN the status check asks over the account; with it the switch goes over the LAN
  dm.requestStaleStatuses(Date.now());
  for (const d of pair) {
    await dm.sendCommand(d, "power", true);
  }
  return sent;
}

describe("GV-24 the gateway is the reachability device", () => {
  for (const [state, online, sensors] of [
    [
      "reachable",
      true,
      [
        ["its reading is fresh", () => ({ online: true, ...measured(1) })],
        ["its reading is old", () => ({ online: false, ...measured(OLD) })],
        ["it has no reading", () => undefined],
        ["the account list says it is offline", () => ({ online: false, tem: 2150 })],
      ],
    ],
    [
      "not reachable",
      false,
      [
        ["its reading is old", () => ({ online: false, ...measured(OLD) })],
        ["it has no reading", () => undefined],
        ["the account list says it is online", () => ({ online: true, ...measured(OLD) })],
      ],
    ],
  ] as Array<[string, boolean, Array<[string, () => Said | undefined]>]>) {
    for (const [what, said] of sensors) {
      it(`the gateway is ${state}, the sensor behind it likewise: ${what}`, async () => {
        const p = pair();
        await p.polled({ online }, said());
        const { gateway, sensor } = p.shown();
        need(gateway === online, `the gateway is ${state}`);
        expect(sensor).toBe(gateway);
      });
    }
  }

  for (const said of [false, true]) {
    it(`the gateway goes and comes back, and the sensor with it, while the list says online:${said} at the sensor`, async () => {
      const p = pair();
      for (const online of [true, false, true]) {
        await p.polled({ online }, { online: said, ...measured(OLD) });
        const { gateway, sensor } = p.shown();
        need(gateway === online, "the gateway goes and comes back");
        expect(sensor).toBe(gateway);
      }
    });
  }

  // The sensor has just measured, and the list calls its gateway offline. The sentence does not say whether a reading
  // that came through the gateway proves the gateway, so nothing here demands what the gateway shows (no `need`): only
  // that the sensor shows the same.
  for (const said of [false, true]) {
    it(`the gateway is offline in the list, the reading fresh: the sensor shows what the gateway shows, the list says online:${said} at the sensor`, async () => {
      const p = pair();
      await p.polled({ online: false }, { online: said, ...measured(1) });
      const { gateway, sensor } = p.shown();
      expect(sensor).toBe(gateway);
    });

    it(`the gateway goes offline in the list right after a reading: the sensor shows what the gateway shows, the list says online:${said} at the sensor`, async () => {
      const p = pair();
      const reading = { online: said, ...measured(1) };
      for (const online of [true, false]) {
        await p.polled({ online }, reading);
        const { gateway, sensor } = p.shown();
        expect(sensor).toBe(gateway);
      }
    });
  }

  it("a device with a gateway is never asked itself over the account", async () => {
    const { topics } = await addressed();
    need(topics.includes(ALONE.topic), "the device without a gateway was asked");
    expect(topics).not.toContain(BEHIND.topic);
  });

  it("a device with a gateway never gets a LAN datagram itself", async () => {
    const { ips } = await addressed();
    need(ips.includes(ALONE.ip), "the device without a gateway got its command");
    expect(ips).not.toContain(BEHIND.ip);
  });
});

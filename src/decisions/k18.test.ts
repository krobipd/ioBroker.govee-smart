// K18 — Commands may go over the account broker: LAN first, then the broker, then the Cloud, only with a Govee account. A
// catalog quirk switches the broker off per model; only the device's own report confirms what went over it.
// krobi 2026-10-08 10:02: "k18 sure, as a possible option it is always good"
import { describe, expect, it, vi } from "vitest";

// device-manager pulls capability-mapper → i18n → @iobroker/adapter-core, whose import-time controller lookup exits
// outside a js-controller.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: key }),
    translate: (key: string) => key,
  },
}));

import { onStateChange } from "../lib/handlers/state-change-router";
import { DeviceManager } from "../lib/device-manager";
import { DeviceIdRegistry } from "../lib/device-id";
import { DeviceRegistry } from "../lib/device-registry";
import { counterpartFor } from "../lib/api-limits";
import { GoveeMqttClient } from "../lib/govee-mqtt-client";
import { onDeviceStateUpdate } from "../lib/handlers/device-events";
import { StateManager } from "../lib/state-manager";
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

const TOPIC = "GD/0123456789abcdef0123456789abcd18";

function light(sku: string, extra: Partial<GoveeDevice> = {}): GoveeDevice {
  return {
    sku,
    deviceId: "AA:BB:CC:DD:EE:FF:00:18",
    name: "Strip",
    type: "devices.types.light",
    capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
    scenes: [],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    state: { online: true },
    channels: { lan: false, mqtt: true, cloud: true },
    iotTopic: TOPIC,
    ...extra,
  };
}

const catalog = {
  devices: {
    H9K01: { name: "Strip", type: "light", status: "reported" },
    H9K02: { name: "Strip", type: "light", status: "reported", quirks: { brokenBrokerCommands: true } },
  },
} as const;

/** One light in the adapter's own managers, and what goes out for it. */
interface House {
  /** The ways the commands took. */
  ways: Array<"LAN" | "broker" | "Cloud">;
  /** The user writes the light's power datapoint. */
  write: (on: boolean) => Promise<void>;
  /** Whether the datapoint is confirmed by now. */
  confirmed: () => boolean;
  /** The light reports that it is on, over the Govee account. */
  report: () => Promise<void>;
}

/**
 * One light behind the whole command way of the adapter: device manager, command router and state manager.
 *
 * @param dev the light
 * @param broker the account broker: connected, disconnected, or none at all (no Govee account)
 * @param client the account's client; without one a stand-in that takes every command
 */
function house(dev: GoveeDevice, broker: "up" | "down" | "none", client?: GoveeMqttClient): House {
  const ways: House["ways"] = [];
  const written = new Map<string, unknown>();
  const registry = new DeviceRegistry({ data: structuredClone(catalog) });
  const dm = new DeviceManager(log, timers, registry, new DeviceIdRegistry());
  (dm as unknown as { devices: Map<string, GoveeDevice> }).devices.set("k", dev);
  // Optional call: a build without the broker route has no such method — the guard must then fail on its assertions.
  if (broker !== "none") {
    (dm as unknown as { setBrokerClient?: (client: unknown) => void }).setBrokerClient?.(
      client ?? {
        connected: broker === "up",
        publishCommand: () => {
          ways.push("broker");
          return true;
        },
      },
    );
  }
  dm.setCloudClient({
    controlDevice: () => {
      ways.push("Cloud");
      return Promise.resolve();
    },
  } as never);
  const lanClient = {
    isListening: () => true,
    setPower: () => {
      ways.push("LAN");
    },
    requestStatus: () => {},
  };
  dm.setLanClient(lanClient as never);
  const record = (id: string, state: { val: unknown; ack?: boolean }): Promise<void> => {
    if (state.ack) {
      written.set(id.replace("govee-smart.0.", ""), state.val);
    }
    return Promise.resolve();
  };
  const adapter = {
    log,
    namespace: "govee-smart.0",
    config: {},
    unloading: false,
    statesReady: true,
    deviceManager: dm,
    groupFanout: null,
    snapshotHandler: null,
    cloudClient: null,
    cloudWasConnected: true,
    cloudOutage: { confirmed: false },
    openapiMqttClient: null,
    lastConnectionState: null,
    groupReachabilityPrimed: true,
    lanClient,
    mqttClient: broker === "none" ? null : (client ?? { connected: broker === "up" }),
    getStateAsync: () => Promise.resolve(null),
    getObjectAsync: () => Promise.resolve(structuredClone({ common: { type: "boolean" }, native: {} })),
    getObjectViewAsync: () => Promise.resolve({ rows: [] }),
    setState: record,
    setStateChangedAsync: record,
  };
  const states = new StateManager(adapter as never, registry);
  (adapter as { stateManager?: StateManager }).stateManager = states;
  dm.setCallbacks({
    onUpdate: (d, state, changes) => onDeviceStateUpdate(adapter as never, d, state, changes),
    onLanDeviceReady: () => {},
    onCloudDataReady: () => {},
    onGroupMembersReady: () => {},
  });
  const power = `${states.devicePrefix(dev)}.control.power`;
  return {
    ways,
    write: on => onStateChange(adapter as never, `govee-smart.0.${power}`, { val: on, ack: false } as ioBroker.State),
    confirmed: () => written.get(power) === true,
    report: async () => {
      dm.handleMqttStatus({ sku: dev.sku, device: dev.deviceId, cmd: "status", state: { onOff: 1 } });
      await new Promise(resolve => setTimeout(resolve, 0));
    },
  };
}

/**
 * Switch one light on the way a user does.
 *
 * @param dev the light
 * @param broker the account broker, see {@link house}
 */
async function switchOn(dev: GoveeDevice, broker: "up" | "down" | "none" = "up"): Promise<House> {
  const h = house(dev, broker);
  await h.write(true);
  return h;
}

describe("K18 commands over the account broker", () => {
  it("LAN first: a light with LAN takes the LAN, neither the broker nor the Cloud", async () => {
    const r = await switchOn(light("H9K01", { lanIp: "192.168.1.18", lastLanReplyAt: Date.now() }));
    expect(r.ways).toEqual(["LAN"]);
  });

  it("then the broker: a light without LAN switches over the broker, not the Cloud", async () => {
    expect((await switchOn(light("H9K01"))).ways).toEqual(["broker"]);
  });

  it("then the Cloud: with the broker disconnected the command goes over the Cloud", async () => {
    expect((await switchOn(light("H9K01"), "down")).ways).toEqual(["Cloud"]);
  });

  it("only with a Govee account: without one the command goes over the Cloud", async () => {
    expect((await switchOn(light("H9K01"), "none")).ways).toEqual(["Cloud"]);
  });

  it("a model the catalog switches the broker off for goes over the Cloud", async () => {
    expect((await switchOn(light("H9K02"))).ways).toEqual(["Cloud"]);
  });

  it("the publish alone confirms nothing", async () => {
    expect((await switchOn(light("H9K01"))).confirmed()).toBe(false);
  });

  it("the report of the device confirms it", async () => {
    const r = await switchOn(light("H9K01"));
    await r.report();
    expect(r.confirmed()).toBe(true);
  });

  const HOST = "a1b2c3d4e5f6g7-ats.iot.eu-central-1.amazonaws.com";

  it("the broker stands in src/lib/api-limits.json with a limit of its own for what is written to it", () => {
    const broker = counterpartFor("tcp-write", HOST, 8883);
    expect(broker?.limits.length ?? 0).toBeGreaterThan(0);
    for (const other of [
      counterpartFor("http", "openapi.api.govee.com"),
      counterpartFor("tcp-write", "mqtt.openapi.govee.com", 8883),
    ]) {
      expect(other).not.toBe(broker);
    }
  });

  it("however many commands the user writes, no more reach the broker than that limit allows", async () => {
    const allowed = counterpartFor("tcp-write", HOST, 8883)?.limits[0]?.max ?? 0;
    let published = 0;
    const socket = {
      connected: true,
      on: () => socket,
      publish: () => {
        published++;
      },
      end: () => undefined,
      eventNames: () => [],
      listeners: () => [],
      removeListener: () => socket,
    };
    const mqtt = new GoveeMqttClient("user@example.com", "secret", log, timers, undefined, (() => socket) as never);
    (mqtt as unknown as { brokerEndpoint: string }).brokerEndpoint = HOST;
    (
      mqtt as unknown as {
        openAccountBroker: (endpoint: string, account: string, certs: Record<string, string>) => void;
      }
    ).openAccountBroker(HOST, "account", { key: "k", cert: "c", ca: "a" });
    const h = house(light("H9K01"), "up", mqtt);
    for (let i = 0; i < allowed + 10; i++) {
      // Not awaited: a command may wait for its turn, and no clock runs here.
      void h.write(i % 2 === 0).catch(() => undefined);
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(published).toBeGreaterThan(0);
    expect(published).toBeLessThanOrEqual(allowed);
  });
});

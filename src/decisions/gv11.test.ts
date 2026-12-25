// GV-11 — Every temperature stands in the unit the device is set to in the Govee app, °C or °F, and the datapoint names
// that unit. If the setting is not known, the temperature stands in °C. The measured temperature comes only over the
// Govee account; without it there is none, because the API does not name its unit. A target temperature is read in the
// unit Govee names for it. If Govee names none, there is no target temperature.
// krobi 2026-12-23 13:00:15: "then without a Govee account there is no temperature"; 13:00:19: "rather right than
// guessed"; 13:04:08: "thermometers or devices with a temperature then show the right unit, depending on which unit they
// are set to"; accepted 13:26:00
import { describe, expect, it, vi } from "vitest";

// capability-mapper pulls i18n → @iobroker/adapter-core, whose import-time controller lookup exits outside a js-controller.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: key }),
    translate: (key: string) => key,
  },
}));

import { DeviceIdRegistry } from "../lib/device-id";
import { DeviceManager } from "../lib/device-manager";
import { DeviceRegistry } from "../lib/device-registry";
import { applyCloudCapabilities, writeCloudStateValues } from "../lib/handlers/cloud-state-loader";
import * as deviceEvents from "../lib/handlers/device-events";
import { sendTargetTemperatureCommand } from "../lib/handlers/state-change-router";
import { StateManager } from "../lib/state-manager";
import type { CloudCapability, CloudStateCapability, GoveeDevice } from "../lib/types";

const log: ioBroker.Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  silly: () => {},
  level: "info",
};

const DEVICE_ID = "AA:BB:CC:DD:EE:FF:00:11";
const NS = "govee-smart.0";

const MEASURED: CloudCapability = { type: "devices.capabilities.property", instance: "sensorTemperature" };
const HUMIDITY: CloudCapability = { type: "devices.capabilities.property", instance: "sensorHumidity" };

/**
 * A target temperature as Govee declares it (H7131 capture): the range on the field, the unit in a field of its own.
 *
 * @param unit the unit Govee names, or none
 */
function target(unit: "Celsius" | "Fahrenheit" | null): CloudCapability {
  const range = unit === "Fahrenheit" ? { min: 41, max: 95, precision: 1 } : { min: 5, max: 30, precision: 1 };
  const fields: NonNullable<CloudCapability["parameters"]>["fields"] = [
    { fieldName: "temperature", dataType: "INTEGER", range, required: true },
  ];
  if (unit) {
    fields.push({ fieldName: "unit", dataType: "ENUM", defaultValue: unit, required: true });
  }
  return {
    type: "devices.capabilities.temperature_setting",
    instance: "targetTemperature",
    parameters: { dataType: "STRUCT", fields },
  };
}

/** A temperature datapoint as a user sees it. */
interface Shown {
  val: unknown;
  unit: unknown;
  min?: unknown;
  max?: unknown;
}

/** One device in the adapter's own managers, over a database in memory. */
interface House {
  device: GoveeDevice;
  /** Build the device's tree, as the start and every new Cloud list do. */
  build(): Promise<void>;
  /** One poll of the account's device list. */
  account(settings: Record<string, unknown>, tem?: number): Promise<void>;
  /** The same poll, answered with a list that does not name the device. */
  otherAccount(): Promise<void>;
  /** The device's own status push over the account. */
  push(...frames: string[]): Promise<void>;
  /** An answer of Govee's API to a state request. */
  api(...caps: CloudStateCapability[]): Promise<void>;
  /** An event of Govee's API. */
  event(...caps: CloudStateCapability[]): Promise<void>;
  /** A command to the target temperature: what went out, and what the datapoint is confirmed with. */
  command(value: number): Promise<{ sent: unknown[]; ack: unknown }>;
  /** Put a datapoint of an earlier version into the database. */
  store(id: string, unit: string, val: number): void;
  /** A datapoint, or undefined where there is neither an object nor a value. */
  shown(id: string): Shown | undefined;
}

function house(sku: string, capabilities: CloudCapability[], hasAccount = true): House {
  const objects = new Map<string, { type: string; common: Record<string, unknown> }>();
  const states = new Map<string, { val: unknown }>();
  const own = (id: string): string => id.replace(`${NS}.`, "");
  const setState = (id: string, state: { val: unknown }): Promise<void> => {
    states.set(own(id), state);
    return Promise.resolve();
  };
  const timers = {
    setInterval: () => undefined,
    clearInterval: () => undefined,
    clearTimeout: () => undefined,
    setTimeout: () => undefined,
    delay: () => Promise.resolve(),
  };
  // The adapter's own catalogue: which decoder reads a model's push stands there.
  const registry = new DeviceRegistry();
  const dm = new DeviceManager(log, timers, registry, new DeviceIdRegistry());
  const sent: unknown[] = [];
  const adapter = {
    ...timers,
    log,
    namespace: NS,
    config: hasAccount ? { goveeEmail: "user@example.com", goveePassword: "secret" } : {},
    unloading: false,
    deviceManager: dm,
    deviceRegistry: registry,
    localSnapshots: null,
    stateCreationQueue: [],
    statesReady: false,
    rateLimiter: null,
    cloudClient: null,
    cloudWasConnected: true,
    cloudOutage: { confirmed: false },
    mqttClient: null,
    openapiMqttClient: null,
    lanClient: null,
    lastConnectionState: null,
    setState,
    setStateChanged: setState,
    setStateChangedAsync: setState,
    getStateAsync: (id: string) => Promise.resolve(structuredClone(states.get(own(id)) ?? null)),
    getStatesAsync: () => Promise.resolve({}),
    getObjectAsync: (id: string) => Promise.resolve(structuredClone(objects.get(own(id)) ?? null)),
    getForeignObjectAsync: (id: string) => Promise.resolve(structuredClone(objects.get(own(id)) ?? null)),
    getObjectViewAsync: () => Promise.resolve({ rows: [] }),
    getObjectListAsync: ({ startkey }: { startkey: string }) =>
      Promise.resolve({
        rows: [...objects.entries()]
          .map(([key, value]) => ({ id: `${NS}.${key}`, value: structuredClone(value) }))
          .filter(row => row.id.startsWith(startkey)),
      }),
    extendObject: (id: string, patch: { type?: string; common?: Record<string, unknown> }) => {
      const before = objects.get(own(id));
      objects.set(own(id), {
        type: patch.type ?? before?.type ?? "state",
        common: { ...before?.common, ...patch.common },
      });
      return Promise.resolve();
    },
    delObjectAsync: (id: string) => {
      objects.delete(own(id));
      states.delete(own(id));
      return Promise.resolve();
    },
  };
  const sm = new StateManager(adapter as never, registry);
  (adapter as { stateManager?: StateManager }).stateManager = sm;
  const device: GoveeDevice = {
    sku,
    deviceId: DEVICE_ID,
    name: sku,
    type: "devices.types.sensor",
    capabilities,
    scenes: [],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    state: { online: true },
    channels: { lan: false, mqtt: false, cloud: true },
  };
  (dm as unknown as { devices: Map<string, GoveeDevice> }).devices.set(
    (dm as unknown as { deviceKey(sku: string, id: string): string }).deviceKey(sku, DEVICE_ID),
    device,
  );
  sm.setLiveDeviceCheck(() => true);
  dm.releaseHeldPushes();
  dm.onCloudDataReady = (d, all) => deviceEvents.onCloudDataReady(adapter as never, d, all);
  dm.onTemperatureMissing = (d, willReport) => deviceEvents.onTemperatureMissing(adapter as never, d, willReport);
  dm.setOnCloudCapabilities((d, caps) => void applyCloudCapabilities(adapter as never, d, caps));
  // Everything above runs on promises alone: one turn of the event loop per step drains it.
  const settled = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) {
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  const id = (path: string): string => `${sm.devicePrefix(device)}.${path}`;
  return {
    device,
    build: () => {
      dm.onCloudDataReady!(device, [device]);
      return settled();
    },
    account: async (settings, tem) => {
      const lastData = { online: true, lastTime: Date.now(), ...(tem === undefined ? {} : { tem }) };
      dm.setApiClient({
        hasBearerToken: () => true,
        fetchDeviceList: () => Promise.resolve([{ sku, device: DEVICE_ID, deviceName: sku, lastData, settings }]),
      } as never);
      await dm.pollAppApi();
      await settled();
    },
    otherAccount: async () => {
      dm.setApiClient({
        hasBearerToken: () => true,
        fetchDeviceList: () =>
          Promise.resolve([{ sku: "H5109", device: "0011223344556677", deviceName: "Pool", lastData: { tem: 2100 } }]),
      } as never);
      await dm.pollAppApi();
      await settled();
    },
    push: (...frames) => {
      const command = frames.map(hex => Buffer.from(hex, "hex").toString("base64"));
      dm.handleMqttStatus({ sku, device: DEVICE_ID, state: {}, op: { command } });
      return settled();
    },
    api: async (...caps) => {
      await writeCloudStateValues(adapter as never, device, caps, "set");
      await settled();
    },
    event: (...caps) => {
      dm.handleOpenApiEvent({ sku, device: DEVICE_ID, capabilities: caps });
      return settled();
    },
    command: async value => {
      const router = {
        log,
        namespace: NS,
        deviceRegistry: registry,
        getStateAsync: () => Promise.resolve(null),
        deviceManager: {
          sendCapabilityCommand: (_d: unknown, _t: string, _i: string, struct: unknown) => {
            sent.push(struct);
            return Promise.resolve();
          },
        },
      };
      const result = await sendTargetTemperatureCommand(
        router as never,
        device,
        sm.devicePrefix(device),
        "control.target_temperature",
        value,
      );
      return { sent, ack: result?.ack };
    },
    store: (path, unit, val) => {
      objects.set(id(path), { type: "state", common: { type: "number", role: "value.temperature", unit } });
      states.set(id(path), { val });
    },
    shown: path => {
      const common = objects.get(id(path))?.common;
      const state = states.get(id(path));
      return common || state ? { val: state?.val, unit: common?.unit, min: common?.min, max: common?.max } : undefined;
    },
  };
}

const SENSOR = "sensor.temperature";
const TARGET = "control.target_temperature";

describe("GV-11 the unit is the one set in the Govee app, and the datapoint names it", () => {
  it("a thermometer set to °F shows its reading in °F, one set to °C in °C", async () => {
    const fahrenheit = house("H5179", [MEASURED]);
    await fahrenheit.build();
    await fahrenheit.account({ fahOpen: true }, 2220);
    expect(fahrenheit.shown(SENSOR)).toMatchObject({ val: 72, unit: "°F" });

    const celsius = house("H5179", [MEASURED]);
    await celsius.build();
    await celsius.account({ fahOpen: false }, 2690);
    expect(celsius.shown(SENSOR)).toMatchObject({ val: 26.9, unit: "°C" });
  });

  it("a dehumidifier names its setting in another field: 1 is °F", async () => {
    const h = house("H7150", [MEASURED]);
    await h.build();
    await h.account({ thermometerUnit: 1 }, 2220);
    expect(h.shown(SENSOR)).toMatchObject({ val: 72, unit: "°F" });
  });

  it("when the setting changes in the app, value and unit change together — also without a new reading", async () => {
    const h = house("H5179", [MEASURED]);
    await h.build();
    await h.account({ fahOpen: false }, 2220);
    expect(h.shown(SENSOR)).toMatchObject({ val: 22.2, unit: "°C" });
    await h.account({ fahOpen: true });
    expect(h.shown(SENSOR)).toMatchObject({ val: 72, unit: "°F" });
    await h.account({ fahOpen: false });
    expect(h.shown(SENSOR)).toMatchObject({ val: 22.2, unit: "°C" });
  });

  it("a kettle's own report names its setting: 176 °F of water is 80 °C on a kettle set to °C", async () => {
    const h = house("H7175", [target("Celsius")]);
    await h.build();
    await h.push("aa1f0801000000000000000000000000000000bc", "aa100144c001000000000000000000000000003e");
    expect(h.shown(SENSOR)).toMatchObject({ val: 176, unit: "°F" });
    await h.push("aa1f0800000000000000000000000000000000bd", "aa100144c001000000000000000000000000003e");
    expect(h.shown(SENSOR)).toMatchObject({ val: 80, unit: "°C" });
  });

  it("the target temperature follows the same setting, with its limits", async () => {
    const h = house("H7135", [target("Celsius")]);
    await h.build();
    await h.api({ ...target("Celsius"), state: { value: { targetTemperature: 25, unit: "Celsius" } } });
    expect(h.shown(TARGET)).toEqual({ val: 25, unit: "°C", min: 5, max: 30 });
    await h.account({ fahOpen: true });
    expect(h.shown(TARGET)).toEqual({ val: 77, unit: "°F", min: 41, max: 86 });
  });
});

describe("GV-11 a setting that is not known is °C", () => {
  it("a thermometer whose account settings name no unit shows °C", async () => {
    const h = house("H5179", [MEASURED]);
    await h.build();
    await h.account({ uploadRate: 10 }, 2030);
    expect(h.shown(SENSOR)).toMatchObject({ val: 20.3, unit: "°C" });
  });

  it("a target temperature Govee declares in °F is shown in °C, its limits converted", async () => {
    const h = house("H7135", [target("Fahrenheit")], false);
    await h.build();
    expect(h.shown(TARGET)).toMatchObject({ unit: "°C", min: 5, max: 35 });
  });
});

describe("GV-11 the measured temperature comes only over the Govee account", () => {
  const reading: CloudStateCapability = { ...MEASURED, state: { value: 73.76 } };
  const humidity: CloudStateCapability = { ...HUMIDITY, state: { value: 48 } };

  it("the API's number reaches no datapoint, neither as an answer nor as an event — its humidity does", async () => {
    for (const hasAccount of [false, true]) {
      const h = house("H5179", [MEASURED, HUMIDITY], hasAccount);
      await h.build();
      await h.api(reading, humidity);
      expect(h.shown(SENSOR)).toBeUndefined();
      expect(h.shown("sensor.humidity")).toMatchObject({ val: 48, unit: "%" });
      await h.event(reading, { ...humidity, state: { value: 51 } });
      expect(h.shown(SENSOR)).toBeUndefined();
      expect(h.shown("sensor.humidity")).toMatchObject({ val: 51 });
    }
  });

  it("without an account the datapoint of an earlier version goes", async () => {
    const h = house("H5140", [MEASURED], false);
    h.store(SENSOR, "°C", 73.76);
    await h.build();
    expect(h.shown(SENSOR)).toBeUndefined();
  });

  it("an account that delivers no temperature leaves none standing either", async () => {
    const h = house("H5220", [MEASURED]);
    h.store(SENSOR, "°C", 77);
    await h.build();
    await h.account({});
    expect(h.shown(SENSOR)).toBeUndefined();

    const notNamed = house("H5179", [MEASURED]);
    notNamed.store(SENSOR, "°C", 73.76);
    await notNamed.build();
    await notNamed.otherAccount();
    expect(notNamed.shown(SENSOR)).toBeUndefined();
  });

  it("a device that reports its temperature itself has the datapoint, empty until its first report", async () => {
    const fresh = house("H7175", [MEASURED]);
    await fresh.build();
    await fresh.account({});
    expect(fresh.shown(SENSOR)).toMatchObject({ val: null, unit: "°C" });

    const h = house("H7175", [MEASURED]);
    h.store(SENSOR, "°C", 73.76);
    await h.build();
    await h.account({});
    expect(h.shown(SENSOR)).toMatchObject({ val: null });
    await h.push("aa100144c001000000000000000000000000003e");
    expect(h.shown(SENSOR)).toMatchObject({ val: 80, unit: "°C" });
  });
});

describe("GV-11 a target temperature is read in the unit Govee names for it", () => {
  it("a value that names its own unit is read in it, one that names none in the declared unit", async () => {
    const h = house("H7135", [target("Celsius")], false);
    await h.build();
    await h.api({ ...target("Celsius"), state: { value: { targetTemperature: 77, unit: "Fahrenheit" } } });
    expect(h.shown(TARGET)).toMatchObject({ val: 25, unit: "°C" });
    await h.api({ ...target("Celsius"), state: { value: { targetTemperature: 21 } } });
    expect(h.shown(TARGET)).toMatchObject({ val: 21, unit: "°C" });
  });

  it("a command goes out in the declared unit and is confirmed in the shown one", async () => {
    const h = house("H7135", [target("Fahrenheit")], false);
    expect(await h.command(25)).toEqual({ sent: [{ temperature: 77, unit: "Fahrenheit" }], ack: 25 });

    const shownInFahrenheit = house("H7135", [target("Celsius")]);
    await shownInFahrenheit.account({ fahOpen: true });
    expect(await shownInFahrenheit.command(77)).toEqual({ sent: [{ temperature: 25, unit: "Celsius" }], ack: 77 });
  });
});

describe("GV-11 no unit named, no target temperature", () => {
  it("no datapoint, no value and no command", async () => {
    const h = house("H7135", [target(null)]);
    await h.build();
    expect(h.shown(TARGET)).toBeUndefined();
    await h.api({ ...target(null), state: { value: { targetTemperature: 77 } } });
    expect(h.shown(TARGET)).toBeUndefined();
    expect(await h.command(25)).toEqual({ sent: [], ack: undefined });
  });
});

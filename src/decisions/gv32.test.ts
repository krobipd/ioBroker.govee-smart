// GV-32 — Govee reports the colour mode with every colour report (Kelvin > 0 = colour temperature, 0 = RGB); govee-smart
// follows it. In colour-temperature mode color_temperature carries the value and color_rgb null, in RGB mode color_rgb the
// colour and color_temperature null. An RGB report that exactly matches an entry of Govee's colour-temperature table is a
// colour temperature, then both carry their value. Only a report carrying both fields decides, never silence.
// krobi 2026-10-20 02:00: "but isn't your analysis incomplete? what really speaks against it? isn't that rather
// consistent?" — 02:16 on the colour-mode plan: "perfect, then do it"
import { describe, expect, it, vi } from "vitest";

// capability-mapper pulls i18n → @iobroker/adapter-core, whose import-time controller lookup exits outside a js-controller.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: key }),
    translate: (key: string) => key,
  },
}));

import { withCloudColorMode } from "../lib/capability-mapper";
import { DeviceManager } from "../lib/device-manager";
import { DeviceIdRegistry } from "../lib/device-id";
import { DeviceRegistry } from "../lib/device-registry";
import type { CloudStateCapability, DeviceState, GoveeDevice } from "../lib/types";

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

/** The H6199 of issue #57: a light without a local interface, reporting over the account push. */
function cloudLight(): GoveeDevice {
  return {
    sku: "H6199",
    deviceId: "AA:BB:CC:DD:EE:FF:23:5C",
    name: "TV",
    type: "devices.types.light",
    capabilities: [
      { type: "devices.capabilities.color_setting", instance: "colorRgb" },
      { type: "devices.capabilities.color_setting", instance: "colorTemperatureK" },
    ],
    scenes: [],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    state: { online: true },
    channels: { lan: false, mqtt: true, cloud: true },
  };
}

/**
 * A device manager holding one device; returns the state each report hands to the datapoints.
 *
 * @param device The device it holds
 */
function rig(device: GoveeDevice): { dm: DeviceManager; last: () => Partial<DeviceState> } {
  const dm = new DeviceManager(log, timers, new DeviceRegistry({ data: { devices: {} } }), new DeviceIdRegistry());
  (dm as unknown as { devices: Map<string, GoveeDevice> }).devices.set("k", device);
  const updates: Array<Partial<DeviceState>> = [];
  dm.setCallbacks({
    onUpdate: (_d, state) => updates.push(state),
    onLanDeviceReady: () => {},
    onCloudDataReady: () => {},
    onGroupMembersReady: () => {},
  });
  return { dm, last: () => updates[updates.length - 1] };
}

/**
 * The account push of the #57 H6199 with the given state.
 *
 * @param dm The device manager
 * @param device The device the push is from
 * @param state The push's state object
 */
function push(dm: DeviceManager, device: GoveeDevice, state: Record<string, unknown>): void {
  dm.handleMqttStatus({ sku: device.sku, device: device.deviceId, cmd: "status", state });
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

/**
 * What one cloud state answer gives the two colour datapoints.
 *
 * @param fields the fields the answer carries, with the value Govee gives each
 * @param fields.colorRgb the colour as Govee answers it
 * @param fields.colorTemperatureK the Kelvin
 */
function cloudAnswer(fields: { colorRgb?: number; colorTemperatureK?: number }): Record<string, unknown> {
  const caps: CloudStateCapability[] = Object.entries(fields).map(([instance, value]) => ({
    type: "devices.capabilities.color_setting",
    instance,
    state: { value },
  }));
  return Object.fromEntries(withCloudColorMode(caps, []).map(v => [v.stateId, v.value]));
}

/**
 * What one account push gives the two colour datapoints — only the ones it says something about.
 *
 * @param state the push's state object
 */
function pushed(state: Record<string, unknown>): Partial<DeviceState> {
  const device = cloudLight();
  const { dm, last } = rig(device);
  push(dm, device, { ...state, brightness: 98 });
  need(last()?.brightness === 98, "the push reached the datapoints");
  return last();
}

/**
 * What one LAN status answer gives the two colour datapoints.
 *
 * @param color the reported colour
 * @param color.r red
 * @param color.g green
 * @param color.b blue
 * @param colorTemInKelvin the reported Kelvin
 */
function lanAnswer(color: { r: number; g: number; b: number }, colorTemInKelvin: number): Partial<DeviceState> {
  const { dm, last } = rig({
    ...cloudLight(),
    lanIp: "192.168.1.20",
    channels: { lan: true, mqtt: false, cloud: true },
  });
  dm.handleLanStatus("192.168.1.20", { onOff: 1, brightness: 98, color, colorTemInKelvin });
  need(last()?.brightness === 98, "the answer reached the datapoints");
  return last();
}

// The reports are those of issue #57: the white beside the Kelvin is Govee's placeholder, 255/223/184 is the app's
// 4500 K sent as a colour.
describe("GV-32 the colour mode Govee reports decides both colour datapoints", () => {
  it("push, Kelvin > 0: color_temperature carries the value and color_rgb null", () => {
    expect(pushed({ color: { r: 255, g: 255, b: 255 }, colorTemInKelvin: 6667 })).toMatchObject({
      colorTemperature: 6667,
      colorRgb: null,
    });
  });

  it("push, Kelvin 0: color_rgb carries the colour and color_temperature null", () => {
    expect(pushed({ color: { r: 255, g: 0, b: 0 }, colorTemInKelvin: 0 })).toMatchObject({
      colorRgb: "#ff0000",
      colorTemperature: null,
    });
  });

  it("push, a colour exactly on Govee's colour-temperature table: both carry their value", () => {
    expect(pushed({ color: { r: 255, g: 223, b: 184 }, colorTemInKelvin: 0 })).toMatchObject({
      colorRgb: "#ffdfb8",
      colorTemperature: 4500,
    });
  });

  it("push, a colour one step beside the table is a colour", () => {
    expect(pushed({ color: { r: 255, g: 223, b: 185 }, colorTemInKelvin: 0 })).toMatchObject({
      colorRgb: "#ffdfb9",
      colorTemperature: null,
    });
  });

  it("push without either field: silence decides nothing", () => {
    const report = pushed({});
    expect(report).not.toHaveProperty("colorRgb");
    expect(report).not.toHaveProperty("colorTemperature");
  });

  it("push with a Kelvin and no colour decides no mode: color_rgb is left alone", () => {
    expect(pushed({ colorTemInKelvin: 4000 })).not.toHaveProperty("colorRgb");
  });

  it("push with a colour and no Kelvin decides no mode: color_temperature is left alone", () => {
    expect(pushed({ color: { r: 255, g: 223, b: 184 } })).not.toHaveProperty("colorTemperature");
  });

  it("LAN answer, Kelvin > 0: color_temperature carries the value and color_rgb null", () => {
    expect(lanAnswer({ r: 0, g: 0, b: 0 }, 2700)).toMatchObject({ colorTemperature: 2700, colorRgb: null });
  });

  it("LAN answer, Kelvin 0: color_rgb carries the colour and color_temperature null", () => {
    expect(lanAnswer({ r: 255, g: 0, b: 0 }, 0)).toMatchObject({ colorRgb: "#ff0000", colorTemperature: null });
  });

  it("cloud answer, Kelvin > 0: color_temperature carries the value and color_rgb null", () => {
    expect(cloudAnswer({ colorRgb: 0xffffff, colorTemperatureK: 3000 })).toMatchObject({
      color_rgb: null,
      color_temperature: 3000,
    });
  });

  it("cloud answer, Kelvin 0: color_rgb carries the colour and color_temperature null", () => {
    expect(cloudAnswer({ colorRgb: 0xff0000, colorTemperatureK: 0 })).toMatchObject({
      color_rgb: "#ff0000",
      color_temperature: null,
    });
  });

  it("cloud answer, a colour exactly on the table: both carry their value", () => {
    expect(cloudAnswer({ colorRgb: 16768952, colorTemperatureK: 0 })).toMatchObject({
      color_rgb: "#ffdfb8",
      color_temperature: 4500,
    });
  });

  it("cloud answer with a colour and no Kelvin decides no mode: color_temperature is left alone", () => {
    expect(cloudAnswer({ colorRgb: 16768952 })).not.toHaveProperty("color_temperature");
  });

  it("cloud answer with a Kelvin and no colour decides no mode: color_rgb is left alone", () => {
    expect(cloudAnswer({ colorTemperatureK: 4000 })).not.toHaveProperty("color_rgb");
  });
});

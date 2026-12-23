import { describe, expect, it } from "vitest";
import {
  brokerBrightnessPercent,
  brokerCarries,
  brokerCarriesFrames,
  brokerCommandOf,
  brokerForm,
  brokerMessage,
} from "./broker-commands";
import type { GoveeDevice } from "./types";

function light(extra: Partial<GoveeDevice> = {}): GoveeDevice {
  return {
    sku: "H6199",
    deviceId: "AA:BB:CC:DD:EE:FF:00:18",
    name: "Strip",
    type: "devices.types.light",
    capabilities: [],
    scenes: [],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    state: { online: true },
    channels: { lan: false, mqtt: true, cloud: true },
    iotTopic: "GD/0123456789abcdef0123456789abcdef",
    ...extra,
  };
}

const open = { lanPath: false, brokerConnected: true, brokerExcluded: false };

describe("brokerCarries — which command goes over the account broker (K18)", () => {
  it("carries the four light commands of a light with its topic while the broker is up", () => {
    for (const command of ["power", "brightness", "colorRgb", "colorTemperature"]) {
      expect(brokerCarries(light(), command, open), command).toBe(true);
    }
  });

  it("never carries scenes, segments or music — govee2mqtt sends only the four light commands over it first", () => {
    for (const command of ["lightScene", "segmentColor:1", "segmentBatch", "music", "gradientToggle", "toString"]) {
      expect(brokerCarries(light(), command, open), command).toBe(false);
    }
  });

  it("LAN goes first, a dropped broker, an excluded model, a missing topic and a non-light each keep it off", () => {
    expect(brokerCarries(light(), "power", { ...open, lanPath: true })).toBe(false);
    expect(brokerCarries(light(), "power", { ...open, brokerConnected: false })).toBe(false);
    expect(brokerCarries(light(), "power", { ...open, brokerExcluded: true })).toBe(false);
    expect(brokerCarries(light({ iotTopic: undefined }), "power", open)).toBe(false);
    expect(brokerCarries(light({ iotTopic: "" }), "power", open)).toBe(false);
    expect(brokerCarries(light({ type: "devices.types.socket" }), "power", open)).toBe(false);
  });
});

describe("brokerCarriesFrames — raw frames over the account broker", () => {
  const up = { brokerConnected: true, brokerExcluded: false };

  it("needs a light with its topic, a connected broker and a model that is not excluded", () => {
    expect(brokerCarriesFrames(light(), up)).toBe(true);
    expect(brokerCarriesFrames(light(), { ...up, brokerConnected: false })).toBe(false);
    expect(brokerCarriesFrames(light(), { ...up, brokerExcluded: true })).toBe(false);
    expect(brokerCarriesFrames(light({ iotTopic: undefined }), up)).toBe(false);
    expect(brokerCarriesFrames(light({ type: "devices.types.socket" }), up)).toBe(false);
  });
});

describe("brokerMessage — govee2mqtt's command words and data (src/service/iot.rs)", () => {
  it("power is turn 1/0", () => {
    expect(brokerMessage("power", true)).toEqual({ cmd: "turn", data: { val: 1 }, sent: true });
    expect(brokerMessage("power", false)).toEqual({ cmd: "turn", data: { val: 0 }, sent: false });
  });

  it("brightness is a whole percent, clamped to 0–100", () => {
    expect(brokerMessage("brightness", 42.6)).toEqual({ cmd: "brightness", data: { val: 43 }, sent: 43 });
    expect(brokerMessage("brightness", 150).data).toEqual({ val: 100 });
    expect(brokerMessage("brightness", -5).data).toEqual({ val: 0 });
    expect(() => brokerMessage("brightness", "dim")).toThrow(/no number/);
  });

  it("a colour is colorwc with the colour and 0 K; a colour temperature is colorwc with black and the Kelvin value", () => {
    expect(brokerMessage("colorRgb", "#ff8000")).toEqual({
      cmd: "colorwc",
      data: { color: { r: 255, g: 128, b: 0 }, colorTemInKelvin: 0 },
      sent: "#ff8000",
    });
    expect(brokerMessage("colorTemperature", 4000)).toEqual({
      cmd: "colorwc",
      data: { color: { r: 0, g: 0, b: 0 }, colorTemInKelvin: 4000 },
      sent: 4000,
    });
    expect(() => brokerMessage("colorTemperature", 0)).toThrow(/no Kelvin/);
  });

  it("refuses a command the broker does not carry", () => {
    expect(() => brokerMessage("lightScene", 3)).toThrow(/carries no lightScene/);
  });
});

describe("brokerCommandOf — the command behind a datapoint", () => {
  it("maps the four light datapoints and nothing else", () => {
    expect(brokerCommandOf("control.power")).toBe("power");
    expect(brokerCommandOf("control.brightness")).toBe("brightness");
    expect(brokerCommandOf("control.color_rgb")).toBe("colorRgb");
    expect(brokerCommandOf("control.color_temperature")).toBe("colorTemperature");
    expect(brokerCommandOf("scenes.light_scene")).toBeUndefined();
  });
});

describe("the older lights — brightness up to 254, colour as `color` (issue #64)", () => {
  const scaled = { brightnessMin: 20 };

  it("sends the brightness a H6054 reports for the same percent (50 % = 136, 100 % = 254)", () => {
    expect(brokerMessage("brightness", 50, scaled)).toEqual({ cmd: "brightness", data: { val: 136 }, sent: 50 });
    expect(brokerMessage("brightness", 100, scaled).data).toEqual({ val: 254 });
    expect(brokerMessage("brightness", 0, scaled)).toEqual({ cmd: "brightness", data: { val: 20 }, sent: 1 });
  });

  it("reads the reported brightness back as percent — and leaves a light without the scale alone", () => {
    expect(brokerBrightnessPercent(136, scaled)).toBe(50);
    expect(brokerBrightnessPercent(254, scaled)).toBe(100);
    // issue #26, an old H6199: brightness 20 is the bottom of the scale
    expect(brokerBrightnessPercent(20, scaled)).toBe(1);
    expect(brokerBrightnessPercent(0, scaled)).toBe(1);
    expect(brokerBrightnessPercent(20, {})).toBe(20);
  });

  it("every percent survives the way to the light and back, on each of the app's three scales", () => {
    for (const brightnessMin of [6, 20, 40]) {
      for (let percent = 1; percent <= 100; percent++) {
        const val = (brokerMessage("brightness", percent, { brightnessMin }).data as { val: number }).val;
        expect(val).toBeLessThanOrEqual(254);
        expect(brokerBrightnessPercent(val, { brightnessMin }), `${percent} % from ${brightnessMin}`).toBe(percent);
      }
    }
  });

  it("sends colour and colour temperature in the old form, the channels under both names", () => {
    expect(brokerMessage("colorRgb", "#ff8000", { oldColor: true })).toEqual({
      cmd: "color",
      data: { r: 255, g: 128, b: 0, red: 255, green: 128, blue: 0 },
      sent: "#ff8000",
    });
    // 4000 K is #ffd5a1 in the app's table
    expect(brokerMessage("colorTemperature", 4000, { oldColor: true })).toEqual({
      cmd: "colorTem",
      data: { color: { r: 255, g: 213, b: 161, red: 255, green: 213, blue: 161 }, colorTemInKelvin: 4000 },
      sent: 4000,
    });
  });

  it("takes the form from the catalogue, but only for the first hardware generation the account list names", () => {
    const quirks = { accountBrightnessMin: 6, accountOldColor: true } as const;
    expect(brokerForm(light({ accountHardware: "1.00.02" }), quirks)).toEqual({ brightnessMin: 6, oldColor: true });
    expect(brokerForm(light({ accountHardware: "2.01.01" }), quirks)).toEqual({});
    expect(brokerForm(light(), quirks)).toEqual({});
    expect(brokerMessage("colorRgb", "#ff0000", brokerForm(light({ accountHardware: "1.00.02" }), null)).cmd).toBe(
      "colorwc",
    );
  });
});

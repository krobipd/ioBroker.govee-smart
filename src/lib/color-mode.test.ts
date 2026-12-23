import { describe, expect, it } from "vitest";
import {
  colorModeOf,
  isColorPlaceholder,
  KELVIN_OF_TABLE_COLOR,
  restoresAsColorTemperature,
  tableColorOf,
} from "./color-mode";

describe("colorModeOf — the colour mode a report names (GV-32)", () => {
  it("Kelvin > 0 is colour temperature: Govee's colour beside it is a placeholder, not the light's colour", () => {
    // #57 H6199 status 16:25:52: 255/255/255 with 6667 K; #50 H1741: 0/0/0 with 2700 K — white or black per model
    expect(colorModeOf({ r: 255, g: 255, b: 255 }, 6667)).toEqual({ colorRgb: null, colorTemperature: 6667 });
    expect(colorModeOf({ r: 0, g: 0, b: 0 }, 2700)).toEqual({ colorRgb: null, colorTemperature: 2700 });
  });

  it("Kelvin 0 is RGB: the colour temperature has no value", () => {
    // #57 H6199 status: 255/0/0 with Kelvin 0
    expect(colorModeOf({ r: 255, g: 0, b: 0 }, 0)).toEqual({ colorRgb: "#ff0000", colorTemperature: null });
  });

  it("an RGB that is exactly a table colour is a colour temperature — the app's own way on these models (#57)", () => {
    // the four app commands of #57 (16:25:53–16:26:15), each sent as RGB with Kelvin 0
    expect(colorModeOf({ r: 255, g: 246, b: 243 }, 0)).toEqual({ colorRgb: "#fff6f3", colorTemperature: 6200 });
    expect(colorModeOf({ r: 255, g: 217, b: 171 }, 0)).toEqual({ colorRgb: "#ffd9ab", colorTemperature: 4200 });
    expect(colorModeOf({ r: 255, g: 240, b: 228 }, 0)).toEqual({ colorRgb: "#fff0e4", colorTemperature: 5700 });
    expect(colorModeOf({ r: 255, g: 223, b: 184 }, 0)).toEqual({ colorRgb: "#ffdfb8", colorTemperature: 4500 });
    // #40 H1310 status 255/178/91 = 2800 K; #56 9000 K as #d9e1ff — beyond homebridge's 7100-K table
    expect(colorModeOf({ r: 255, g: 178, b: 91 }, 0).colorTemperature).toBe(2800);
    expect(colorModeOf({ r: 217, g: 225, b: 255 }, 0).colorTemperature).toBe(9000);
  });

  it("a colour next to a table colour is no colour temperature (#56: 255/161/61)", () => {
    expect(colorModeOf({ r: 255, g: 161, b: 61 }, 0).colorTemperature).toBeNull();
  });

  it("#56's colour-temperature row reads whole — 254/250/255 is the app's 6700 K, which pygovee's table lacked", () => {
    // the user's writes of #56 (12:22:31–12:22:46): #ffa645, #d9e1ff, #fefaff, #ffe1bc
    expect(
      ["#ffa645", "#d9e1ff", "#fefaff", "#ffe1bc"].map(hex => {
        const n = parseInt(hex.slice(1), 16);
        return colorModeOf({ r: n >> 16, g: (n >> 8) & 0xff, b: n & 0xff }, 0).colorTemperature;
      }),
    ).toEqual([2500, 9000, 6700, 4600]);
  });
});

describe("colorModeOf — the device's colour-temperature range (Govee app KelvinConfig)", () => {
  it("a table colour outside the range is RGB — 1000 K and 10000 K stay colours on a 2000–9000 K light", () => {
    // app ColorUtils.e(): 1000 K = #ff3300/#ff3800, 10000 K = #cfdaff/#ccdbff
    expect(colorModeOf({ r: 255, g: 56, b: 0 }, 0)).toEqual({ colorRgb: "#ff3800", colorTemperature: null });
    expect(colorModeOf({ r: 207, g: 218, b: 255 }, 0)).toEqual({ colorRgb: "#cfdaff", colorTemperature: null });
  });

  it("a table colour inside the device's own range is its colour temperature", () => {
    const wide = { min: 1000, max: 10000 };
    expect(colorModeOf({ r: 255, g: 56, b: 0 }, 0, wide).colorTemperature).toBe(1000);
    expect(colorModeOf({ r: 207, g: 218, b: 255 }, 0, wide).colorTemperature).toBe(10000);
    // a 2700–6500 K light reads the 9000-K colour of #56 as RGB
    expect(colorModeOf({ r: 217, g: 225, b: 255 }, 0, { min: 2700, max: 6500 }).colorTemperature).toBeNull();
  });

  it("the steps pygovee did not carry are colour temperatures too — 7500 K and the app's later step of a shared colour", () => {
    // 7500 K = #eeefff/#ebeeff; #fff9fd stands at 6500 and 6600 K — the app's search ends on the later one
    expect(colorModeOf({ r: 238, g: 239, b: 255 }, 0).colorTemperature).toBe(7500);
    expect(colorModeOf({ r: 255, g: 249, b: 253 }, 0).colorTemperature).toBe(6600);
  });
});

describe("the colour-temperature table", () => {
  it("reads back to exactly one Kelvin per colour — the app's 91 steps from 1000 to 10000 K", () => {
    // 182 colours; four stand twice (#ff5d00 in both columns of 1300 K, #fff9fd, #f7f5ff, #eff0ff at two steps)
    expect(KELVIN_OF_TABLE_COLOR.size).toBe(178);
    const kelvins = [...new Set(KELVIN_OF_TABLE_COLOR.values())];
    expect(kelvins).toHaveLength(91);
    expect(Math.min(...kelvins)).toBe(1000);
    expect(Math.max(...kelvins)).toBe(10000);
  });

  it("gives the colour of the nearest step, at the ends the outermost one", () => {
    expect(tableColorOf(4000)).toBe("#ffd5a1");
    expect(tableColorOf(4049)).toBe("#ffd5a1");
    expect(tableColorOf(500)).toBe("#ff3300");
    expect(tableColorOf(20000)).toBe("#cfdaff");
  });
});

describe("restoresAsColorTemperature — snapshots and the wizard baseline", () => {
  it("a Kelvin with no colour or with Govee's placeholder comes back as colour temperature", () => {
    expect(restoresAsColorTemperature(undefined, 4000)).toBe(true);
    expect(restoresAsColorTemperature(null, 4000)).toBe(true);
    expect(restoresAsColorTemperature("#000000", 4000)).toBe(true);
    expect(restoresAsColorTemperature("#FFFFFF", 4000)).toBe(true);
  });

  it("a Kelvin beside a real colour — the stale value of RGB mode, or a table colour — comes back as the colour", () => {
    expect(restoresAsColorTemperature("#fff3ea", 9000)).toBe(false);
    expect(restoresAsColorTemperature("#ffdfb8", 4500)).toBe(false);
  });

  it("no Kelvin is no colour temperature", () => {
    expect(restoresAsColorTemperature("#000000", 0)).toBe(false);
    expect(restoresAsColorTemperature(undefined, null)).toBe(false);
    expect(isColorPlaceholder("#ff0000")).toBe(false);
  });
});

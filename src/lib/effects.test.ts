import { describe, expect, it, vi } from "vitest";
import de from "../../admin/i18n/de.json";
import en from "../../admin/i18n/en.json";

vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: (en as Record<string, string>)[key] }),
    translate: (key: string) => (de as Record<string, string>)[key],
  },
}));

import devicesFile from "../../devices.json";
import effectsFile from "../../effects.json";
import type { DeviceQuirks } from "./device-catalog";
import { EFFECT_NAMES } from "./effect-names";
import {
  effectBytes,
  effectFrames,
  effectLabel,
  effectsOf,
  hasBackground,
  parseColors,
  parseEffectCommand,
  parseSpeed,
  type Effect,
  type EffectLook,
} from "./effects";

const catalog = devicesFile.devices as unknown as Record<string, { quirks?: DeviceQuirks }>;
const of = (sku: string): readonly Effect[] => effectsOf(catalog[sku].quirks);
const named = (sku: string, name: string, number = 0): Effect => {
  const found = of(sku).find(e => e.name === name && (number === 0 || e.number === number));
  if (!found) {
    throw new Error(`${sku} has no ${name} ${number}`);
  }
  return found;
};
const look = (part: Partial<EffectLook> = {}): EffectLook => ({
  colors: ["#ff5000"],
  background: "#000000",
  speed: 80,
  ...part,
});
const hex = (bytes: readonly number[]): string => Buffer.from(bytes).toString("hex");
// The frames without their checksum
const frames = (base64: string[]): string[] =>
  base64.map(f => Buffer.from(f, "base64").subarray(0, 19).toString("hex"));

describe("the bytes that ran on a real strip (H612F, 2026-12-30)", () => {
  it("blinking and chasing are palette effects, started with 24", () => {
    // Family 2 variant 0 and family 8 variant 9, one colour, tempo 0x50
    expect(frames(effectFrames([named("H612F", "Twinkle", 1)], look()))).toEqual([
      "a30001020402005003ff500000000000000000",
      "a3ff0000000000000000000000000000000000",
      "33050a18000000000000000000000000000000",
    ]);
    expect(frames(effectFrames([named("H612F", "Chasing", 1)], look()))[0]).toBe(
      "a30001020408095003ff500000000000000000",
    );
  });

  it("breathing is painted on the twelve LED groups, started with 800", () => {
    expect(frames(effectFrames([named("H612F", "Breathe")], look()))).toEqual([
      "a300010203145064000000010cff5000000102",
      "a3ff030405060708090a0b0000000000000000",
      "33050a20030000000000000000000000000000",
    ]);
  });
});

describe("the bodies ha-govee-led-ble writes for the same effects", () => {
  /** Three colours and a background no other byte of the bodies can be mistaken for, speed 0x37. */
  const MARKED = look({ colors: ["#919293", "#a4a5a6", "#b7b8b9"], background: "#d1d2d3", speed: 0x37 });
  const COLORS = "03919293a4a5a6b7b8b9";

  it.each([
    ["H60A4", "Marquee", 3, `0d00043708${COLORS}`],
    ["H60A4", "Starry Sky", 0, `10000937d1d2d30a${COLORS}`],
    ["H60B2", "Bloom", 1, `0d00060d37${COLORS}`],
    ["H7025", "Vibrate", 1, `0d37010303${COLORS}`],
    ["H7025", "Star", 0, `103703d1d2d3${COLORS}`],
    ["H7046", "Dream", 1, `093704010000ff${COLORS}`],
    ["H7046", "Star", 1, `033701d1d2d302${COLORS}`],
  ])("%s %s %i", (sku, name, number, body) => {
    expect(hex(effectBytes(named(sku, name, number), MARKED))).toBe(body);
  });

  it("H70B1: a two-byte length around the body, one-byte lengths and fixed bytes in it", () => {
    const bodies = of("H70B1").map(effect => hex(effectBytes(effect, MARKED)));
    expect(bodies).toEqual(
      expect.arrayContaining([
        `1400010137010005011a0301${COLORS}`,
        `150003023703010800d1d2d30a${COLORS}`,
        `15000306370300030103020301${COLORS}`,
      ]),
    );
  });
});

describe("the catalogue of effects", () => {
  const withEffects = Object.entries(catalog).filter(([, entry]) => entry.quirks?.effects !== undefined);

  it("every list a model names exists, and every list is named by a model", () => {
    const used = [...new Set(withEffects.map(([, entry]) => entry.quirks!.effects!))].sort();
    expect(used).toEqual(Object.keys(effectsFile.lists).sort());
  });

  it("every model with a list has effects, each with a name the user can read and tell apart", () => {
    for (const [sku, entry] of withEffects) {
      const effects = effectsOf(entry.quirks);
      expect(effects.length, sku).toBeGreaterThan(0);
      expect(
        effects.filter(e => !EFFECT_NAMES[e.name]).map(e => e.name),
        sku,
      ).toEqual([]);
      expect(new Set(effects.map(effectLabel)).size, sku).toBe(effects.length);
    }
  });

  it("every template is read to its last sign, and gives the bytes of a command", () => {
    const token = /<\d+-\d+\/\d>|[0-9a-f]{2}|K\d|[SCPQANGB[\]{}]/g;
    const seen = new Set<string>();
    for (const [sku, entry] of withEffects) {
      for (const effect of effectsOf(entry.quirks)) {
        const key = `${effect.template}|${effect.min}|${effect.max}|${effect.leds}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        expect(effect.template.replace(token, ""), `${sku} ${effect.name}`).toBe("");
        expect(effect.max === 0 || effect.min <= effect.max, `${sku} ${effect.name}`).toBe(true);
        const bytes = effectBytes(effect, look({ colors: ["#010203", "#040506", "#070809"] }));
        expect(bytes.length, `${sku} ${effect.name}`).toBeGreaterThan(0);
        expect(
          bytes.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255),
          `${sku} ${effect.name}`,
        ).toBe(true);
      }
    }
  });

  it("a model without a list has none, also one whose list nobody knows", () => {
    for (const quirks of [undefined, {}, { effects: "nothing" }]) {
      expect(() => effectsOf(quirks)).not.toThrow();
      expect(effectsOf(quirks)).toEqual([]);
    }
  });

  it("effects of one name are numbered in their order, a single one is not", () => {
    const twinkles = of("H612F").filter(e => e.name === "Twinkle");
    expect(twinkles.map(e => e.number)).toEqual(twinkles.map((_, i) => i + 1));
    expect(named("H612F", "Breathe").number).toBe(0);
    expect(effectLabel(twinkles[1])).toBe("Blinken 2");
    expect(effectLabel(named("H612F", "Breathe"))).toBe("Atmen");
  });

  it("a list can give an effect a name of its own", () => {
    // Family 82 is Graffiti everywhere else; the H6048 calls it Torch
    expect(of("H6048").map(e => e.name)).toContain("Torch");
    expect(of("H6048").map(e => e.name)).not.toContain("Graffiti");
  });

  it("only the families the app mixes can be mixed", () => {
    const mixable = of("H612F").filter(e => e.mix);
    expect(mixable.map(e => e.mix![0]).every(family => effectsFile.mixable.includes(family))).toBe(true);
    // The H612F has family 4 and 10 too, which the app never offers in a mix
    const fixed = of("H612F").filter(e => !e.mix && e.leds === 0);
    expect([...new Set(fixed.map(e => parseInt(e.template.slice(0, 2), 16)))].sort((a, b) => a - b)).toEqual([4, 10]);
  });

  it("only a light whose LED groups are known gets the painted effects", () => {
    const quirks = catalog.H612F.quirks!;
    const plain = effectsOf({ effects: quirks.effects });
    expect(effectsOf(quirks).length).toBe(plain.length + effectsFile.painted.length);
    expect(plain.some(e => e.leds > 0)).toBe(false);
  });
});

describe("colours, background and speed in the bytes", () => {
  const custom = (template: string, min = 1, max = 8, leds = 0): Pick<Effect, "template" | "min" | "max" | "leds"> => ({
    template,
    min,
    max,
    leds,
  });
  const RGB = ["#010203", "#040506"];

  it("too few colours are repeated, too many are cut, and an effect with fixed colours gets none", () => {
    expect(hex(effectBytes(custom("C", 3), look({ colors: RGB })))).toBe("03010203040506010203");
    expect(hex(effectBytes(custom("C", 1, 1), look({ colors: RGB })))).toBe("01010203");
    expect(hex(effectBytes(custom("07S", 0, 0), look({ colors: RGB, speed: 5 })))).toBe("0705");
  });

  it("each colour list has its own form", () => {
    const bytes = (template: string): string => hex(effectBytes(custom(template), look({ colors: RGB })));
    expect(bytes("P")).toBe("06010203040506");
    expect(bytes("Q")).toBe("02010203ff040506ff");
    expect(bytes("A")).toBe("02010203e6040506e6");
    expect(bytes("NK0K1")).toBe("02010203040506040506010203");
  });

  it("a speed as a time runs from the slowest at 1 to the fastest at 100, low byte first", () => {
    const at = (speed: number): string => hex(effectBytes(custom("<1000-100/2>"), look({ speed })));
    expect([at(1), at(100)]).toEqual(["e803", "6400"]);
  });

  it("painted colours share the LED groups without a gap, and no group is named twice", () => {
    expect(hex(effectBytes(custom("G", 1, 8, 5), look({ colors: RGB })))).toBe("0202010203000103040506020304");
    const more = effectBytes(custom("G", 1, 8, 2), look({ colors: [...RGB, "#070809"] }));
    expect(hex(more), "more colours than groups").toBe("0201010203000104050601");
  });
});

describe("a mix of effects", () => {
  it("is one palette effect that names its parts, with the colours all of them take", () => {
    const parts = [named("H612F", "Twinkle", 1), named("H612F", "Chasing", 1)];
    expect(frames(effectFrames(parts, look()))).toEqual([
      "a300010204ff005003ff500004020008090000",
      "a3ff0000000000000000000000000000000000",
      "33050a18000000000000000000000000000000",
    ]);
  });
});

describe("the written values", () => {
  it("colours: one to many, with or without #, in any case — anything else is none", () => {
    expect(parseColors("#FF0000, 00ff00")).toEqual(["#ff0000", "#00ff00"]);
    expect([parseColors(""), parseColors("#ff0000,"), parseColors("red"), parseColors(5), parseColors(null)]).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it("speed: 1 to 100, as a number or as text", () => {
    expect([parseSpeed(1), parseSpeed("100"), parseSpeed(49.6)]).toEqual([1, 100, 50]);
    expect([0, 101, "", "fast", null, true, NaN].map(parseSpeed)).toEqual(Array(7).fill(null));
  });
});

describe("the effect command line", () => {
  const effects = of("H612F");
  const present = look({ colors: ["#0000ff"], background: "#111111", speed: 30 });
  const read = (line: string): { names: string[]; look: EffectLook } => {
    const parsed = parseEffectCommand(effects, line, present);
    return { names: parsed.effects.map(e => (e.number ? `${e.name} ${e.number}` : e.name)), look: parsed.look };
  };

  it("what the line leaves out keeps its present value", () => {
    expect(read("Breathe")).toEqual({ names: ["Breathe"], look: present });
    expect(read("breathe::70").look).toEqual({ ...present, speed: 70 });
    expect(read("Breathe:#ff5000,#00ff00:80:#222222").look).toEqual({
      colors: ["#ff5000", "#00ff00"],
      speed: 80,
      background: "#222222",
    });
  });

  it("a name is understood in the system language and in English, without a number it is the first", () => {
    expect(read("Atmen").names).toEqual(["Breathe"]);
    expect(read("blinken").names).toEqual(["Twinkle 1"]);
    expect(read("Blinken 2").names).toEqual(["Twinkle 2"]);
    expect(read("Twinkle 2 + Lauflicht").names).toEqual(["Twinkle 2", "Chasing 1"]);
  });

  it.each([
    ["Sunset", '"Sunset" is no effect of this light'],
    ["", '"" is no effect of this light'],
    ["Breathe+Twinkle", '"Atmen" cannot be mixed with other effects'],
    ["Twinkle+Twinkle+Twinkle+Twinkle+Twinkle", "a mix holds at most 4 effects"],
    ["Breathe:red", '"red" is no list of colours (#rrggbb,#rrggbb)'],
    ["Breathe::0", '"0" is no speed from 1 to 100'],
    ["Breathe:::#111111,#222222", '"#111111,#222222" is no colour (#rrggbb)'],
    ["Breathe::::x", '"Breathe::::x" has more than four parts (effect:colours:speed:background)'],
  ])("%s is refused whole", (line, reason) => {
    expect(() => read(line)).toThrow(reason);
  });

  it("a background belongs to the painted effects, not to the palette ones", () => {
    expect([hasBackground(named("H612F", "Breathe")), hasBackground(named("H612F", "Twinkle", 1))]).toEqual([
      true,
      false,
    ]);
  });
});

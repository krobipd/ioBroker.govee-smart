import { describe, expect, it } from "vitest";
import { buildMusicModePacket } from "./ble-frame";
import { localMusicEffect, localMusicName } from "./music-codes";

/** The 11 modes of a strip, in the order and spelling Govee's API gives an H61BE (its own `music_setting`). */
const STRIP = [
  "Energic",
  "Rhythm",
  "Spectrum",
  "Rolling",
  "Separation",
  "Hopping",
  "PianoKeys",
  "Fountain",
  "DayAndNight",
  "Sprouting",
  "Shiny",
];
/** H6072/H6076, from the API answer in a user's report. */
const FLOOR_LAMP = [
  "Energic",
  "Dynamic",
  "Calm",
  "Bounce",
  "Hopping",
  "Strike",
  "Vibrate",
  "Skittles",
  "Torch",
  "CandyCrush",
  "Fusion",
  "Luminous",
  "Separation",
];

const frame = (
  modes: string[],
  name: string,
  sensitivity: number,
  color?: { r: number; g: number; b: number },
): string => {
  const effect = localMusicEffect(modes, name);
  if (!effect) {
    throw new Error(`no local effect for ${name}`);
  }
  return Buffer.from(buildMusicModePacket(effect, sensitivity, color), "base64")
    .subarray(0, 19)
    .toString("hex");
};
const padded = (head: string): string => head.replace(/ /g, "").padEnd(38, "0");

describe("music effects over the LAN carry the effect's own code, never the API's list number", () => {
  // Measured on an H61BE 2026-12-23 11:30-11:31: `33 05 01 02` (the API number of Rhythm) made the light drop the chosen
  // effect (it reported `aa 05 01 00`); the two frames below came back as `aa 05 13 03 63` and `aa 05 13 32 32`.
  it("Rhythm at 99 and Separation at 50 are the frames the light took", () => {
    expect(frame(STRIP, "Rhythm", 99)).toBe(padded("33 05 13 03 63"));
    expect(frame(STRIP, "Separation", 50)).toBe(padded("33 05 13 32 32"));
  });

  it("Dream Color of an H70B1 is the mode its own push named (aa 05 13 66 63, issue 23)", () => {
    const modes = ["MeteorShower", "Crossing", "DreamColor", "FloatingMist", "Spectrum", "FallingSand"];
    expect(frame(modes, "DreamColor", 99)).toBe(padded("33 05 13 66 63"));
  });

  it("the same names in another order and spelling are the same strip (H6099, H618F)", () => {
    const reordered = [...STRIP.slice(1), "Energic"].map(n => (n === "DayAndNight" ? "Day and Night" : n));
    expect(localMusicEffect(reordered, "Energic")).toEqual(localMusicEffect(STRIP, "Energic"));
    expect(frame(reordered, "Day and Night", 10)).toBe(padded("33 05 13 37 0a"));
  });

  it("the same name has another code on another lamp", () => {
    expect(localMusicEffect(STRIP, "Hopping")).toMatchObject({ subMode: 0x13, code: 0x33 });
    expect(localMusicEffect(FLOOR_LAMP, "Hopping")).toMatchObject({ subMode: 0x0f, code: 0x02 });
  });

  it("the sensitivity stays inside the app's 0-99", () => {
    expect(frame(STRIP, "Shiny", 100)).toBe(padded("33 05 13 31 63"));
    expect(frame(STRIP, "Shiny", -5)).toBe(padded("33 05 13 31 00"));
  });

  it("a fixed colour follows the effect: strip `00 01 RGB`, floor lamp `01 RGB`", () => {
    const color = { r: 255, g: 128, b: 0 };
    expect(frame(STRIP, "Spectrum", 50, color)).toBe(padded("33 05 13 04 32 00 01 ff 80 00"));
    expect(frame(FLOOR_LAMP, "Strike", 50, color)).toBe(padded("33 05 0f 06 32 01 ff 80 00"));
  });

  it("only an effect whose frame has a colour field takes one", () => {
    expect(localMusicEffect(STRIP, "Rolling")?.colorLead).toEqual([0]);
    expect(localMusicEffect(STRIP, "Fountain")?.colorLead).toBeUndefined();
    // the app sends a strip's Energic without one, a floor lamp's with one
    expect(localMusicEffect(STRIP, "Energic")?.colorLead).toBeUndefined();
    expect(localMusicEffect(FLOOR_LAMP, "Energic")?.colorLead).toEqual([]);
  });
});

describe("localMusicName — from the code back to the mode", () => {
  it("every known effect of a lamp type is found again under its own name only", () => {
    for (const modes of [STRIP, FLOOR_LAMP]) {
      for (const name of modes) {
        const effect = localMusicEffect(modes, name);
        if (effect) {
          expect(localMusicName(modes, effect.subMode, effect.code)).toBe(name.toLowerCase());
        }
      }
    }
    expect(localMusicName(STRIP, 0x13, 0x66)).toBeNull();
    expect(localMusicName(STRIP, 0x0f, 0x32)).toBeNull();
    expect(localMusicName(["Rhythm"], 0x13, 0x03)).toBeNull();
  });
});

describe("what the names do not identify has no local code", () => {
  it("four names several lamp types share with different codes (H605C 05, H6022 39)", () => {
    const four = ["Energic", "Rhythm", "Spectrum", "Rolling"];
    expect(localMusicEffect(four, "Energic")).toBeNull();
  });

  it("an effect without a known code on a known lamp", () => {
    expect(localMusicEffect(FLOOR_LAMP, "Calm")).toBeNull();
  });

  it("a strip list with a name more or less", () => {
    expect(localMusicEffect([...STRIP, "Splash"], "Rhythm")).toBeNull();
    expect(localMusicEffect(STRIP.slice(1), "Rhythm")).toBeNull();
  });
});

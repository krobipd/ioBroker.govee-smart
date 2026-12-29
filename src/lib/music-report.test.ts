import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@iobroker/adapter-core", () => ({
  I18n: { getTranslatedObject: (key: string) => ({ en: key }), translate: (key: string) => key },
}));

import { createTestDevice } from "../../test/test-helpers";
import { buildMusicModePacket } from "./ble-frame";
import { localMusicEffect } from "./music-codes";
import { decodeMusicReport, musicReportValues, type MusicReport } from "./music-report";
import type { GoveeDevice } from "./types";

/** The modes and fields of an H61BE's `music_setting`, as Govee's API declares them. */
const STRIP = [
  "Energic",
  "Rhythm",
  "Spectrum",
  "Rolling",
  "Separation",
  "Hopping",
  "PianoKeys",
  "Fountain",
  "DayandNight",
  "Sprouting",
  "Shiny",
];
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

const light = (modes: string[], fields: string[] = ["sensitivity", "autoColor"]): GoveeDevice =>
  createTestDevice({
    capabilities: [
      {
        type: "devices.capabilities.music_setting",
        instance: "musicMode",
        parameters: {
          dataType: "STRUCT",
          fields: [
            { fieldName: "musicMode", options: modes.map((name, value) => ({ name, value })) },
            ...fields.map(fieldName =>
              fieldName === "sensitivity" ? { fieldName, range: { min: 0, max: 100, precision: 1 } } : { fieldName },
            ),
          ],
        },
      } as never,
    ],
  });

/**
 * A frame as the device sends it: 19 bytes and their XOR.
 *
 * @param hex The bytes, spaces allowed
 */
const frame = (hex: string): string => {
  const bytes = Buffer.alloc(20);
  Buffer.from(hex.replace(/ /g, ""), "hex").copy(bytes);
  bytes[19] = bytes.subarray(0, 19).reduce((x, b) => x ^ b, 0);
  return bytes.toString("base64");
};
const read = (device: GoveeDevice, ...command: unknown[]): MusicReport | null =>
  decodeMusicReport(device, command, true);

describe("decodeMusicReport — the light's own word on its music mode", () => {
  let strip: GoveeDevice;
  beforeEach(() => {
    strip = light(STRIP);
  });

  // H61BE, 2026-12-23 11:31: what the light answered after `33 05 13 03 63` and `33 05 13 32 32`.
  it("Rhythm at 99 with the light's own colours, Separation at 50 without a word on colours", () => {
    expect(read(strip, frame("aa 05 13 03 63 00 00 00 80 ff"))).toEqual({
      mode: "2",
      sensitivity: 99,
      autoColor: true,
      lit: true,
    });
    expect(read(strip, frame("aa 05 13 32 32 00 00 00 80 ff"))).toEqual({ mode: "5", sensitivity: 50, lit: true });
    // the packet carries other frames too, and 100 is the highest sensitivity
    expect(read(strip, frame("aa 04 64"), frame("aa 05 13 32 64"))).toEqual({ mode: "5", sensitivity: 100, lit: true });
  });

  // H6199, recorded by another project (`aa 05 13 06 63 00 01 a0 60 20`); byte 5 is the style, byte 6 the fixed colour.
  it("Rolling with a colour of its own", () => {
    expect(read(strip, frame("aa 05 13 06 63 00 01 a0 60 20"))).toEqual({
      mode: "4",
      sensitivity: 99,
      autoColor: false,
      lit: true,
    });
  });

  it("Dream Color of an H70B1, the packet of a user's report (issue 23)", () => {
    const curtain = light(["MeteorShower", "Crossing", "DreamColor", "FloatingMist", "Spectrum", "FallingSand"]);
    expect(read(curtain, "qgUTZmMAAP8AAAAAAAAAAAAAAEY=")).toEqual({ mode: "3", sensitivity: 99, lit: true });
  });

  it("every frame the adapter sends reads back as the mode, sensitivity and colour choice it was sent for", () => {
    for (const modes of [STRIP, FLOOR_LAMP]) {
      const device = light(modes);
      modes.forEach((name, index) => {
        const effect = localMusicEffect(modes, name);
        if (!effect) {
          return;
        }
        for (const color of [undefined, { r: 255, g: 128, b: 0 }]) {
          const sent = Buffer.from(buildMusicModePacket(effect, 40, color), "base64")
            .subarray(1, 19)
            .toString("hex");
          expect(read(device, frame(`aa${sent}`)), name).toEqual({
            mode: String(index + 1),
            sensitivity: 40,
            ...(effect.colorLead ? { autoColor: color === undefined } : {}),
            lit: true,
          });
        }
      });
    }
  });

  it("another mode, an unknown code, another lamp's list and a broken frame say nothing", () => {
    const rhythm = "aa 05 13 03 63";
    expect(read(strip, frame(rhythm)), "positive control").not.toBeNull();
    expect(read(strip, frame("aa 05 15 01")), "colour mode").toBeNull();
    expect(read(strip, frame("aa 05 04 21 00")), "scene mode").toBeNull();
    expect(read(strip, frame("aa 05 13 66 63")), "a code of another lamp").toBeNull();
    expect(read(strip, frame("aa 05 0f 03 63")), "another sub-mode").toBeNull();
    expect(read(light(["Energic", "Rhythm", "Spectrum", "Rolling"]), frame(rhythm)), "ambiguous list").toBeNull();
    expect(read(strip, frame("33 05 13 03 63")), "the echo of a command is no report").toBeNull();
    expect(read(strip, frame("aa 05 13 03 ff")), "sensitivity out of range").toBeNull();
    expect(read(createTestDevice({ capabilities: [] }), frame(rhythm)), "no music").toBeNull();
    const broken = Buffer.from(frame(rhythm), "base64");
    broken[19] ^= 1;
    expect(read(strip, broken.toString("base64"), 7, null)).toBeNull();
    expect(decodeMusicReport(strip, "qgUT", true)).toBeNull();
  });

  it("a colour byte that is neither 0 nor 1 leaves the choice open", () => {
    expect(read(strip, frame("aa 05 13 03 63 00 02"))).toEqual({ mode: "2", sensitivity: 99, lit: true });
  });

  it("only the datapoints the device declares get a value", () => {
    const report = read(light(STRIP, []), frame("aa 05 13 03 63 00 01"));
    expect(report && musicReportValues(report)).toEqual({ "music.music_mode": "2" });
    const full = read(strip, frame("aa 05 13 03 63 00 01"));
    expect(full && musicReportValues(full)).toEqual({
      "music.music_mode": "2",
      "music.music_sensitivity": 99,
      "music.music_auto_color": false,
    });
  });
});

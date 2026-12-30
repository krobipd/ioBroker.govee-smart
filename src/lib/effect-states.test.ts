import { describe, expect, it, vi } from "vitest";
import en from "../../admin/i18n/en.json";

vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: (en as Record<string, string>)[key] }),
    translate: (key: string) => (en as Record<string, string>)[key],
  },
}));

import devicesFile from "../../devices.json";
import type { DeviceQuirks } from "./device-catalog";
import { EFFECT_IDS } from "./effect-ids";
import { effectStateDefs } from "./effect-states";
import { effectsOf } from "./effects";

const catalog = devicesFile.devices as unknown as Record<string, { quirks?: DeviceQuirks }>;
const defsOf = (sku: string): ReturnType<typeof effectStateDefs> => effectStateDefs(effectsOf(catalog[sku].quirks));

describe("effectStateDefs — the datapoints of a light's own effects", () => {
  it("are five writable datapoints in one channel, each with its form, name and explanation", () => {
    const defs = defsOf("H612F");
    expect(
      Object.fromEntries(defs.map(d => [`${d.channel}.${d.id}`, [d.type, d.role, d.unit, d.min, d.max, d.def]])),
    ).toEqual({
      [EFFECT_IDS.effect]: ["string", "text", undefined, undefined, undefined, "0"],
      [EFFECT_IDS.colors]: ["string", "text", undefined, undefined, undefined, "#ff0000,#00ff00,#0000ff"],
      [EFFECT_IDS.background]: ["string", "level.color.rgb", undefined, undefined, undefined, "#000000"],
      [EFFECT_IDS.speed]: ["number", "level", undefined, 1, 100, 50],
      [EFFECT_IDS.command]: ["string", "text", undefined, undefined, undefined, ""],
    });
    for (const def of defs) {
      expect(def.write, def.id).toBe(true);
      expect((def.name as { en: string }).en, def.id).toMatch(/\S/);
      expect((def.desc as { en: string }).en, def.id).toMatch(/\S/);
    }
  });

  it("the choice starts with --- and lists every effect once, in the order of the numbers", () => {
    const states = defsOf("H612F").find(d => d.id === "effect")!.states as Record<string, string>;
    expect(states["0"]).toBe("---");
    expect(Object.keys(states)).toHaveLength(effectsOf(catalog.H612F.quirks).length + 1);
    expect(new Set(Object.values(states)).size).toBe(Object.keys(states).length);
    expect(states["6"]).toBe("Twinkle 1");
  });

  it("the background is there only where an effect shows one", () => {
    expect(defsOf("H60B2").some(d => d.id === "effect_background")).toBe(false);
  });
});

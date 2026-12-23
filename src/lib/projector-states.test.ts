import { describe, expect, it, vi } from "vitest";
import en from "../../admin/i18n/en.json";

vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: (en as Record<string, string>)[key] }),
    translate: (key: string) => (en as Record<string, string>)[key],
  },
}));

import { PROJECTOR_CHANNELS, PROJECTOR_IDS } from "./projector";
import { projectorStateDefs } from "./projector-states";

/** The form krobi accepted on 2026-12-23: type, role, unit, lowest, highest and start value. */
const ACCEPTED: Record<string, unknown[]> = {
  "laser.power": ["boolean", "switch", undefined, undefined, undefined, false],
  "laser.brightness": ["number", "level.dimmer", "%", 1, 100, 1],
  "laser.pattern_red": ["string", "text", undefined, undefined, undefined, "0"],
  "laser.pattern_green": ["string", "text", undefined, undefined, undefined, "0"],
  "laser.pattern_blue": ["string", "text", undefined, undefined, undefined, "0"],
  "laser.breathing": ["boolean", "switch", undefined, undefined, undefined, false],
  "laser.breathing_speed": ["number", "level.speed", undefined, 1, 100, 1],
  "laser.orbit": ["boolean", "switch", undefined, undefined, undefined, false],
  "laser.orbit_speed": ["number", "level.speed", undefined, 1, 100, 1],
  "aurora.power": ["boolean", "switch", undefined, undefined, undefined, false],
  "aurora.brightness": ["number", "level.dimmer", "%", 1, 100, 1],
  "aurora.colors": ["string", "text", undefined, undefined, undefined, ""],
  "aurora.color_change": ["string", "text", undefined, undefined, undefined, "1"],
  "aurora.color_change_speed": ["number", "level.speed", undefined, 1, 100, 1],
  "aurora.flow_speed": ["number", "level.speed", undefined, 0, 100, 0],
};

const defs = projectorStateDefs();
const byId = new Map(defs.map(def => [`${def.channel}.${def.id}`, def]));

describe("projectorStateDefs — the datapoints of the laser and aurora projector (issue #91)", () => {
  it("has exactly the accepted datapoints in the accepted form, all writable", () => {
    const built = Object.fromEntries(
      [...byId].map(([id, d]) => [id, [d.type, d.role, d.unit, d.min, d.max, d.def]] as const),
    );
    expect(built).toEqual(ACCEPTED);
    expect(defs.every(d => d.write)).toBe(true);
  });

  it("is the list the status report fills, in its two channels", () => {
    expect([...byId.keys()].sort()).toEqual([...PROJECTOR_IDS].sort());
    expect([...new Set(defs.map(d => d.channel))].sort()).toEqual([...PROJECTOR_CHANNELS].sort());
  });

  it("labels every number of a choice with the picture the Govee app shows for it", () => {
    const shared = ["None", "Starry Sky", "Cross Star", "Star Ring", "Maple Leaf", "Cake"];
    const labels = (id: string): string[] => Object.values(byId.get(id)!.states!);
    expect(Object.keys(byId.get("laser.pattern_red")!.states!)).toEqual([...Array(17).keys()].map(String));
    expect(labels("laser.pattern_red")).toEqual([
      ...shared,
      ...["Stars", "Snowflake", "Bell", "Trick or Treat", "Christmas Sock", "Ghost"],
      ...["Spider Web", "Skull", "Pumpkin", "Bat", "Spiral"],
    ]);
    expect(labels("laser.pattern_green")).toEqual([
      ...shared,
      ...["Stars", "Snowflake", "Bell", "Gift", "Christmas Sock", "Reindeer"],
      ...["Christmas Tree", "Candy Cane", "Pumpkin", "Spider", "Spiral"],
    ]);
    expect(labels("laser.pattern_blue")).toEqual([
      ...shared,
      ...["Heart", "Snowflake", "Stars", "Gift", "Reindeer", "Christmas Tree"],
      ...["Candy Cane", "Spider Web", "Ghost", "Bat", "Spiral"],
    ]);
    expect(byId.get("aurora.color_change")!.states).toEqual({ 1: "Fade", 2: "Breathe", 3: "Blink", 4: "Stream" });
  });

  it("gives no two datapoints the same name", () => {
    const names = defs.map(d => (d.name as Record<string, string>).en);
    expect(names.every(Boolean)).toBe(true);
    expect(new Set(names).size).toBe(names.length);
  });
});

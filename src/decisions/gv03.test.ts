// GV-03 — An empty scene list shows "---". That is on purpose: a light may have no scenes right now and get some later.
// krobi 2026-09-10 19:20: "logical, because a light may currently have NO scenes, but later you store some, and --- is on purpose"
import { describe, expect, it, vi } from "vitest";

// capability-mapper pulls i18n → @iobroker/adapter-core, whose import-time controller lookup exits outside a js-controller.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: key }),
    translate: (key: string) => key,
  },
}));

import { buildCloudStateDefs } from "../lib/capability-mapper";
import { DeviceRegistry } from "../lib/device-registry";
import type { GoveeDevice } from "../lib/types";

const log: ioBroker.Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  silly: () => {},
  level: "info",
};

/** The two scene lists of a light: Govee's scenes and the user's DIY scenes. */
const LISTS = {
  light_scene: { instance: "lightScene", field: "scenes" },
  diy_scene: { instance: "diyScene", field: "diyScenes" },
} as const;

/**
 * What the scene datapoint of a light offers and what it shows before anything is chosen.
 *
 * @param id the scene datapoint
 * @param names the scenes the light has
 */
function sceneList(id: keyof typeof LISTS, names: string[]): { offered: string[]; shown: string | undefined } {
  const device: GoveeDevice = {
    sku: "H6199",
    deviceId: "AA:BB:CC:DD:EE:FF:00:03",
    name: "Strip",
    type: "devices.types.light",
    capabilities: [{ type: "devices.capabilities.dynamic_scene", instance: LISTS[id].instance }],
    scenes: [],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    state: { online: true },
    channels: { lan: false, mqtt: false, cloud: true },
    [LISTS[id].field]: names.map((name, i) => ({ name, value: { id: i + 1, paramId: i + 1 } })),
  };
  const registry = new DeviceRegistry({ data: { devices: {} } });
  const def = buildCloudStateDefs(device, log, registry).find(d => d.id === id);
  const states: Record<string, string> = def?.states ?? {};
  return { offered: Object.values(states), shown: states[String(def?.def)] };
}

describe("GV-03 empty scene list", () => {
  for (const id of Object.keys(LISTS) as Array<keyof typeof LISTS>) {
    it(`${id} is there for a light without scenes and shows '---'`, () => {
      expect(sceneList(id, [])).toEqual({ offered: ["---"], shown: "---" });
    });

    it(`${id} offers the scenes the light gets later`, () => {
      expect(sceneList(id, ["Aurora"]).offered).toContain("Aurora");
    });
  }
});

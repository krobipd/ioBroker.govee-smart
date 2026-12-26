// K17 — A mode change sets the other mode selections to "---" (pick a scene and, for example, the music mode jumps to "---").
// krobi 2026-10-08 09:53: "k17 yes"
import { describe, expect, it, vi } from "vitest";

// the router pulls capability-mapper → i18n → @iobroker/adapter-core, whose import-time controller lookup exits outside a
// js-controller.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: key }),
    translate: (key: string) => key,
  },
}));

import { onMusicReport } from "../lib/handlers/device-events";
import { onStateChange } from "../lib/handlers/state-change-router";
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

const PREFIX = "devices.h6199-0017";
const MODES = [
  "scenes.light_scene",
  "scenes.diy_scene",
  "snapshots.snapshot_cloud",
  "snapshots.snapshot_local",
  "music.music_mode",
];

/** A LAN light with music — every mode it offers goes out over LAN. */
function light(): GoveeDevice {
  return {
    sku: "H6199",
    deviceId: "AA:BB:CC:DD:EE:FF:00:17",
    name: "Strip",
    type: "devices.types.light",
    lanIp: "192.168.1.17",
    lastLanReplyAt: Date.now(),
    capabilities: [
      {
        type: "devices.capabilities.music_setting",
        instance: "musicMode",
        parameters: {
          dataType: "STRUCT",
          fields: [
            {
              fieldName: "musicMode",
              dataType: "ENUM",
              options: [
                { name: "Energic", value: 5 },
                { name: "Rhythm", value: 3 },
                { name: "Spectrum", value: 4 },
              ],
            },
          ],
        },
      },
    ],
    scenes: [],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    state: { online: true },
    channels: { lan: true, mqtt: false, cloud: true },
  };
}

const at = (m: string): string => `govee-smart.0.${PREFIX}.${m}`;

/** What every mode selection offers; key by key as the adapter writes it. */
const OFFERED: Record<string, string> = { 0: "---", 1: "One", 2: "Two", 3: "Three" };

interface Rig {
  /** The user chooses an entry the way the admin writes it. */
  choose: (suffix: string) => Promise<void>;
  /** The light reports a music mode that was started elsewhere, in the Govee app. */
  reportMusic: () => Promise<void>;
  /** What a mode selection shows. */
  shown: (suffix: string) => string | undefined;
}

/**
 * A light or an app group on which every mode selection shows an entry.
 *
 * @param dev the light or group
 */
function rig(dev: GoveeDevice): Rig {
  const values = new Map<string, unknown>(MODES.map(m => [at(m), "3"]));
  const write = (id: string, state: { val: unknown }): Promise<void> => {
    values.set(id.startsWith("govee-smart.0.") ? id : `govee-smart.0.${id}`, state.val);
    return Promise.resolve();
  };
  let built: Promise<void> = Promise.resolve();
  const adapter = {
    log,
    namespace: "govee-smart.0",
    unloading: false,
    deviceRegistry: new DeviceRegistry({ data: { devices: {} } }),
    deviceManager: {
      getDevices: () => [dev],
      getDiagnostics: () => ({ addLog: () => {} }),
      sendCommand: () => Promise.resolve(),
      sendCapabilityCommand: () => Promise.resolve(),
      transportUsed: () => undefined,
    },
    stateManager: {
      devicePrefix: () => PREFIX,
      runDeviceBuild: (_dev: GoveeDevice, build: () => Promise<void>) => (built = build()),
    },
    groupFanout: { fanOut: () => Promise.resolve(true) },
    snapshotHandler: { restore: () => Promise.resolve() },
    lanClient: { isListening: () => true, setMusicMode: () => {} },
    mqttClient: null,
    getStateAsync: (id: string) =>
      Promise.resolve(values.has(id) ? ({ val: values.get(id), ack: true } as ioBroker.State) : null),
    getObjectAsync: () => Promise.resolve({ common: { type: "mixed", states: structuredClone(OFFERED) }, native: {} }),
    setState: write,
    setStateChanged: write,
  };
  return {
    choose: suffix => onStateChange(adapter as never, at(suffix), { val: "1", ack: false } as ioBroker.State),
    reportMusic: async () => {
      onMusicReport(adapter as never, dev, { mode: "1", lit: true });
      await built;
    },
    shown: suffix => OFFERED[String(values.get(at(suffix)))],
  };
}

/**
 * What the other mode selections show.
 *
 * @param r the light or group
 * @param mode the mode that was chosen
 * @param offered the mode selections it has
 */
function others(r: Rig, mode: string, offered: readonly string[] = MODES): Record<string, string | undefined> {
  return Object.fromEntries(offered.filter(m => m !== mode).map(m => [m, r.shown(m)]));
}

/**
 * The same selections, each showing "---".
 *
 * @param mode the mode that was chosen
 * @param offered the mode selections there are
 */
function none(mode: string, offered: readonly string[] = MODES): Record<string, string> {
  return Object.fromEntries(offered.filter(m => m !== mode).map(m => [m, "---"]));
}

describe("K17 a mode change sets the other mode selections to '---'", () => {
  for (const mode of MODES) {
    it(`choosing ${mode} sets every other mode selection to '---'`, async () => {
      const r = rig(light());
      await r.choose(mode);
      expect(others(r, mode)).toEqual(none(mode));
    });
  }

  it("a music mode the light reports, started in the Govee app, sets every other mode selection to '---'", async () => {
    const r = rig(light());
    await r.reportMusic();
    expect(others(r, "music.music_mode")).toEqual(none("music.music_mode"));
  });

  it("choosing a scene of an app group sets the group's music mode to '---'", async () => {
    const offered = ["scenes.light_scene", "music.music_mode"];
    const r = rig({
      ...light(),
      sku: "BaseGroup",
      deviceId: "1317",
      type: "BaseGroup",
      lanIp: undefined,
      capabilities: [],
      groupMembers: [{ sku: "H6199", deviceId: "AA:BB:CC:DD:EE:FF:00:17" }],
    });
    await r.choose("scenes.light_scene");
    expect(others(r, "scenes.light_scene", offered)).toEqual(none("scenes.light_scene", offered));
  });
});

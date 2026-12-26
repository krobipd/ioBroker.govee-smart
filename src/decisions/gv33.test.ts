// GV-33 — A device's trust tier stands as `info.tier` in the device's info channel; there is no separate `diag` channel.
// krobi 2026-10-27 14:46, answering the manual test of the 3.3.0 build: "looks good, but what we still change is that the
// tier information goes from diag into info — we really don't need an extra folder just for diag"; 14:52: "pass the
// decision on to the Werkbank so we can enter it"
import { describe, expect, it, vi } from "vitest";

// capability-mapper and state-manager pull i18n → @iobroker/adapter-core, whose import-time controller lookup exits
// outside a js-controller.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: key }),
    translate: (key: string) => key,
  },
}));

import { FakeAdapter } from "../lib/adapter-fake";
import { buildCloudStateDefs } from "../lib/capability-mapper";
import { DeviceRegistry } from "../lib/device-registry";
import { StateManager } from "../lib/state-manager";
import type { GoveeDevice } from "../lib/types";

const log: ioBroker.Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  silly: () => {},
  level: "info",
};

/** A light as the cloud lists it. */
function light(): GoveeDevice {
  return {
    sku: "H6172",
    deviceId: "AA:BB:CC:DD:EE:FF:00:11",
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
    channels: { lan: false, mqtt: false, cloud: true },
  };
}

/** The channel an earlier version kept for the tier alone, and everything below it. */
const DIAG = /\.diag(?:\.|$)/;

describe("GV-33 the trust tier stands in the info channel, there is no diag channel", () => {
  it("the device's tier is built as info.tier", () => {
    const defs = buildCloudStateDefs(light(), log, new DeviceRegistry({ data: { devices: {} } }));
    expect(defs.filter(d => d.id === "tier").map(d => `${d.channel}.${d.id}`)).toEqual(["info.tier"]);
  });

  it("nothing is built in a channel diag", () => {
    const defs = buildCloudStateDefs(light(), log, new DeviceRegistry({ data: { devices: {} } }));
    if (defs.length === 0) {
      throw new Error("precondition: the device gets datapoints");
    }
    expect(defs.filter(d => d.channel === "diag" || d.id === "diag").map(d => `${d.channel}.${d.id}`)).toEqual([]);
  });

  /** An installation of an earlier version after the build that moves it: the tier stood in `diag.tier`. */
  async function moved(): Promise<{ adapter: FakeAdapter; info: string }> {
    const adapter = new FakeAdapter({
      namespace: "govee-smart.0",
      config: { deleteRecordedStates: true, deleteRecordedHistory: false },
    });
    const sm = new StateManager(adapter as never, new DeviceRegistry({ data: { devices: {} } }));
    const device = light();
    const prefix = `govee-smart.0.${sm.devicePrefix(device)}`;
    adapter.objects.set(`${prefix}.diag`, { type: "channel", common: { name: "Diagnostics" } });
    adapter.objects.set(`${prefix}.diag.tier`, { type: "state", common: { name: "Tier", type: "string" } });
    adapter.states.set(`${prefix}.diag.tier`, { val: "seed", ack: true });
    await sm.migrateLegacyDiagnostics(device);
    return { adapter, info: `${prefix}.info.tier` };
  }

  it("on an existing installation the tier stands in info.tier afterwards", async () => {
    const { adapter, info } = await moved();
    expect(adapter.states.get(info)?.val).toBe("seed");
  });

  it("on an existing installation the channel diag is gone afterwards", async () => {
    const { adapter } = await moved();
    expect([...adapter.objects.keys()].filter(id => DIAG.test(id))).toEqual([]);
  });
});

// GV-06 — Local snapshots are a device's saved settings, shortcuts so to speak. They live in the device itself: no folder
// "snapshots" below the instance root, no datapoint "snapshots.store". They have nothing to do with the diagnostics report.
// krobi 2026-09-14 23:11: "both have their home in the device. so why do they exist at the root"; 23:19: "nobody needs
// snapshots.store"; 2026-10-07 10:09: "local snapshots are something else … saved settings/shortcuts"
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { FakeAdapter } from "../lib/adapter-fake";
import { LocalSnapshotStore, type LocalSnapshot, type LocalSnapshotStoreAdapter } from "../lib/local-snapshots";

const log: ioBroker.Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  silly: () => {},
  level: "info",
};

const NAMESPACE = "govee-smart.0";
const DEVICE = `${NAMESPACE}.devices.h6172-0006`;
const SKU = "H6172";
const DEVICE_ID = "AA:BB:CC:DD:EE:FF:00:06";

/**
 * An instance with one device, over the fleet's stand-in.
 *
 * @param more further objects it starts with, by full id
 */
function instance(more: Record<string, unknown> = {}): FakeAdapter {
  return new FakeAdapter({
    namespace: NAMESPACE,
    objects: { [DEVICE]: { type: "device", common: { name: "Strip" }, native: {} }, ...more },
  });
}

/**
 * One start of the snapshot store over the instance's objects.
 *
 * @param adapter the instance
 */
async function started(adapter: FakeAdapter): Promise<LocalSnapshotStore> {
  const store = new LocalSnapshotStore(adapter as unknown as LocalSnapshotStoreAdapter, log, {
    idFor: () => "h6172-0006",
  });
  await store.init();
  return store;
}

/**
 * The instance's objects as text, by full id.
 *
 * @param adapter the instance
 */
function objectsOf(adapter: FakeAdapter): Map<string, string> {
  return new Map([...adapter.objects].map(([id, obj]) => [id, JSON.stringify(obj)]));
}

/** A folder or datapoint of snapshots below the instance root. */
const AT_ROOT = /^(?:govee-smart\.0\.)?snapshots(?:\.|$)/;

const snapshot: LocalSnapshot = {
  name: "Evening",
  power: true,
  brightness: 40,
  colorRgb: "#ff8800",
  colorTemperature: 0,
  savedAt: 1,
};

describe("GV-06 local snapshots live in the device", () => {
  it("a snapshot keeps the settings of its device — the next start reads them back from there", async () => {
    const adapter = instance();
    await (await started(adapter)).saveSnapshot(SKU, DEVICE_ID, snapshot);
    expect((await started(adapter)).getSnapshots(SKU, DEVICE_ID)).toEqual([snapshot]);
  });

  it("saving one changes the device alone, no other object and no file", async () => {
    const adapter = instance({
      [`${NAMESPACE}.devices.h6199-0099`]: { type: "device", common: { name: "Other" }, native: {} },
    });
    const store = await started(adapter);
    const before = objectsOf(adapter);
    await store.saveSnapshot(SKU, DEVICE_ID, snapshot);
    const changed = [...objectsOf(adapter)].filter(([id, text]) => before.get(id) !== text).map(([id]) => id);
    expect(changed.filter(id => id !== DEVICE && !id.startsWith(`${DEVICE}.`))).toEqual([]);
    expect([...adapter.files.keys()]).toEqual([]);
  });

  it("after a start nothing named 'snapshots' stands below the root — a folder left there included", async () => {
    const adapter = instance({
      [`${NAMESPACE}.snapshots`]: { type: "meta", common: { name: "Snapshots", type: "meta.user" }, native: {} },
    });
    await started(adapter);
    expect([...adapter.objects.keys()].filter(id => AT_ROOT.test(id))).toEqual([]);
  });

  it("the instance objects declare neither", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), "io-package.json"), "utf-8")) as {
      instanceObjects?: Array<{ _id: string }>;
    };
    const ids = (manifest.instanceObjects ?? []).map(o => o._id);
    if (ids.length === 0) {
      throw new Error("precondition: the manifest declares instance objects");
    }
    expect(ids.filter(id => AT_ROOT.test(id))).toEqual([]);
  });
});

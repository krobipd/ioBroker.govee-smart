// GV-06 — Local snapshots are a device's saved settings, shortcuts so to speak. They live in the device itself: no folder
// "snapshots" below the instance root, no datapoint "snapshots.store". They have nothing to do with the diagnostics report.
// krobi 2026-09-14 23:11: "both have their home in the device. so why do they exist at the root"; 23:19: "nobody needs
// snapshots.store"; 2026-10-07 10:09: "local snapshots are something else … saved settings/shortcuts"
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FakeAdapter } from "../lib/adapter-fake";
import type { LocalSnapshot, LocalSnapshotStore, LocalSnapshotStoreAdapter } from "../lib/local-snapshots";

/** What was written to a file on the disk, with its path. */
const disk = vi.hoisted((): { written: string[] } => ({ written: [] }));
vi.mock("node:fs", async importOriginal => {
  const real = await importOriginal<typeof fs>();
  const writeFileSync: typeof fs.writeFileSync = (file, data, options) => {
    const text =
      typeof data === "string" ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString();
    disk.written.push(`${String(file)} ${text}`);
    real.writeFileSync(file, data, options);
  };
  return { ...real, writeFileSync, default: { ...real, writeFileSync } };
});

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
 * One start of the snapshot store over the instance's objects, in a process of its own: nothing an earlier start kept
 * in memory is there.
 *
 * @param adapter the instance
 */
async function started(adapter: FakeAdapter): Promise<LocalSnapshotStore> {
  vi.resetModules();
  const { LocalSnapshotStore } = await import("../lib/local-snapshots.js");
  const store = new LocalSnapshotStore(adapter as unknown as LocalSnapshotStoreAdapter, log, {
    idFor: () => "h6172-0006",
  });
  await store.init();
  return store;
}

/**
 * The instance's objects and values as text, by full id.
 *
 * @param adapter the instance
 */
function contentOf(adapter: FakeAdapter): Map<string, string> {
  const ids = new Set([...adapter.objects.keys(), ...adapter.states.keys()]);
  return new Map([...ids].map(id => [id, JSON.stringify([adapter.objects.get(id), adapter.states.get(id)])]));
}

/**
 * Whether an object or value stands in the device: at the device itself or below it.
 *
 * @param id its full id
 */
function inDevice(id: string): boolean {
  return id === DEVICE || id.startsWith(`${DEVICE}.`);
}

/** A folder or datapoint of snapshots below the instance root. */
const AT_ROOT = /^(?:govee-smart\.0\.)?snapshots(?:\.|$)/;

/** Its name and its settings occur nowhere else in this file's instances. */
const snapshot: LocalSnapshot = {
  name: "Zebrafinch",
  power: true,
  brightness: 73,
  colorRgb: "#1b9e77",
  colorTemperature: 4321,
  savedAt: 1,
};

/** The snapshot's name or one of its settings, as a word of its own: a time stamp that contains the digits is none. */
const OF_SNAPSHOT = /zebrafinch|1b9e77|(?<![\w.])(?:73|4321)(?![\w.])/i;

describe("GV-06 local snapshots live in the device", () => {
  it("a snapshot stands in its device — a start that is given nothing but the device reads it back", async () => {
    const adapter = instance();
    const store = await started(adapter);
    const before = contentOf(adapter);
    await store.saveSnapshot(SKU, DEVICE_ID, snapshot);
    const changed = [...contentOf(adapter)].filter(([id, text]) => before.get(id) !== text).map(([id]) => id);
    expect(changed.filter(inDevice)).not.toEqual([]);

    const next = instance();
    for (const [id, obj] of adapter.objects) {
      if (inDevice(id)) {
        next.objects.set(id, structuredClone(obj));
      }
    }
    for (const [id, state] of adapter.states) {
      if (inDevice(id)) {
        next.states.set(id, structuredClone(state));
      }
    }
    expect((await started(next)).getSnapshots(SKU, DEVICE_ID)).toEqual([snapshot]);
  });

  it("a saved snapshot stands nowhere else: neither its name nor its settings in another object or value, nor in a file", async () => {
    const adapter = instance({
      [`${NAMESPACE}.devices.h6199-0099`]: { type: "device", common: { name: "Other" }, native: {} },
    });
    const store = await started(adapter);
    const before = contentOf(adapter);
    disk.written.length = 0;
    await store.saveSnapshot(SKU, DEVICE_ID, snapshot);
    const changed = [...contentOf(adapter)].filter(([id, text]) => before.get(id) !== text && !inDevice(id));
    expect(changed.filter(([id, text]) => OF_SNAPSHOT.test(`${id} ${text}`))).toEqual([]);
    const files = [...adapter.files].map(([name, { file }]) => `${name} ${file.toString()}`);
    expect([...files, ...disk.written].filter(text => OF_SNAPSHOT.test(text))).toEqual([]);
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
    expect(ids.filter(id => AT_ROOT.test(id))).toEqual([]);
  });
});

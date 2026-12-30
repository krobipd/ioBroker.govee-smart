import { vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { I18n } from "@iobroker/adapter-core";

vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: vi.fn((key: string) => ({ en: key, de: `${key}_de` })),
    translate: vi.fn((key: string) => key),
  },
}));

import { FakeAdapter } from "./adapter-fake";
import { enteredAddressesIn, StateManager } from "./state-manager";
import { DeviceRegistry } from "./device-registry";
import { effectiveSegmentCount } from "./device-manager/lookups";
import { CLOUD_ONLINE_EVIDENCE_TTL_MS } from "./timing-constants";

/** Catalog without entries — the state-manager tests do not exercise quirks. */
const registry = new DeviceRegistry({ data: { devices: {} } });
import type { GoveeDevice } from "./types";
import { LAN_STATE_IDS, mapCapabilities, type StateDefinition } from "./capability-mapper";

/**
 * Test helper — runs the full state-creation sequence (info + LAN + Cloud)
 * for a device with pre-built stateDefs. Mirrors what the old
 * createDeviceStates used to do internally; kept as a test helper so the
 * production module stays free of legacy wrappers.
 *
 * @param sm State manager under test
 * @param device Device the states belong to
 * @param stateDefs Definitions to create below the device
 */
async function createAllStatesForTest(
  sm: StateManager,
  device: GoveeDevice,
  stateDefs: StateDefinition[],
): Promise<void> {
  await sm.createInfoStates(device);
  await sm.createLanStates(device);
  const cloudDefs = stateDefs.filter(d => !LAN_STATE_IDS.has(d.id));
  // Production settles the count in DeviceManager.syncSegmentCount and stores
  // it on the device before the tree is built — mirror that here.
  const segmentCount = effectiveSegmentCount(device, registry);
  device.segmentCount = segmentCount;
  await sm.createCloudStates(device, cloudDefs, segmentCount);
}

/** Track adapter method calls */
interface CallRecord {
  method: string;
  args: unknown[];
}

/** Create a mock adapter with call tracking */
function createMockAdapter(): {
  adapter: Record<string, unknown>;
  calls: CallRecord[];
  objects: Map<string, Record<string, unknown>>;
  states: Map<string, ioBroker.State>;
} {
  const calls: CallRecord[] = [];
  const objects = new Map<string, Record<string, unknown>>();
  const states = new Map<string, ioBroker.State>();

  const adapter = {
    namespace: "govee-smart.0",
    log: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      silly: () => {},
      level: "debug",
    },
    extendObject: (id: string, obj: Record<string, unknown>, opts?: Record<string, unknown>) => {
      calls.push({ method: "extendObject", args: [id, obj, opts] });
      // Merge-faithful mock: js-controller extendObject deep-merges via
      // node.extend (verified against js-controller 7.2.2) — same-key values
      // are replaced (even object → string), but keys absent from the patch
      // SURVIVE. A plain objects.set() here would hide exactly the class of
      // bug repairCommonStatesIfBuggy exists for.
      const deepExtend = (
        target: Record<string, unknown>,
        source: Record<string, unknown>,
      ): Record<string, unknown> => {
        for (const [k, v] of Object.entries(source)) {
          if (v === undefined) {
            continue;
          }
          const cur = target[k];
          if (v !== null && typeof v === "object" && !Array.isArray(v)) {
            target[k] = deepExtend(
              cur !== null && typeof cur === "object" && !Array.isArray(cur)
                ? { ...(cur as Record<string, unknown>) }
                : {},
              v as Record<string, unknown>,
            );
          } else {
            target[k] = v;
          }
        }
        return target;
      };
      const existing = objects.get(id);
      objects.set(id, existing ? deepExtend({ ...existing }, obj) : obj);
      return Promise.resolve();
    },
    setObject: (id: string, obj: Record<string, unknown>) => {
      calls.push({ method: "setObject", args: [id, obj] });
      objects.set(id, obj);
      return Promise.resolve();
    },
    setObjectNotExistsAsync: (id: string, obj: Record<string, unknown>) => {
      calls.push({ method: "setObjectNotExistsAsync", args: [id, obj] });
      // js-controller no-ops if the object already exists.
      if (!objects.has(id)) {
        objects.set(id, obj);
      }
      return Promise.resolve();
    },
    setForeignObject: (id: string, obj: Record<string, unknown>) => {
      calls.push({ method: "setForeignObject", args: [id, obj] });
      // Writes the object whole — and takes the FULL id, so the mock store
      // (which is keyed without the namespace) has to strip it again.
      objects.set(id.replace("govee-smart.0.", ""), obj);
      return Promise.resolve();
    },
    setState: (id: string, val: Record<string, unknown>) => {
      calls.push({ method: "setState", args: [id, val] });
      states.set(id.replace("govee-smart.0.", ""), val as unknown as ioBroker.State);
      return Promise.resolve();
    },
    setStateChangedAsync: (id: string, val: Record<string, unknown>) => {
      const prev = states.get(id) as { val?: unknown } | undefined;
      const changed = !prev || prev.val !== (val as { val?: unknown }).val;
      calls.push({ method: "setStateChangedAsync", args: [id, val, { changed }] });
      if (changed) {
        states.set(id, val as unknown as ioBroker.State);
      }
      return Promise.resolve({ id } as never);
    },
    getStateAsync: (id: string) => {
      calls.push({ method: "getStateAsync", args: [id] });
      return Promise.resolve(structuredClone(states.get(id.replace("govee-smart.0.", "")) ?? null));
    },
    getForeignStatesAsync: (ids: string[]) => {
      calls.push({ method: "getForeignStatesAsync", args: [ids] });
      return Promise.resolve(
        Object.fromEntries(ids.map(id => [id, structuredClone(states.get(id.replace("govee-smart.0.", "")) ?? null)])),
      );
    },
    getObjectAsync: (id: string) => {
      calls.push({ method: "getObjectAsync", args: [id] });
      return Promise.resolve(structuredClone(objects.get(id) ?? null));
    },
    delObjectAsync: (id: string, opts?: Record<string, unknown>) => {
      calls.push({ method: "delObjectAsync", args: opts === undefined ? [id] : [id, opts] });
      // Remove all matching keys — and, like js-controller 7.2.2
      // (`_delForeignObject` / `_deleteObjects`), the value of every state
      // object that goes with them. A full own id is the same object (`fixId`).
      const own = id.replace("govee-smart.0.", "");
      for (const key of objects.keys()) {
        if (key === own || key.startsWith(`${own}.`)) {
          objects.delete(key);
          states.delete(key);
        }
      }
      return Promise.resolve();
    },
    // what the fleet's move (datapoint-move.ts) writes besides: the journal on the old root, the delete of each old id
    extendForeignObjectAsync: (id: string, obj: Record<string, unknown>): Promise<void> => {
      calls.push({ method: "extendForeignObjectAsync", args: [id, obj] });
      return adapter.extendObject(id.replace("govee-smart.0.", ""), obj);
    },
    delForeignObjectAsync: (id: string) => {
      calls.push({ method: "delForeignObjectAsync", args: [id] });
      const own = id.replace("govee-smart.0.", "");
      objects.delete(own);
      states.delete(own);
      return Promise.resolve();
    },
    // what the fleet's removal (object-removal.ts) reads besides: the settings with the two deletion options, the
    // objects below an id (js-controller's object list: both keys included, sorted), the recording instances
    config: {} as Record<string, unknown>,
    getObjectListAsync: (params: { startkey: string; endkey: string }) => {
      calls.push({ method: "getObjectListAsync", args: [params] });
      const rows = [...objects.entries()]
        .map(([key, obj]) => ({ id: `govee-smart.0.${key}`, value: structuredClone(obj) }))
        .filter(row => row.id >= params.startkey && row.id <= params.endkey)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return Promise.resolve({ rows });
    },
    sendToAsync: (instance: string, command: string, message: unknown) => {
      calls.push({ method: "sendToAsync", args: [instance, command, message] });
      return Promise.resolve({ success: true });
    },
    setTimeout: () => undefined,
    clearTimeout: () => undefined,
    delStateAsync: (id: string) => {
      calls.push({ method: "delStateAsync", args: [id] });
      states.delete(id);
      return Promise.resolve();
    },
    getForeignObjectsAsync: (pattern: string) => {
      calls.push({ method: "getForeignObjectsAsync", args: [pattern] });
      const head = pattern.replace(/\*$/, "");
      const found: Record<string, unknown> = {};
      for (const [key, obj] of objects.entries()) {
        if (key.startsWith(head)) {
          found[key] = structuredClone(obj);
        }
      }
      return Promise.resolve(found);
    },
    getForeignObjectAsync: (id: string) => {
      calls.push({ method: "getForeignObjectAsync", args: [id] });
      return Promise.resolve(structuredClone(objects.get(id.replace("govee-smart.0.", "")) ?? null));
    },
    getObjectViewAsync: (_type: string, viewType: string, opts: { startkey: string; endkey: string }) => {
      calls.push({ method: "getObjectViewAsync", args: [_type, viewType, opts] });
      const rows: Array<{ id: string; value: unknown }> = [];
      const prefix = opts.startkey.replace("govee-smart.0.", "");
      for (const [key, obj] of objects.entries()) {
        if (key.startsWith(prefix)) {
          // Filter by object type if viewType is specified (device, state, channel)
          const objType = obj?.type as string;
          if (objType && objType !== viewType) {
            continue;
          }
          rows.push({ id: `govee-smart.0.${key}`, value: structuredClone(obj) });
        }
      }
      return Promise.resolve({ rows });
    },
  };
  return { adapter, calls, objects, states };
}

/**
 * How often the fleet's removal listed one own id — its existence check before a delete.
 *
 * @param calls The recorded calls of the mock adapter
 * @param id The own id
 */
function listReads(calls: CallRecord[], id: string): number {
  return calls.filter(
    c => c.method === "getObjectListAsync" && (c.args[0] as { startkey: string }).startkey === `govee-smart.0.${id}`,
  ).length;
}

/**
 * Create a test device
 *
 * @param overrides Fields that replace the defaults of the fixture device
 */
function createTestDevice(overrides: Partial<GoveeDevice> = {}): GoveeDevice {
  return {
    sku: "H6160",
    deviceId: "AABBCCDDEEFF0011",
    name: "Test Light",
    type: "devices.types.light",
    lanIp: "192.168.1.100",
    capabilities: [],
    scenes: [],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    state: { online: true },
    // Fresh LAN-reply timestamp so StateManager.syncInfoOnline resolves
    // info.online to true for Light test devices (matches the
    // pre-fix default which had a direct setState write).
    lastLanReplyAt: Date.now(),
    channels: { lan: true, mqtt: false, cloud: false },
    ...overrides,
  };
}

/** Basic control state definitions */
function basicControlDefs(): StateDefinition[] {
  return [
    {
      id: "power",
      name: "Power",
      type: "boolean",
      role: "switch",
      write: true,
      def: false,
      capabilityType: "on_off",
      capabilityInstance: "powerSwitch",
    },
    {
      id: "brightness",
      name: "Brightness",
      type: "number",
      role: "level.dimmer",
      write: true,
      min: 0,
      max: 100,
      unit: "%",
      def: 0,
      capabilityType: "range",
      capabilityInstance: "brightness",
    },
  ];
}

describe("StateManager", () => {
  describe("forgetPrefix", () => {
    it("clears the namespace-less ensureState cache so a re-pair recreates info states (M4)", () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      (sm as any).ensuredStates.add("devices.h6160-0011.info.name");
      (sm as any).ensuredStates.add("devices.h6160-0011.control.power");
      (sm as any).ensuredStates.add("devices.other-9999.info.name"); // unrelated → survives
      (sm as any).forgetPrefix("devices.h6160-0011");
      expect(Array.from((sm as any).ensuredStates as Set<string>)).toEqual(["devices.other-9999.info.name"]);
    });

    it("a datapoint ensured once is not looked up again — the 20-second round ensures the rollup on every tick", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.ensureDeviceRollupStates();
      calls.length = 0;

      await sm.ensureDeviceRollupStates();

      expect(calls).toEqual([]);
    });
  });

  describe("markAllOffline", () => {
    it("sets every online marker to false — devices and the group rollup alike", async () => {
      // info.online is what colours a device in the object tree. Left on its last
      // value it keeps every Govee device green while the instance is switched off.
      const { adapter, states, objects } = createMockAdapter();
      objects.set("devices.h6160-0011.info.online", { type: "state" });
      objects.set("devices.h6160-0022.info.online", { type: "state" });
      objects.set("groups.info.online", { type: "state" });
      objects.set("devices.h6160-0011.control.power", { type: "state" });
      states.set("devices.h6160-0011.info.online", { val: true, ack: true, ts: 0, lc: 0, from: "", q: 0 } as never);
      states.set("devices.h6160-0022.info.online", { val: true, ack: true, ts: 0, lc: 0, from: "", q: 0 } as never);
      states.set("groups.info.online", { val: true, ack: true, ts: 0, lc: 0, from: "", q: 0 } as never);
      states.set("devices.h6160-0011.control.power", { val: true, ack: true, ts: 0, lc: 0, from: "", q: 0 } as never);

      const sm = new StateManager(adapter as never, registry);
      const touched = await sm.markAllOffline();

      expect(touched.sort()).toEqual([
        "devices.h6160-0011.info.online",
        "devices.h6160-0022.info.online",
        "groups.info.online",
      ]);
      expect(states.get("devices.h6160-0011.info.online")?.val).toBe(false);
      expect(states.get("groups.info.online")?.val).toBe(false);
      // Everything else is left alone — this is not a blanket reset.
      expect(states.get("devices.h6160-0011.control.power")?.val).toBe(true);
    });

    it("works off the object database, so it also runs before any device is known", async () => {
      // At startup the device map is empty and at shutdown it may already be gone.
      const { adapter, objects, states } = createMockAdapter();
      objects.set("devices.h6160-0011.info.online", { type: "state" });
      states.set("devices.h6160-0011.info.online", { val: true, ack: true, ts: 0, lc: 0, from: "", q: 0 } as never);
      const sm = new StateManager(adapter as never, registry);
      expect(await sm.markAllOffline()).toEqual(["devices.h6160-0011.info.online"]);
    });

    it("at shutdown it scans nothing — the marker list is served from the cache the run maintained", async () => {
      // The host allows one second before it kills the process; two full-tree
      // scans plus sequential writes were spending it on things already known.
      const { adapter, objects, states, calls } = createMockAdapter();
      objects.set("devices.h6160-0099.info.online", { type: "state" });
      states.set("devices.h6160-0099.info.online", { val: true, ack: true, ts: 0, lc: 0, from: "", q: 0 } as never);
      const sm = new StateManager(adapter as never, registry);
      await sm.markAllOffline(); // startup: cold cache → one scan
      await sm.createInfoStates(createTestDevice({ lastLanReplyAt: Date.now() })); // a device created during the run
      await sm.writeDeviceRollup();
      calls.length = 0;

      const touched = await sm.markAllOfflineAtStop(); // shutdown

      expect(touched.sort()).toEqual(["devices.h6160-0011.info.online", "devices.h6160-0099.info.online"]);
      expect(calls.filter(c => c.method === "getObjectViewAsync")).toHaveLength(0);
      expect(states.get("devices.h6160-0011.info.online")?.val).toBe(false);
      expect(states.get("info.devicesOnline")?.val).toBe(0);
      expect(states.get("info.devicesAllOnline")?.val).toBe(false);
    });
  });

  describe("once the instance is stopping — only the stop itself writes (fleet suite D4)", () => {
    /**
     * Every call that writes an object or a state.
     *
     * @param calls The recorded adapter calls
     */
    const writesIn = (calls: CallRecord[]): string[] =>
      calls.filter(c => /^(extend|set|del)/.test(c.method)).map(c => `${c.method} ${String(c.args[0])}`);
    /** A tree a previous run left: one device marker, the rollup with its numbers, the group marker. */
    const previousRun = (): ReturnType<typeof createMockAdapter> => {
      const mock = createMockAdapter();
      const stored = (val: ioBroker.StateValue): ioBroker.State =>
        ({ val, ack: true, ts: 0, lc: 0, from: "", q: 0 }) as never;
      for (const id of ["devices.h6160-0011.info.online", "info.devicesOnline", "info.devicesAllOnline"]) {
        mock.objects.set(id, { type: "state" });
      }
      mock.states.set("devices.h6160-0011.info.online", stored(true));
      mock.states.set("info.devicesOnline", stored(1));
      mock.states.set("info.devicesAllOnline", stored(true));
      return mock;
    };

    it("a start that runs on past the stop writes nothing — no rollup object, no marker, no group folder", async () => {
      // Inventory press installations, CI 49609489886: a stop during the start called back, the start went on and
      // created the rollup datapoints, cleared them and created `groups.info` after the callback — writes the
      // database never takes, as the process is gone first.
      const { adapter, calls } = previousRun();
      let unloading = false;
      const sm = new StateManager(adapter as never, registry, () => unloading);
      unloading = true;

      await sm.ensureDeviceRollupStates();
      await sm.markAllOffline();
      await sm.createGroupsOnlineState(false);

      expect(writesIn(calls)).toEqual([]);
    });

    it("a fresh install stopped during its start gets no rollup value — the skipped create leaves nothing to clear", async () => {
      // The start's create is skipped while stopping; were the datapoints counted as created anyway, the stop would
      // write values for datapoints that do not exist.
      const { adapter, states } = createMockAdapter();
      let unloading = false;
      const sm = new StateManager(adapter as never, registry, () => unloading);
      unloading = true;

      await sm.ensureDeviceRollupStates();
      await sm.markAllOfflineAtStop();

      expect(states.has("info.devicesOnline")).toBe(false);
      expect(states.has("info.devicesAllOnline")).toBe(false);
    });

    it("a clean-up that runs on past the stop removes nothing — a cut-off delete leaves its value behind", async () => {
      const { adapter, calls, objects } = previousRun();
      const id = "devices.h6160-0011.control.colorRgb";
      objects.set(id, { type: "state" });
      let unloading = true;
      const sm = new StateManager(adapter as never, registry, () => unloading);
      const device = createTestDevice({ deviceId: "AABBCCDDEEFF0011" });

      await sm.migrateLegacyColorStateIds(device);
      expect(writesIn(calls)).toEqual([]);
      expect(objects.has(id)).toBe(true);

      // the next run removes it
      unloading = false;
      await sm.migrateLegacyColorStateIds(device);
      expect(objects.has(id)).toBe(false);
    });

    it("the stop's own last words still go out — every marker offline, the rollup at zero", async () => {
      const { adapter, states } = previousRun();
      let unloading = false;
      const sm = new StateManager(adapter as never, registry, () => unloading);
      unloading = true;

      expect(await sm.markAllOfflineAtStop()).toEqual(["devices.h6160-0011.info.online"]);

      expect(states.get("devices.h6160-0011.info.online")?.val).toBe(false);
      expect(states.get("info.devicesOnline")?.val).toBe(0);
      expect(states.get("info.devicesAllOnline")?.val).toBe(false);
    });
  });

  describe("writeDeviceRollup", () => {
    it("counts the real devices and how many of them are reachable — from the round's own results", async () => {
      // The rollup rides on the same round that just resolved every marker; it
      // counts what that round wrote, it does not read the markers back.
      const { adapter, states, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.markAllOffline(); // startup stamp — the one moment the tree is scanned
      const fresh = Date.now();
      await sm.createInfoStates(createTestDevice({ deviceId: "AABBCCDDEEFF0011", lastLanReplyAt: fresh }));
      await sm.createInfoStates(createTestDevice({ deviceId: "AABBCCDDEEFF0022", lastLanReplyAt: fresh }));
      await sm.createInfoStates(createTestDevice({ deviceId: "AABBCCDDEEFF0033", lastLanReplyAt: fresh - 91_000 }));
      // The Govee app's groups sit in the tree as pseudo-devices — counting them
      // would show more devices than the user physically owns.
      await sm.createGroupsOnlineState(true);
      calls.length = 0;

      const result = await sm.writeDeviceRollup();

      expect(result).toEqual({ total: 3, online: 2 });
      expect(states.get("info.devicesTotal")?.val).toBe(3);
      expect(states.get("info.devicesOnline")?.val).toBe(2);
      expect(states.get("info.devicesAllOnline")?.val).toBe(false);
      // No marker is read back from the database, no tree scan either.
      expect(calls.filter(c => c.method === "getStateAsync")).toHaveLength(0);
      expect(calls.filter(c => c.method === "getObjectViewAsync")).toHaveLength(0);
    });

    it("all reachable sets the flag", async () => {
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.createInfoStates(createTestDevice({ lastLanReplyAt: Date.now() }));
      await sm.writeDeviceRollup();
      expect(states.get("info.devicesAllOnline")?.val).toBe(true);
    });

    it("a marker nobody resolved this run counts as offline (a device still waiting to be reaped)", async () => {
      const { adapter, objects, states } = createMockAdapter();
      objects.set("devices.h6160-0099.info.online", { type: "state" });
      states.set("devices.h6160-0099.info.online", { val: true, ack: true, ts: 0, lc: 0, from: "", q: 0 } as never);
      const sm = new StateManager(adapter as never, registry);
      await sm.markAllOffline(); // startup stamp — the leftover is found in the DB and set false
      await sm.createInfoStates(createTestDevice({ lastLanReplyAt: Date.now() }));
      expect(await sm.writeDeviceRollup()).toEqual({ total: 2, online: 1 });
    });

    it("no devices at all does not claim everything is fine", async () => {
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      expect(await sm.writeDeviceRollup()).toEqual({ total: 0, online: 0 });
      expect(states.get("info.devicesAllOnline")?.val).toBe(false);
    });

    it("markAllOffline zeroes the rollup but keeps the device count", async () => {
      // How many devices exist did not change just because nobody is reading them.
      const { adapter, objects, states } = createMockAdapter();
      objects.set("devices.h6160-0011.info.online", { type: "state" });
      states.set("devices.h6160-0011.info.online", { val: true, ack: true, ts: 0, lc: 0, from: "", q: 0 } as never);
      const sm = new StateManager(adapter as never, registry);
      await sm.writeDeviceRollup();
      expect(states.get("info.devicesTotal")?.val).toBe(1);

      await sm.markAllOffline();

      expect(states.get("info.devicesOnline")?.val).toBe(0);
      expect(states.get("info.devicesAllOnline")?.val).toBe(false);
      expect(states.get("info.devicesTotal")?.val).toBe(1);
    });

    it("a fresh install gets no rollup it never had", async () => {
      // clearDeviceRollup only touches states that already exist.
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.markAllOffline();
      expect(states.has("info.devicesOnline")).toBe(false);
    });
  });

  describe("runDeviceBuild — two builds for one device in flight (found by the inventory run, 2026-09-11)", () => {
    const heater = (): GoveeDevice => ({
      sku: "H7131",
      deviceId: "AA:BB:CC:DD:EE:FF:00:12",
      name: "Heater",
      type: "devices.types.heater",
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
    });
    const def = (id: string): StateDefinition => ({
      id,
      name: { en: id },
      type: "boolean",
      role: "switch",
      write: true,
      def: false,
      capabilityType: "devices.capabilities.toggle",
      capabilityInstance: id,
    });
    /** Lets every pending microtask run — a queued build that may start has started. */
    const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

    it("a newer build's datapoints survive an older build's cleanup", async () => {
      // Measured in the object inventory: the cache restored the heater with 5
      // capabilities and the cloud list answered with 9 a moment later. Both
      // builds ran at once; the cache build's cleanupCloudOwnedStates ran LAST,
      // with the old definitions, and deleted `control.oscillation_toggle` that
      // the cloud build had just created — the datapoint was missing until the
      // next start refreshed the cache. Every await in a build is a chance for
      // the other one to interleave; the mock's extendObject yields like the
      // real one. (The same two calls WITHOUT runDeviceBuild lose the toggle.)
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const device = heater();
      const older = sm.runDeviceBuild(device, () => sm.createCloudStates(device, [def("nightlight_toggle")], 0));
      const newer = sm.runDeviceBuild(device, () =>
        sm.createCloudStates(device, [def("nightlight_toggle"), def("oscillation_toggle")], 0),
      );
      await Promise.all([older, newer]);
      expect(objects.has("devices.h7131-0012.control.oscillation_toggle"), "the newer build's datapoint").toBe(true);
      expect(objects.has("devices.h7131-0012.control.nightlight_toggle")).toBe(true);
    });

    it("the second build starts only after the first one has finished", async () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const device = heater();
      const order: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const first = sm.runDeviceBuild(device, async () => {
        order.push("first:start");
        await gate;
        order.push("first:end");
      });
      const second = sm.runDeviceBuild(device, () => {
        order.push("second:start");
        return Promise.resolve();
      });
      await flush();
      expect(order).toEqual(["first:start"]);
      release();
      await Promise.all([first, second]);
      expect(order).toEqual(["first:start", "first:end", "second:start"]);
    });

    it("a failed build neither blocks the next one nor hides its own failure", async () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const device = heater();
      const first = sm.runDeviceBuild(device, () => Promise.reject(new Error("object database gone")));
      let secondRan = false;
      const second = sm.runDeviceBuild(device, () => {
        secondRan = true;
        return Promise.resolve();
      });
      await expect(first).rejects.toThrow("object database gone");
      await second;
      expect(secondRan).toBe(true);
    });

    it("builds for two different devices run side by side", async () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const order: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const first = sm.runDeviceBuild(heater(), async () => {
        order.push("heater:start");
        await gate;
      });
      const other = sm.runDeviceBuild({ ...heater(), deviceId: "AA:BB:CC:DD:EE:FF:00:13" }, () => {
        order.push("other:start");
        return Promise.resolve();
      });
      await other;
      expect(order).toEqual(["heater:start", "other:start"]);
      release();
      await first;
    });
  });

  describe("deleteDeviceTree — the user deletes a device on its card (yamaha's way, 2026-12-15)", () => {
    const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
    const under = (objects: Map<string, unknown>, prefix: string): string[] =>
      [...objects.keys()].filter(key => key === prefix || key.startsWith(`${prefix}.`));

    it("deletes the whole tree in ONE recursive delete and counts its datapoints", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const device = createTestDevice();
      await sm.createInfoStates(device);
      const prefix = sm.devicePrefix(device);
      const datapoints = under(objects, prefix).filter(key => objects.get(key)?.type === "state").length;
      expect(datapoints).toBeGreaterThan(0);
      expect(await sm.deleteDeviceTree(device)).toBe(datapoints);
      expect(calls.filter(c => c.method === "delObjectAsync").map(c => c.args)).toEqual([
        [prefix, { recursive: true }],
      ]);
      expect(under(objects, prefix)).toEqual([]);
    });

    it("waits for a build that is running — it would write objects behind the delete", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const device = createTestDevice();
      const prefix = sm.devicePrefix(device);
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const build = sm.runDeviceBuild(device, async () => {
        await gate;
        await sm.createInfoStates(device);
      });
      const deleted = sm.deleteDeviceTree(device);
      await flush();
      release();
      await Promise.all([build, deleted]);
      expect(under(objects, prefix)).toEqual([]);
    });

    it("rebuildSegments asks for the count when its turn comes, not when it is queued", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const device = createTestDevice();
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const running = sm.runDeviceBuild(device, () => gate);
      let count = 2;
      const rebuilt = sm.rebuildSegments(device, () => count);
      count = 3;
      release();
      await Promise.all([running, rebuilt]);
      expect(objects.has(`${sm.devicePrefix(device)}.segments.2`)).toBe(true);
    });

    it("skips a build whose turn comes after the device left the device map", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const device = createTestDevice();
      const prefix = sm.devicePrefix(device);
      let live = true;
      sm.setLiveDeviceCheck(() => live);
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const running = sm.runDeviceBuild(device, () => gate);
      // queued while the device still ran — its turn comes after the delete
      let queuedRan = false;
      const queued = sm.runDeviceBuild(device, async () => {
        queuedRan = true;
        await sm.createInfoStates(device);
      });
      live = false;
      release();
      await Promise.all([running, queued]);
      expect(queuedRan).toBe(false);
      expect(under(objects, prefix)).toEqual([]);
    });

    it("drops a LAN report it held for the device — the start would write it into the deleted tree", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const device = createTestDevice();
      sm.holdDeviceState(device, { power: true, brightness: 40 });
      await sm.deleteDeviceTree(device);
      const before = calls.length;
      await sm.releaseHeldDeviceStates();
      expect(calls.slice(before)).toEqual([]);
    });

    it("names no number it could not count — the tree goes anyway", async () => {
      const { adapter, calls } = createMockAdapter();
      adapter.getObjectViewAsync = () => Promise.reject(new Error("object database gone"));
      const sm = new StateManager(adapter as never, registry);
      const device = createTestDevice();
      await sm.createInfoStates(device);
      expect(await sm.deleteDeviceTree(device)).toBeNull();
      expect(calls.filter(c => c.method === "delObjectAsync")).toHaveLength(1);
    });

    it("keeps a recorded datapoint with every object above it while the user's option says so — the count names what went", async () => {
      // the fleet's deletion options (object-removal.ts, krobi 2026-11-17): with `deleteRecordedStates` off a datapoint
      // a user records stays, with its channel and device; everything else of the tree goes
      const { adapter, objects } = createMockAdapter();
      (adapter.config as Record<string, unknown>).deleteRecordedStates = false;
      const sm = new StateManager(adapter as never, registry);
      const device = createTestDevice();
      await sm.createInfoStates(device);
      const prefix = sm.devicePrefix(device);
      const datapoints = under(objects, prefix).filter(key => objects.get(key)?.type === "state").length;
      const recorded = `${prefix}.info.online`;
      const obj = objects.get(recorded) as { common: Record<string, unknown> };
      obj.common.custom = { "influxdb.0": { enabled: true } };

      expect(await sm.deleteDeviceTree(device)).toBe(datapoints - 1);
      expect(under(objects, prefix)).toEqual([prefix, `${prefix}.info`, recorded]);
    });

    it("a LAN or broker value for a device that went writes nothing — its tree is gone", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const device = createTestDevice();
      await sm.createInfoStates(device);
      sm.setLiveDeviceCheck(() => false);
      const before = calls.length;
      await sm.updateDeviceState(device, { power: true, brightness: 40 });
      expect(calls.slice(before)).toEqual([]);
    });

    it("frees the tree's id: the next device that needs it gets it", async () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const deleted = createTestDevice();
      await sm.createInfoStates(deleted);
      await sm.deleteDeviceTree(deleted);
      const other = createTestDevice({ deviceId: "FFEEDDCCBBAA0011" });
      expect(sm.devicePrefix(other)).toBe("devices.h6160-0011");
    });
  });

  describe("the address the user entered for a light (yamaha's way, 2026-12-15)", () => {
    it("is written into the device object behind the build, kept by every later build, and read back at the start", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const device = createTestDevice();
      const prefix = sm.devicePrefix(device);
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      // the build of a light that answered a moment ago is still running
      const build = sm.runDeviceBuild(device, async () => {
        await gate;
        await sm.createInfoStates(device);
      });
      const written = sm.writeEnteredAddress(device, "192.168.1.60");
      release();
      await Promise.all([build, written]);
      expect(objects.get(prefix)).toMatchObject({
        type: "device",
        native: { sku: "H6160", deviceId: "AABBCCDDEEFF0011", idScheme: 3, enteredIp: "192.168.1.60" },
      });
      // a later build writes its own fields only
      await sm.createInfoStates({ ...device, name: "Renamed" });
      expect((objects.get(prefix)?.native as Record<string, unknown>).enteredIp).toBe("192.168.1.60");
      const next = new StateManager(adapter as never, registry);
      expect(next.enteredAddresses()).toEqual([]);
      await next.migrateDeviceIds();
      expect(next.enteredAddresses()).toEqual([{ sku: "H6160", deviceId: "AABBCCDDEEFF0011", ip: "192.168.1.60" }]);
    });

    it("null removes it — the next start reads none", async () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const device = createTestDevice();
      await sm.createInfoStates(device);
      await sm.writeEnteredAddress(device, "192.168.1.60");
      await sm.writeEnteredAddress(device, null);
      const next = new StateManager(adapter as never, registry);
      await next.migrateDeviceIds();
      expect(next.enteredAddresses()).toEqual([]);
    });

    it("a device without its object gets none — an object of `native` alone would be no device", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const device = createTestDevice();
      await expect(sm.writeEnteredAddress(device, "192.168.1.60")).rejects.toThrow("does not exist yet");
      expect(objects.has(sm.devicePrefix(device))).toBe(false);
    });

    it("the start reads only device objects that name their device and carry an address of the user's network", () => {
      const device = (native: Record<string, unknown>, type = "device"): ioBroker.Object =>
        ({ type, common: { name: "x" }, native }) as unknown as ioBroker.Object;
      expect(
        enteredAddressesIn({
          "govee-smart.0.devices.a": device({ sku: "H6160", deviceId: "AA:01", enteredIp: "192.168.1.60" }),
          "govee-smart.0.devices.b": device({ sku: "H6160", deviceId: "AA:02", enteredIp: "8.8.8.8" }),
          "govee-smart.0.devices.c": device({ sku: "H6160", deviceId: "AA:03", enteredIp: null }),
          "govee-smart.0.devices.d": device({ sku: "H6160", enteredIp: "192.168.1.61" }),
          "govee-smart.0.devices.e": device({ sku: "H6160", deviceId: "", enteredIp: "192.168.1.62" }),
          "govee-smart.0.devices.f.info": device(
            { sku: "H6160", deviceId: "AA:06", enteredIp: "192.168.1.63" },
            "channel",
          ),
          "govee-smart.0.devices.g": null,
        }),
      ).toEqual([{ sku: "H6160", deviceId: "AA:01", ip: "192.168.1.60" }]);
    });
  });

  describe("the read-only info datapoints (ensureState)", () => {
    it("carry their explanation and a default, read-only, without a unit (audit YAGNI-3)", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.createInfoStates(createTestDevice({ lastLanReplyAt: Date.now() }));
      const online = objects.get("devices.h6160-0011.info.online")?.common as ioBroker.StateCommon;
      expect(online).toMatchObject({
        type: "boolean",
        role: "indicator.reachable",
        read: true,
        write: false,
        def: false,
      });
      expect(online.desc).toMatchObject({ en: "descOnline" });
      expect(online).not.toHaveProperty("unit");
      const name = objects.get("devices.h6160-0011.info.name")?.common as ioBroker.StateCommon;
      expect(name.desc, "a device's name says where it comes from").toMatchObject({ en: "descDeviceName" });
      expect(name, "a datapoint without a sensible value before the first write has no default").not.toHaveProperty(
        "def",
      );
    });

    it("a group's name explains the group, not a device (3.3.0)", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.createInfoStates(createTestDevice({ sku: "BaseGroup", deviceId: "1280" }));
      const name = objects.get("groups.basegroup-1280.info.name")?.common as ioBroker.StateCommon;
      expect(name.desc).toMatchObject({ en: "descGroupName" });
    });
  });

  describe("info.type", () => {
    it("carries Govee's type without prefix and a value list that explains it", async () => {
      const { adapter, objects, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.createInfoStates(createTestDevice({ type: "devices.types.heater" }));
      const common = objects.get("devices.h6160-0011.info.type")?.common as ioBroker.StateCommon;
      expect(states.get("devices.h6160-0011.info.type")?.val).toBe("heater");
      expect(common.states).toMatchObject({ heater: "deviceTypeHeater", unknown: "deviceTypeUnknown" });
    });

    it("a type the adapter does not know is written as unknown — never a value outside the list", async () => {
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.createInfoStates(createTestDevice({ type: "devices.types.robot_vacuum" }));
      expect(states.get("devices.h6160-0011.info.type")?.val).toBe("unknown");
    });
  });

  describe("writes only what changes (fleet rules, rounds 61/62)", () => {
    it("a repeated build of the same device writes no object", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      const defs = [
        { id: "gradient_toggle", name: "Gradient", type: "boolean", role: "switch", write: true, channel: "control" },
      ] as StateDefinition[];
      await createAllStatesForTest(sm, dev, defs);
      const writes = (): number =>
        calls.filter(c => ["extendObject", "setObject", "setForeignObject"].includes(c.method)).length;
      const first = writes();
      expect(first).toBeGreaterThan(0);
      await createAllStatesForTest(sm, dev, defs);
      expect(writes()).toBe(first);
    });

    it("a read-only state compares in memory — the same value a second time reaches no database", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dbCalls = (): string[] =>
        calls.filter(c => c.method === "setState" || c.method === "setStateChangedAsync").map(c => c.method);
      await sm.writeReadOnly("info.devicesTotal", 3);
      expect(dbCalls()).toEqual(["setState"]);
      await sm.writeReadOnly("info.devicesTotal", 3);
      expect(dbCalls()).toEqual(["setState"]);
      await sm.writeReadOnly("info.devicesTotal", 4);
      expect(dbCalls()).toEqual(["setState", "setState"]);
    });

    it.each([true, false])(
      "a read-only value whose write failed is written again by the next call (start's bulk read: %s)",
      async primed => {
        const { adapter, states } = createMockAdapter();
        states.set("info.devicesOnline", { val: 2, ack: true } as ioBroker.State);
        adapter.getStatesAsync = () =>
          primed
            ? Promise.resolve({ "govee-smart.0.info.devicesOnline": states.get("info.devicesOnline")! })
            : Promise.reject(new Error("DB closed"));
        const sm = new StateManager(adapter as never, registry);
        await sm.primeReadOnly();
        const setState = adapter.setState;
        const setStateChanged = adapter.setStateChangedAsync;
        const refuse = (): Promise<never> => Promise.reject(new Error("DB closed"));
        adapter.setState = refuse;
        adapter.setStateChangedAsync = refuse;
        await expect(sm.writeReadOnly("info.devicesOnline", 3)).rejects.toThrow("DB closed");
        adapter.setState = setState;
        adapter.setStateChangedAsync = setStateChanged;
        await sm.writeReadOnly("info.devicesOnline", 3);
        expect(states.get("info.devicesOnline")?.val).toBe(3);
      },
    );

    it("a failed write forgets only its own value — a newer one held meanwhile stays", async () => {
      const { adapter, calls } = createMockAdapter();
      adapter.getStatesAsync = () => Promise.resolve({});
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();
      const setState = adapter.setState;
      let refuse: (e: Error) => void = () => undefined;
      adapter.setState = () => new Promise<void>((_resolve, reject) => (refuse = reject));
      const older = sm.writeReadOnly("info.devicesOnline", 3);
      adapter.setState = setState;
      await sm.writeReadOnly("info.devicesOnline", 4);
      refuse(new Error("DB closed"));
      await expect(older).rejects.toThrow("DB closed");
      expect(sm.holdsReadOnly("info.devicesOnline", 4)).toBe(true);
      const before = calls.length;
      await sm.writeReadOnly("info.devicesOnline", 4);
      expect(calls.slice(before)).toEqual([]);
    });

    it("two opposite values of one moment end with the newer one, also when the start's bulk read failed", async () => {
      const { adapter, states } = createMockAdapter();
      adapter.getStatesAsync = () => Promise.reject(new Error("DB closed"));
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();
      // js-controller's setStateChangedAsync reads first and writes behind the answer
      const changed = adapter.setStateChangedAsync as (id: string, val: Record<string, unknown>) => Promise<unknown>;
      adapter.setStateChangedAsync = async (id: string, val: Record<string, unknown>) => {
        await new Promise(resolve => setImmediate(resolve));
        return changed(id, val);
      };
      await Promise.all([
        sm.writeReadOnly("info.devicesAllOnline", false),
        sm.writeReadOnly("info.devicesAllOnline", true),
      ]);
      expect(states.get("info.devicesAllOnline")?.val).toBe(true);
    });

    it("two values of one moment end with the newer one, also when it equals the stored value", async () => {
      const { adapter, states } = createMockAdapter();
      states.set("info.devicesAllOnline", { val: true, ack: true } as ioBroker.State);
      adapter.getStatesAsync = () =>
        Promise.resolve({ "govee-smart.0.info.devicesAllOnline": states.get("info.devicesAllOnline")! });
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();
      expect(sm.holdsReadOnly("info.devicesAllOnline", true)).toBe(true);
      // held only behind the write, the second value would compare against the stored `true` and stay out
      await Promise.all([
        sm.writeReadOnly("info.devicesAllOnline", false),
        sm.writeReadOnly("info.devicesAllOnline", true),
      ]);
      expect(states.get("info.devicesAllOnline")?.val).toBe(true);
    });

    it("the build sets a read-only default from the start's bulk read, never from a single read (round 77)", async () => {
      const { adapter, calls, states } = createMockAdapter();
      states.set("devices.h6160-0011.sensor.air_quality", { val: 3, ack: true } as ioBroker.State);
      adapter.getStatesAsync = () =>
        Promise.resolve(Object.fromEntries([...states].map(([id, s]) => [`govee-smart.0.${id}`, s])));
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();
      const defs = [
        { id: "air_quality", name: "AQ", type: "number", role: "value", write: false, channel: "sensor", def: 0 },
        { id: "filter_life", name: "Filter", type: "number", role: "value", write: false, channel: "sensor", def: 0 },
      ] as StateDefinition[];
      await sm.createCloudStates(createTestDevice(), defs, 0);
      const single = calls.filter(c => c.method === "getStateAsync" && String(c.args[0]).includes(".sensor."));
      expect(single).toEqual([]);
      expect(states.get("devices.h6160-0011.sensor.air_quality")?.val).toBe(3); // the stored value stays
      expect(states.get("devices.h6160-0011.sensor.filter_life")?.val).toBe(0); // a new state gets its default
      const before = calls.length;
      await sm.writeReadOnly("devices.h6160-0011.sensor.filter_life", 0);
      expect(calls.slice(before)).toEqual([]); // the default is known in memory
    });

    it.each([
      ["a default", undefined],
      ["the reset of a value its list no longer has", "gone"],
    ])("%s whose write failed is written by the next build", async (_case, before) => {
      const id = "devices.h6160-0011.sensor.air_quality";
      const { adapter, states } = createMockAdapter();
      if (before !== undefined) {
        states.set(id, { val: before, ack: true } as ioBroker.State);
      }
      adapter.getStatesAsync = () =>
        Promise.resolve(Object.fromEntries([...states].map(([key, s]) => [`govee-smart.0.${key}`, s])));
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();
      const defs = [
        {
          id: "air_quality",
          name: "AQ",
          type: "string",
          role: "text",
          write: false,
          channel: "sensor",
          def: "0",
          states: { 0: "---", 1: "Good" },
        },
      ] as unknown as StateDefinition[];
      const setState = adapter.setState;
      adapter.setState = () => Promise.reject(new Error("DB closed"));
      await sm.createCloudStates(createTestDevice(), defs, 0).catch(() => undefined);
      expect(states.get(id)?.val).toBe(before);
      expect(sm.holdsReadOnly(id, "0")).toBe(false);
      adapter.setState = setState;
      await sm.createCloudStates(createTestDevice(), defs, 0);
      expect(states.get(id)?.val).toBe("0");
    });

    it("a build after a refused write keeps the stored value — never the default over it", async () => {
      const AIR = "devices.h6160-0011.sensor.air_quality";
      const IP = "devices.h6160-0011.info.ip";
      const { adapter, states } = createMockAdapter();
      states.set(AIR, { val: 3, ack: true } as ioBroker.State);
      states.set(IP, { val: "10.0.0.5", ack: true } as ioBroker.State);
      adapter.getStatesAsync = () =>
        Promise.resolve(Object.fromEntries([...states].map(([id, s]) => [`govee-smart.0.${id}`, s])));
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();
      const device = createTestDevice({ lanIp: undefined });
      const defs = [
        { id: "air_quality", name: "AQ", type: "number", role: "value", write: false, channel: "sensor", def: 0 },
      ] as StateDefinition[];
      await sm.createCloudStates(device, defs, 0);
      const setState = adapter.setState;
      adapter.setState = () => Promise.reject(new Error("DB closed"));
      await expect(sm.writeReadOnly(AIR, 4)).rejects.toThrow("DB closed");
      await expect(sm.writeReadOnly(IP, "10.0.0.6")).rejects.toThrow("DB closed");
      adapter.setState = setState;
      await sm.createCloudStates(device, defs, 0);
      await sm.createInfoStates(device);
      expect(states.get(AIR)?.val).toBe(3);
      expect(states.get(IP)?.val).toBe("10.0.0.5");
      // the refused value is still owed: the next report of it reaches the database
      await sm.writeReadOnly(AIR, 4);
      expect(states.get(AIR)?.val).toBe(4);
    });

    it("the stored value is the last one the database took, not one that was refused before", async () => {
      const AIR = "devices.h6160-0011.sensor.air_quality";
      const { adapter, states } = createMockAdapter();
      adapter.getStatesAsync = () => Promise.resolve({});
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();
      const defs = [
        {
          id: "air_quality",
          name: "AQ",
          type: "string",
          role: "text",
          write: false,
          channel: "sensor",
          def: "0",
          states: { 0: "---", 1: "Good" },
        },
      ] as unknown as StateDefinition[];
      await sm.createCloudStates(createTestDevice(), defs, 0);
      await sm.writeReadOnly(AIR, "1");
      const setState = adapter.setState;
      const refuse: Array<(e: Error) => void> = [];
      adapter.setState = () => new Promise<void>((_resolve, reject) => refuse.push(reject));
      // two values of one moment, neither in the list — both refused
      const refused = Promise.allSettled([sm.writeReadOnly(AIR, "7"), sm.writeReadOnly(AIR, "8")]);
      refuse.forEach(reject => reject(new Error("DB closed")));
      expect((await refused).map(r => r.status)).toEqual(["rejected", "rejected"]);
      adapter.setState = setState;
      await sm.createCloudStates(createTestDevice(), defs, 0);
      expect(states.get(AIR)?.val).toBe("1");
    });

    it("a write the database takes behind a refused newer one is the stored value", async () => {
      const AIR = "devices.h6160-0011.sensor.air_quality";
      const { adapter, states } = createMockAdapter();
      adapter.getStatesAsync = () => Promise.resolve({});
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();
      const setState = adapter.setState;
      let taken: () => void = () => undefined;
      adapter.setState = (id: string, state: ioBroker.State) => {
        states.set(id, state);
        return new Promise<void>(resolve => (taken = resolve));
      };
      const first = sm.writeReadOnly(AIR, 3);
      adapter.setState = () => Promise.reject(new Error("DB closed"));
      await expect(sm.writeReadOnly(AIR, 4)).rejects.toThrow("DB closed");
      taken();
      await first;
      adapter.setState = setState;
      const defs = [
        { id: "air_quality", name: "AQ", type: "number", role: "value", write: false, channel: "sensor", def: 0 },
      ] as StateDefinition[];
      await sm.createCloudStates(createTestDevice(), defs, 0);
      expect(states.get(AIR)?.val).toBe(3);
    });

    it("a build during a write goes by the value being written, not by the one it replaces", async () => {
      const AIR = "devices.h6160-0011.sensor.air_quality";
      const { adapter, states } = createMockAdapter();
      // the list no longer knows the stored value
      adapter.getStatesAsync = () =>
        Promise.resolve({ [`govee-smart.0.${AIR}`]: { val: "9", ack: true } as ioBroker.State });
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();
      const setState = adapter.setState;
      let taken: () => void = () => undefined;
      adapter.setState = (id: string, state: ioBroker.State) => {
        states.set(id, state);
        return new Promise<void>(resolve => (taken = resolve));
      };
      const running = sm.writeReadOnly(AIR, "1");
      adapter.setState = setState;
      const defs = [
        {
          id: "air_quality",
          name: "AQ",
          type: "string",
          role: "text",
          write: false,
          channel: "sensor",
          def: "0",
          states: { 0: "---", 1: "Good" },
        },
      ] as unknown as StateDefinition[];
      await sm.createCloudStates(createTestDevice(), defs, 0);
      taken();
      await running;
      expect(states.get(AIR)?.val).toBe("1");
    });

    it("a deleted read-only state gets its default when it is created anew, also after a refused write", async () => {
      const AIR = "devices.h6160-0011.sensor.air_quality";
      const { adapter, states } = createMockAdapter();
      states.set(AIR, { val: 3, ack: true } as ioBroker.State);
      adapter.getStatesAsync = () => Promise.resolve({ [`govee-smart.0.${AIR}`]: states.get(AIR)! });
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();
      const setState = adapter.setState;
      adapter.setState = () => Promise.reject(new Error("DB closed"));
      await expect(sm.writeReadOnly(AIR, 4)).rejects.toThrow("DB closed");
      adapter.setState = setState;
      await sm.deleteDeviceTree(createTestDevice());
      states.delete(AIR);
      const defs = [
        { id: "air_quality", name: "AQ", type: "number", role: "value", write: false, channel: "sensor", def: 0 },
      ] as StateDefinition[];
      await sm.createCloudStates(createTestDevice(), defs, 0);
      expect(states.get(AIR)?.val).toBe(0);
    });

    it("a write that ends behind the deletion of its datapoint leaves nothing known of it", async () => {
      const AIR = "devices.h6160-0011.sensor.air_quality";
      const { adapter, states } = createMockAdapter();
      adapter.getStatesAsync = () => Promise.resolve({});
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();
      const setState = adapter.setState;
      let end: () => void = () => undefined;
      adapter.setState = () => new Promise<void>(resolve => (end = resolve));
      const late = sm.writeReadOnly(AIR, 4);
      adapter.setState = setState;
      await sm.deleteDeviceTree(createTestDevice());
      end();
      await late;
      const defs = [
        { id: "air_quality", name: "AQ", type: "number", role: "value", write: false, channel: "sensor", def: 0 },
      ] as StateDefinition[];
      await sm.createCloudStates(createTestDevice(), defs, 0);
      expect(states.get(AIR)?.val).toBe(0);
    });

    it("a write whose datapoint was deleted stays forgotten when another device is deleted after it", async () => {
      const AIR = "devices.h6160-0011.sensor.air_quality";
      const { adapter, states } = createMockAdapter();
      adapter.getStatesAsync = () => Promise.resolve({});
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();
      const setState = adapter.setState;
      let end: () => void = () => undefined;
      adapter.setState = () => new Promise<void>(resolve => (end = resolve));
      const late = sm.writeReadOnly(AIR, 4);
      adapter.setState = setState;
      await sm.deleteDeviceTree(createTestDevice());
      await sm.deleteDeviceTree(createTestDevice({ deviceId: "AA:BB:CC:DD:EE:FF:22:33" }));
      end();
      await late;
      const defs = [
        { id: "air_quality", name: "AQ", type: "number", role: "value", write: false, channel: "sensor", def: 0 },
      ] as StateDefinition[];
      await sm.createCloudStates(createTestDevice(), defs, 0);
      expect(states.get(AIR)?.val).toBe(0);
    });

    it("deleting another device during a write leaves the written value known", async () => {
      const AIR = "devices.h6160-0011.sensor.air_quality";
      const { adapter, states } = createMockAdapter();
      adapter.getStatesAsync = () => Promise.resolve({});
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();
      const setState = adapter.setState;
      let taken: () => void = () => undefined;
      adapter.setState = (id: string, state: ioBroker.State) => {
        states.set(id, state);
        return new Promise<void>(resolve => (taken = resolve));
      };
      const running = sm.writeReadOnly(AIR, 3);
      adapter.setState = setState;
      await sm.deleteDeviceTree(createTestDevice({ deviceId: "AA:BB:CC:DD:EE:FF:22:33" }));
      taken();
      await running;
      adapter.setState = () => Promise.reject(new Error("DB closed"));
      await expect(sm.writeReadOnly(AIR, 4)).rejects.toThrow("DB closed");
      adapter.setState = setState;
      const defs = [
        { id: "air_quality", name: "AQ", type: "number", role: "value", write: false, channel: "sensor", def: 0 },
      ] as StateDefinition[];
      await sm.createCloudStates(createTestDevice(), defs, 0);
      expect(states.get(AIR)?.val).toBe(3);
    });

    it("a deleted read-only state is forgotten — the same value written after it reaches the database again", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      adapter.getStatesAsync = () => Promise.resolve({});
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();
      const id = "devices.h5109-001a.info.ip";
      objects.set(id, { type: "state", common: {}, native: {} });
      await sm.writeReadOnly(id, "10.0.0.5");
      await sm.writeReadOnly("devices.h5109-001a.info.mac", "00:11");
      await sm.removeInfoStateOnce("devices.h5109-001a", "ip");
      const before = calls.length;
      await sm.writeReadOnly("devices.h5109-001a.info.mac", "00:11"); // its neighbour is still known
      await sm.writeReadOnly(id, "10.0.0.5");
      expect(calls.slice(before).map(c => [c.method, c.args[0]])).toEqual([["setState", id]]);
    });

    it("a synthetic sensor or event datapoint is read-only before this run ensured its object", () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      expect(sm.isReadOnlyState("devices.h5179-0003.sensor.temperature")).toBe(true);
      expect(sm.isReadOnlyState("devices.h7141-0007.events.lack_water_event")).toBe(true);
      expect(sm.isReadOnlyState("devices.h7141-0007.control.temperature")).toBe(false); // a setpoint of another channel
      expect(sm.isReadOnlyState("devices.h6160-0011.control.power")).toBe(false);
      expect(sm.isReadOnlyState("groups.g-1.sensor.temperature")).toBe(false);
    });
  });

  describe("cleanupCloudOwnedStates", () => {
    it("createCloudStates hands what the definitions could not decide to the cleanup", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({ sku: "H6199", deviceId: "AABBCCDDEEFF0011" });
      objects.set("devices.h6199-0011.scenes", { type: "channel" });
      objects.set("devices.h6199-0011.scenes.scene_speed", { type: "state" });
      await sm.createCloudStates(dev, [], 0, ["scenes.scene_speed"]);
      const deleted = calls.filter(c => c.method === "delObjectAsync").map(c => c.args[0]);
      expect(deleted).not.toContain("devices.h6199-0011.scenes.scene_speed");
    });

    it("keeps what the definitions could not decide yet — the scene library has not answered", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const prefix = "devices.h6199-0011";
      objects.set(`${prefix}.scenes`, { type: "channel" });
      objects.set(`${prefix}.scenes.scene_speed`, { type: "state" });
      objects.set(`${prefix}.scenes.stale_dropdown`, { type: "state" });
      await sm.cleanupCloudOwnedStates(prefix, [], new Set(["scenes.scene_speed"]));
      const deleted = calls.filter(c => c.method === "delObjectAsync").map(c => c.args[0]);
      expect(deleted).not.toContain(`${prefix}.scenes.scene_speed`);
      expect(deleted).toContain(`${prefix}.scenes.stale_dropdown`);
    });

    it("a stale datapoint the user's deletion option keeps, keeps its channel too", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      (adapter.config as Record<string, unknown>).deleteRecordedStates = false;
      const sm = new StateManager(adapter as never, registry);
      const prefix = "devices.h6160-0011";
      objects.set(`${prefix}.scenes`, { type: "channel", common: {} });
      objects.set(`${prefix}.scenes.stale_dropdown`, {
        type: "state",
        common: { custom: { "influxdb.0": { enabled: true } } },
      });
      expect(await sm.cleanupCloudOwnedStates(prefix, [])).toBe(0);
      expect(calls.filter(c => c.method === "delObjectAsync")).toEqual([]);
    });

    it("does not delete the control channel object while LAN states survive under it (L9)", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const prefix = "devices.h6160-0011";
      objects.set(`${prefix}.control`, { type: "channel" });
      objects.set(`${prefix}.control.colorRgb`, { type: "state" }); // LAN — skipped by cloud cleanup
      objects.set(`${prefix}.control.power`, { type: "state" }); // LAN — skipped
      objects.set(`${prefix}.control.gradient_toggle`, { type: "state" }); // cloud-owned, now stale
      // Empty cloudStateDefs → gradient_toggle is stale (removed); colorRgb/power are LAN survivors.
      await sm.cleanupCloudOwnedStates(prefix, []);
      const deleted = calls.filter(c => c.method === "delObjectAsync").map(c => c.args[0]);
      expect(deleted).toContain(`${prefix}.control.gradient_toggle`); // stale cloud state removed
      expect(deleted).not.toContain(`${prefix}.control`); // channel object preserved (LAN states live)
    });

    it("sweeps a leftover sensor.online while real sensor readings survive", async () => {
      // SYNTHETIC_STATE_META doubles as the "leave it alone" list for this
      // sweep. It used to carry an `online` entry that nothing could ever
      // create — the cloud-value translator has no `online` branch — so the
      // only thing the entry still did was make a `sensor.online` from an old
      // install permanently unremovable. Reachability belongs in `info.online`.
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const prefix = "devices.h5179-3c1b";
      objects.set(`${prefix}.sensor`, { type: "channel" });
      objects.set(`${prefix}.sensor.online`, { type: "state" }); // leftover, no longer synthetic
      objects.set(`${prefix}.sensor.temperature`, { type: "state" }); // real reading — foreign-owned
      await sm.cleanupCloudOwnedStates(prefix, []);
      const deleted = calls.filter(c => c.method === "delObjectAsync").map(c => c.args[0]);
      expect(deleted).toContain(`${prefix}.sensor.online`);
      expect(deleted).not.toContain(`${prefix}.sensor.temperature`);
      expect(deleted).not.toContain(`${prefix}.sensor`);
    });
  });

  describe("a setpoint and a reading sharing an id (audit C12)", () => {
    it("each value lands in its own channel, whatever the channel map holds", async () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const prefix = "devices.h7141-0a0b";
      // Both defs built — the map keeps ONE channel per id, the last one.
      await sm.createCloudStates(
        createTestDevice({ sku: "H7141", deviceId: "AABBCCDDEEFF0A0B" }),
        [
          { id: "humidity", name: "Target", type: "number", role: "level.humidity", write: true, channel: "control" },
          { id: "humidity", name: "Reading", type: "number", role: "value.humidity", write: false, channel: "sensor" },
        ] as StateDefinition[],
        0,
      );
      expect(sm.resolveStatePath(prefix, "humidity", "control")).toBe(`${prefix}.control.humidity`);
      expect(sm.resolveStatePath(prefix, "humidity", "sensor")).toBe(`${prefix}.sensor.humidity`);
    });

    it("a setpoint value is no synthetic reading — it creates no sensor.humidity next to it", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const prefix = "devices.h7141-0c0d";
      // Only the setpoint exists (range/humidity) — no reading was ever declared.
      await sm.createCloudStates(
        createTestDevice({ sku: "H7141", deviceId: "AABBCCDDEEFF0C0D" }),
        [
          { id: "humidity", name: "Target", type: "number", role: "level.humidity", write: true, channel: "control" },
        ] as StateDefinition[],
        0,
      );
      await sm.ensureSyntheticStateObject(prefix, "humidity", "control");
      expect(objects.has(`${prefix}.sensor.humidity`)).toBe(false);
      expect(sm.resolveStatePath(prefix, "humidity")).toBe(`${prefix}.control.humidity`);
    });
  });

  describe("the projector channels (H7073, issue #91)", () => {
    const def = (channel: string): StateDefinition =>
      ({ id: "power", name: channel, type: "boolean", role: "switch", write: true, channel }) as StateDefinition;

    it("a power value without a channel stays the lamp's, whatever the laser and the aurora call theirs", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const device = createTestDevice({ sku: "H7073", deviceId: "AABBCCDDEEFF0091" });
      await sm.createCloudStates(device, [def("control"), def("laser"), def("aurora")], 0);
      const prefix = "devices.h7073-0091";
      expect(sm.resolveStatePath(prefix, "power")).toBe(`${prefix}.control.power`);
      const nameOf = (id: string): unknown => (objects.get(id)?.common as { name?: unknown } | undefined)?.name;
      expect(nameOf(`${prefix}.laser`)).toEqual({ en: "channelLaser", de: "channelLaser_de" });
      expect(nameOf(`${prefix}.aurora`)).toEqual({ en: "channelAurora", de: "channelAurora_de" });
    });

    it("both channels go when the definitions no longer carry them", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const prefix = "devices.h7073-0091";
      for (const channel of ["laser", "aurora"]) {
        objects.set(`${prefix}.${channel}`, { type: "channel" });
        objects.set(`${prefix}.${channel}.power`, { type: "state" });
      }
      await sm.cleanupCloudOwnedStates(prefix, []);
      const deleted = calls.filter(c => c.method === "delObjectAsync").map(c => c.args[0]);
      expect(deleted).toEqual(expect.arrayContaining([`${prefix}.laser`, `${prefix}.aurora`]));
    });
  });

  describe("the effects of a light (catalog quirk effects)", () => {
    const withEffects = new DeviceRegistry({
      data: {
        devices: {
          H612F: { name: "Strip", type: "light", status: "seed", quirks: { effects: "h1a42", effectLeds: 12 } },
        },
      } as never,
    });
    const strip = (extra: Partial<GoveeDevice> = {}): GoveeDevice =>
      createTestDevice({ sku: "H612F", deviceId: "AABBCCDDEEFF612F", lanIp: undefined, ...extra });
    const effectObjects = (objects: Map<string, unknown>, prefix: string): string[] =>
      [...objects.keys()].filter(key => key.startsWith(`${prefix}.effects`)).sort();

    it("come with an address in the network or with a Govee account, in their own channel", async () => {
      for (const [device, account, there] of [
        [strip(), false, false],
        [strip(), true, true],
        [strip({ lanIp: "192.168.1.61" }), false, true],
      ] as const) {
        const { adapter, objects } = createMockAdapter();
        const sm = new StateManager(adapter as never, withEffects);
        await sm.createEffectStates(device, account);
        const prefix = `${sm.devicePrefix(device)}.effects`;
        expect(effectObjects(objects, sm.devicePrefix(device))).toEqual(
          there
            ? [
                prefix,
                ...["command", "effect", "effect_background", "effect_colors", "effect_speed"].map(
                  key => `${prefix}.${key}`,
                ),
              ]
            : [],
        );
      }
    });

    it("a model that takes them on one way only gets them once that way is there (H60A6: the account)", async () => {
      const lan = { lanIp: "192.168.1.61" };
      for (const [quirks, extra, account, there] of [
        [{ brokenLanFrames: true }, lan, false, 0],
        [{ brokenLanFrames: true }, {}, false, 0],
        [{ brokenLanFrames: true }, {}, true, 6],
        [{ brokenLanFrames: true }, lan, true, 6],
        [{ brokenBrokerCommands: true }, {}, true, 0],
        [{ brokenBrokerCommands: true }, lan, false, 6],
        [{ brokenBrokerCommands: true }, lan, true, 6],
      ] as const) {
        const oneWay = new DeviceRegistry({
          data: {
            devices: {
              H612F: {
                name: "Strip",
                type: "light",
                status: "seed",
                quirks: { effects: "h1a42", effectLeds: 12, ...quirks },
              },
            },
          } as never,
        });
        const { adapter, objects } = createMockAdapter();
        const sm = new StateManager(adapter as never, oneWay);
        await sm.createEffectStates(strip(extra), account);
        expect(effectObjects(objects, sm.devicePrefix(strip())), JSON.stringify([quirks, extra, account])).toHaveLength(
          there,
        );
      }
    });

    it("a model without effects gets none", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.createEffectStates(strip({ lanIp: "192.168.1.61" }), true);
      expect([...objects.keys()]).toEqual([]);
    });

    it("stay when the light is not found at a later start and through the next Cloud build", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, withEffects);
      await sm.createEffectStates(strip({ lanIp: "192.168.1.61" }), false);
      const before = effectObjects(objects, sm.devicePrefix(strip()));
      await sm.createEffectStates(strip(), false);
      await createAllStatesForTest(sm, strip(), []);
      expect(effectObjects(objects, sm.devicePrefix(strip()))).toEqual(before);
      expect(before).toHaveLength(6);
    });
  });

  describe("migration of the LAN colour-temperature limits (2.40.0, M7)", () => {
    it("an existing 2000/9000 object takes the declared 2200/6500 on the next LAN build", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({
        sku: "H6076",
        deviceId: "AABBCCDDEEFF6076",
        lanIp: "192.168.1.60",
        // issue-44-h6076-diag.json.txt
        capabilities: [
          {
            type: "devices.capabilities.color_setting",
            instance: "colorTemperatureK",
            parameters: { dataType: "INTEGER", range: { min: 2200, max: 6500, precision: 1 } },
          },
        ] as GoveeDevice["capabilities"],
      });
      const ctId = `${sm.devicePrefix(dev)}.control.color_temperature`;
      objects.set(ctId, { type: "state", common: { min: 2000, max: 9000, def: 2000 }, native: {} });
      await sm.createLanStates(dev);
      const common = (objects.get(ctId) as { common: { min: number; max: number } }).common;
      expect({ min: common.min, max: common.max }).toEqual({ min: 2200, max: 6500 });
    });
  });

  describe("migration of renamed Cloud-owned datapoints (2.40.0)", () => {
    it("the old CO2 ids leave on the next Cloud rebuild, sensor.co2 stays (C14/N20)", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const prefix = "devices.h5140-0a0b";
      objects.set(`${prefix}.sensor`, { type: "channel" });
      objects.set(`${prefix}.sensor.carbon_dioxide_concentration`, { type: "state" }); // up to 2.39.x
      objects.set(`${prefix}.sensor.co2concentration`, { type: "state" }); // up to 2.39.x
      objects.set(`${prefix}.sensor.co2`, { type: "state" });
      const defs = mapCapabilities(
        [{ type: "devices.capabilities.property", instance: "carbonDioxideConcentration" }],
        adapter.log as never,
      );
      expect(defs.map(d => d.id)).toEqual(["co2"]);
      await sm.cleanupCloudOwnedStates(prefix, defs);
      const deleted = calls.filter(c => c.method === "delObjectAsync").map(c => c.args[0]);
      expect(deleted).toContain(`${prefix}.sensor.carbon_dioxide_concentration`);
      expect(deleted).toContain(`${prefix}.sensor.co2concentration`);
      expect(deleted).not.toContain(`${prefix}.sensor.co2`);
    });
  });

  describe("cleanupPseudoGroupOrphansOnce", () => {
    it("deletes a leftover devices.samemodegroup_* tree but leaves real devices untouched", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      // Orphan pseudo-device left by a build that merged a SameModeGroup verbatim.
      objects.set("devices.samemodegroup_9100", { type: "device" });
      objects.set("devices.samemodegroup_9100.control", { type: "channel" });
      objects.set("devices.samemodegroup_9100.control.power", { type: "state" });
      // A real device that must survive.
      objects.set("devices.h6160-0011", { type: "device" });
      objects.set("devices.h6160-0011.control.power", { type: "state" });

      const removed = await sm.cleanupPseudoGroupOrphansOnce();

      const deleted = calls.filter(c => c.method === "delObjectAsync").map(c => c.args[0]);
      expect(deleted).toContain("devices.samemodegroup_9100");
      expect(deleted).not.toContain("devices.h6160-0011");
      expect(removed).toEqual(["devices.samemodegroup_9100"]);
    });

    it("deletes a leftover devices.dreamviewscenic_* tree too (M6)", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      objects.set("devices.dreamviewscenic_9200", { type: "device" });
      objects.set("devices.dreamviewscenic_9200.control.power", { type: "state" });
      objects.set("devices.h6160-0011", { type: "device" });
      const removed = await sm.cleanupPseudoGroupOrphansOnce();
      expect(removed).toEqual(["devices.dreamviewscenic_9200"]);
      expect(calls.filter(c => c.method === "delObjectAsync").map(c => c.args[0])).not.toContain("devices.h6160-0011");
    });

    it("is a no-op on a clean install (no samemodegroup objects)", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      objects.set("devices.h6160-0011", { type: "device" });

      const removed = await sm.cleanupPseudoGroupOrphansOnce();

      expect(removed).toEqual([]);
      expect(calls.some(c => c.method === "delObjectAsync")).toBe(false);
    });
  });

  describe("createInfoStates — gateway-connected sensors", () => {
    it("a gateway sensor gets info.gateway and never an (empty) info.ip", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({
        sku: "H5109",
        deviceId: "AA:BB:CC:DD:00:00:00:15:FF:FF:00:14:FF:FF:00:1A",
        type: "devices.types.thermometer",
        lanIp: undefined,
        gateway: "H5042 (ihoment_H5042_C0DE)",
      });
      const prefix = sm.devicePrefix(dev);
      await sm.createInfoStates(dev);
      expect(objects.has(`${prefix}.info.gateway`)).toBe(true);
      expect(objects.has(`${prefix}.info.ip`)).toBe(false);
    });

    it("removes a leftover info.ip when a device becomes gateway-connected — exactly once, no re-toggle", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({
        sku: "H5109",
        deviceId: "AA:BB:CC:DD:00:00:00:15:FF:FF:00:14:FF:FF:00:1A",
        type: "devices.types.thermometer",
        lanIp: undefined,
      });
      const prefix = sm.devicePrefix(dev);
      // First run as a plain sensor → info.ip exists, no info.gateway yet.
      await sm.createInfoStates(dev);
      expect(objects.has(`${prefix}.info.ip`)).toBe(true);
      expect(objects.has(`${prefix}.info.gateway`)).toBe(false);
      // Now it's discovered behind a gateway.
      dev.gateway = "H5042 (ihoment_H5042_C0DE)";
      await sm.createInfoStates(dev);
      expect(objects.has(`${prefix}.info.gateway`)).toBe(true);
      expect(objects.has(`${prefix}.info.ip`)).toBe(false);
      const delIpCount = (): number =>
        calls.filter(c => c.method === "delObjectAsync" && c.args[0] === `${prefix}.info.ip`).length;
      expect(delIpCount()).toBe(1);
      // Idempotence: a third pass must not toggle the object tree again.
      await sm.createInfoStates(dev);
      expect(delIpCount()).toBe(1);
      expect(objects.has(`${prefix}.info.gateway`)).toBe(true);
    });

    it("a normal device keeps info.ip and gets no info.gateway", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({ sku: "H6160", lanIp: "192.168.1.50" });
      const prefix = sm.devicePrefix(dev);
      await sm.createInfoStates(dev);
      expect(objects.has(`${prefix}.info.ip`)).toBe(true);
      expect(objects.has(`${prefix}.info.gateway`)).toBe(false);
    });
  });

  describe("removeSyntheticStateOnce", () => {
    it("deletes an existing phantom humidity object exactly once (#31)", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const path = "devices.h5109-1a.sensor.humidity"; // inferChannelFromStateId → "sensor"
      objects.set(path, { type: "state", common: {}, native: {} });

      await sm.removeSyntheticStateOnce("devices.h5109-1a", "humidity");
      expect(objects.has(path)).toBe(false); // datapoint actually disappears
      expect(calls.filter(c => c.method === "delObjectAsync" && c.args[0] === path)).toHaveLength(1);

      // Once-guard: a repeat call skips even the existence-check (no per-poll round-trip)
      await sm.removeSyntheticStateOnce("devices.h5109-1a", "humidity");
      expect(listReads(calls, path)).toBe(1);
      expect(calls.filter(c => c.method === "delObjectAsync" && c.args[0] === path)).toHaveLength(1);
    });

    it("is a silent no-op when the state never existed (fresh install)", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.removeSyntheticStateOnce("devices.h5109-1a", "humidity");
      expect(calls.some(c => c.method === "delObjectAsync")).toBe(false);
    });
  });

  describe("removeInfoStateOnce", () => {
    it("deletes an info field once and then never asks again in this run", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const id = "devices.h5109-001a.info.ip";
      objects.set(id, { type: "state", common: {}, native: {} });
      await sm.removeInfoStateOnce("devices.h5109-001a", "ip");
      expect(objects.has(id)).toBe(false);
      await sm.removeInfoStateOnce("devices.h5109-001a", "ip");
      expect(listReads(calls, id)).toBe(1);
    });
  });

  describe("migrateLegacyColorStateIds (B2 hard-cut)", () => {
    it("deletes the legacy camelCase colour objects for a device (existence-checked)", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const device = createTestDevice();
      const prefix = sm.devicePrefix(device);
      objects.set(`${prefix}.control.colorRgb`, { type: "state" });
      objects.set(`${prefix}.control.colorTemperature`, { type: "state" });

      await sm.migrateLegacyColorStateIds(device);
      expect(objects.has(`${prefix}.control.colorRgb`)).toBe(false);
      expect(objects.has(`${prefix}.control.colorTemperature`)).toBe(false);
    });

    it("covers group prefixes too — groups carry fan-out colour states", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const group = createTestDevice({ sku: "BaseGroup", deviceId: "1311" });
      const prefix = sm.devicePrefix(group); // groups.basegroup_...
      objects.set(`${prefix}.control.colorRgb`, { type: "state" });
      await sm.migrateLegacyColorStateIds(group);
      expect(objects.has(`${prefix}.control.colorRgb`)).toBe(false);
    });

    it("is a no-op on fresh installs (no legacy camelCase objects)", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.migrateLegacyColorStateIds(createTestDevice());
      expect(calls.some(c => c.method === "delObjectAsync")).toBe(false);
    });
  });

  describe("devicePrefix", () => {
    it("should generate prefix from SKU + last 4 hex chars of device ID", () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({ sku: "H61BE", deviceId: "AA:BB:CC:DD:EE:FF:1D:6F" });
      expect(sm.devicePrefix(dev)).toBe("devices.h61be-1d6f");
    });

    it("should put BaseGroup under groups/ folder", () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({ sku: "BaseGroup", deviceId: "1280" });
      expect(sm.devicePrefix(dev)).toBe("groups.basegroup-1280");
    });

    it("should sanitize special characters in SKU", () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({ sku: "H6-XY.Z", deviceId: "ABCD" });
      expect(sm.devicePrefix(dev)).toBe("devices.h6-xy-z-abcd");
    });

    it("should handle device ID with colons", () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({ deviceId: "AA:BB:CC:DD:EE:FF:52:5F" });
      expect(sm.devicePrefix(dev)).toBe("devices.h6160-525f");
    });

    it("gives two devices of one SKU whose ids end alike two trees (3.0.0)", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const first = createTestDevice({ deviceId: "AA:BB:CC:DD:EE:FF:52:5F", name: "First" });
      const second = createTestDevice({ deviceId: "11:22:33:44:55:66:52:5F", name: "Second" });
      await sm.createInfoStates(first);
      await sm.createInfoStates(second);
      expect(sm.devicePrefix(first)).toBe("devices.h6160-525f");
      expect(sm.devicePrefix(second)).toBe("devices.h6160-112233445566525f");
      expect((objects.get("devices.h6160-525f") as { common: { name: string } }).common.name).toBe("First");
      expect((objects.get("devices.h6160-112233445566525f") as { common: { name: string } }).common.name).toBe(
        "Second",
      );
    });

    it("marks every device object with the id rule it was given its id under", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.createInfoStates(createTestDevice({ deviceId: "AA:BB:CC:DD:EE:FF:52:5F" }));
      expect((objects.get("devices.h6160-525f") as { native: Record<string, unknown> }).native).toMatchObject({
        sku: "H6160",
        deviceId: "AA:BB:CC:DD:EE:FF:52:5F",
        idScheme: 3,
      });
    });

    it("leaves a tree a failed move kept under its old id unmarked — the next start moves it (M8, 3.1.0)", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      sm.deviceIds.keepUnmoved("H6160", "AA:BB:CC:DD:EE:FF:52:5F", "devices.h6160_525f", "devices.h6160-525f");
      const device = createTestDevice({ deviceId: "AA:BB:CC:DD:EE:FF:52:5F" });
      await sm.createInfoStates(device);
      expect(sm.devicePrefix(device)).toBe("devices.h6160_525f");
      const native = (objects.get("devices.h6160_525f") as { native: Record<string, unknown> }).native;
      expect(native).toMatchObject({ sku: "H6160", deviceId: "AA:BB:CC:DD:EE:FF:52:5F" });
      expect(native).not.toHaveProperty("idScheme");
    });

    it("the cleanup keeps every tree of a move that is not through, and removes the others", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const native = { sku: "H6160", deviceId: "AA:BB:CC:DD:EE:FF:52:5F" };
      for (const id of ["devices.h6160_525f", "devices.h6160-525f", "devices.h61be_0011", "devices.h6199-0022"]) {
        objects.set(id, { type: "device", common: { name: id }, native });
      }
      // one device under its old id with the beginning of its move, one leftover beside a complete tree
      sm.deviceIds.keepUnmoved("H6160", "AA:BB:CC:DD:EE:FF:52:5F", "devices.h6160_525f", "devices.h6160-525f");
      sm.deviceIds.reserve("devices.h61be_0011");

      await sm.cleanupDevices([createTestDevice({ deviceId: "AA:BB:CC:DD:EE:FF:52:5F" })]);

      expect([...objects.keys()]).toEqual(["devices.h6160_525f", "devices.h6160-525f", "devices.h61be_0011"]);
    });

    it("frees the id of a device whose tree the cleanup removed", async () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const gone = createTestDevice({ deviceId: "AA:BB:CC:DD:EE:FF:52:5F" });
      await sm.createInfoStates(gone);
      await sm.cleanupDevices([]);
      const next = createTestDevice({ deviceId: "11:22:33:44:55:66:52:5F" });
      expect(sm.devicePrefix(next)).toBe("devices.h6160-525f");
    });
  });

  describe("repairCommonStatesIfBuggy (React #31 guard)", () => {
    it("a build that runs on while the instance is stopping repairs nothing either (fleet suite D4)", async () => {
      const { adapter, objects, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry, () => true);
      objects.set("devices.h6160-0011.scenes.light_scene", {
        type: "state",
        common: { name: "Scene", type: "string", role: "text", states: { 0: { en: "none" }, 9: { en: "stale" } } },
        native: {},
      });

      await createAllStatesForTest(sm, createTestDevice(), [
        {
          id: "light_scene",
          name: "Scene",
          type: "string",
          role: "text",
          write: true,
          channel: "scenes",
          capabilityType: "devices.capabilities.dynamic_scene",
          capabilityInstance: "lightScene",
          states: { 0: "---", 1: "Aurora" },
          def: "0",
        },
      ]);

      expect(calls.filter(c => /^(extend|set|del)/.test(c.method))).toEqual([]);
    });

    it("replaces a persisted buggy states map COMPLETELY — stale keys with i18n-object values must not survive", async () => {
      const { adapter, objects, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      // Persisted object from an old release: values are translation OBJECTS
      // (pre-v2.8.4 tLabel output) and it carries a stale key "9" that the
      // fresh map no longer contains. extendObject deep-merge would fix "0"
      // and "1" but leave "9" as an object → Admin still crashes (React #31).
      objects.set("devices.h6160-0011.scenes.light_scene", {
        type: "state",
        common: {
          name: "Scene",
          type: "mixed",
          role: "state",
          states: {
            0: { en: "none", de: "keine" },
            1: { en: "Aurora", de: "Aurora" },
            9: { en: "stale entry", de: "alter Eintrag" },
          },
        },
        native: {},
      });

      const fresh: Record<string, string> = { 0: "---", 1: "Aurora" };
      await createAllStatesForTest(sm, dev, [
        {
          id: "light_scene",
          name: "Scene",
          type: "mixed",
          role: "state",
          write: true,
          channel: "scenes",
          capabilityType: "devices.capabilities.dynamic_scene",
          capabilityInstance: "lightScene",
          states: fresh,
          def: "0",
        },
      ]);

      const obj = objects.get("devices.h6160-0011.scenes.light_scene") as {
        common: { states: Record<string, unknown> };
      };
      // The postcondition of the repair: the persisted map is EXACTLY the
      // fresh plain-string map — no stale keys, no object values.
      expect(obj.common.states).toEqual(fresh);
      for (const v of Object.values(obj.common.states)) {
        expect(typeof v).toBe("string");
      }
      // Mechanism pin — the fleet form since 2026-09-12: read back, correct the
      // map, write the object WHOLE with `setForeignObject` (full id), one
      // write. The object is NEVER deleted: in js-controller 7.2.2 deleting a
      // `state` object also drops its VALUE (`delForeignState`) and every enum
      // membership (`removeIdFromAllEnums`), which a dropdown repair has no
      // business doing. `setObject` stays out too (repochecker S5054).
      const repairPath = "devices.h6160-0011.scenes.light_scene";
      expect(calls.some(c => c.method === "delObjectAsync" && c.args[0] === repairPath)).toBe(false);
      expect(calls.some(c => c.method === "delStateAsync" && c.args[0] === repairPath)).toBe(false);
      expect(calls.filter(c => c.method === "setObject")).toHaveLength(0);
      const whole = calls.filter(c => c.method === "setForeignObject" && c.args[0] === `govee-smart.0.${repairPath}`);
      expect(whole).toHaveLength(1);
      // What the whole write must carry over: the recording config and the name.
      const written = whole[0]?.args[1] as { common: { custom?: unknown; name?: unknown } };
      expect(written.common.name).toBe("Scene");
    });

    it("heals a map a former release left at null", async () => {
      // 2.38.0 shipped a two-write repair that cleared the map first; a restart
      // between its writes could leave `common.states: null` behind. Such a map
      // still heals: the caller writes the definition BEFORE the repair looks,
      // and merging an object over a non-object replaces it wholesale.
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      objects.set("devices.h6160-0011.scenes.light_scene", {
        type: "state",
        common: { name: "Scene", type: "mixed", role: "state", states: null },
        native: {},
      });

      const fresh: Record<string, string> = { 0: "---", 1: "Aurora" };
      await createAllStatesForTest(sm, dev, [
        {
          id: "light_scene",
          name: "Scene",
          type: "mixed",
          role: "state",
          write: true,
          channel: "scenes",
          capabilityType: "devices.capabilities.dynamic_scene",
          capabilityInstance: "lightScene",
          states: fresh,
          def: "0",
        },
      ]);

      const obj = objects.get("devices.h6160-0011.scenes.light_scene") as {
        common: { states: Record<string, unknown> };
      };
      expect(obj.common.states).toEqual(fresh);
    });

    it("does not rewrite healthy plain-string maps", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      const fresh: Record<string, string> = { 0: "---", 1: "Aurora" };
      await createAllStatesForTest(sm, dev, [
        {
          id: "light_scene",
          name: "Scene",
          type: "mixed",
          role: "state",
          write: true,
          channel: "scenes",
          capabilityType: "devices.capabilities.dynamic_scene",
          capabilityInstance: "lightScene",
          states: fresh,
          def: "0",
        },
      ]);
      // Healthy plain-string map → the repair returns early: nothing clears the
      // map, nothing deletes the object, no setObject.
      const repairPath = "devices.h6160-0011.scenes.light_scene";
      expect(calls.filter(c => c.method === "setObject")).toHaveLength(0);
      expect(calls.some(c => c.method === "delObjectAsync" && c.args[0] === repairPath)).toBe(false);
      expect(calls.some(c => c.method === "setForeignObject")).toBe(false);
    });

    // A scene list can SHRINK (Govee withdraws a scene, or a device's real
    // answer is shorter than what an older release cached). extendObject
    // deep-merges, so the withdrawn keys would survive as phantom options that
    // resolve to nothing when written. The whole-write path exists for
    // exactly this — but it must never be triggered by the early build of a
    // start-up, which carries `{0: "---"}` before the scene job has run: that
    // would wipe last session's list for the whole session whenever the job
    // then fails (issue #46 analysis, 2026-09-22).
    it("replaces the map whole when a persisted key is missing from a REAL fresh map — no phantom option survives a shrink", async () => {
      const { adapter, objects, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      objects.set("devices.h6160-0011.scenes.light_scene", {
        type: "state",
        common: { name: "Scene", type: "mixed", role: "state", states: { 0: "---", 1: "Aurora", 2: "Sunrise" } },
        native: {},
      });

      const fresh: Record<string, string> = { 0: "---", 1: "Aurora" };
      await createAllStatesForTest(sm, dev, [
        {
          id: "light_scene",
          name: "Scene",
          type: "mixed",
          role: "state",
          write: true,
          channel: "scenes",
          capabilityType: "devices.capabilities.dynamic_scene",
          capabilityInstance: "lightScene",
          states: fresh,
          def: "0",
        },
      ]);

      const obj = objects.get("devices.h6160-0011.scenes.light_scene") as {
        common: { states: Record<string, unknown> };
      };
      expect(obj.common.states).toEqual(fresh);
      const repairPath = "devices.h6160-0011.scenes.light_scene";
      const whole = calls.filter(c => c.method === "setForeignObject" && c.args[0] === `govee-smart.0.${repairPath}`);
      expect(whole).toHaveLength(1);
      expect(calls.some(c => c.method === "delObjectAsync" && c.args[0] === repairPath)).toBe(false);
    });

    it("never lets the early '---'-only build wipe a filled map — the late scene job fills it, a failed job must not empty it", async () => {
      const { adapter, objects, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      const filled = { 0: "---", 1: "Aurora", 2: "Sunrise" };
      objects.set("devices.h6160-0011.scenes.light_scene", {
        type: "state",
        common: { name: "Scene", type: "mixed", role: "state", states: { ...filled } },
        native: {},
      });

      await createAllStatesForTest(sm, dev, [
        {
          id: "light_scene",
          name: "Scene",
          type: "mixed",
          role: "state",
          write: true,
          channel: "scenes",
          capabilityType: "devices.capabilities.dynamic_scene",
          capabilityInstance: "lightScene",
          states: { 0: "---" },
          def: "0",
        },
      ]);

      const obj = objects.get("devices.h6160-0011.scenes.light_scene") as {
        common: { states: Record<string, unknown> };
      };
      expect(obj.common.states).toEqual(filled);
      expect(calls.some(c => c.method === "setForeignObject")).toBe(false);
    });
  });

  describe("createDeviceStates", () => {
    it("should create device, info channel, and info states", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      await createAllStatesForTest(sm, dev, []);

      // Device object
      expect(objects.has("devices.h6160-0011")).toBe(true);
      // Info channel
      expect(objects.has("devices.h6160-0011.info")).toBe(true);
      // Info states
      expect(objects.has("devices.h6160-0011.info.name")).toBe(true);
      expect(objects.has("devices.h6160-0011.info.model")).toBe(true);
      expect(objects.has("devices.h6160-0011.info.serial")).toBe(true);
      expect(objects.has("devices.h6160-0011.info.online")).toBe(true);
      expect(objects.has("devices.h6160-0011.info.ip")).toBe(true);
    });

    it("info.name/model/serial carry the catalog roles — also on an existing tree with `text` (B10)", async () => {
      const { adapter, objects } = createMockAdapter();
      // An installation from before 2.40.0: the three datapoints exist with role text.
      for (const id of ["name", "model", "serial"]) {
        objects.set(`devices.h6160-0011.info.${id}`, {
          type: "state",
          common: { name: id, type: "string", role: "text", read: true, write: false },
          native: {},
        });
      }
      const sm = new StateManager(adapter as never, registry);
      await createAllStatesForTest(sm, createTestDevice(), []);
      const role = (id: string): unknown =>
        (objects.get(`devices.h6160-0011.info.${id}`) as { common: { role: string } }).common.role;
      expect(role("name")).toBe("info.name");
      expect(role("model")).toBe("info.model");
      expect(role("serial")).toBe("info.serial");
    });

    it("should set info state values from device", async () => {
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({ name: "Living Room", sku: "H612F", lanIp: "10.0.0.5" });

      await createAllStatesForTest(sm, dev, []);

      expect(states.get("devices.h612f-0011.info.name")).toMatchObject({ val: "Living Room" });
      expect(states.get("devices.h612f-0011.info.model")).toMatchObject({ val: "H612F" });
      expect(states.get("devices.h612f-0011.info.ip")).toMatchObject({ val: "10.0.0.5" });
      expect(states.get("devices.h612f-0011.info.online")).toMatchObject({ val: true });
    });

    it("should create control channel and states from definitions", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      await createAllStatesForTest(sm, dev, basicControlDefs());

      expect(objects.has("devices.h6160-0011.control")).toBe(true);
      expect(objects.has("devices.h6160-0011.control.power")).toBe(true);
      expect(objects.has("devices.h6160-0011.control.brightness")).toBe(true);
    });

    it("should set native capabilityType/Instance on LAN-default control states", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      // power/brightness/colorRgb/colorTemperature are LAN-default — createLanStates
      // writes them with capabilityType:"lan" regardless of what basicControlDefs says.
      // LAN-state-IDs are the LAN phase's territory.
      await createAllStatesForTest(sm, dev, basicControlDefs());

      const powerObj = objects.get("devices.h6160-0011.control.power") as Record<string, unknown>;
      const native = powerObj?.native as Record<string, unknown>;
      expect(native?.capabilityType).toBe("lan");
      expect(native?.capabilityInstance).toBe("powerSwitch");
    });

    it("should set default value only if no current value exists", async () => {
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      // First call: should set default
      await createAllStatesForTest(sm, dev, basicControlDefs());
      expect(states.get("devices.h6160-0011.control.power")).toMatchObject({ val: false });

      // Simulate user setting the value
      states.set("devices.h6160-0011.control.power", { val: true, ack: false } as ioBroker.State);

      // Second call: should NOT overwrite existing value
      await createAllStatesForTest(sm, dev, basicControlDefs());
      expect(states.get("devices.h6160-0011.control.power")).toMatchObject({ val: true });
    });

    it("a device report held during the start reaches the datapoints at release — merged, the later field wins", async () => {
      // the first LAN devStatus answer comes before statesReady; with the account broker the next ask is a minute away
      const { adapter, states, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      await createAllStatesForTest(sm, dev, basicControlDefs());
      sm.holdDeviceState(dev, { power: true, brightness: 80, colorRgb: null, colorTemperature: 4000 });
      sm.holdDeviceState(dev, { brightness: 50 });
      expect(states.get("devices.h6160-0011.control.color_rgb")).toMatchObject({ val: "#000000" });

      await sm.releaseHeldDeviceStates();

      expect(states.get("devices.h6160-0011.control.color_rgb")).toMatchObject({ val: null });
      expect(states.get("devices.h6160-0011.control.color_temperature")).toMatchObject({ val: 4000 });
      expect(states.get("devices.h6160-0011.control.brightness")).toMatchObject({ val: 50 });
      expect(states.get("devices.h6160-0011.control.power")).toMatchObject({ val: true });
      // released once: a second release asks the database for nothing
      const before = calls.length;
      await sm.releaseHeldDeviceStates();
      expect(calls.slice(before)).toEqual([]);
    });

    it("once the adapter is unloading a late report writes nothing — only the stop's offline markers go out", async () => {
      // fleet suite D4 (CI 39408072351): cloud answers that came in behind the unload callback still wrote control
      // states, info.online and groups.info.online — a write after the callback never reaches the database
      const { adapter, states, objects, calls } = createMockAdapter();
      let unloading = false;
      const sm = new StateManager(adapter as never, registry, () => unloading);
      const dev = createTestDevice();
      await createAllStatesForTest(sm, dev, basicControlDefs());
      objects.set("groups.info.online", { type: "state" });
      states.set("groups.info.online", { val: true, ack: true } as ioBroker.State);
      unloading = true;
      const before = calls.length;

      await sm.updateDeviceState(dev, { power: true, brightness: 80 });
      await sm.updateGroupsOnline(true);
      await sm.writeReadOnly("info.devicesOnline", 3);
      await createAllStatesForTest(sm, dev, basicControlDefs());
      const late = calls.slice(before).filter(c => c.method.startsWith("setState"));
      expect(late).toEqual([]);

      await sm.markAllOfflineAtStop();
      expect(states.get("groups.info.online")).toMatchObject({ val: false });
    });

    it("a tree built while the adapter is unloading seeds no default and syncs no manual segments", async () => {
      // fleet suite D4: the build of a NEW tree (no stored values yet) behind the unload callback still wrote the
      // defaults of its states and the manual-segment pair
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry, () => true);
      const dev = createTestDevice();
      dev.manualMode = true;
      dev.manualSegments = [0, 1];

      await createAllStatesForTest(sm, dev, basicControlDefs());
      await sm.createSegmentStates(dev, 2);

      expect(calls.filter(c => c.method.startsWith("setState"))).toEqual([]);
    });

    it("a rebuild keeps the null the device reported — the default is set only when the state is created", async () => {
      // GV-32: in colour-temperature mode the LAN answer writes color_rgb null; every later build (cloud list, library
      // load, sync) runs createLanStates again — it seeded the default #000000 back over the device's null.
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      await createAllStatesForTest(sm, dev, basicControlDefs());
      expect(states.get("devices.h6160-0011.control.color_rgb")).toMatchObject({ val: "#000000" });

      await sm.updateDeviceState(dev, { colorRgb: null, colorTemperature: 4000 });
      await createAllStatesForTest(sm, dev, basicControlDefs());

      expect(states.get("devices.h6160-0011.control.color_rgb")).toMatchObject({ val: null });
      expect(states.get("devices.h6160-0011.control.color_temperature")).toMatchObject({ val: 4000 });
    });

    it("should not create control channel for sensor (no lanIp, no caps)", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      // Sensor-style device: no lanIp + no caps → no LAN-phase states + no
      // Cloud-derived control states either. control channel stays empty.
      const dev = createTestDevice({ lanIp: undefined, type: "devices.types.thermometer" });

      await createAllStatesForTest(sm, dev, []);

      expect(objects.has("devices.h6160-0011.control")).toBe(false);
    });

    it("should include unit, min, max, states in common", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      const defs: StateDefinition[] = [
        {
          id: "brightness",
          name: "Brightness",
          type: "number",
          role: "level.dimmer",
          write: true,
          min: 0,
          max: 100,
          unit: "%",
          def: 50,
          capabilityType: "range",
          capabilityInstance: "brightness",
        },
      ];

      await createAllStatesForTest(sm, dev, defs);

      const obj = objects.get("devices.h6160-0011.control.brightness") as Record<string, unknown>;
      const common = obj?.common as Record<string, unknown>;
      expect(common?.min).toBe(0);
      expect(common?.max).toBe(100);
      expect(common?.unit).toBe("%");
    });

    it("should route light_scene to scenes channel", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      const defs: StateDefinition[] = [
        {
          id: "light_scene",
          name: "Scene",
          type: "string",
          role: "text",
          write: true,
          states: { 0: "---", 1: "Sunset", 2: "Rainbow" },
          def: "0",
          capabilityType: "dynamic_scene",
          capabilityInstance: "lightScene",
          channel: "scenes",
        },
      ];

      await createAllStatesForTest(sm, dev, defs);

      // Must be in scenes channel, not control
      expect(objects.has("devices.h6160-0011.scenes")).toBe(true);
      expect(objects.has("devices.h6160-0011.scenes.light_scene")).toBe(true);
      expect(objects.has("devices.h6160-0011.control.light_scene")).toBe(false);

      const obj = objects.get("devices.h6160-0011.scenes.light_scene") as Record<string, unknown>;
      const common = obj?.common as Record<string, unknown>;
      const objStates = common?.states as Record<string, string>;
      expect(objStates?.["1"]).toBe("Sunset");
      expect(objStates?.["2"]).toBe("Rainbow");
    });

    it("should route music states to music channel", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      const defs: StateDefinition[] = [
        {
          id: "music_mode",
          name: "Music Mode",
          type: "string",
          role: "text",
          write: true,
          def: "0",
          capabilityType: "music_setting",
          capabilityInstance: "musicMode",
          channel: "music",
        },
        {
          id: "music_sensitivity",
          name: "Sensitivity",
          type: "number",
          role: "level",
          write: true,
          min: 0,
          max: 100,
          def: 100,
          capabilityType: "music_setting",
          capabilityInstance: "musicMode",
          channel: "music",
        },
      ];

      await createAllStatesForTest(sm, dev, defs);

      expect(objects.has("devices.h6160-0011.music")).toBe(true);
      expect(objects.has("devices.h6160-0011.music.music_mode")).toBe(true);
      expect(objects.has("devices.h6160-0011.music.music_sensitivity")).toBe(true);
      expect(objects.has("devices.h6160-0011.control.music_mode")).toBe(false);
    });

    it("should route snapshot states to snapshots channel", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      const defs: StateDefinition[] = [
        {
          id: "snapshot",
          name: "Snapshot",
          type: "string",
          role: "text",
          write: true,
          def: "0",
          capabilityType: "dynamic_scene",
          capabilityInstance: "snapshot",
          channel: "snapshots",
        },
        {
          id: "snapshot_local",
          name: "Local Snapshot",
          type: "string",
          role: "text",
          write: true,
          def: "0",
          capabilityType: "local",
          capabilityInstance: "snapshotLocal",
          channel: "snapshots",
        },
        {
          id: "snapshot_save",
          name: "Save",
          type: "string",
          role: "text",
          write: true,
          def: "",
          capabilityType: "local",
          capabilityInstance: "snapshotSave",
          channel: "snapshots",
        },
        {
          id: "snapshot_delete",
          name: "Delete",
          type: "string",
          role: "text",
          write: true,
          def: "",
          capabilityType: "local",
          capabilityInstance: "snapshotDelete",
          channel: "snapshots",
        },
      ];

      await createAllStatesForTest(sm, dev, defs);

      expect(objects.has("devices.h6160-0011.snapshots")).toBe(true);
      expect(objects.has("devices.h6160-0011.snapshots.snapshot")).toBe(true);
      expect(objects.has("devices.h6160-0011.snapshots.snapshot_local")).toBe(true);
      expect(objects.has("devices.h6160-0011.snapshots.snapshot_save")).toBe(true);
      expect(objects.has("devices.h6160-0011.snapshots.snapshot_delete")).toBe(true);
      expect(objects.has("devices.h6160-0011.control.snapshot")).toBe(false);
    });

    it("should create multiple channels simultaneously", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      const defs: StateDefinition[] = [
        ...basicControlDefs(),
        {
          id: "light_scene",
          name: "Scene",
          type: "string",
          role: "text",
          write: true,
          def: "0",
          capabilityType: "dynamic_scene",
          capabilityInstance: "lightScene",
          channel: "scenes",
        },
        {
          id: "music_mode",
          name: "Music",
          type: "string",
          role: "text",
          write: true,
          def: "0",
          capabilityType: "music_setting",
          capabilityInstance: "musicMode",
          channel: "music",
        },
        {
          id: "snapshot_save",
          name: "Save",
          type: "string",
          role: "text",
          write: true,
          def: "",
          capabilityType: "local",
          capabilityInstance: "snapshotSave",
          channel: "snapshots",
        },
      ];

      await createAllStatesForTest(sm, dev, defs);

      expect(objects.has("devices.h6160-0011.control")).toBe(true);
      expect(objects.has("devices.h6160-0011.scenes")).toBe(true);
      expect(objects.has("devices.h6160-0011.music")).toBe(true);
      expect(objects.has("devices.h6160-0011.snapshots")).toBe(true);
    });

    it("should set ip to empty string when no LAN IP", async () => {
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({ lanIp: undefined });

      await createAllStatesForTest(sm, dev, []);

      expect(states.get("devices.h6160-0011.info.ip")).toMatchObject({ val: "" });
    });

    it("keeps the stored ip of a device the LAN scan has not found again — a start on the cached list empties nothing", async () => {
      // fleet suite D6 (CI 39408072351): with a 500 from the Cloud the start built the tree from the cache, before the
      // LAN scan answered, and wrote info.ip = "" over the address the device had
      const { adapter, states } = createMockAdapter();
      states.set("devices.h6160-0011.info.ip", { val: "10.0.0.5", ack: true } as ioBroker.State);
      adapter.getStatesAsync = () =>
        Promise.resolve({ "govee-smart.0.devices.h6160-0011.info.ip": { val: "10.0.0.5", ack: true } });
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();

      await createAllStatesForTest(sm, createTestDevice({ lanIp: undefined }), []);

      expect(states.get("devices.h6160-0011.info.ip")).toMatchObject({ val: "10.0.0.5" });
    });

    it("keeps the stored ip when the start's bulk read failed — one read asks for it", async () => {
      const { adapter, states } = createMockAdapter();
      states.set("devices.h6160-0011.info.ip", { val: "10.0.0.5", ack: true } as ioBroker.State);
      adapter.getStatesAsync = () => Promise.reject(new Error("DB closed"));
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();

      await createAllStatesForTest(sm, createTestDevice({ lanIp: undefined }), []);

      expect(states.get("devices.h6160-0011.info.ip")).toMatchObject({ val: "10.0.0.5" });
    });

    it("a group's legacy cleanup asks once per run — a second build reads nothing (audit YAGNI-8)", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const group = createTestDevice({ sku: "BaseGroup", deviceId: "1280" });
      objects.set("groups.basegroup-1280.info.model", { type: "state" });
      await sm.createInfoStates(group);
      expect(objects.has("groups.basegroup-1280.info.model")).toBe(false);
      const reads = (): number => listReads(calls, "groups.basegroup-1280.info.model");
      expect(reads()).toBe(1);
      await sm.createInfoStates(group);
      expect(reads()).toBe(1);
    });

    it("gives a BaseGroup its own reachability, but no model/serial/ip", async () => {
      // fleet rule D08 device-reachable: every device shows whether it is reachable; krobi 2026-10-22: a group is
      // reachable while every member is
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({ sku: "BaseGroup", deviceId: "1280" });

      await createAllStatesForTest(sm, dev, []);

      expect(objects.has("groups.basegroup-1280.info.name")).toBe(true);
      expect(objects.get("groups.basegroup-1280.info.online")?.common).toMatchObject({
        type: "boolean",
        role: "indicator.reachable",
        write: false,
      });
      expect(objects.get("groups.basegroup-1280")?.common).toMatchObject({
        statusStates: { onlineId: "govee-smart.0.groups.basegroup-1280.info.online" },
      });
      expect(objects.has("groups.basegroup-1280.info.model")).toBe(false);
      expect(objects.has("groups.basegroup-1280.info.serial")).toBe(false);
      expect(objects.has("groups.basegroup-1280.info.ip")).toBe(false);
    });
  });

  describe("createGroupsOnlineState", () => {
    it("should create groups.info.online state", async () => {
      const { adapter, objects, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);

      await sm.createGroupsOnlineState(true);

      // The manifest folder `groups` is refreshed with the other manifest objects (main.ts), not here.
      expect(objects.has("groups.info")).toBe(true);
      expect(objects.has("groups.info.online")).toBe(true);
      expect(states.get("groups.info.online")).toMatchObject({ val: true });
    });

    it("should update groups online state", async () => {
      const { adapter, objects, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);

      await sm.createGroupsOnlineState(false);
      expect(states.get("groups.info.online")).toMatchObject({ val: false });

      // Simulate object exists for setStateIfExists
      objects.set("groups.info.online", { type: "state" });
      await sm.updateGroupsOnline(true);
      expect(states.get("groups.info.online")).toMatchObject({ val: true });
    });
  });

  describe("group members", () => {
    it("should create info.members for BaseGroup with groupMembers", async () => {
      const { adapter, objects, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({
        sku: "BaseGroup",
        deviceId: "6781311",
        name: "living",
        groupMembers: [
          { sku: "H61BE", deviceId: "AA:BB:CC:DD:EE:FF:52:5F" },
          { sku: "H61BC", deviceId: "AA:BB:CC:DD:EE:FF:1A:2B" },
        ],
      });

      await createAllStatesForTest(sm, dev, []);

      expect(objects.has("groups.basegroup-1311.info.members")).toBe(true);
      const val = states.get("groups.basegroup-1311.info.members");
      expect(val).toBeDefined();
      expect(val!.val).toBe("h61be-525f, h61bc-1a2b");
    });

    it("creates info.membersUnreachable with the group, before any reachability round", async () => {
      // Created lazily on the first round (≤ 20 s after start), the object made
      // the start tree of a group non-deterministic: the CI start proof saw it
      // in the previous release's inventory but not in the fresh one (2026-09-15).
      // The VALUE stays with the reachability round — nothing is claimed here.
      const { adapter, objects, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({
        sku: "BaseGroup",
        deviceId: "6781311",
        name: "living",
        groupMembers: [{ sku: "H61BE", deviceId: "AA:BB:CC:DD:EE:FF:52:5F" }],
      });

      await createAllStatesForTest(sm, dev, []);

      expect(objects.has("groups.basegroup-1311.info.membersUnreachable")).toBe(true);
      expect(states.get("groups.basegroup-1311.info.membersUnreachable")).toBeUndefined();
    });

    it("should create empty info.members for BaseGroup without groupMembers", async () => {
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({
        sku: "BaseGroup",
        deviceId: "6781280",
        name: "test group",
      });

      await createAllStatesForTest(sm, dev, []);

      const val = states.get("groups.basegroup-1280.info.members");
      expect(val).toBeDefined();
      expect(val!.val).toBe("");
    });

    it("should clean up legacy diagnostics + new diag channel for BaseGroup (when objects exist)", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({ sku: "BaseGroup", deviceId: "6781311" });
      // Pre-seed legacy objects to simulate an upgrade scenario — without
      // these, safeDeleteState's existence-probe would correctly skip the
      // delete-calls (no-op when object never existed).
      objects.set("groups.basegroup-1311.info.diagnostics_export", { type: "state", common: {} });
      objects.set("groups.basegroup-1311.info.diagnostics_result", { type: "state", common: {} });
      objects.set("groups.basegroup-1311.info.diagnostics_tier", { type: "state", common: {} });
      objects.set("groups.basegroup-1311.diag", { type: "channel", common: {} });

      await createAllStatesForTest(sm, dev, []);

      const delCalls = calls.filter(c => c.method === "delObjectAsync").map(c => c.args[0] as string);
      // Legacy v2.1.0 layout (info.diagnostics_*) — dropped via safeDeleteState
      expect(delCalls).toContain("groups.basegroup-1311.info.diagnostics_export");
      expect(delCalls).toContain("groups.basegroup-1311.info.diagnostics_result");
      expect(delCalls).toContain("groups.basegroup-1311.info.diagnostics_tier");
      // v2.1.1 layout — diag channel via direct delObjectAsync (recursive, no probe)
      expect(delCalls).toContain("groups.basegroup-1311.diag");
    });

    it("should NOT trigger del-calls on fresh install when legacy objects never existed (no WARN spam)", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({ sku: "BaseGroup", deviceId: "6781311" });

      // No pre-seeded objects — fresh install scenario
      await createAllStatesForTest(sm, dev, []);

      const delCalls = calls.filter(c => c.method === "delObjectAsync").map(c => c.args[0] as string);
      // the fleet's removal (object-removal.ts) reads first and deletes only what exists
      expect(delCalls.filter(id => id.startsWith("groups.basegroup-1311"))).toEqual([]);
      expect(listReads(calls, "groups.basegroup-1311.diag")).toBe(1);
    });
  });

  describe("updateGroupMembersUnreachable", () => {
    it("should create state and write unreachable list when members are offline", async () => {
      const { adapter, objects, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const group = createTestDevice({ sku: "BaseGroup", deviceId: "6781311" });
      // Genuinely unreachable: no LAN address, no LAN answer, nothing from the
      // cloud. `state.online = false` alone would leave the base fixture's LAN
      // stamps in place, and the resolver — which this method now asks, like
      // every other consumer — would rightly call that device reachable.
      const m1 = createTestDevice({
        sku: "H61BE",
        deviceId: "AABB0011",
        lanIp: undefined,
        lastLanReplyAt: undefined,
        lastLanSeenAt: undefined,
        state: { online: false },
      });
      const m2 = createTestDevice({ sku: "H61BC", deviceId: "CCDD2233", state: { online: true } });

      await sm.updateGroupMembersUnreachable(group, [m1, m2]);

      expect(objects.has("groups.basegroup-1311.info.membersUnreachable")).toBe(true);
      const val = states.get("groups.basegroup-1311.info.membersUnreachable");
      expect(val!.val).toBe("h61be-0011");
      // one member down — the group is not reachable (krobi 2026-10-22: reachable while every member is)
      expect(states.get("groups.basegroup-1311.info.online")).toMatchObject({ val: false, ack: true });
    });

    it("a group is reachable while every member is, and never without a resolved member", async () => {
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const group = createTestDevice({ sku: "BaseGroup", deviceId: "6781311" });

      await sm.updateGroupMembersUnreachable(group, [createTestDevice({ state: { online: true } })]);
      expect(states.get("groups.basegroup-1311.info.online")).toMatchObject({ val: true, ack: true });

      await sm.updateGroupMembersUnreachable(group, []);
      expect(states.get("groups.basegroup-1311.info.online")).toMatchObject({ val: false, ack: true });
    });

    it("the stop marks a group offline like every device", async () => {
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const group = createTestDevice({ sku: "BaseGroup", deviceId: "6781311" });
      await createAllStatesForTest(sm, group, []);
      await sm.updateGroupMembersUnreachable(group, [createTestDevice({ state: { online: true } })]);
      expect(states.get("groups.basegroup-1311.info.online")).toMatchObject({ val: true });

      await sm.markAllOfflineAtStop();
      expect(states.get("groups.basegroup-1311.info.online")).toMatchObject({ val: false });
    });

    it("should write empty string when all members are reachable (no delete to avoid race-condition WARN)", async () => {
      const { adapter, calls, objects, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const group = createTestDevice({ sku: "BaseGroup", deviceId: "6781311" });
      const m1 = createTestDevice({ state: { online: true } });

      await sm.updateGroupMembersUnreachable(group, [m1]);

      // State + object keep existing, the content is set to an empty string
      expect(objects.has("groups.basegroup-1311.info.membersUnreachable")).toBe(true);
      const val = states.get("groups.basegroup-1311.info.membersUnreachable");
      expect(val!.val).toBe("");
      // Critical: no delObject/delState at all — otherwise the "has no existing object" WARN
      // appears every 2 min when parallel updateGroupReachability calls produce a race condition
      const delObj = calls.filter(c => c.method === "delObjectAsync").map(c => c.args[0] as string);
      const delSt = calls.filter(c => c.method === "delStateAsync").map(c => c.args[0] as string);
      expect(delObj).not.toContain("groups.basegroup-1311.info.membersUnreachable");
      expect(delSt).not.toContain("groups.basegroup-1311.info.membersUnreachable");
    });

    it("should not call delObjectAsync ever (race-condition prevention)", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const group = createTestDevice({ sku: "BaseGroup", deviceId: "6781311" });
      // Pre-seed: state existed (from previous unreachable-cycle on disk)
      objects.set("groups.basegroup-1311.info.membersUnreachable", { type: "state", common: {} });
      const m1 = createTestDevice({ state: { online: true } });

      await sm.updateGroupMembersUnreachable(group, [m1]);

      const delCalls = calls.filter(c => c.method === "delObjectAsync").map(c => c.args[0] as string);
      expect(delCalls).not.toContain("groups.basegroup-1311.info.membersUnreachable");
    });
  });

  describe("resolveStatePath", () => {
    it("should route control states to control channel", () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      expect(sm.resolveStatePath("devices.h6160-0011", "power")).toBe("devices.h6160-0011.control.power");
      expect(sm.resolveStatePath("devices.h6160-0011", "brightness")).toBe("devices.h6160-0011.control.brightness");
    });

    it("should route scene states to scenes channel", async () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      await createAllStatesForTest(sm, dev, [
        {
          id: "light_scene",
          name: "Scene",
          type: "string",
          role: "text",
          write: true,
          def: "0",
          capabilityType: "dynamic_scene",
          capabilityInstance: "lightScene",
          channel: "scenes",
        },
        {
          id: "diy_scene",
          name: "DIY",
          type: "string",
          role: "text",
          write: true,
          def: "0",
          capabilityType: "dynamic_scene",
          capabilityInstance: "diyScene",
          channel: "scenes",
        },
        {
          id: "scene_speed",
          name: "Speed",
          type: "number",
          role: "level",
          write: true,
          def: 0,
          capabilityType: "local",
          capabilityInstance: "sceneSpeed",
          channel: "scenes",
        },
      ]);
      expect(sm.resolveStatePath("devices.h6160-0011", "light_scene")).toBe("devices.h6160-0011.scenes.light_scene");
      expect(sm.resolveStatePath("devices.h6160-0011", "diy_scene")).toBe("devices.h6160-0011.scenes.diy_scene");
      expect(sm.resolveStatePath("devices.h6160-0011", "scene_speed")).toBe("devices.h6160-0011.scenes.scene_speed");
    });

    it("should route music states to music channel", async () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      await createAllStatesForTest(sm, dev, [
        {
          id: "music_mode",
          name: "Music",
          type: "string",
          role: "text",
          write: true,
          def: "0",
          capabilityType: "music_setting",
          capabilityInstance: "musicMode",
          channel: "music",
        },
      ]);
      expect(sm.resolveStatePath("devices.h6160-0011", "music_mode")).toBe("devices.h6160-0011.music.music_mode");
    });

    it("should route snapshot states to snapshots channel", async () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      await createAllStatesForTest(sm, dev, [
        {
          id: "snapshot",
          name: "Snapshot",
          type: "string",
          role: "text",
          write: true,
          def: "0",
          capabilityType: "dynamic_scene",
          capabilityInstance: "snapshot",
          channel: "snapshots",
        },
        {
          id: "snapshot_local",
          name: "Local",
          type: "string",
          role: "text",
          write: true,
          def: "0",
          capabilityType: "local",
          capabilityInstance: "snapshotLocal",
          channel: "snapshots",
        },
      ]);
      expect(sm.resolveStatePath("devices.h6160-0011", "snapshot")).toBe("devices.h6160-0011.snapshots.snapshot");
      expect(sm.resolveStatePath("devices.h6160-0011", "snapshot_local")).toBe(
        "devices.h6160-0011.snapshots.snapshot_local",
      );
    });

    it("should route diagnostics states to diag channel (top-level on device)", async () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      await createAllStatesForTest(sm, dev, [
        // The trust tier lives in the info channel (3.3.0; diag.tier until 3.2.1).
        {
          id: "tier",
          name: "Tier",
          type: "string",
          role: "text",
          write: false,
          def: "unknown",
          capabilityType: "local",
          capabilityInstance: "diagnosticsTier",
          channel: "info",
        },
      ]);
      expect(sm.resolveStatePath("devices.h6160-0011", "tier")).toBe("devices.h6160-0011.info.tier");
    });

    it("info.tier is written for a device and never for an app group — a group has no tier", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.updateDeviceTier(createTestDevice({ sku: "BaseGroup", deviceId: "9900001" }), "unknown");
      expect(calls.filter(c => c.method === "setState")).toEqual([]);
      const light = createTestDevice();
      await sm.updateDeviceTier(light, "verified");
      // read-only: compared in memory
      expect(calls.filter(c => c.method === "setState").map(c => c.args.slice(0, 2))).toEqual([
        [`${sm.devicePrefix(light)}.info.tier`, { val: "verified", ack: true }],
      ]);
      await sm.updateDeviceTier(light, "verified");
      expect(calls.filter(c => c.method === "setState" || c.method === "setStateChangedAsync")).toHaveLength(1);
    });

    it("should route unknown states to control channel", () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      expect(sm.resolveStatePath("devices.h6160-0011", "gradient_toggle")).toBe(
        "devices.h6160-0011.control.gradient_toggle",
      );
    });

    it("should route sensor states to sensor channel", async () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      await createAllStatesForTest(sm, dev, [
        {
          id: "temperature",
          name: "Temperature",
          type: "number",
          role: "value.temperature",
          write: false,
          def: 0,
          unit: "°C",
          capabilityType: "property",
          capabilityInstance: "sensorTemperature",
          channel: "sensor",
        },
        {
          id: "humidity",
          name: "Humidity",
          type: "number",
          role: "value.humidity",
          write: false,
          def: 0,
          unit: "%",
          capabilityType: "property",
          capabilityInstance: "sensorHumidity",
          channel: "sensor",
        },
        {
          id: "battery",
          name: "Battery",
          type: "number",
          role: "value.battery",
          write: false,
          def: 0,
          unit: "%",
          capabilityType: "property",
          capabilityInstance: "battery",
          channel: "sensor",
        },
      ]);
      expect(sm.resolveStatePath("devices.h6160-0011", "temperature")).toBe("devices.h6160-0011.sensor.temperature");
      expect(sm.resolveStatePath("devices.h6160-0011", "humidity")).toBe("devices.h6160-0011.sensor.humidity");
      expect(sm.resolveStatePath("devices.h6160-0011", "battery")).toBe("devices.h6160-0011.sensor.battery");
    });

    it("should route event states to events channel", async () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      await createAllStatesForTest(sm, dev, [
        {
          id: "lack_water",
          name: "Lack of Water",
          type: "boolean",
          role: "indicator",
          write: false,
          def: false,
          capabilityType: "event",
          capabilityInstance: "lackWaterEvent",
          channel: "events",
        },
        {
          id: "ice_full",
          name: "Ice Full",
          type: "boolean",
          role: "indicator",
          write: false,
          def: false,
          capabilityType: "event",
          capabilityInstance: "iceFullEvent",
          channel: "events",
        },
      ]);
      expect(sm.resolveStatePath("devices.h6160-0011", "lack_water")).toBe("devices.h6160-0011.events.lack_water");
      expect(sm.resolveStatePath("devices.h6160-0011", "ice_full")).toBe("devices.h6160-0011.events.ice_full");
    });

    it("routes the canonical sensor ids to the sensor channel without a prior createDeviceStates run", () => {
      // No createDeviceStates pre-population — inferChannelFromStateId
      // is the fallback when stateChannelMap doesn't have the ID. The
      // App-API poll / Cloud-events push deliver `temperature`, `humidity`,
      // `battery` (canonicalSyntheticId) — these MUST route to sensor/.
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      expect(sm.resolveStatePath("devices.h5179-3c1b", "temperature")).toBe("devices.h5179-3c1b.sensor.temperature");
      expect(sm.resolveStatePath("devices.h5179-3c1b", "humidity")).toBe("devices.h5179-3c1b.sensor.humidity");
      expect(sm.resolveStatePath("devices.h5179-3c1b", "battery")).toBe("devices.h5179-3c1b.sensor.battery");
    });

    it("no longer knows the pre-2.28.0 spellings — they are not synthetic states any more", async () => {
      // `sensor_temperature` (raw sanitized instance) and `lackwater` (squashed
      // pre-B2 form) used to be aliases in SYNTHETIC_STATE_META. One spelling
      // per datapoint now; the old ones must not be created or routed as
      // sensors, so cleanupCloudOwnedStates can sweep them (migration).
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      for (const legacy of ["sensor_temperature", "sensor_humidity", "lackwater", "carbondioxide"]) {
        await sm.ensureSyntheticStateObject("devices.h5179-3c1b", legacy);
      }
      expect(calls.filter(c => c.method === "extendObject")).toHaveLength(0);
    });

    it("should route sanitizeId-output event IDs (lack_water_event etc.) to events channel via inferChannelFromStateId", () => {
      const { adapter } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      expect(sm.resolveStatePath("devices.hxxxx-yy", "lack_water_event")).toBe(
        "devices.hxxxx-yy.events.lack_water_event",
      );
      expect(sm.resolveStatePath("devices.hxxxx-yy", "ice_full_event")).toBe("devices.hxxxx-yy.events.ice_full_event");
      expect(sm.resolveStatePath("devices.hxxxx-yy", "body_appeared")).toBe("devices.hxxxx-yy.events.body_appeared");
      expect(sm.resolveStatePath("devices.hxxxx-yy", "dirt_detected")).toBe("devices.hxxxx-yy.events.dirt_detected");
      // The ids Govee's real instance names produce (bodyAppearedEvent, dirtDetectedEvent).
      expect(sm.resolveStatePath("devices.hxxxx-yy", "body_appeared_event")).toBe(
        "devices.hxxxx-yy.events.body_appeared_event",
      );
      expect(sm.resolveStatePath("devices.hxxxx-yy", "dirt_detected_event")).toBe(
        "devices.hxxxx-yy.events.dirt_detected_event",
      );
    });
  });

  describe("ensureSyntheticStateObject", () => {
    it("should create state under sensor/ channel for temperature", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.ensureSyntheticStateObject("devices.h5179-3c1b", "temperature");
      // Check Channel-Object created
      expect(objects.has("devices.h5179-3c1b.sensor")).toBe(true);
      // Check State-Object created via extendObject (NOT setObjectNotExists)
      expect(objects.has("devices.h5179-3c1b.sensor.temperature")).toBe(true);
      // Verify extendObject was used (idempotent + repairs partial-formed)
      const extendCalls = calls.filter(c => c.method === "extendObject");
      const stateExtend = extendCalls.find(c => c.args[0] === "devices.h5179-3c1b.sensor.temperature");
      expect(stateExtend).toBeDefined();
    });

    it("creates the channel + state objects ONCE per run — a second write issues no object writes", async () => {
      // The App-API poll calls this every two minutes for every value; both
      // objects only have to exist, not be re-written.
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.ensureSyntheticStateObject("devices.h5179-3c1b", "temperature");
      const first = calls.filter(c => c.method === "extendObject").length;
      expect(first).toBe(2);
      await sm.ensureSyntheticStateObject("devices.h5179-3c1b", "temperature");
      await sm.ensureSyntheticStateObject("devices.h5179-3c1b", "humidity"); // same channel, new state
      const extendIds = calls.filter(c => c.method === "extendObject").map(c => c.args[0]);
      expect(extendIds).toEqual([
        "devices.h5179-3c1b.sensor",
        "devices.h5179-3c1b.sensor.temperature",
        "devices.h5179-3c1b.sensor.humidity",
      ]);
    });

    it("re-creates a synthetic state after removeSyntheticStateOnce dropped it", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.ensureSyntheticStateObject("devices.h5179-3c1b", "humidity");
      await sm.removeSyntheticStateOnce("devices.h5179-3c1b", "humidity");
      expect(objects.has("devices.h5179-3c1b.sensor.humidity")).toBe(false);
      calls.length = 0;
      await sm.ensureSyntheticStateObject("devices.h5179-3c1b", "humidity");
      expect(objects.has("devices.h5179-3c1b.sensor.humidity")).toBe(true);
      expect(calls.filter(c => c.method === "extendObject").map(c => c.args[0])).toEqual([
        "devices.h5179-3c1b.sensor.humidity",
      ]);
    });

    it("should be no-op for unknown stateId (not in SYNTHETIC_STATE_META)", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.ensureSyntheticStateObject("devices.h5179-3c1b", "unknown_state_xyz");
      const extendCalls = calls.filter(c => c.method === "extendObject");
      expect(extendCalls).toHaveLength(0);
    });

    it("should repair partial-formed object via extendObject (no-op with setObjectNotExists)", async () => {
      const { adapter, objects } = createMockAdapter();
      // Pre-set partial-formed object (missing role) — simulating broken
      // state from older adapter version
      objects.set("devices.h5179-3c1b.sensor.humidity", {
        type: "state",
        common: { name: "old", type: "number" },
      });
      const sm = new StateManager(adapter as never, registry);
      await sm.ensureSyntheticStateObject("devices.h5179-3c1b", "humidity");
      const final = objects.get("devices.h5179-3c1b.sensor.humidity") as Record<string, unknown>;
      // extendObject stores latest write — common should now be the full meta
      const common = final?.common as { role?: string };
      expect(common?.role).toBe("value.humidity");
    });
  });

  describe("updateDeviceState", () => {
    it("should update power state", async () => {
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      // Create the object so setStateIfExists finds it
      await createAllStatesForTest(sm, dev, basicControlDefs());

      await sm.updateDeviceState(dev, { power: true });
      expect(states.get("devices.h6160-0011.control.power")).toMatchObject({ val: true });
    });

    it("should update multiple state fields at once", async () => {
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      await createAllStatesForTest(sm, dev, basicControlDefs());

      await sm.updateDeviceState(dev, { power: true, brightness: 75 });

      expect(states.get("devices.h6160-0011.control.power")).toMatchObject({ val: true });
      expect(states.get("devices.h6160-0011.control.brightness")).toMatchObject({ val: 75 });
    });

    it("should update online status for non-Light devices via updateDeviceState", async () => {
      // For Lights, info.online is owned by syncInfoOnline (LAN-reply TTL).
      // updateDeviceState writes online only for Sensors/Appliances where
      // applyOnlineCap is still the truth-source.
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({ type: "devices.types.thermometer", sku: "H5179" });
      await createAllStatesForTest(sm, dev, []);

      await sm.updateDeviceState(dev, { online: false });
      expect(states.get("devices.h5179-0011.info.online")).toMatchObject({ val: false });
    });

    it("should NOT write info.online for Lights via updateDeviceState", async () => {
      // Regression guard for the 2026-05-13 info.online fix — Lights must not
      // get periodic ts-rewrites from this path. The 20 s sync-timer and
      // direct call from onDeviceStateUpdate own the write.
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice(); // default type = devices.types.light
      await createAllStatesForTest(sm, dev, []);
      // Capture the initial info.online written via syncInfoOnline from
      // createInfoStates (= true because createTestDevice sets a fresh
      // lastLanReplyAt). Then call updateDeviceState with online=false —
      // it must NOT overwrite info.online for the Light.
      const before = states.get("devices.h6160-0011.info.online");
      expect(before).toMatchObject({ val: true });
      // Age the LAN evidence so the resolver's answer (offline) differs from the
      // marker (online): a write from this path would now CHANGE the value. With the
      // same value, setStateChanged hides the write (mutation G13, 2026-09-08).
      dev.lastLanReplyAt = 0;

      await sm.updateDeviceState(dev, { online: false });

      const after = states.get("devices.h6160-0011.info.online");
      expect(after).toEqual(before);
      expect(after).toMatchObject({ val: true });
    });

    describe("syncInfoOnline — the reachability history for the report (plan G4)", () => {
      it("tells every change of the shown value with its deciding source, and nothing while it stays", async () => {
        const { adapter } = createMockAdapter();
        const sm = new StateManager(adapter as never, registry);
        const changes: Array<{ online: boolean; was: boolean | null; decidedBy: string; source?: string }> = [];
        sm.onReachabilityChange = (_d, change) => changes.push(change);
        const dev = createTestDevice({
          lanIp: undefined,
          lastLanReplyAt: undefined,
          state: {
            online: true,
            cloudReportedOnline: true,
            cloudReportedOnlineAt: Date.now(),
            cloudReportedBy: "appList",
          },
          channels: { lan: false, mqtt: false, cloud: true },
        });
        await createAllStatesForTest(sm, dev, []);
        changes.length = 0;
        dev.state.cloudReportedOnline = false;
        await sm.syncInfoOnline(dev);
        await sm.syncInfoOnline(dev);
        // who delivered the evidence travels along (#56/#57: "cloudReport" alone hid the device's own push)
        expect(changes).toEqual([
          expect.objectContaining({ online: false, was: true, decidedBy: "cloudReport", source: "appList" }),
        ]);
      });
    });

    describe("syncInfoOnline — cloud-only lights (local-first, not local-only)", () => {
      it("cloud-only light (no lanIp): info.online follows the cloud-reported online", async () => {
        const { adapter, states } = createMockAdapter();
        const sm = new StateManager(adapter as never, registry);
        // "Cloud-reported" is now carried by `state.cloudReportedOnline` — the
        // field that separates "Govee said so" from "nobody ever said anything".
        // `state.online` alone no longer decides, because a device booted from
        // cache carries `online:false` without anyone having reported it.
        const dev = createTestDevice({
          lanIp: undefined,
          lastLanReplyAt: undefined,
          state: { online: true, cloudReportedOnline: true, cloudReportedOnlineAt: Date.now() },
          channels: { lan: false, mqtt: false, cloud: true },
        });
        await createAllStatesForTest(sm, dev, []);
        await sm.syncInfoOnline(dev);
        expect(states.get("devices.h6160-0011.info.online")).toMatchObject({ val: true });
      });

      it("an explicit offline from Govee wins even while the cloud channel is up", async () => {
        // The title used to promise this and the test did not deliver it: with
        // no cloud provider wired the round resolved to false anyway, so it
        // stayed green whatever the rule did. Now the cloud is explicitly UP,
        // which means only Govee's own "offline" can produce the false.
        const { adapter, states } = createMockAdapter();
        const sm = new StateManager(adapter as never, registry);
        const dev = createTestDevice({
          lanIp: undefined,
          lastLanReplyAt: undefined,
          state: { online: false, cloudReportedOnline: false },
          channels: { lan: false, mqtt: false, cloud: true },
        });
        await createAllStatesForTest(sm, dev, []);
        await sm.syncInfoOnline(dev);
        expect(states.get("devices.h6160-0011.info.online")).toMatchObject({ val: false });
      });

      it("a light nothing ever reported on is NOT reachable", async () => {
        // 2.29.0 inferred reachability here from the cloud channel — "the cloud
        // answers and the account lists this device". That is a statement about
        // the account, not the device: two unplugged strips were reported as
        // reachable on the live system. A wrong green is worse than a wrong
        // grey, because nobody notices it. The channel is not even an input to
        // the resolver any more, which is why this test needs no cloud state.
        const { adapter, states } = createMockAdapter();
        const sm = new StateManager(adapter as never, registry);
        const dev = createTestDevice({
          lanIp: undefined,
          lastLanReplyAt: undefined,
          state: { online: false },
          channels: { lan: false, mqtt: false, cloud: true },
        });
        await createAllStatesForTest(sm, dev, []);
        await sm.syncInfoOnline(dev);
        expect(states.get("devices.h6160-0011.info.online")).toMatchObject({ val: false });
      });

      it("the same light IS reachable once Govee reports it as online", async () => {
        // The evidence exists — it rides in the Cloud state read, which the
        // adapter used to discard. That is what makes a device with no local
        // API showable at all, without inventing anything.
        const { adapter, states } = createMockAdapter();
        const sm = new StateManager(adapter as never, registry);
        const dev = createTestDevice({
          lanIp: undefined,
          lastLanReplyAt: undefined,
          state: { online: true, cloudReportedOnline: true, cloudReportedOnlineAt: Date.now() },
          channels: { lan: false, mqtt: false, cloud: true },
        });
        await createAllStatesForTest(sm, dev, []);
        await sm.syncInfoOnline(dev);
        expect(states.get("devices.h6160-0011.info.online")).toMatchObject({ val: true });
      });

      it("the report expires — a light that reported hours ago is NOT still reachable", async () => {
        // The Weihnachtslichter case: hung up in December, reported once, then
        // carried to the cellar. Without an expiry that single report would keep
        // the device green for eleven months. Renewal is guaranteed (account
        // push, plus the 2-minute account list which since 2.30.0 also runs for
        // installations that have devices without a local interface).
        const { adapter, states } = createMockAdapter();
        const sm = new StateManager(adapter as never, registry);
        const dev = createTestDevice({
          lanIp: undefined,
          lastLanReplyAt: undefined,
          state: {
            online: true,
            cloudReportedOnline: true,
            cloudReportedOnlineAt: Date.now() - (CLOUD_ONLINE_EVIDENCE_TTL_MS + 60_000),
          },
          channels: { lan: false, mqtt: false, cloud: true },
        });
        await createAllStatesForTest(sm, dev, []);
        await sm.syncInfoOnline(dev);
        expect(states.get("devices.h6160-0011.info.online")).toMatchObject({ val: false });
      });

      it("a device behind a gateway shows its gateway's reachability, whatever its own reading says", async () => {
        // krobi 2026-09-03: the gateway IS the online/offline device for
        // anything behind it. A battery sensor has no connection of its own — a
        // dead gateway means unreachable, even with a fresh-looking report.
        const { adapter, states } = createMockAdapter();
        const sm = new StateManager(adapter as never, registry);
        const dev = createTestDevice({
          lanIp: undefined,
          lastLanReplyAt: undefined,
          state: {
            online: true,
            cloudReportedOnline: true,
            cloudReportedOnlineAt: Date.now(),
          },
          channels: { lan: false, mqtt: false, cloud: true },
        });
        dev.gatewayDevice = createTestDevice({
          type: "devices.types.sensor",
          lanIp: undefined,
          state: { online: false, cloudReportedOnline: false, cloudReportedOnlineAt: Date.now() },
        });
        await createAllStatesForTest(sm, dev, []);
        await sm.syncInfoOnline(dev);
        expect(states.get("devices.h6160-0011.info.online")).toMatchObject({ val: false });
        // the 20-second round alone carries the gateway's return to the device, without a word about the device itself
        Object.assign(dev.gatewayDevice.state, { cloudReportedOnline: true });
        Object.assign(dev.state, { cloudReportedOnline: false });
        await sm.syncInfoOnline(dev);
        expect(states.get("devices.h6160-0011.info.online")).toMatchObject({ val: true });
      });

      it("a derived reachability never burns a false into the device", async () => {
        // The self-cementing write that made the bug permanent: once the marker
        // resolved to false out of ignorance, the old code wrote that back into
        // device.state.online, and no path could lift it again.
        const { adapter } = createMockAdapter();
        const sm = new StateManager(adapter as never, registry);
        const dev = createTestDevice({
          lanIp: undefined,
          lastLanReplyAt: undefined,
          state: { online: true },
          channels: { lan: false, mqtt: false, cloud: true },
        });
        await createAllStatesForTest(sm, dev, []);
        await sm.syncInfoOnline(dev);
        expect(dev.state.online).toBe(true);
      });

      it("LAN-capable light still uses LAN-reply freshness, never stale cloud online (v2.9.0 guard)", async () => {
        const { adapter, states } = createMockAdapter();
        const sm = new StateManager(adapter as never, registry);
        const dev = createTestDevice({
          lanIp: "192.168.1.100",
          lastLanReplyAt: undefined,
          state: { online: true },
        });
        await createAllStatesForTest(sm, dev, []);
        await sm.syncInfoOnline(dev);
        expect(states.get("devices.h6160-0011.info.online")).toMatchObject({ val: false });
      });
    });

    it("should not write anything when given an empty update", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      await createAllStatesForTest(sm, dev, basicControlDefs());

      const before = calls.filter(c => c.method === "setStateChangedAsync").length;
      await sm.updateDeviceState(dev, {});
      const after = calls.filter(c => c.method === "setStateChangedAsync").length;
      expect(after - before).toBe(0);
    });

    it("should fire writes in parallel, not sequentially", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      await createAllStatesForTest(sm, dev, basicControlDefs());

      const start = calls.length;
      const before = calls.filter(c => c.method === "setStateChangedAsync").length;
      await sm.updateDeviceState(dev, {
        power: true,
        brightness: 75,
        colorRgb: "#ff0000",
      });
      const after = calls.filter(c => c.method === "setStateChangedAsync").length;
      // Three fields set → three setStateChangedAsync calls, no extra getObjectAsync
      // (counted from here — the tree build before reads objects to compare them).
      expect(after - before).toBe(3);
      const getObjectCalls = calls.slice(start).filter(c => c.method === "getObjectAsync");
      expect(getObjectCalls.filter(c => String(c.args[0]).includes(".control."))).toHaveLength(0);
    });

    it("uses setStateChangedAsync — a repeated identical value is not re-written", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      await createAllStatesForTest(sm, dev, basicControlDefs());

      await sm.updateDeviceState(dev, { power: true });
      await sm.updateDeviceState(dev, { power: true }); // identical — LAN poll re-delivery

      const powerWrites = calls.filter(
        c => c.method === "setStateChangedAsync" && String(c.args[0]).endsWith(".control.power"),
      );
      // Invoked both times (we always call setStateChangedAsync), but only the
      // first actually changed the value — the second is a no-op timestamp-wise.
      expect(powerWrites).toHaveLength(2);
      expect((powerWrites[0].args[2] as { changed: boolean }).changed).toBe(true);
      expect((powerWrites[1].args[2] as { changed: boolean }).changed).toBe(false);
    });
  });

  describe("cleanupDevices", () => {
    it("should remove devices not in current list", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);

      // Create two devices
      const dev1 = createTestDevice({ sku: "H6160", deviceId: "AABB1111" });
      const dev2 = createTestDevice({ sku: "H6161", deviceId: "AABB2222" });
      await createAllStatesForTest(sm, dev1, []);
      await createAllStatesForTest(sm, dev2, []);

      // Cleanup with only dev1 as current
      await sm.cleanupDevices([dev1]);

      const delCalls = calls
        .filter(c => c.method === "delObjectAsync" && (c.args[0] as string).includes("h6161"))
        .map(c => c.args[0]);
      expect(delCalls).toEqual(["devices.h6161-2222"]); // the device root, recursively — once
      expect([...objects.keys()].filter(k => k.startsWith("devices.h6161-2222"))).toEqual([]);
      expect(objects.has("devices.h6160-1111.info.name")).toBe(true);
    });

    it("a removed device forgets its remembered online value — the rebuilt tree gets it written again", async () => {
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev1 = createTestDevice({ sku: "H6160", deviceId: "AABB1111" });
      const dev2 = createTestDevice({ sku: "H6161", deviceId: "AABB2222" });
      await createAllStatesForTest(sm, dev1, []);
      await createAllStatesForTest(sm, dev2, []);
      await sm.syncInfoOnline(dev2);
      expect(states.get("devices.h6161-2222.info.online")?.val).toBe(true);
      await sm.cleanupDevices([dev1]);
      expect(states.has("devices.h6161-2222.info.online")).toBe(false);
      await createAllStatesForTest(sm, dev2, []);
      await sm.syncInfoOnline(dev2);
      expect(states.get("devices.h6161-2222.info.online")?.val).toBe(true);
    });

    it("keeps a tree an account list names although the device map lacks it (H6)", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const sensor = createTestDevice({ sku: "H5179", deviceId: "AABB1111" });
      const lostLight = createTestDevice({ sku: "H6161", deviceId: "AABB2222" });
      await createAllStatesForTest(sm, sensor, []);
      await createAllStatesForTest(sm, lostLight, []);

      // The map holds only the sensor (a cache start that lost the light); the
      // account list names both.
      await sm.cleanupDevices([sensor], new Set(["devices.h5179-1111", "devices.h6161-2222"]));

      expect(calls.filter(c => c.method === "delObjectAsync")).toEqual([]);
      expect(objects.has("devices.h6161-2222.info.name")).toBe(true);
    });

    it("should not remove devices that still exist", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);

      const dev = createTestDevice();
      await createAllStatesForTest(sm, dev, []);

      await sm.cleanupDevices([dev]);

      // No delObjectAsync calls should target the device prefix
      const delDeviceCalls = calls.filter(
        c => c.method === "delObjectAsync" && (c.args[0] as string).startsWith("devices.h6160"),
      );
      expect(delDeviceCalls.length).toBe(0);
    });

    it("removes a stale device with ONE recursive delete — the controller drops the values with the objects", async () => {
      const { adapter, calls, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);

      const survivor = createTestDevice({ sku: "H6160", deviceId: "AABB1111" });
      const stale = createTestDevice({ sku: "H6161", deviceId: "AABB2222" });
      await createAllStatesForTest(sm, survivor, basicControlDefs());
      await createAllStatesForTest(sm, stale, basicControlDefs());

      await sm.cleanupDevices([survivor]);

      // js-controller 7.2.2 (`_deleteObjects`) deletes the value of every state
      // object it removes and drops its enum memberships — a second pass over
      // the state table would be a second mechanism for the same guarantee.
      const stalePrefix = "devices.h6161-2222";
      const objectDeletes = calls.filter(c => c.method === "delObjectAsync" && c.args[0] === stalePrefix);
      expect(objectDeletes).toHaveLength(1);
      expect(objectDeletes[0].args[1]).toEqual({ recursive: true });
      const stateDeletes = calls.filter(
        c => c.method === "delStateAsync" && typeof c.args[0] === "string" && c.args[0].startsWith(`${stalePrefix}.`),
      );
      expect(stateDeletes, "no separate value pass before the recursive delete").toHaveLength(0);
      expect([...states.keys()].filter(k => k.startsWith(`${stalePrefix}.`))).toEqual([]);
      expect([...states.keys()].some(k => k.startsWith("devices.h6160-1111."))).toBe(true);
    });

    it("leaves the surviving device's objects and values alone", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);

      const survivor = createTestDevice({ sku: "H6160", deviceId: "AABB1111" });
      await createAllStatesForTest(sm, survivor, basicControlDefs());

      await sm.cleanupDevices([survivor]);

      const survivorPrefix = "devices.h6160-1111";
      const survivorDeletes = calls.filter(
        c =>
          (c.method === "delObjectAsync" || c.method === "delStateAsync") &&
          typeof c.args[0] === "string" &&
          (c.args[0] === survivorPrefix || c.args[0].startsWith(`${survivorPrefix}.`)),
      );
      expect(survivorDeletes).toHaveLength(0);
    });
  });

  describe("cleanupCloudOwnedStates", () => {
    it("should remove stale cloud-owned control states not in current Cloud-phase defs", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      // Create with a cloud-cap state (gradient_toggle is a `toggle` capability,
      // NOT in LAN_STATE_IDS, so cleanup will touch it).
      const withGradient: StateDefinition[] = [
        {
          id: "gradient_toggle",
          name: "Gradient",
          type: "boolean",
          role: "switch",
          write: true,
          def: false,
          capabilityType: "devices.capabilities.toggle",
          capabilityInstance: "gradientToggle",
        },
      ];
      await createAllStatesForTest(sm, dev, withGradient);
      expect(objects.has("devices.h6160-0011.control.gradient_toggle")).toBe(true);

      // Recreate with no cloud-cap states — gradient_toggle should be cleaned up
      await createAllStatesForTest(sm, dev, []);

      const delCalls = calls.filter(
        c => c.method === "delObjectAsync" && (c.args[0] as string).includes("gradient_toggle"),
      );
      expect(delCalls.length).toBeGreaterThan(0);
    });

    it("keeps the App-API / Cloud-events synthetic sensor + event states across a Cloud-phase rebuild", async () => {
      // battery / temperature / lack_water are created ad hoc by the
      // App-API poll and never appear in a Cloud state-def — each Cloud rebuild
      // used to delete them and the next poll re-created them (object churn +
      // a value gap). They are foreign-owned survivors, like the LAN ids.
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.ensureSyntheticStateObject("devices.h5179-3c1b", "battery");
      await sm.ensureSyntheticStateObject("devices.h5179-3c1b", "temperature");
      await sm.ensureSyntheticStateObject("devices.h5179-3c1b", "lack_water");
      calls.length = 0;

      const deleted = await sm.cleanupCloudOwnedStates("devices.h5179-3c1b", []);

      expect(deleted).toBe(0);
      expect(calls.filter(c => c.method === "delObjectAsync")).toHaveLength(0);
      expect(objects.has("devices.h5179-3c1b.sensor.battery")).toBe(true);
      expect(objects.has("devices.h5179-3c1b.sensor.temperature")).toBe(true);
      expect(objects.has("devices.h5179-3c1b.events.lack_water")).toBe(true);
      // The channel objects survive with their states.
      expect(objects.has("devices.h5179-3c1b.sensor")).toBe(true);
      expect(objects.has("devices.h5179-3c1b.events")).toBe(true);
    });

    it("sweeps the pre-2.28.0 sensor/event spellings on the first Cloud-phase rebuild (migration)", async () => {
      // An upgraded install still carries `sensor.sensor_temperature` (raw
      // sanitized instance, 2.17–2.27) and `events.lackwater` (pre-B2). They
      // are no synthetic ids any more, so the rebuild treats them as stale —
      // while the canonical objects next to them survive untouched.
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.ensureSyntheticStateObject("devices.h5179-3c1b", "temperature");
      await sm.ensureSyntheticStateObject("devices.h5179-3c1b", "lack_water");
      for (const legacy of ["sensor.sensor_temperature", "sensor.sensor_humidity", "events.lackwater"]) {
        objects.set(`devices.h5179-3c1b.${legacy}`, { type: "state", common: {}, native: {} });
      }
      calls.length = 0;

      const deleted = await sm.cleanupCloudOwnedStates("devices.h5179-3c1b", []);

      expect(deleted).toBe(3);
      expect(objects.has("devices.h5179-3c1b.sensor.sensor_temperature")).toBe(false);
      expect(objects.has("devices.h5179-3c1b.sensor.sensor_humidity")).toBe(false);
      expect(objects.has("devices.h5179-3c1b.events.lackwater")).toBe(false);
      expect(objects.has("devices.h5179-3c1b.sensor.temperature")).toBe(true);
      expect(objects.has("devices.h5179-3c1b.events.lack_water")).toBe(true);
      // Channels keep their surviving canonical states.
      expect(objects.has("devices.h5179-3c1b.sensor")).toBe(true);
      expect(objects.has("devices.h5179-3c1b.events")).toBe(true);
    });

    it("should NEVER remove LAN-owned states (power, brightness, colorRgb, colorTemperature)", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      // Create with LAN-defaults populated (power, brightness, etc.)
      await createAllStatesForTest(sm, dev, basicControlDefs());
      expect(objects.has("devices.h6160-0011.control.power")).toBe(true);
      expect(objects.has("devices.h6160-0011.control.brightness")).toBe(true);

      // Run cleanupCloudOwnedStates with empty cloudDefs — LAN states must survive
      await sm.cleanupCloudOwnedStates("devices.h6160-0011", []);

      // Every LAN-owned id — taken from the real set, not a hand-written list:
      // until 2.28.0 this filter still spelled the colour ids camelCase (pre-B2),
      // so color_rgb / color_temperature were not guarded by this test at all.
      const lanDeletes = calls.filter(
        c =>
          c.method === "delObjectAsync" &&
          typeof c.args[0] === "string" &&
          [...LAN_STATE_IDS].some(id => (c.args[0] as string).endsWith(`.control.${id}`)),
      );
      expect(lanDeletes).toEqual([]);
      for (const id of LAN_STATE_IDS) {
        expect(objects.has(`devices.h6160-0011.control.${id}`), `control.${id} must survive`).toBe(true);
      }
    });

    it("should remove cloud-owned channels entirely when empty (e.g. scenes leftover after cap removal)", async () => {
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      // Create a scenes.light_scene state (cloud-owned)
      const withScene: StateDefinition[] = [
        {
          id: "light_scene",
          name: "Scene",
          type: "mixed",
          role: "text",
          write: true,
          def: "0",
          capabilityType: "devices.capabilities.dynamic_scene",
          capabilityInstance: "lightScene",
          channel: "scenes",
        },
      ];
      await createAllStatesForTest(sm, dev, withScene);

      // Recreate with no cloud defs — scenes channel should be removed
      await createAllStatesForTest(sm, dev, []);

      const channelDeletes = calls
        .filter(c => c.method === "delObjectAsync" && (c.args[0] as string).endsWith(".scenes"))
        .map(c => c.args[0]);
      expect(channelDeletes).toEqual(["devices.h6160-0011.scenes"]);
      expect(objects.has("devices.h6160-0011.scenes")).toBe(false);
      expect(objects.has("devices.h6160-0011.scenes.light_scene")).toBe(false);
    });

    it("should migrate states from old control to new channel", async () => {
      const { adapter, objects, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      // Simulate old layout: light_scene in control channel
      objects.set("devices.h6160-0011.control.light_scene", { type: "state" });

      // Create with light_scene in scenes channel
      const defs: StateDefinition[] = [
        {
          id: "light_scene",
          name: "Scene",
          type: "string",
          role: "text",
          write: true,
          def: "0",
          capabilityType: "dynamic_scene",
          capabilityInstance: "lightScene",
          channel: "scenes",
        },
      ];
      await createAllStatesForTest(sm, dev, defs);

      // Old control.light_scene is deleted exactly once (it's stale in control)
      const delCalls = calls.filter(
        c => c.method === "delObjectAsync" && (c.args[0] as string) === "devices.h6160-0011.control.light_scene",
      );
      expect(delCalls).toHaveLength(1);
      expect(objects.has("devices.h6160-0011.control.light_scene")).toBe(false);
      // New scenes.light_scene should exist
      expect(objects.has("devices.h6160-0011.scenes.light_scene")).toBe(true);
    });

    it("should reset dropdown to default when current value is no longer in states map", async () => {
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      // Create with 3 scenes: {0: "---", 1: "Scene A", 2: "Scene B"}
      const defs: StateDefinition[] = [
        {
          id: "light_scene",
          name: "Scene",
          type: "string",
          role: "text",
          write: true,
          def: "0",
          states: { 0: "---", 1: "Scene A", 2: "Scene B" },
          capabilityType: "dynamic_scene",
          capabilityInstance: "lightScene",
          channel: "scenes",
        },
      ];
      await createAllStatesForTest(sm, dev, defs);

      // Simulate user selected scene 2
      states.set("devices.h6160-0011.scenes.light_scene", { val: "2", ack: true } as ioBroker.State);

      // Re-create with only 1 scene — scene 2 no longer valid
      const newDefs: StateDefinition[] = [
        {
          id: "light_scene",
          name: "Scene",
          type: "string",
          role: "text",
          write: true,
          def: "0",
          states: { 0: "---", 1: "Scene A" },
          capabilityType: "dynamic_scene",
          capabilityInstance: "lightScene",
          channel: "scenes",
        },
      ];
      await createAllStatesForTest(sm, dev, newDefs);

      // Value should be reset to default "0"
      const final = states.get("devices.h6160-0011.scenes.light_scene");
      expect(final?.val).toBe("0");
    });

    it("should keep dropdown value when it is still valid in states map", async () => {
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();

      const defs: StateDefinition[] = [
        {
          id: "light_scene",
          name: "Scene",
          type: "string",
          role: "text",
          write: true,
          def: "0",
          states: { 0: "---", 1: "Scene A", 2: "Scene B" },
          capabilityType: "dynamic_scene",
          capabilityInstance: "lightScene",
          channel: "scenes",
        },
      ];
      await createAllStatesForTest(sm, dev, defs);

      // Simulate user selected scene 1
      states.set("devices.h6160-0011.scenes.light_scene", { val: "1", ack: true } as ioBroker.State);

      // Re-create with same scenes — value should remain
      await createAllStatesForTest(sm, dev, defs);

      const final = states.get("devices.h6160-0011.scenes.light_scene");
      expect(final?.val).toBe("1");
    });
  });

  describe("createSegmentStates", () => {
    it("a segment's brightness carries the range the device declares for one segment, else 0–100 (D16)", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const segmentedBrightness = {
        type: "devices.capabilities.segment_color_setting",
        instance: "segmentedBrightness",
        parameters: {
          dataType: "STRUCT",
          fields: [
            { fieldName: "segment", elementRange: { min: 0, max: 9 } },
            { fieldName: "brightness", range: { min: 1, max: 100, precision: 1 } },
          ],
        },
      };
      await sm.createSegmentStates(createTestDevice({ capabilities: [segmentedBrightness] as never }), 2);
      expect(objects.get("devices.h6160-0011.segments.1.brightness")?.common).toMatchObject({
        min: 1,
        max: 100,
        def: 1,
      });

      const plain = createMockAdapter();
      await new StateManager(plain.adapter as never, registry).createSegmentStates(createTestDevice(), 2);
      expect(plain.objects.get("devices.h6160-0011.segments.1.brightness")?.common).toMatchObject({
        min: 0,
        max: 100,
        def: 0,
      });
    });

    it("should create segment channel and per-segment states", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({
        capabilities: [
          {
            type: "devices.capabilities.segment_color_setting",
            instance: "segmentedColorRgb",
            parameters: {
              dataType: "STRUCT",
              fields: [{ fieldName: "segment", elementRange: { min: 0, max: 9 } }],
            },
          },
        ],
      });

      const segmentDefs: StateDefinition[] = [
        {
          id: "_segment_color",
          name: "Segment",
          type: "string",
          role: "level.color.rgb",
          write: true,
          capabilityType: "segment",
          capabilityInstance: "segmentColor",
        },
      ];

      await createAllStatesForTest(sm, dev, segmentDefs);

      expect(objects.has("devices.h6160-0011.segments")).toBe(true);
      expect(objects.has("devices.h6160-0011.segments.0")).toBe(true);
      expect(objects.has("devices.h6160-0011.segments.0.color")).toBe(true);
      expect(objects.has("devices.h6160-0011.segments.0.brightness")).toBe(true);
      expect(objects.has("devices.h6160-0011.segments.9")).toBe(true);
      expect(objects.has("devices.h6160-0011.segments.10")).toBe(false); // exactly 10 channels
      expect(objects.has("devices.h6160-0011.segments.command")).toBe(true);
    });

    it("should return 0 segments when field has no elementRange", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({
        capabilities: [
          {
            type: "devices.capabilities.segment_color_setting",
            instance: "segmentedColorRgb",
            parameters: {
              dataType: "STRUCT" as const,
              fields: [{ fieldName: "segment" }],
            },
          },
        ],
      });

      const segmentDefs: StateDefinition[] = [
        {
          id: "_segment_color",
          name: "Segment",
          type: "string",
          role: "level.color.rgb",
          write: true,
          capabilityType: "segment",
          capabilityInstance: "segmentColor",
        },
      ];

      await createAllStatesForTest(sm, dev, segmentDefs);

      // No addressable range → not a single segment channel (the count itself
      // is settled by DeviceManager.syncSegmentCount and tested there).
      expect([...objects.keys()].filter(k => /\.segments\.\d+$/.test(k))).toEqual([]);
    });

    it("should remove excess segment channels from previous runs", async () => {
      const { adapter, objects, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({
        capabilities: [
          {
            type: "devices.capabilities.segment_color_setting",
            instance: "segmentedColorRgb",
            parameters: {
              dataType: "STRUCT",
              fields: [{ fieldName: "segment", elementRange: { min: 0, max: 4 } }],
            },
          },
        ],
      });

      // Simulate old segment channels 0-14 existing
      for (let i = 0; i < 15; i++) {
        objects.set(`devices.h6160-0011.segments.${i}`, { type: "channel" });
      }

      const segmentDefs: StateDefinition[] = [
        {
          id: "_segment_color",
          name: "Segment",
          type: "string",
          role: "level.color.rgb",
          write: true,
          capabilityType: "segment",
          capabilityInstance: "segmentColor",
        },
      ];

      await createAllStatesForTest(sm, dev, segmentDefs);

      // Segments 5-14 are deleted, 0-4 stay.
      const delCalls = calls
        .filter(c => c.method === "delObjectAsync" && /segments\.\d+$/.test(c.args[0] as string))
        .map(c => c.args[0]);
      expect(delCalls.sort()).toEqual(
        Array.from({ length: 10 }, (_, i) => `devices.h6160-0011.segments.${i + 5}`).sort(),
      );
      expect(objects.has("devices.h6160-0011.segments.4")).toBe(true);
      expect(objects.has("devices.h6160-0011.segments.5")).toBe(false);
    });

    it("takes the segments of an earlier version away from a light that is one surface (#126)", async () => {
      const oneSurface = new DeviceRegistry({
        data: {
          devices: {
            H6160: {
              name: "Lamp",
              type: "light",
              status: "reported",
              quirks: { ignoredCloudCapabilities: ["segmentedColorRgb"] },
            },
          },
        } as never,
      });
      for (const [reg, left] of [
        [oneSurface, 0],
        [registry, 3],
      ] as const) {
        const { adapter, objects } = createMockAdapter();
        const sm = new StateManager(adapter as never, reg);
        objects.set("devices.h6160-0011.segments", { type: "channel" });
        objects.set("devices.h6160-0011.segments.0", { type: "channel" });
        objects.set("devices.h6160-0011.segments.0.color", { type: "state" });
        // An empty list of definitions alone proves nothing: only the catalog's word removes them
        await sm.createCloudStates(createTestDevice({}), [], 0);
        expect([...objects.keys()].filter(k => k.includes(".segments"))).toHaveLength(left);
        // once per run — the next build does not ask again
        objects.set("devices.h6160-0011.segments", { type: "channel" });
        await sm.createCloudStates(createTestDevice({}), [], 0);
        expect(objects.has("devices.h6160-0011.segments")).toBe(true);
      }
    });

    it("should return 0 segments when capability has no fields", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({
        capabilities: [
          {
            type: "devices.capabilities.segment_color_setting",
            instance: "segmentedColorRgb",
            parameters: { dataType: "STRUCT" as const },
          },
        ],
      });

      const segmentDefs: StateDefinition[] = [
        {
          id: "_segment_color",
          name: "Segment",
          type: "string",
          role: "level.color.rgb",
          write: true,
          capabilityType: "segment",
          capabilityInstance: "segmentColor",
        },
      ];

      await createAllStatesForTest(sm, dev, segmentDefs);

      expect([...objects.keys()].filter(k => /\.segments\.\d+$/.test(k))).toEqual([]);
    });

    it("should prefer already-set segmentCount over capability count", async () => {
      // Cache or MQTT discovery has learned 20; capability only says 15.
      // We trust the learned value.
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({
        segmentCount: 20,
        capabilities: [
          {
            type: "devices.capabilities.segment_color_setting",
            instance: "segmentedColorRgb",
            parameters: {
              dataType: "STRUCT",
              fields: [{ fieldName: "segment", elementRange: { min: 0, max: 14 } }],
            },
          },
        ],
      });

      const segmentDefs: StateDefinition[] = [
        {
          id: "_segment_color",
          name: "Segment",
          type: "string",
          role: "level.color.rgb",
          write: true,
          capabilityType: "segment",
          capabilityInstance: "segmentColor",
        },
      ];

      await createAllStatesForTest(sm, dev, segmentDefs);

      expect(objects.has("devices.h6160-0011.segments.19")).toBe(true);
      expect(objects.has("devices.h6160-0011.segments.14")).toBe(true);
      expect(objects.has("devices.h6160-0011.segments.20")).toBe(false);
    });

    it("should write manual_mode + manual_list initial values from device", async () => {
      // Cache-restored device with manual mode — state-manager should
      // reflect that back to the state tree (ack=true, no trigger).
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({
        segmentCount: 15,
        manualMode: true,
        manualSegments: [0, 1, 2, 5, 6, 7],
        capabilities: [
          {
            type: "devices.capabilities.segment_color_setting",
            instance: "segmentedColorRgb",
            parameters: {
              dataType: "STRUCT",
              fields: [{ fieldName: "segment", elementRange: { min: 0, max: 14 } }],
            },
          },
        ],
      });

      const segmentDefs: StateDefinition[] = [
        {
          id: "_segment_color",
          name: "Segment",
          type: "string",
          role: "level.color.rgb",
          write: true,
          capabilityType: "segment",
          capabilityInstance: "segmentColor",
        },
      ];

      await createAllStatesForTest(sm, dev, segmentDefs);

      const mode = states.get("devices.h6160-0011.segments.manual_mode");
      const list = states.get("devices.h6160-0011.segments.manual_list");
      expect(mode?.val).toBe(true);
      expect(mode?.ack).toBe(true);
      expect(list?.val).toBe("0,1,2,5,6,7");
      expect(list?.ack).toBe(true);
    });

    it("should clear manual_mode + manual_list when device.manualMode=false", async () => {
      const { adapter, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice({
        segmentCount: 10,
        manualMode: false,
        capabilities: [
          {
            type: "devices.capabilities.segment_color_setting",
            instance: "segmentedColorRgb",
            parameters: {
              dataType: "STRUCT",
              fields: [{ fieldName: "segment", elementRange: { min: 0, max: 9 } }],
            },
          },
        ],
      });

      const segmentDefs: StateDefinition[] = [
        {
          id: "_segment_color",
          name: "Segment",
          type: "string",
          role: "level.color.rgb",
          write: true,
          capabilityType: "segment",
          capabilityInstance: "segmentColor",
        },
      ];

      await createAllStatesForTest(sm, dev, segmentDefs);

      const mode = states.get("devices.h6160-0011.segments.manual_mode");
      const list = states.get("devices.h6160-0011.segments.manual_list");
      expect(mode?.val).toBe(false);
      expect(list?.val).toBe("");
    });
  });
});

describe("StateManager — invariants without a test (mutation audit)", () => {
  it("a LAN light goes offline once its last LAN reply ages past the freshness window", async () => {
    const { adapter, states } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry);
    const dev = createTestDevice({ lanIp: "192.168.1.100", lastLanReplyAt: Date.now(), state: { online: true } });
    await createAllStatesForTest(sm, dev, []);

    await sm.syncInfoOnline(dev);
    expect(states.get("devices.h6160-0011.info.online")).toMatchObject({ val: true });

    // 91 s without a reply: the device is gone even though the last reply
    // timestamp is still set — a truthy check alone would keep it "online"
    // forever after the very first discovery.
    dev.lastLanReplyAt = Date.now() - 91_000;
    await sm.syncInfoOnline(dev);
    expect(states.get("devices.h6160-0011.info.online")).toMatchObject({ val: false });
  });

  it("info.online is written only when the value actually changes", async () => {
    const { adapter, calls } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry);
    const dev = createTestDevice({ lanIp: "192.168.1.100", lastLanReplyAt: Date.now() });
    await createAllStatesForTest(sm, dev, []);
    // A read-only state is compared IN MEMORY (round 62): after the run's first
    // write every call that reaches the database is a write — setStateChangedAsync
    // (the first, compared once with the database) only when it changed.
    const countWrites = (): number =>
      calls.filter(
        c =>
          c.args[0] === "devices.h6160-0011.info.online" &&
          (c.method === "setState" ||
            (c.method === "setStateChangedAsync" && (c.args[2] as { changed: boolean }).changed)),
      ).length;
    const reads = (): number =>
      calls.filter(c => c.method === "getStateAsync" && c.args[0] === "devices.h6160-0011.info.online").length;

    await sm.syncInfoOnline(dev); // settle whatever createInfoStates left behind
    const before = countWrites();
    const readsBefore = reads();
    const callsBefore = calls.length;
    await sm.syncInfoOnline(dev);
    await sm.syncInfoOnline(dev);
    await sm.syncInfoOnline(dev);
    // Runs every 20 s per device — a write per pass is pure timestamp spam in
    // every history/InfluxDB attached to the state; and nothing is read back.
    expect(countWrites()).toBe(before);
    expect(reads()).toBe(readsBefore);
    expect(calls.slice(callsBefore).filter(c => c.method === "setStateChangedAsync")).toHaveLength(0);

    dev.lastLanReplyAt = Date.now() - 91_000;
    await sm.syncInfoOnline(dev);
    expect(countWrites()).toBe(before + 1); // a real change still writes
  });

  it("syncInfoOnline ignores groups (they have no own reachability)", async () => {
    const { adapter, calls } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry);
    const group = createTestDevice({ sku: "BaseGroup", deviceId: "9001", name: "Living room" });
    const before = calls.length;
    await sm.syncInfoOnline(group);
    expect(calls.length).toBe(before); // not a single adapter call
  });

  it("a manual segment list may raise the segment count, never lower it", async () => {
    const { adapter, objects } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry);
    const segCap = {
      type: "devices.capabilities.segment_color_setting",
      instance: "segmentedColorRgb",
      parameters: { dataType: "STRUCT", fields: [{ fieldName: "segment", elementRange: { min: 0, max: 9 } }] },
    } as never;
    // A cut strip whose user-entered list reaches beyond what Cloud reports.
    const raised = createTestDevice({ capabilities: [segCap], manualMode: true, manualSegments: [0, 5, 13] });
    const count = effectiveSegmentCount(raised, registry);
    expect(count).toBe(14);
    await sm.createSegmentStates(raised, count);
    expect(objects.has("devices.h6160-0011.segments.13")).toBe(true);

    // A list that only names a few of the existing indices must not shrink the
    // tree — the other segments are still physically there, just not listed.
    const lowered = createTestDevice({ capabilities: [segCap], manualMode: true, manualSegments: [0, 2] });
    expect(effectiveSegmentCount(lowered, registry)).toBe(10);
  });

  it("ensureState writes an object once per id, not on every call", async () => {
    const { adapter, calls } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry);
    const dev = createTestDevice();
    const ensured = (): string[] =>
      calls
        .filter(c => c.method === "extendObject" && String(c.args[0]).endsWith(".info.name"))
        .map(c => String(c.args[0]));
    await sm.createInfoStates(dev);
    expect(ensured()).toHaveLength(1);
    // Called again on every cloud refresh / reconnect — without the cache this
    // rewrites the same object each time.
    await sm.createInfoStates(dev);
    await sm.createInfoStates(dev);
    expect(ensured()).toHaveLength(1);
  });

  it("creates buttons write-only (role catalogue) and everything else readable", async () => {
    const { adapter, objects } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry);
    const dev = createTestDevice();
    await sm.createCloudStates(
      dev,
      [
        {
          id: "refresh_cloud",
          name: "Refresh",
          type: "boolean",
          role: "button",
          write: true,
          capabilityType: "devices.capabilities.on_off",
          capabilityInstance: "refresh",
        },
        {
          id: "power_state",
          name: "Power",
          type: "boolean",
          role: "switch",
          write: true,
          capabilityType: "devices.capabilities.on_off",
          capabilityInstance: "powerSwitch",
        },
      ] as StateDefinition[],
      0,
    );
    expect((objects.get("devices.h6160-0011.control.refresh_cloud")?.common as { read: boolean }).read).toBe(false);
    expect((objects.get("devices.h6160-0011.control.power_state")?.common as { read: boolean }).read).toBe(true);
  });

  describe("migrateLegacyDiagnostics", () => {
    it("asks once per run and tree — a second build reads nothing (audit YAGNI-8)", async () => {
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const reads = (): number => listReads(calls, "devices.h6160-0011.diag.result");
      await sm.migrateLegacyDiagnostics(createTestDevice());
      expect(reads()).toBe(1);
      await sm.migrateLegacyDiagnostics(createTestDevice());
      expect(reads()).toBe(1);
    });

    it("removes the fat diag.result datapoint on an upgraded install", async () => {
      // 2.29.0 turned the report into a file. `diag.result` held the whole JSON
      // — 67,917 characters on an H61BE — and it cannot leave on its own:
      // cleanupCloudOwnedStates only sweeps the channels it manages and `diag`
      // is not one of them. Without this removal the fat datapoint would sit in
      // every upgraded install forever, which is not the adapter owning its
      // datapoint inventory.
      const { adapter, objects, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      objects.set("devices.h6160-0011.diag.result", { common: { name: "Diagnostics JSON" } });
      states.set("devices.h6160-0011.diag.result", { val: "{…}", ack: true } as ioBroker.State);

      await sm.migrateLegacyDiagnostics(dev);

      expect(objects.has("devices.h6160-0011.diag.result")).toBe(false);
      expect(states.has("devices.h6160-0011.diag.result")).toBe(false);
    });

    it("removes the export BUTTON on an upgraded install", async () => {
      // 2.31.0: the export runs from the admin card, which builds the report and
      // hands the file over in one press. The button was the long way round —
      // flip a state, then go find the file — and it could only report a failure
      // to the log. Same mechanism as diag.result: the `diag` channel is not
      // swept, so the datapoint has to be removed explicitly or it stays forever.
      const { adapter, objects, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      objects.set("devices.h6160-0011.diag.export", { common: { name: "Export Diagnostics" } });
      states.set("devices.h6160-0011.diag.export", { val: false, ack: true } as ioBroker.State);

      await sm.migrateLegacyDiagnostics(createTestDevice());

      expect(objects.has("devices.h6160-0011.diag.export")).toBe(false);
      expect(states.has("devices.h6160-0011.diag.export")).toBe(false);
    });

    it("removes diag.lastExport — a report writes no value (DB-10)", async () => {
      const { adapter, objects, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      objects.set("devices.h6160-0011.diag.lastExport", { common: { name: "Last diagnostics export" } });
      states.set("devices.h6160-0011.diag.lastExport", { val: "2026-09-03T20:58:30Z", ack: true } as ioBroker.State);

      await sm.migrateLegacyDiagnostics(createTestDevice());

      expect(objects.has("devices.h6160-0011.diag.lastExport")).toBe(false);
      expect(states.has("devices.h6160-0011.diag.lastExport")).toBe(false);
    });

    it("on an existing installation the tier stands in info.tier afterwards", async () => {
      const adapter = new FakeAdapter({
        namespace: "govee-smart.0",
        config: { deleteRecordedStates: true, deleteRecordedHistory: false },
      });
      const sm = new StateManager(adapter as never, registry);
      const device = createTestDevice();
      const prefix = `govee-smart.0.${sm.devicePrefix(device)}`;
      adapter.objects.set(`${prefix}.diag`, { type: "channel", common: { name: "Diagnostics" } });
      adapter.objects.set(`${prefix}.diag.tier`, { type: "state", common: { name: "Tier", type: "string" } });
      adapter.states.set(`${prefix}.diag.tier`, { val: "seed", ack: true });
      await sm.migrateLegacyDiagnostics(device);
      expect([...adapter.states.keys()]).toContain(`${prefix}.info.tier`);
    });

    it("moves diag.tier to info.tier with the user's recording, alias and room, then drops the diag channel", async () => {
      // 3.3.0 (krobi 2026-10-27): the tier needs no folder of its own. info.tier is the same datapoint under a new
      // id, so what hangs on diag.tier goes along — the recording keeps its series under the old id.
      const { adapter, objects, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const old = "govee-smart.0.devices.h6160-0011.diag.tier";
      const moved = "govee-smart.0.devices.h6160-0011.info.tier";
      objects.set("devices.h6160-0011.diag", { type: "channel", common: { name: "Diagnostics" } });
      objects.set("devices.h6160-0011.diag.tier", {
        type: "state",
        common: {
          name: "Tier",
          states: { seed: "Seed — beta, needs experimental toggle in adapter settings" },
          custom: { "influxdb.0": { enabled: true } },
        },
      });
      states.set("devices.h6160-0011.diag.tier", { val: "verified", ack: true } as ioBroker.State);
      objects.set("enum.rooms.living", { type: "enum", common: { members: [old, "other.0.x"] } });
      objects.set("alias.0.tier", { type: "state", common: { alias: { id: old } } });
      const dev = createTestDevice();

      // onCloudDataReady: the move first, then the build maps `tier` to info.tier and writes today's definition
      await sm.migrateLegacyDiagnostics(dev);
      await createAllStatesForTest(sm, dev, [
        {
          id: "tier",
          name: "Tier",
          type: "string",
          role: "text",
          write: false,
          def: "unknown",
          states: { seed: "Seed — untested" },
          capabilityType: "local",
          capabilityInstance: "diagnosticsTier",
          channel: "info",
        },
      ]);

      expect(objects.has("devices.h6160-0011.diag.tier")).toBe(false);
      expect(states.has("devices.h6160-0011.diag.tier")).toBe(false);
      expect(objects.has("devices.h6160-0011.diag")).toBe(false);
      const tier = objects.get("devices.h6160-0011.info.tier")?.common as { custom?: unknown; states?: unknown };
      expect(tier.custom).toEqual({ "influxdb.0": { enabled: true, aliasId: old } });
      // the 3.2.1 label of the moved object gives way to today's
      expect(tier.states).toEqual({ seed: "Seed — untested" });
      expect((objects.get("enum.rooms.living")?.common as { members: string[] }).members).toEqual(["other.0.x", moved]);
      expect((objects.get("alias.0.tier")?.common as { alias: { id: string } }).alias.id).toBe(moved);
      expect(sm.resolveStatePath("devices.h6160-0011", "tier")).toBe("devices.h6160-0011.info.tier");
    });

    it("the move carries the value from the start's bulk read — diag.tier is never read one by one", async () => {
      // inventory, after all: "read-only states read one by one from the database" named every upgraded diag.tier
      const { adapter, calls, objects, states } = createMockAdapter();
      objects.set("devices.h6160-0011.diag", { type: "channel", common: { name: "Diagnostics" } });
      objects.set("devices.h6160-0011.diag.tier", { type: "state", common: { name: "Tier" } });
      states.set("devices.h6160-0011.diag.tier", { val: "seed", ack: true, ts: 222, lc: 111, q: 0 } as ioBroker.State);
      adapter.getStatesAsync = () =>
        Promise.resolve(Object.fromEntries([...states].map(([id, s]) => [`govee-smart.0.${id}`, s])));
      const sm = new StateManager(adapter as never, registry);
      await sm.primeReadOnly();

      await sm.migrateLegacyDiagnostics(createTestDevice());

      expect(calls.filter(c => c.method === "getStateAsync" || c.method === "getForeignStatesAsync")).toEqual([]);
      // positive control: the value went along with its ack and its times
      expect(states.get("devices.h6160-0011.info.tier")).toMatchObject({ val: "seed", ack: true, ts: 222, lc: 111 });
      expect(states.has("devices.h6160-0011.diag.tier")).toBe(false);
    });

    it("the moved datapoint completes an info.tier that stands already — its own value and recording stay", async () => {
      const { adapter, objects, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      objects.set("devices.h6160-0011.diag.tier", {
        type: "state",
        common: { custom: { "influxdb.0": { enabled: true } } },
      });
      objects.set("devices.h6160-0011.info.tier", {
        type: "state",
        common: { custom: { "history.0": { enabled: true } } },
      });
      states.set("devices.h6160-0011.diag.tier", { val: "seed", ack: true, ts: 1_700_000_000_000 } as ioBroker.State);
      states.set("devices.h6160-0011.info.tier", {
        val: "verified",
        ack: true,
        ts: 1_700_000_009_000,
      } as ioBroker.State);
      adapter.getStatesAsync = () =>
        Promise.resolve(Object.fromEntries([...states].map(([id, s]) => [`govee-smart.0.${id}`, s])));
      await sm.primeReadOnly();

      await sm.migrateLegacyDiagnostics(createTestDevice());

      expect((objects.get("devices.h6160-0011.info.tier")?.common as { custom?: unknown }).custom).toEqual({
        "history.0": { enabled: true },
        "influxdb.0": { enabled: true, aliasId: "govee-smart.0.devices.h6160-0011.diag.tier" },
      });
      expect(states.get("devices.h6160-0011.info.tier")).toMatchObject({ val: "verified" });
      expect(objects.has("devices.h6160-0011.diag.tier")).toBe(false);
    });

    it("a tier that cannot move stays in its diag channel — the channel is not deleted with it", async () => {
      const { adapter, objects, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      objects.set("devices.h6160-0011.diag", { type: "channel", common: { name: "Diagnostics" } });
      // the move of an earlier start began under another target, so this one is refused
      objects.set("devices.h6160-0011.diag.tier", { type: "state", common: { name: "Tier" } });
      states.set("devices.h6160-0011.diag.tier", { val: "seed", ack: true } as ioBroker.State);
      objects.set("devices.h6160-0011.old.tier", {
        type: "state",
        common: { name: "Tier" },
        native: { movedCarry: { from: "govee-smart.0.devices.h6160-0011.diag.tier" } },
      });

      await sm.migrateLegacyDiagnostics(createTestDevice());

      expect(objects.has("devices.h6160-0011.diag")).toBe(true);
      expect(objects.has("devices.h6160-0011.diag.tier")).toBe(true);
      expect(states.get("devices.h6160-0011.diag.tier")).toMatchObject({ val: "seed" });
    });

    it("is a silent no-op on an install that never had it", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await expect(sm.migrateLegacyDiagnostics(createTestDevice())).resolves.toBeUndefined();
      expect(objects.has("devices.h6160-0011.diag.result")).toBe(false);
    });

    it("leaves groups alone — they never had diagnostics", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      objects.set("groups.h6160-0011.diag.result", { common: {} });
      await sm.migrateLegacyDiagnostics(createTestDevice({ sku: "BaseGroup" }));
      expect(objects.has("groups.h6160-0011.diag.result")).toBe(true);
    });
  });

  describe("names reach an existing tree", () => {
    it("no name is preserved any more — not even the device object's", async () => {
      // Measured on the live system after 2.29.1: the segment channels still
      // carried the plain English "Segment 3" although the code had switched to
      // a translation object. The write preserved the existing name, so the new
      // one only ever reached FRESH installs — the same trap the manifest
      // objects had, one level down and with no gate watching.
      //
      // The device object was the last exception (its name comes from the Govee
      // app). It is gone too since 2.38.0: names belong to the adapter, so a
      // name changed in the app reaches an existing tree, and a rename in the
      // object tree is reset. The list is EMPTY — a new entry is a regression.
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      await sm.createInfoStates(dev);
      await sm.createSegmentStates(dev, 3);

      const preserving = calls
        .filter(c => c.method === "extendObject")
        .filter(c => {
          const opts = c.args[2] as { preserve?: { common?: string[] } } | undefined;
          return opts?.preserve?.common?.includes("name") === true;
        })
        .map(c => c.args[0] as string);

      expect(preserving).toEqual([]);
    });

    it("writes the device object once per process and again when the app name changes", async () => {
      // What replaced `preserve`: a signature map. createInfoStates re-runs on
      // every phase callback, so without it the object would be rewritten on
      // each one; with it the write happens once, and again exactly when name,
      // icon or the online pointer really changed.
      const { adapter, calls, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      const writes = (): number =>
        calls.filter(c => c.method === "extendObject" && c.args[0] === "devices.h6160-0011").length;

      await sm.createInfoStates(dev);
      expect(writes()).toBe(1);

      // Same device, three more phase callbacks — nothing changed, nothing written.
      await sm.createInfoStates(dev);
      await sm.createInfoStates(dev);
      await sm.createInfoStates(dev);
      expect(writes()).toBe(1);

      // The user renamed the device in the Govee app.
      await sm.createInfoStates({ ...dev, name: "Renamed in the app" });
      expect(writes()).toBe(2);
      expect((objects.get("devices.h6160-0011") as { common: { name: string } }).common.name).toBe(
        "Renamed in the app",
      );
    });

    it("forgets the device-object signature when the prefix is dropped", async () => {
      // A removed (or re-prefixed) device must be rebuilt in full — a surviving
      // signature would skip the very write that recreates its device object.
      const { adapter, calls } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      const dev = createTestDevice();
      await sm.createInfoStates(dev);
      await sm.cleanupDevices([]);
      await sm.createInfoStates(dev);
      const writes = calls.filter(c => c.method === "extendObject" && c.args[0] === "devices.h6160-0011").length;
      expect(writes).toBe(2);
    });

    it("a segment channel carries a translation object, not a fixed string", async () => {
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      await sm.createSegmentStates(createTestDevice(), 2);
      const name = (objects.get("devices.h6160-0011.segments.1")?.common as { name: unknown }).name;
      expect(typeof name).not.toBe("string");
      expect(name).toMatchObject({ en: expect.any(String) });
    });

    it("a segment's colour and brightness say which segment they belong to", async () => {
      // D19 (round 138): no device carries two datapoints with the same name in
      // any language. Every segment's states were plain "Color" / "Brightness",
      // and the brightness also met control.brightness — eight segments meant
      // sixteen datapoints with two names.
      // The real texts of all eleven languages, substituted as adapter-core
      // does: the running number replaces `%s` when the English text carries it.
      const dir = join(__dirname, "../../admin/i18n");
      const words = Object.fromEntries(
        readdirSync(dir).map(f => [f.replace(".json", ""), JSON.parse(readFileSync(join(dir, f), "utf8"))]),
      ) as Record<string, Record<string, string>>;
      vi.mocked(I18n.getTranslatedObject).mockImplementation(((key: string, arg?: string | number) =>
        Object.fromEntries(
          Object.entries(words).map(([lang, w]) => {
            const text = w[key] ?? key;
            return [lang, arg !== undefined && words.en[key]?.includes("%s") ? text.replace("%s", String(arg)) : text];
          }),
        )) as never);
      const { adapter, objects } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      try {
        await sm.createSegmentStates(createTestDevice(), 2);
      } finally {
        vi.mocked(I18n.getTranslatedObject).mockImplementation((key: string) => ({ en: key, de: `${key}_de` }));
      }
      const nameOf = (id: string): Record<string, string> =>
        (objects.get(`devices.h6160-0011.${id}`)?.common as { name: Record<string, string> }).name;
      expect(Object.keys(nameOf("segments.0.color"))).toHaveLength(11);
      for (const lang of Object.keys(nameOf("segments.0.color"))) {
        const names = ["segments.0.color", "segments.1.color", "segments.0.brightness", "segments.1.brightness"].map(
          id => nameOf(id)[lang],
        );
        expect(new Set(names).size, lang).toBe(names.length);
      }
      expect(nameOf("segments.1.color").en).toBe("Segment 1 color");
      expect(nameOf("segments.1.brightness").en).toBe("Segment 1 brightness");
      expect(nameOf("segments.0.brightness").de).toBe("Segment 0 Helligkeit");
    });
  });
});

describe("temperature datapoints (GV-11)", () => {
  const SENSOR = "devices.h6160-0011.sensor.temperature";
  const TARGET = "devices.h6160-0011.control.target_temperature";
  const temperature = (unit: string, limits: Record<string, number> = {}): Record<string, unknown> => ({
    type: "state",
    common: { type: "number", role: "value.temperature", unit, ...limits },
    native: {},
  });
  const stored = (val: ioBroker.StateValue, ack = true): ioBroker.State => ({
    val,
    ack,
    ts: 1_784_648_336_649,
    lc: 1,
    from: "",
  });

  it("changes unit, limits and value together, and keeps the time and an unconfirmed wish (GV-13)", async () => {
    const { adapter, objects, states } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry);
    objects.set(TARGET, temperature("°C", { min: 5, max: 30 }));
    states.set(TARGET, stored(22, false));
    await sm.showTemperatureUnit(TARGET, { temperatureUnit: "°F" });
    expect(objects.get(TARGET)).toMatchObject({ common: { unit: "°F", min: 41, max: 86 } });
    expect(states.get(TARGET)).toEqual({ val: 71.6, ack: false, ts: 1_784_648_336_649 });
  });

  it("two callers at once convert once; the unit it already has writes nothing", async () => {
    const { adapter, calls, objects, states } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry);
    objects.set(SENSOR, temperature("°C"));
    states.set(SENSOR, stored(22.2));
    await Promise.all([
      sm.showTemperatureUnit(SENSOR, { temperatureUnit: "°F" }),
      sm.showTemperatureUnit(SENSOR, { temperatureUnit: "°F" }),
    ]);
    const read = vi.fn(adapter.getObjectAsync as (id: string) => Promise<unknown>);
    adapter.getObjectAsync = read;
    await sm.showTemperatureUnit(SENSOR, { temperatureUnit: "°F" });
    expect(read, "a known unit is not looked up again").not.toHaveBeenCalled();
    expect(objects.get(SENSOR)?.common, "no limit appears where there was none").not.toHaveProperty("min");
    expect(states.get(SENSOR)?.val).toBe(72);
    expect(calls.filter(c => c.method === "setState")).toHaveLength(1);
    expect(calls.filter(c => c.method === "extendObject")).toHaveLength(1);
  });

  it("takes the measured value and its time from the start's one read, never from a read of its own", async () => {
    const { adapter, objects, states, calls } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry);
    objects.set(SENSOR, temperature("°C"));
    states.set(SENSOR, stored(30.5));
    adapter.getStatesAsync = () =>
      Promise.resolve(Object.fromEntries([...states].map(([id, s]) => [`govee-smart.0.${id}`, s])));
    await sm.primeReadOnly();
    const reads = vi.fn(adapter.getStateAsync as (id: string) => Promise<ioBroker.State | null>);
    adapter.getStateAsync = reads;
    await sm.showTemperatureUnit(SENSOR, { temperatureUnit: "°F" });
    expect(states.get(SENSOR)).toEqual({ val: 86.9, ack: true, ts: 1_784_648_336_649 });
    expect(reads).not.toHaveBeenCalled();
    expect(sm.holdsReadOnly(SENSOR, 86.9)).toBe(true);
    // a reading written since then counts, with its own time
    await sm.writeNoted(SENSOR, 68, () => Promise.resolve(), 1_784_648_400_000);
    await sm.showTemperatureUnit(SENSOR, { temperatureUnit: "°C" });
    expect(states.get(SENSOR)).toEqual({ val: 20, ack: true, ts: 1_784_648_400_000 });
    expect(reads).not.toHaveBeenCalled();
    // the target temperature is the user's too: its value and an unconfirmed wish come from the database
    objects.set(TARGET, temperature("°C"));
    states.set(TARGET, stored(22, false));
    await sm.showTemperatureUnit(TARGET, { temperatureUnit: "°F" });
    expect(states.get(TARGET)).toMatchObject({ val: 71.6, ack: false });
    expect(calls.filter(c => c.method === "setState")).toHaveLength(3);
  });

  it("a refused value takes the unit back with it, and the next try converts both", async () => {
    const { adapter, objects, states } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry);
    objects.set(SENSOR, temperature("°C"));
    states.set(SENSOR, stored(30.5));
    adapter.getStatesAsync = () => Promise.resolve({ [`govee-smart.0.${SENSOR}`]: stored(30.5) });
    await sm.primeReadOnly();
    const setState = adapter.setState;
    adapter.setState = () => Promise.reject(new Error("DB closed"));
    await expect(sm.showTemperatureUnit(SENSOR, { temperatureUnit: "°F" })).rejects.toThrow("DB closed");
    adapter.setState = setState;
    expect(objects.get(SENSOR)).toMatchObject({ common: { unit: "°C" } });
    expect(states.get(SENSOR)?.val).toBe(30.5);
    expect(sm.carriedTemperatureUnit(SENSOR, { temperatureUnit: "°F" })).toBe("°C");
    await sm.showTemperatureUnit(SENSOR, { temperatureUnit: "°F" });
    expect(objects.get(SENSOR)).toMatchObject({ common: { unit: "°F" } });
    expect(states.get(SENSOR)?.val).toBe(86.9);
    expect(sm.carriedTemperatureUnit(SENSOR, { temperatureUnit: "°F" })).toBe("°F");
  });

  it("after a refused reading the unit change still converts the value the datapoint holds", async () => {
    const { adapter, objects, states } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry);
    objects.set(SENSOR, temperature("°C"));
    states.set(SENSOR, stored(30.5));
    adapter.getStatesAsync = () => Promise.resolve({ [`govee-smart.0.${SENSOR}`]: stored(30.5) });
    await sm.primeReadOnly();
    const setState = adapter.setState;
    adapter.setState = () => Promise.reject(new Error("DB closed"));
    await expect(sm.writeReadOnly(SENSOR, 31)).rejects.toThrow("DB closed");
    adapter.setState = setState;
    await sm.showTemperatureUnit(SENSOR, { temperatureUnit: "°F" });
    expect(objects.get(SENSOR)).toMatchObject({ common: { unit: "°F" } });
    expect(states.get(SENSOR)).toEqual({ val: 86.9, ack: true, ts: 1_784_648_336_649 });
  });

  it("a datapoint nobody could look at gets no value in a unit it may not carry", async () => {
    const { adapter, objects, states } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry);
    objects.set(SENSOR, temperature("°C"));
    states.set(SENSOR, stored(22.2));
    adapter.getObjectAsync = () => Promise.reject(new Error("DB closed"));
    const write = vi.fn(() => Promise.resolve());
    await sm.showTemperatureUnit(SENSOR, { temperatureUnit: "°F" }, write);
    expect(write).not.toHaveBeenCalled();
    expect(states.get(SENSOR)?.val).toBe(22.2);
  });

  it("a datapoint in a unit that is no temperature's stays as it is, and a stopping adapter converts nothing", async () => {
    let stopping = false;
    const { adapter, objects, states, calls } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry, () => stopping);
    objects.set(SENSOR, temperature("K"));
    states.set(SENSOR, stored(295));
    await sm.showTemperatureUnit(SENSOR, { temperatureUnit: "°F" });
    stopping = true;
    objects.set(TARGET, temperature("°C"));
    states.set(TARGET, stored(22));
    await sm.showTemperatureUnit(TARGET, { temperatureUnit: "°F" });
    expect(objects.get(SENSOR)).toMatchObject({ common: { unit: "K" } });
    expect(objects.get(TARGET)).toMatchObject({ common: { unit: "°C" } });
    expect(states.get(SENSOR)?.val).toBe(295);
    expect(calls.filter(c => /set|extend/.test(c.method))).toEqual([]);
  });

  it("limits go back with the unit", async () => {
    const { adapter, objects, states } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry);
    objects.set(TARGET, temperature("°C", { min: 5, max: 30 }));
    states.set(TARGET, stored(22));
    adapter.setState = () => Promise.reject(new Error("DB closed"));
    await expect(sm.showTemperatureUnit(TARGET, { temperatureUnit: "°F" })).rejects.toThrow("DB closed");
    expect(objects.get(TARGET)).toMatchObject({ common: { unit: "°C", min: 5, max: 30 } });
  });

  it("leaves an empty value empty, and a datapoint that does not exist away", async () => {
    const { adapter, objects, states } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry);
    objects.set(SENSOR, temperature("°C"));
    states.set(SENSOR, stored(null));
    await sm.showTemperatureUnit(SENSOR, { temperatureUnit: "°F" });
    expect(objects.get(SENSOR)).toMatchObject({ common: { unit: "°F" } });
    expect(states.get(SENSOR)?.val).toBeNull();
    await sm.showTemperatureUnit(TARGET, { temperatureUnit: "°F" });
    expect(objects.has(TARGET)).toBe(false);
  });

  it("a datapoint without a reading goes by the user's deletion options — with a recording it can stay", async () => {
    const { adapter, objects } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry);
    (adapter as { config: unknown }).config = { deleteRecordedStates: false };
    const recorded = temperature("°C");
    (recorded.common as Record<string, unknown>).custom = { "history.0": { enabled: true } };
    objects.set(SENSOR, recorded);
    await sm.settleMissingTemperature(createTestDevice(), false);
    expect(objects.has(SENSOR)).toBe(true);

    const second = createMockAdapter();
    const plain = new StateManager(second.adapter as never, registry);
    second.objects.set(SENSOR, temperature("°C"));
    await plain.settleMissingTemperature(createTestDevice(), false);
    expect(second.objects.has(SENSOR)).toBe(false);
  });

  it("a reading that comes while the datapoint is being removed gets a new one, never a deleted one", async () => {
    const { adapter, objects, states } = createMockAdapter();
    const sm = new StateManager(adapter as never, registry);
    const device = createTestDevice();
    objects.set(SENSOR, temperature("°C"));
    const remove = adapter.delObjectAsync as (id: string, options?: unknown) => Promise<void>;
    let reading: Promise<void> | undefined;
    adapter.delObjectAsync = async (id: string, options?: unknown): Promise<void> => {
      reading ??= sm.showTemperatureUnit(SENSOR, device, async unit => {
        await sm.ensureSyntheticStateObject("devices.h6160-0011", "temperature", "sensor", unit);
        await sm.writeReadOnly(SENSOR, 21.5);
      });
      await new Promise(resolve => setImmediate(resolve)); // the reading would be done by now
      await remove(id, options);
    };
    await sm.settleMissingTemperature(device, false);
    expect(reading).toBeDefined();
    await reading;
    expect(objects.get(SENSOR)).toMatchObject({ common: { unit: "°C" } });
    expect(states.get(SENSOR)?.val).toBe(21.5);
  });

  it("a device that will report its temperature gets the empty datapoint, new or left by an earlier version", async () => {
    for (const before of [undefined, 73.76]) {
      const { adapter, objects, states } = createMockAdapter();
      const sm = new StateManager(adapter as never, registry);
      if (before !== undefined) {
        objects.set(SENSOR, temperature("°F"));
        states.set(SENSOR, stored(before));
      }
      await sm.settleMissingTemperature({ ...createTestDevice(), temperatureUnit: "°F" }, true);
      expect(objects.get(SENSOR)).toMatchObject({ common: { unit: "°F", write: false } });
      expect(states.get(SENSOR)?.val).toBeNull();
    }
  });
});

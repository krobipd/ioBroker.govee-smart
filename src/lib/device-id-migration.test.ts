import { describe, expect, it, vi } from "vitest";
import { FakeAdapter } from "./adapter-fake";
import { DeviceIdRegistry } from "./device-id";
import { migrateDeviceIds } from "./device-id-migration";

const NS = "govee-smart.0";
const A_ID = "AB:CD:EF:12:34:56:52:5F";
const B_ID = "11:22:33:44:55:66:52:5F";
const OLD = `${NS}.devices.h61be_525f`;
const NEW = `${NS}.devices.h61be-525f`;
const LONG = `${NS}.devices.h61be-abcdef123456525f`;

type Stored = { common: Record<string, unknown>; native: Record<string, unknown> };

/** The fleet's fake adapter with what these tests set up and look at. */
class Db extends FakeAdapter {
  /** Every id the migration deleted, in order. */
  readonly deleted: string[] = [];
  /** Object writes below this id are refused. */
  refuse: string | undefined;

  constructor() {
    super({ namespace: NS });
  }

  setForeignObject(id: string, obj: unknown): Promise<{ id: string }> {
    return this.refuse && id.startsWith(this.refuse)
      ? Promise.reject(new Error("object store refused"))
      : super.setForeignObject(id, obj);
  }

  delForeignObjectAsync(id: string): Promise<void> {
    this.deleted.push(id);
    return super.delForeignObjectAsync(id);
  }

  /**
   * Put an object there as an earlier version left it.
   *
   * @param id its full id
   * @param type the object type
   * @param common its `common`
   * @param native its `native`
   */
  put(id: string, type: string, common: Record<string, unknown>, native: Record<string, unknown> = {}): void {
    this.objects.set(id, { _id: id, type, common, native });
  }

  /**
   * A stored object as it stands.
   *
   * @param id its full id
   */
  at(id: string): Stored | undefined {
    return this.objects.get(id) as Stored | undefined;
  }

  /**
   * The value a state holds.
   *
   * @param id its full id
   */
  value(id: string): unknown {
    return (this.states.get(id) as { val?: unknown } | undefined)?.val;
  }

  /**
   * Store a value with its times.
   *
   * @param id the full id
   * @param state the whole state
   */
  hold(id: string, state: Record<string, unknown>): void {
    this.states.set(id, state as never);
  }

  /**
   * The log lines of a level.
   *
   * @param level the level
   */
  linesOf(level: string): string[] {
    return this.lines.filter(line => line.level === level).map(line => line.message);
  }

  /**
   * A light tree: device, control channel, power with a recording, and its value.
   *
   * @param full the tree
   * @param deviceId Govee's device id
   * @param native extra device-object native
   */
  tree(full: string, deviceId: string, native: Record<string, unknown> = {}): void {
    const common = { name: "Couch", statusStates: { onlineId: `${full}.info.online` } };
    this.put(full, "device", common, { sku: "H61BE", deviceId, ...native });
    this.put(`${full}.control`, "channel", { name: "Control" });
    this.put(`${full}.control.power`, "state", {
      name: "Power",
      type: "boolean",
      role: "switch",
      read: true,
      write: true,
      custom: { "influxdb.0": { enabled: true } },
    });
    this.hold(`${full}.control.power`, { val: true, ack: true, ts: 1_700_000_000_011, lc: 1_700_000_000_007, q: 0 });
  }
}

/**
 * One start: the migration with a new registry.
 *
 * @param db the adapter
 * @returns how many trees moved, and the registry
 */
async function start(db: Db): Promise<{ moved: number; ids: DeviceIdRegistry }> {
  const ids = new DeviceIdRegistry();
  const { moved } = await migrateDeviceIds(db, ids);
  return { moved, ids };
}

describe("migrateDeviceIds", () => {
  it("moves a 2.x tree to its id with values, recordings, aliases and rooms, and says so", async () => {
    const db = new Db();
    db.tree(OLD, A_ID);
    db.put("alias.0.couch.power", "state", { name: "Couch", alias: { id: `${OLD}.control.power` } });
    db.put("enum.rooms.living", "enum", { members: [OLD, "hm-rpc.0.X"] });

    const { moved, ids } = await start(db);

    expect(moved).toBe(1);
    expect(db.at(OLD)).toBeUndefined();
    expect(db.at(NEW)?.native).toMatchObject({ sku: "H61BE", deviceId: A_ID });
    expect(db.at(NEW)?.native.movingTo ?? "").toBe("");
    expect(db.at(NEW)?.common.statusStates).toEqual({ onlineId: `${NEW}.info.online` });
    expect(db.states.get(`${NEW}.control.power`)).toMatchObject({
      val: true,
      ack: true,
      ts: 1_700_000_000_011,
      lc: 1_700_000_000_007,
      q: 0,
    });
    expect(db.at(`${NEW}.control.power`)?.common.custom).toEqual({
      "influxdb.0": { enabled: true, aliasId: `${OLD}.control.power` },
    });
    expect(db.at("alias.0.couch.power")?.common.alias).toEqual({ id: `${NEW}.control.power` });
    expect([...(db.at("enum.rooms.living")?.common.members as string[])].sort()).toEqual([NEW, "hm-rpc.0.X"].sort());
    expect(ids.prefixFor("H61BE", A_ID)).toBe("devices.h61be-525f");
    expect(db.linesOf("info")).toEqual([expect.stringContaining(`${OLD} → ${NEW}`)]);
    expect(db.linesOf("warn")).toEqual([]);
  });

  it("hands back the device objects it read", async () => {
    const db = new Db();
    db.tree(NEW, A_ID, { idScheme: 3, enteredIp: "10.0.0.7" });
    const { devices } = await migrateDeviceIds(db, new DeviceIdRegistry());
    expect(Object.keys(devices)).toEqual([NEW]);
    expect(devices[NEW]?.native).toMatchObject({ enteredIp: "10.0.0.7" });
  });

  it("records a tree that already carries the mark and moves nothing", async () => {
    const db = new Db();
    db.tree(NEW, A_ID, { idScheme: 3 });
    const before = structuredClone(Object.fromEntries(db.objects));
    const { moved, ids } = await start(db);
    expect(moved).toBe(0);
    expect(Object.fromEntries(db.objects)).toEqual(before);
    expect(ids.prefixFor("H61BE", A_ID)).toBe("devices.h61be-525f");
  });

  it("gives an old tree the long form when a marked tree of another device holds the short one", async () => {
    const db = new Db();
    db.tree(NEW, B_ID, { idScheme: 3 });
    db.tree(OLD, A_ID);
    await start(db);
    expect(db.at(NEW)?.native).toMatchObject({ deviceId: B_ID });
    expect(db.at(LONG)?.native).toMatchObject({ deviceId: A_ID });
  });

  it("decides the order by Govee's device id, not by the listing", async () => {
    // Two old trees of one model whose ids end alike (a 2.x install could only have them when one
    // device was renamed in between — the order of the listing must not pick the winner).
    const db = new Db();
    db.tree(`${NS}.devices.aa_old`, A_ID);
    db.tree(`${NS}.devices.zz_old`, B_ID);
    await start(db);
    // 1122… sorts before abcd…: the device B keeps the short form.
    expect(db.at(NEW)?.native).toMatchObject({ deviceId: B_ID });
    expect(db.at(LONG)?.native).toMatchObject({ deviceId: A_ID });
  });

  it("finishes a move 3.0.0 to 3.2.1 began to the journal's target, and keeps that id at the next start", async () => {
    const db = new Db();
    // The journal names a target the rule would not pick today — the journal decides.
    db.tree(OLD, A_ID, { movingTo: "devices.h61be-abcdef123456525f" });
    db.put(`${LONG}.control`, "channel", { name: "Control" });
    const { ids } = await start(db);
    expect(db.at(OLD)).toBeUndefined();
    expect(db.at(LONG)?.native).toMatchObject({ deviceId: A_ID });
    expect(ids.prefixFor("H61BE", A_ID)).toBe("devices.h61be-abcdef123456525f");
    // A device Govee does not name in this session is never built, so its tree stays without the mark.
    expect((await start(db)).ids.prefixFor("H61BE", A_ID)).toBe("devices.h61be-abcdef123456525f");
    expect(db.at(NEW)).toBeUndefined();
  });

  it("lets a leftover of a device whose tree is in place only fill in what is missing", async () => {
    const db = new Db();
    db.tree(NEW, A_ID, { idScheme: 3 });
    db.hold(`${NEW}.control.power`, { val: false, ack: true, ts: 1_700_000_000_099, lc: 1_700_000_000_099 });
    db.tree(OLD, A_ID);
    db.put(`${OLD}.control.brightness`, "state", { name: "Brightness", type: "number" });
    await start(db);
    expect(db.at(OLD)).toBeUndefined();
    // The kept tree's value wins; the missing datapoint arrives.
    expect(db.value(`${NEW}.control.power`)).toBe(false);
    expect(db.at(`${NEW}.control.brightness`)).toBeDefined();
    expect(db.at(NEW)?.native).toMatchObject({ idScheme: 3 });
  });

  it("leaves a tree without the mark alone when it already sits under its id", async () => {
    const db = new Db();
    db.tree(NEW, A_ID);
    const { moved, ids } = await start(db);
    expect(moved).toBe(0);
    expect(ids.prefixFor("H61BE", A_ID)).toBe("devices.h61be-525f");
    expect(db.value(`${NEW}.control.power`)).toBe(true);
    expect(db.deleted).toEqual([]);
  });

  it("moves groups inside groups.", async () => {
    const db = new Db();
    db.put(`${NS}.groups.basegroup_1311`, "device", { name: "Living" }, { sku: "BaseGroup", deviceId: "9901311" });
    await start(db);
    expect(db.at(`${NS}.groups.basegroup-1311`)).toBeDefined();
    expect(db.at(`${NS}.groups.basegroup_1311`)).toBeUndefined();
  });

  it("leaves pseudo-devices, trees without a device id and foreign objects alone", async () => {
    const db = new Db();
    db.put(`${NS}.devices.samemodegroup_9100`, "device", { name: "S" }, { sku: "SameModeGroup", deviceId: "9100" });
    db.put(`${NS}.devices.h6160_0011`, "device", { name: "N" }, { sku: "H6160" });
    db.put("other.0.devices.h61be_525f", "device", { name: "X" }, { sku: "H61BE", deviceId: A_ID });
    expect((await start(db)).moved).toBe(0);
    expect(db.at(`${NS}.devices.samemodegroup_9100`)).toBeDefined();
    expect(db.at(`${NS}.devices.h6160_0011`)).toBeDefined();
    expect(db.at("other.0.devices.h61be_525f")).toBeDefined();
  });

  it("takes only a device object for a tree — a channel that names a device is not one", async () => {
    const db = new Db();
    db.put(OLD, "channel", { name: "Stray" }, { sku: "H61BE", deviceId: A_ID });
    expect((await start(db)).moved).toBe(0);
    expect(db.at(OLD)).toBeDefined();
    expect(db.at(NEW)).toBeUndefined();
  });

  it("keeps going when one tree cannot be moved, and keeps that one for the next start", async () => {
    const db = new Db();
    db.tree(OLD, A_ID);
    db.put(
      `${NS}.devices.h6160_0011`,
      "device",
      { name: "Desk" },
      { sku: "H6160", deviceId: "AA:BB:CC:DD:EE:FF:00:11" },
    );
    db.refuse = NEW;
    expect((await start(db)).moved).toBe(1);
    expect(db.at(OLD)?.native).toMatchObject({ movingTo: NEW });
    expect(db.at(`${NS}.devices.h6160-0011`)).toBeDefined();
    expect(db.linesOf("warn")).toEqual([
      'Device "Couch": could not move devices.h61be_525f to devices.h61be-525f — object store refused; it is moved at the next start',
    ]);
  });

  it("a tree that cannot move stays under its old id this session, unmarked — the next start moves it with its recording (M8, 3.1.0)", async () => {
    const db = new Db();
    db.tree(OLD, A_ID);
    db.refuse = `${NEW}.control.power`;
    const first = (await start(db)).ids;
    expect(first.prefixFor("H61BE", A_ID)).toBe("devices.h61be_525f");
    expect(first.isUnmoved("devices.h61be_525f")).toBe(true);
    // the beginning of the move stands at the target: no other device gets that id, and the cleanup keeps it
    expect(first.prefixFor("H61BE", B_ID)).toBe("devices.h61be-112233445566525f");
    expect([...first.reservedTrees()]).toEqual(["devices.h61be-525f"]);

    // The next start fails once more, now in the move it takes up again: still one device, under the old id.
    const { moved, ids: second } = await start(db);
    expect(moved, "the tree itself is not moved a second time in one start").toBe(0);
    expect(second.prefixFor("H61BE", A_ID)).toBe("devices.h61be_525f");
    expect(second.isUnmoved("devices.h61be_525f")).toBe(true);
    expect([...second.reservedTrees()]).toEqual(["devices.h61be-525f"]);

    db.refuse = undefined;
    const third = (await start(db)).ids;
    expect(third.prefixFor("H61BE", A_ID)).toBe("devices.h61be-525f");
    expect(db.at(OLD)).toBeUndefined();
    expect(db.at(`${NEW}.control.power`)?.common.custom).toEqual({
      "influxdb.0": { enabled: true, aliasId: `${OLD}.control.power` },
    });
  });

  it("a tree whose id something else holds stays under its old id, and what holds it stays too", async () => {
    const db = new Db();
    db.tree(OLD, A_ID);
    db.put(NEW, "folder", { name: "Mine" });
    const { moved, ids } = await start(db);
    expect(moved).toBe(0);
    expect(ids.prefixFor("H61BE", A_ID)).toBe("devices.h61be_525f");
    expect([...ids.reservedTrees()]).toEqual(["devices.h61be-525f"]);
    expect(db.at(NEW)?.common).toEqual({ name: "Mine" });
    expect(db.value(`${OLD}.control.power`)).toBe(true);
    expect(db.linesOf("warn")).toEqual([expect.stringContaining(`${OLD} is not moved to ${NEW}`)]);
  });

  it("a leftover that cannot be filled in keeps the device in its complete tree", async () => {
    const db = new Db();
    db.tree(NEW, A_ID, { idScheme: 3 });
    db.tree(OLD, A_ID);
    db.put(`${OLD}.control.brightness`, "state", { name: "Brightness", type: "number" });
    db.refuse = `${NEW}.control.brightness`;
    for (const run of ["the move itself", "the move taken up again"]) {
      const said = db.linesOf("warn").length;
      const { ids } = await start(db);
      expect(db.linesOf("warn").length - said, `${run}: tried once in one start`).toBe(1);
      expect(ids.prefixFor("H61BE", A_ID), run).toBe("devices.h61be-525f");
      expect(ids.isUnmoved("devices.h61be-525f"), run).toBe(false);
      expect([...ids.reservedTrees()], run).toEqual(["devices.h61be_525f"]);
      expect(db.at(`${OLD}.control.brightness`), run).toBeDefined();
    }
  });

  it("a failed read of the object tree fails the start", async () => {
    const db = new Db();
    vi.spyOn(db, "getObjectViewAsync").mockRejectedValue(new Error("db down"));
    await expect(migrateDeviceIds(db, new DeviceIdRegistry())).rejects.toThrow("db down");
  });

  it("deletes the root of the old tree with its journal last (M9, round 72)", async () => {
    const db = new Db();
    db.tree(OLD, A_ID);
    await start(db);
    expect(db.deleted).toContain(`${OLD}.control.power`);
    expect(db.deleted.at(-1)).toBe(OLD);
  });

  it("a leftover hands its recording to the kept datapoint that has none — the same datapoint lives on (M8, 3.1.0)", async () => {
    const db = new Db();
    // A tree a session built after a failed move: no recording on power.
    db.tree(NEW, A_ID, { idScheme: 3 });
    delete db.at(`${NEW}.control.power`)?.common.custom;
    db.tree(OLD, A_ID, { movingTo: "devices.h61be-525f" });
    await start(db);
    expect(db.at(`${NEW}.control.power`)?.common.custom).toEqual({
      "influxdb.0": { enabled: true, aliasId: `${OLD}.control.power` },
    });
  });

  it("a leftover never overwrites a recording the kept datapoint already has", async () => {
    const db = new Db();
    db.tree(NEW, A_ID, { idScheme: 3 });
    const kept = { enabled: true, changesOnly: true };
    db.at(`${NEW}.control.power`)!.common.custom = { "influxdb.0": kept };
    db.tree(OLD, A_ID);
    await start(db);
    expect(db.at(`${NEW}.control.power`)?.common.custom).toMatchObject({ "influxdb.0": kept });
  });
});

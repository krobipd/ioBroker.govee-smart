// The one-time move of every 2.x tree (`devices.h61be_525f`) to the id rule of 3.0.0 (`devices.h61be-525f`). This file
// decides which tree goes where; the move itself is the fleet master's (`datapoint-move.ts`).

import { moveDatapoints, resumeMoves, type DatapointMoveAdapter } from "./datapoint-move";
import { followsIdRule, ID_SCHEME, idPiece, type DeviceIdRegistry } from "./device-id";
import { isPseudoGroupSku } from "./govee-constants";
import { errText } from "./err-text";

/** The device objects of the instance, keyed by full id. */
export type DeviceObjects = Record<string, ioBroker.Object | null | undefined>;

/** What the migration needs — the adapter itself (`this`). */
export interface IdMigrationAdapter extends DatapointMoveAdapter {
  /** Adapter log. */
  log: { info(msg: string): void; debug(msg: string): void; warn(msg: string): void };
  /** Reads the device objects of the instance. */
  getObjectViewAsync(
    design: "system",
    search: "device",
    params: { startkey: string; endkey: string },
  ): Promise<{ rows: Array<{ id: string; value: ioBroker.Object | null }> } | null | undefined>;
}

/** A device tree found at start. */
interface Tree {
  /** Namespace-relative id (`devices.h61be_525f` from 2.x, `devices.h61be-525f` since 3.0.0). */
  rel: string;
  sku: string;
  deviceId: string;
  /** The device object carries the mark of the current rule. */
  marked: boolean;
  /** The name to show in the log line. */
  label: string;
}

/** End of a sort-key range in an object view — every id below the prefix sorts before it. */
const SORT_KEY_END = "\u9999";

/**
 * The display name of a device object — a plain name or the English of a translated one.
 *
 * @param common the device object's `common`
 * @param fallback what to show without a name
 * @returns the name
 */
function labelOf(common: unknown, fallback: string): string {
  const name = (common as { name?: unknown } | undefined)?.name;
  if (typeof name === "string" && name.length > 0) {
    return name;
  }
  if (name && typeof name === "object") {
    const en = (name as Record<string, unknown>).en;
    if (typeof en === "string" && en.length > 0) {
      return en;
    }
  }
  return fallback;
}

/**
 * Every device tree below `devices.`/`groups.` that the migration can place: a device object whose
 * `native` names its SKU and Govee's device id (every version since the first writes both).
 *
 * @param namespace the adapter namespace
 * @param all the device objects of the instance
 * @param log the adapter log
 * @returns the trees
 */
function findTrees(namespace: string, all: DeviceObjects, log: IdMigrationAdapter["log"]): Tree[] {
  const trees: Tree[] = [];
  for (const [id, obj] of Object.entries(all)) {
    if (!obj || obj.type !== "device" || !id.startsWith(`${namespace}.`)) {
      continue;
    }
    const rel = id.slice(namespace.length + 1);
    if (!/^(devices|groups)\.[^.]+$/.test(rel)) {
      continue;
    }
    const native = (obj.native ?? {}) as Record<string, unknown>;
    if (typeof native.sku !== "string" || typeof native.deviceId !== "string" || native.deviceId.length === 0) {
      log.debug(`device id migration: ${rel} names no device — left to the cleanup`);
      continue;
    }
    if (isPseudoGroupSku(native.sku)) {
      continue;
    }
    trees.push({
      rel,
      sku: native.sku,
      deviceId: native.deviceId,
      marked: native.idScheme === ID_SCHEME,
      label: labelOf(obj.common, rel),
    });
  }
  return trees;
}

/**
 * Finish what an earlier start left, move every tree that is not under the current id rule to its id under it, and
 * record every tree in the registry. Runs once per start, before anything else touches the trees; the build of a device
 * writes the mark (`native.idScheme`, `createInfoStates`).
 *
 * Order: `resumeMoves` first — it also completes a move that 3.0.0 to 3.2.1 began with code of their own. The device of a
 * move it names as still open stays under the old id for this session, and nothing is made, moved or deleted at the
 * target; where the move only fills the device's complete tree, the device lives there and the leftover waits. Then the
 * trees under the current rule are recorded (their ids are taken), then every other tree gets its id from the registry —
 * sorted by Govee's device id, so which of two devices that end in the same four characters keeps the short id does not
 * depend on the order of the object listing. A second tree of a device whose tree is already in place only fills in what
 * the kept tree lacks, and goes.
 *
 * @param adapter the adapter (object and state calls, log)
 * @param registry the registry every device's tree is recorded in
 * @returns how many trees moved, and the device objects as the start read them
 */
export async function migrateDeviceIds(
  adapter: IdMigrationAdapter,
  registry: DeviceIdRegistry,
): Promise<{ moved: number; devices: DeviceObjects }> {
  const ns = adapter.namespace;
  const resumed = await resumeMoves(adapter, errText, {});
  const view = await adapter.getObjectViewAsync("system", "device", {
    startkey: `${ns}.`,
    endkey: `${ns}.${SORT_KEY_END}`,
  });
  const devices: DeviceObjects = Object.fromEntries((view?.rows ?? []).map(row => [row.id, row.value]));
  const trees = findTrees(ns, devices, adapter.log);

  const settled = new Set<Tree>();
  for (const move of resumed.values()) {
    if (!move.open) {
      continue;
    }
    // One tree beside another never steps aside, so an open move always left the device at its old id (`ids[0]`).
    const [old, ...others] = move.ids.map(id => id.slice(ns.length + 1));
    const tree = trees.find(({ rel }) => rel === old);
    const there = trees.filter(other => others.includes(other.rel) && other.deviceId === tree?.deviceId);
    if (tree) {
      settled.add(tree);
    }
    if (there.some(other => other.marked)) {
      // the device lives in the complete tree; what is left of the other one waits for the next start
      registry.reserve(old);
      continue;
    }
    // what stands at the target is the beginning of the same move, no tree of its own
    there.forEach(other => settled.add(other));
    others.forEach(rel => registry.reserve(rel));
    if (tree) {
      registry.keepUnmoved(tree.sku, tree.deviceId, tree.rel, others[others.length - 1]);
    } else {
      registry.reserve(old);
    }
  }

  const complete = new Set<string>();
  const placed = trees.filter(tree => !settled.has(tree) && (tree.marked || followsIdRule(tree)));
  for (const tree of placed.sort((a, b) => Number(b.marked) - Number(a.marked))) {
    if (registry.seed(tree.sku, tree.deviceId, tree.rel)) {
      complete.add(tree.rel);
      settled.add(tree);
    }
  }

  const pending = trees
    .filter(tree => !settled.has(tree))
    .sort((a, b) => idPiece(a.deviceId).localeCompare(idPiece(b.deviceId)) || a.rel.localeCompare(b.rel));
  let moved = 0;
  for (const tree of pending) {
    const target = registry.prefixFor(tree.sku, tree.deviceId);
    const fill = complete.has(target);
    let stays = false;
    try {
      const result = await moveDatapoints(adapter, `${ns}.${tree.rel}`, `${ns}.${target}`, errText, { fill });
      // the warning of the move names the reason
      stays = result.blocked === true;
    } catch (e) {
      stays = true;
      adapter.log.warn(
        `Device "${tree.label}": could not move ${tree.rel} to ${target} — ${errText(e)}; it is moved at the next start`,
      );
    }
    if (!stays) {
      complete.add(target);
      moved++;
    } else if (fill) {
      registry.reserve(tree.rel);
    } else {
      // Its values keep flowing into the tree its recordings belong to. Handing out the new id anyway built a fresh
      // tree there that the next start took as complete — without the recordings of what already stood there.
      registry.keepUnmoved(tree.sku, tree.deviceId, tree.rel, target);
    }
  }
  return { moved, devices };
}

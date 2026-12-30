import type * as utils from "@iobroker/adapter-core";
import {
  buildLanStateDefs,
  declaredSegmentBrightnessRange,
  LAN_STATE_IDS,
  SYNTHETIC_STATE_META,
  type StateDefinition,
} from "./capability-mapper";
import { GROUP_ICON, iconForGoveeType } from "./device-icons";
import { extendIfChanged, ObjectWrites } from "./object-write";
import { infoTypeStates, infoTypeValue, UNKNOWN_DEVICE_TYPE } from "./value-labels";
import { SEGMENT_COUNT_MAX, isOneSurface, resolveDeviceReachability } from "./device-manager/lookups";
import type { DeviceRegistry } from "./device-registry";
import { GOVEE_DEVICE_TYPE, isAppGroup, PSEUDO_GROUP_SKUS } from "./govee-constants";
import type { I18nKey } from "./i18n";
import { tDesc, tName, tNameWith } from "./i18n";
import { shownTemperature, shownTemperatureUnit, temperatureUnitOf, type TemperatureUnit } from "./temperature";
import { errText, type DeviceState, type GoveeDevice } from "./types";
import { DeviceIdRegistry, ID_SCHEME } from "./device-id";
import { migrateDeviceIds } from "./device-id-migration";
import { isLightAddress } from "./ipv4";
import { EFFECTS_CHANNEL } from "./effect-ids";
import { effectStateDefs } from "./effect-states";
import { effectWays, effectsOf } from "./effects";
import { PROJECTOR_CHANNELS } from "./projector";
import { removeObject, type Removal } from "./object-removal";
import { moveDatapoints, type DatapointMoveAdapter } from "./datapoint-move";

/**
 * High sort-end marker for getObjectView key ranges (`startkey: prefix,
 * endkey: prefix + SORT_KEY_END` covers every id below the prefix). U+9999 is
 * the conventional js-controller "after everything ASCII" endkey.
 */
const SORT_KEY_END = "香";

/**
 * Channels whose state-set is fully described by capability-driven stateDefs.
 * Only these get the stale-state cleanup pass — `info` is intentionally absent
 * because it mixes capability-driven states (diagnostics_export/result) with
 * adapter-managed ones (online, model, serial, ip, members) that come from
 * ensureState instead of stateDefs. Cleaning `info` by stateDef-set would
 * delete the adapter-managed ones.
 */
const MANAGED_CHANNELS = ["control", "scenes", "music", "snapshots", "sensor", "events", ...PROJECTOR_CHANNELS];
/**
 * Display names used when the channel object is (re-)created. `info` is
 * listed here even though it's not in MANAGED_CHANNELS — capability-mapper
 * emits states with `channel: "info"`, and without this entry the create
 * path would overwrite the original "Device Information" name with the
 * literal "info".
 */
const CHANNEL_NAME_KEYS: Record<string, I18nKey> = {
  control: "channelControls",
  scenes: "channelScenes",
  music: "channelMusic",
  snapshots: "channelSnapshots",
  sensor: "channelSensorData",
  events: "channelEvents",
  laser: "channelLaser",
  aurora: "channelAurora",
  effects: "channelEffects",
  info: "deviceInformation",
};

/**
 * Resolve a channel's display name at runtime.
 *
 * MUST resolve here, not at module scope: tName() calls
 * I18n.getTranslatedObject(), which throws "i18n not initialized" until the
 * adapter runs I18n.init() in onReady. A module-scope map of tName() calls
 * evaluates on import and crashes the adapter at startup — same class of bug
 * as the v2.13.2 SYNTHETIC_STATE_META fix (caught by the CI integration test,
 * not the unit suite). Unknown channels fall back to the raw id.
 *
 * @param channel Channel id (e.g. "control", "info")
 */
function channelName(channel: string): ioBroker.StringOrTranslated {
  const key = CHANNEL_NAME_KEYS[channel];
  return key ? tName(key) : channel;
}

/**
 * Best-effort channel routing for a synthetic state ID with no stateChannelMap
 * entry yet. Synthetic capabilities from the App-API poll and the OpenAPI-MQTT
 * handler arrive as `(stateId, value)` without a channel hint; for a sensor or
 * appliance the map is empty, and "control" would be visibly wrong (`info:
 * control.battery has no existing object`). Reads the channel straight from
 * {@link SYNTHETIC_STATE_META}; an unknown ID falls back to the safe default
 * "control". Keep IDs lowercase — resolveStatePath calls this on the raw stateId.
 *
 * @param stateId The raw state ID (e.g. "battery", "lack_water")
 */
function inferChannelFromStateId(stateId: string): string {
  return SYNTHETIC_STATE_META[stateId.toLowerCase()]?.channel ?? "control";
}

/** An address the user entered for a device (`native.enteredIp` of its device object). */
export interface EnteredAddress {
  /** Govee's model. */
  sku: string;
  /** Govee's device id. */
  deviceId: string;
  /** The address. */
  ip: string;
}

/**
 * The addresses the user entered, from the device objects: every device object whose `native` names its device and
 * carries an address of the user's network.
 *
 * @param objects The device objects of the instance
 */
export function enteredAddressesIn(objects: Record<string, ioBroker.Object | null | undefined>): EnteredAddress[] {
  const out: EnteredAddress[] = [];
  for (const obj of Object.values(objects)) {
    const native = (obj?.type === "device" ? obj.native : undefined) as Record<string, unknown> | undefined;
    if (
      native &&
      typeof native.sku === "string" &&
      typeof native.deviceId === "string" &&
      native.deviceId.length > 0 &&
      isLightAddress(native.enteredIp)
    ) {
      out.push({ sku: native.sku, deviceId: native.deviceId, ip: native.enteredIp });
    }
  }
  return out;
}

/** Manages ioBroker state creation and updates for Govee devices */
export class StateManager {
  private readonly adapter: utils.AdapterInstance;
  /**
   * Reads main's `unloading` flag — one truth, not a second marker. From then on only the stop's own last words
   * ({@link markAllOffline}) reach the database: a write behind the unload callback is lost (fleet suite D4).
   */
  private readonly isUnloading: () => boolean;
  /** Every object write and delete goes through here — the stop waits for the ones under way. */
  private readonly objectWrites: ObjectWrites;
  /**
   * Which tree belongs to which device — the one place that names a device's tree (3.0.0). Filled by
   * {@link migrateDeviceIds} at start; a device seen for the first time is given its id on the first ask.
   */
  readonly deviceIds = new DeviceIdRegistry();
  /** Maps "prefix.stateId" → channel name (populated during createDeviceStates) */
  private readonly stateChannelMap = new Map<string, string>();
  /**
   * Cache of state IDs already created via {@link ensureState} — skips the
   * `extendObject` round-trip on the hot path. Refreshed on
   * {@link removeDevice}/{@link forgetPrefix} so a re-pair doesn't reuse stale
   * cache entries.
   */
  private readonly ensuredStates = new Set<string>();
  /**
   * Keys of the one-shot cleanups already run ({@link firstThisRun}) — the
   * leftovers of an older version do not come back while the adapter runs, so
   * each cleanup costs its existence checks once per run, not once per build.
   */
  private readonly cleanedThisRun = new Set<string>();
  /**
   * Cached `.info.online` marker ids (namespace-less) for the 20-second rollup
   * round. The previous per-round full-namespace `getObjectView` scan grew
   * linearly with the whole state tree (>1000 rows on a 30-device install,
   * every 20 s) just to re-derive a set that only changes when a device is
   * created, migrated or removed — exactly the places that now maintain the
   * cache. `null` = not yet populated; {@link markAllOffline} (startup/shutdown,
   * where the object DB is the only truth) always refreshes it from the DB.
   */
  private onlineMarkerCache: Set<string> | null = null;
  /**
   * The online value each marker was last resolved to (by {@link syncInfoOnline}
   * or {@link markAllOffline}), keyed by marker id. The 20-second rollup counts
   * from here instead of re-reading every marker from the state database — the
   * round has just written exactly these values, so the two can't disagree.
   */
  private readonly resolvedOnline = new Map<string, boolean>();
  /**
   * The value each read-only state of this instance carries, as this run wrote or
   * confirmed it — see {@link writeReadOnly}.
   */
  private readonly readOnlyValues = new Map<string, { val: ioBroker.StateValue; ts: number }>();
  /**
   * The last value of each read-only state the database is known to hold. A refused write leaves {@link readOnlyValues},
   * but the value it was to replace still stands in the database ({@link knownReadOnly}).
   */
  private readonly storedReadOnly = new Map<string, { val: ioBroker.StateValue; ts: number }>();
  /** The writes of read-only states still running; `forgotten` = the state was deleted meanwhile ({@link holdWhile}). */
  private readonly runningWrites = new Set<{ readonly id: string; forgotten: boolean }>();
  /** The unit each temperature datapoint carries, once this run looked ({@link showTemperatureUnit}). */
  private readonly temperatureUnits = new Map<string, TemperatureUnit>();
  /** The running step per temperature datapoint ({@link showTemperatureUnit}). */
  private readonly temperatureTurns = new Map<string, Promise<unknown>>();
  /** The running write per object ({@link extendIfChanged}). */
  private readonly objectTurns = new Map<string, Promise<unknown>>();
  /** Whether `primeReadOnly` read the stored values — from then on a state not in memory has no value yet. */
  private readOnlyPrimed = false;
  /**
   * The whole state of every `diag.tier` and `info.tier` from the start's bulk read, by full id — what {@link moveTierToInfo}
   * carries along with its `ack`, `ts`, `lc` and `q`, so the move reads no read-only state one by one.
   */
  private readonly tierMoveStates = new Map<string, ioBroker.State>();
  /** Device reports that came before the tree was ready, merged per device ({@link holdDeviceState}). */
  private readonly heldDeviceStates = new Map<string, { device: GoveeDevice; state: Partial<DeviceState> }>();
  /** The read-only states this run created from its definitions (`common.write: false`). */
  private readonly readOnlyIds = new Set<string>();
  /** This instance's device catalog — quirks for the LAN default states. */
  private readonly registry: DeviceRegistry;
  /**
   * The tree build currently running, per device prefix — see
   * {@link runDeviceBuild}. An entry leaves the map once its build settled.
   */
  private readonly buildChain = new Map<string, Promise<unknown>>();
  /**
   * Whether a device is one the adapter runs — set by main to the device manager's own answer. A build queued for a
   * device that left the device map in between (deleted on its card, gone from the account) writes nothing: it would
   * put back the tree that was just deleted.
   */
  private isLiveDevice: (device: GoveeDevice) => boolean = () => true;
  /** The addresses the user entered, as the device objects held them at the start ({@link migrateDeviceIds}). */
  private enteredAtStart: EnteredAddress[] = [];
  /**
   * What was last written to a device object (name, icon, online pointer), per
   * device prefix. Guards the one write in {@link createInfoStates} that
   * carries a name the adapter did not invent, so the repeated phase callbacks
   * do not rewrite an unchanged object. In-memory on purpose: a persisted map
   * would skip the write on the first start after an update and the new name
   * would never reach an existing tree — the very defect that dropping
   * `preserve` fixes.
   */
  private readonly deviceObjectSignature = new Map<string, string>();

  /**
   * @param adapter The ioBroker adapter instance
   * @param registry This instance's device catalog
   * @param isUnloading Reads main's `unloading` flag
   * @param objectWrites The adapter's object writes under way, which `onUnload` waits for
   */
  constructor(
    adapter: utils.AdapterInstance,
    registry: DeviceRegistry,
    isUnloading: () => boolean = () => false,
    objectWrites: ObjectWrites = new ObjectWrites(isUnloading),
  ) {
    this.adapter = adapter;
    this.registry = registry;
    this.isUnloading = isUnloading;
    this.objectWrites = objectWrites;
  }

  /**
   * Force-replace `common.states` on a persisted state object if any existing
   * value is non-string (= translation object from older releases), or if a
   * persisted key is missing from a fresh map that carries real options (a
   * shrunken list, 2026-09-22 — see the guard below).
   *
   * A full replace of the MAP is required: js-controller's `extendObject`
   * deep-merges via node.extend (verified against js-controller 7.2.2 /
   * node.extend 2.0.3) — same-key values ARE replaced, but stale keys absent
   * from `fresh` survive the merge, and one surviving translation-object value
   * is enough to keep crashing the Admin. Same React-#31 fix-pattern as hassemu
   * v1.27.2 (URL-dropdown) and v1.28.4 (mode-dropdown): Admin renders
   * states-VALUES as React children, so a translation object triggers React
   * Error #31 → fatal "Error in GUI" on dropdown open (write:true) or any
   * render path (write:false like info.tier).
   *
   * ⚠️ Until 2.37.1 the replace was `delObject` → `setObjectNotExists`, and the
   * comment here claimed the state value survives in the states DB. It does
   * not. Measured in the source of the baseline controller
   * (`@iobroker/js-controller-adapter` 7.2.2, `_delForeignObject`): deleting an
   * object of type `state` also calls `delForeignState` on it AND
   * `removeIdFromAllEnums`. So a repair that only wanted to fix a dropdown map
   * threw away the datapoint's current VALUE and every room/function the user
   * had assigned it to — silently, on exactly the long-lived installs that
   * carry both. Nothing restores an enum membership.
   *
   * The replacement keeps the object and is the fleet form for dropping a key
   * (2026-09-12): read the object back, put the corrected map on the copy and
   * write it WHOLE with one `setForeignObject` — no merge, so no stale key can
   * survive, and nothing is deleted: value, history (`common.custom`), name
   * and enum membership all travel with the copy. (2.38.0 briefly wrote the
   * map as `null` and then fresh — two `extendObject`s with a window in which
   * the datapoint had nothing to pick from; 2.38.1 replaced that by this.)
   *
   * @param id    Full state path.
   * @param fresh Plain-string `common.states` map to write.
   */
  private repairCommonStatesIfBuggy(id: string, fresh: Record<string, string>): Promise<void> {
    // The build's object write is skipped while stopping (extendIfChanged) — and so is its repair
    return this.objectWrites.run(() => this.rewriteCommonStates(id, fresh), undefined);
  }

  /**
   * The repair itself, see {@link repairCommonStatesIfBuggy}.
   *
   * @param id    Full state path.
   * @param fresh Plain-string `common.states` map to write.
   */
  private async rewriteCommonStates(id: string, fresh: Record<string, string>): Promise<void> {
    const existing = await this.adapter.getObjectAsync(id).catch(() => null);
    if (!existing) {
      return;
    }
    const states = existing.common?.states;
    // No map at all: the caller's own extendObject just wrote `fresh` into a
    // fresh object, there is nothing stale to clear.
    if (!states || typeof states !== "object") {
      return;
    }
    const persisted = states as Record<string, unknown>;
    const buggy = Object.values(persisted).some(v => typeof v !== "string");
    // A shrunken list is the second reason for a whole write: a scene Govee
    // withdrew keeps its key through the merge and stays selectable while it
    // resolves to nothing. Only a REAL fresh map may shrink the persisted one —
    // the early build of a start-up carries `{0: "---"}` before the scene job
    // has run, and letting it wipe last session's list would leave the
    // dropdown empty for the whole session whenever that job then fails
    // (issue #46 analysis, 2026-09-22).
    const freshHasOptions = Object.keys(fresh).length > 1;
    const shrunk = freshHasOptions && Object.keys(persisted).some(k => !(k in fresh));
    if (!buggy && !shrunk) {
      return;
    }
    // The read-back object with the corrected map, written whole — one write,
    // nothing deleted. `setForeignObject` takes the FULL id (and its *Async
    // twin is deprecated in @iobroker/types 7.2.2). The read-back type is the
    // union of every object kind; only state objects ever reach this repair,
    // which is what the cast says.
    existing.common.states = fresh;
    const full = `${this.adapter.namespace}.${id}` as const;
    await this.adapter.setForeignObject(full, existing as ioBroker.SettableObject<ioBroker.StateObject>).catch(e => {
      // The stale keys survive until the next run — the caller's extendObject
      // rewrites the map from the definition before this is reached again.
      this.adapter.log.debug(`could not rewrite common.states of ${id}: ${errText(e)}`);
    });
  }

  /**
   * @param id Voller State-Pfad (`devices.X.info.Y`)
   */
  private async safeDeleteState(id: string): Promise<void> {
    // Whatever gets deleted must be re-creatable later — drop it from the
    // "already ensured" cache in the same breath.
    this.ensuredStates.delete(id);
    this.forgetReadOnly(id);
    // Deleting a state object deletes its value too (js-controller 7.2.2,
    // `_delForeignObject`: `delForeignState` for `type: "state"`).
    await this.remove(id).catch(() => undefined);
  }

  /**
   * Remove an own object through the fleet master `object-removal.ts`: the user's two deletion options decide about a
   * datapoint with a recording (round 185) — it stays, or its recorded data goes first, and the log names what stayed.
   * Once the instance is stopping nothing is removed any more; the next start finds it again.
   *
   * @param id The own id (`devices.X.control.Y`)
   * @param recursive With every object below it
   */
  private remove(id: string, recursive = false): Promise<Removal> {
    return this.objectWrites.run(() => removeObject(this.adapter, id, { recursive }), { removed: [], kept: [] });
  }

  /**
   * Remove a synthetic App-API/OpenAPI-MQTT sensor state (e.g. a phantom
   * `humidity` on a temp-only thermometer) at most once per adapter run.
   * These states are created ad-hoc by the App-API pipe and are NOT covered by
   * any def-driven cleanup, so a datapoint that should no longer exist (Govee's
   * `hum:0` sentinel on a device without a humidity capability, #31) would
   * otherwise linger forever. Existence-checked via {@link safeDeleteState}, so
   * it's a silent no-op on installs that never had the state.
   *
   * @param prefix Device object ID prefix
   * @param stateId Synthetic state ID (e.g. "humidity")
   */
  async removeSyntheticStateOnce(prefix: string, stateId: string): Promise<void> {
    if (this.firstThisRun(`${prefix}.${stateId}`)) {
      await this.safeDeleteState(this.resolveStatePath(prefix, stateId));
    }
  }

  /**
   * One-shot removal of an `info.<stateId>` object, guarded by the same
   * per-run set as {@link removeSyntheticStateOnce}. Used to drop an info field
   * a device no longer carries — e.g. `info.ip` on a BLE→gateway sensor, which
   * shows `info.gateway` instead. Because `device.gateway` is sticky, this is a
   * one-time transition (first discovery / upgraded install); after the guard
   * is set the object tree is never toggled again.
   *
   * @param prefix Device object prefix (e.g. "devices.h5109-001a")
   * @param stateId Info state id under the `info` channel (e.g. "ip")
   */
  async removeInfoStateOnce(prefix: string, stateId: string): Promise<void> {
    const id = `${prefix}.info.${stateId}`;
    if (this.firstThisRun(id)) {
      await this.safeDeleteState(id);
    }
  }

  /**
   * True the first time this run asks for `key` — the guard of every one-shot cleanup.
   *
   * @param key What the cleanup is about (a state id, or a tree plus the cleanup's name)
   */
  private firstThisRun(key: string): boolean {
    if (this.cleanedThisRun.has(key)) {
      return false;
    }
    this.cleanedThisRun.add(key);
    return true;
  }

  /**
   * Push the device's trust tier (verified/reported/seed/unknown) into
   * the user-visible `info.tier` state. Called after every device-state
   * refresh so the value tracks any registry change between adapter
   * restarts (e.g. seed → verified once a tester confirms). No-op for
   * groups (BaseGroup has no per-device tier).
   *
   * @param device Govee device
   * @param tier Canonical tier label
   */
  async updateDeviceTier(device: GoveeDevice, tier: string): Promise<void> {
    if (isAppGroup(device)) {
      return;
    }
    const prefix = this.devicePrefix(device);
    // read-only: compared in memory, written only on a change
    await this.writeReadOnly(`${prefix}.info.tier`, tier).catch(() => undefined);
  }

  /**
   * Say that nothing is reachable — for startup and for shutdown.
   *
   * `info.online` is what colours a device in the admin's object tree. On its last
   * value it keeps every Govee device green for as long as the instance is switched
   * off, and after a crash the previous run's values stand until the 20-second sync
   * has run and the devices are known again — for a LAN light that is another 90
   * seconds of reply timeout on top.
   *
   * Works off the marker list, not off the device map: at startup no device is
   * known yet, and at shutdown the map may already be torn down. Everything that
   * carries an `info.online` state is covered in one pass, devices and the group
   * rollup alike.
   *
   * Startup is the one moment the object database has to be scanned — the cache
   * is cold and a previous run's leftovers are only known there. At shutdown the
   * cache has been maintained by every create / migrate / remove since, so no
   * scan runs and the host's one-second stop budget goes into the writes
   * themselves, which are issued in parallel for the same reason.
   *
   * This is the start's call: once the instance is stopping it writes nothing — a start that runs on past a stop
   * would write after the unload callback (fleet suite D4). The stop calls {@link markAllOfflineAtStop}.
   *
   * @returns the state ids that were set to false
   */
  public async markAllOffline(): Promise<string[]> {
    return this.markOffline((id, val) => this.writeReadOnly(id, val));
  }

  /**
   * {@link markAllOffline} as the stop's own last words — it writes while the instance is stopping; `onUnload` awaits
   * it before its callback.
   *
   * @returns the state ids that were set to false
   */
  public async markAllOfflineAtStop(): Promise<string[]> {
    return this.markOffline((id, val) => this.storeReadOnly(id, val));
  }

  /**
   * Set every online marker and the rollup offline through the given writer.
   *
   * @param write How a read-only state is written
   * @returns the state ids that were set to false
   */
  private async markOffline(write: (id: string, val: ioBroker.StateValue) => Promise<void>): Promise<string[]> {
    const ids = await this.onlineMarkerIds();
    for (const id of ids) {
      this.resolvedOnline.set(id, false);
    }
    await Promise.all(ids.map(id => write(id, false).catch(() => undefined)));
    await this.clearDeviceRollup(write);
    return ids;
  }

  /**
   * Every state id that exists below this instance, without the namespace.
   *
   * @returns the ids, or an empty list when the object database does not answer
   */
  private async existingStateIds(): Promise<string[]> {
    try {
      const view = await this.adapter.getObjectViewAsync("system", "state", {
        startkey: `${this.adapter.namespace}.`,
        endkey: `${this.adapter.namespace}.${SORT_KEY_END}`,
      });
      return (view?.rows ?? []).map(row => row.id.replace(`${this.adapter.namespace}.`, ""));
    } catch (e) {
      this.adapter.log.debug(`cannot list states: ${errText(e)}`);
      return [];
    }
  }

  /**
   * The online markers of devices and of the group rollup. Served from
   * {@link onlineMarkerCache}; the object DB is scanned only while the cache is
   * cold — i.e. once, at startup, where a previous run's leftovers must be found.
   * Every later create / migrate / remove maintains the cache.
   *
   * @returns the state ids ending in `.info.online`
   */
  private async onlineMarkerIds(): Promise<string[]> {
    if (this.onlineMarkerCache) {
      return Array.from(this.onlineMarkerCache);
    }
    const ids = (await this.existingStateIds()).filter(id => id.endsWith(".info.online"));
    this.onlineMarkerCache = new Set(ids);
    return ids;
  }

  /**
   * Create the three rollup datapoints, without writing a value.
   *
   * Called from onReady as well as from {@link writeDeviceRollup}: created only
   * by the 20-second round, they did not exist until the first tick — long
   * enough for the object-inventory run to finish without them, so name, role,
   * type and description of the three were judged by no gate, and whether they
   * made it into the committed inventory depended on how fast the machine was
   * (audit 2026-09-12, F8). The VALUES stay with the round that resolves the
   * markers — a summary computed anywhere else drifts from what the individual
   * devices say.
   */
  public async ensureDeviceRollupStates(): Promise<void> {
    await this.ensureState("info.devicesTotal", {
      name: tName("devicesTotal"),
      type: "number",
      role: "value",
      def: 0,
      descKey: "descDevicesTotal",
    });
    await this.ensureState("info.devicesOnline", {
      name: tName("devicesOnline"),
      type: "number",
      role: "value",
      def: 0,
      descKey: "descDevicesOnline",
    });
    await this.ensureState("info.devicesAllOnline", {
      name: tName("devicesAllOnline"),
      type: "boolean",
      role: "indicator",
      def: false,
      descKey: "descDevicesAllOnline",
    });
  }

  /**
   * Write the device rollup: how many devices exist, how many are reachable, and
   * whether that is all of them.
   *
   * Answers at a glance what otherwise means opening ten nodes, and gives an
   * automation one datapoint to hang on instead of ten.
   *
   * Counts REAL devices only — the Govee app's groups live in the tree as
   * pseudo-devices and would inflate the number beyond what the user physically
   * owns. Total = the marker list ({@link onlineMarkerCache}); online = the
   * values the same round just resolved ({@link resolvedOnline}) — no marker is
   * read back from the state database for a number the adapter wrote itself
   * a moment ago. A marker nobody resolved this run (a device not in the map,
   * e.g. one still waiting to be reaped) counts as offline, which is exactly
   * what {@link markAllOffline} wrote for it at startup.
   *
   * @returns total and online counts, for the caller to log or assert on
   */
  public async writeDeviceRollup(): Promise<{ total: number; online: number }> {
    const ids = await this.onlineMarkerIds();
    const deviceIds = ids.filter(id => id.startsWith("devices."));
    const online = deviceIds.filter(id => this.resolvedOnline.get(id) === true).length;
    const total = deviceIds.length;
    await this.ensureDeviceRollupStates();
    await this.writeReadOnly("info.devicesTotal", total);
    await this.writeReadOnly("info.devicesOnline", online);
    await this.writeReadOnly("info.devicesAllOnline", total > 0 && online === total);
    return { total, online };
  }

  /**
   * Merge into an object only when that changes something (fleet rule, round 61) —
   * every tree build ran through every object again and rewrote it unchanged.
   *
   * One write per object at a time: behind a state object js-controller reads the state and writes the `def` where
   * there is no value (8.0.2 `adapter.ts` `_setObjectWithDefaultValue`, `_extendObject`). A second write in between
   * found none either and wrote the `def` once more, and a value written after it was lost to the first one's
   * (CI 51832923850). Whoever returns from here finds the object with its `def` in place.
   *
   * @param id Namespace-less object id
   * @param patch What `extendObject` would merge
   */
  private async extendIfChanged(id: string, patch: ioBroker.PartialObject): Promise<void> {
    // Once the instance is stopping only the stop itself writes, and it writes no object — a build or a start that
    // runs on past the stop would write after the unload callback (fleet suite D4)
    await this.inTurn(this.objectTurns, id, () =>
      this.objectWrites.run(() => extendIfChanged(this.adapter, id, patch), false),
    );
  }

  /**
   * Run a step after every earlier step of the same key has ended, also a failed one; steps of different keys run side
   * by side. A key leaves the map with its last step.
   *
   * @param turns The last step per key
   * @param key What only one step at a time may work on
   * @param step The step — it never waits for another one of the same key
   */
  private inTurn<T>(turns: Map<string, Promise<unknown>>, key: string, step: () => Promise<T>): Promise<T> {
    const turn = (turns.get(key) ?? Promise.resolve()).then(step, step);
    turns.set(key, turn);
    const leave = (): void => {
      if (turns.get(key) === turn) {
        turns.delete(key);
      }
    };
    turn.then(leave, leave);
    return turn;
  }

  /**
   * Write a state only the adapter writes (`common.write: false`) — only when it
   * differs from what this run already wrote or confirmed, compared IN MEMORY
   * (fleet rule, round 62): `setStateChangedAsync` reads the state back from the
   * database on every call, and the 20-second round did that for every marker.
   * The values of the last run come from ONE bulk read at the start
   * (`primeReadOnly`, round 77: no single read of a read-only state); without it
   * the first write of a run goes out uncompared.
   *
   * @param id State id (namespace-less)
   * @param val The value
   */
  async writeReadOnly(id: string, val: ioBroker.StateValue): Promise<void> {
    if (this.isUnloading()) {
      return;
    }
    await this.storeReadOnly(id, val);
  }

  /**
   * Whether a state carries a value already — from the start's bulk read once it ran, else one read.
   *
   * @param id State id (namespace-less)
   */
  private async hasStoredValue(id: string): Promise<boolean> {
    if (this.readOnlyPrimed) {
      return this.knownReadOnly(id) !== undefined;
    }
    const current = await this.adapter.getStateAsync(id).catch(() => null);
    return current?.val !== undefined && current?.val !== null;
  }

  /**
   * {@link writeReadOnly} without the unload check — for the stop's own last words.
   *
   * @param id State id (namespace-less)
   * @param val The value
   */
  private async storeReadOnly(id: string, val: ioBroker.StateValue): Promise<void> {
    if (this.holdsReadOnly(id, val)) {
      return;
    }
    await this.holdWhile(id, { val, ts: Date.now() }, () => this.adapter.setState(id, { val, ack: true }));
  }

  /**
   * Hold a value in memory and write it. It is held BEFORE the write — a second value of the same moment compares
   * against this one, not against the state it replaces — and forgotten when the write fails: the database never got
   * it, so the next call has to write it again. A newer value held meanwhile stays. The value the database took last
   * stays known ({@link knownReadOnly}).
   *
   * @param id State id (namespace-less)
   * @param held The value with its time
   * @param held.val The value
   * @param held.ts Its time
   * @param write The write
   */
  private async holdWhile<T>(
    id: string,
    held: { val: ioBroker.StateValue; ts: number },
    write: () => Promise<T>,
  ): Promise<T> {
    this.readOnlyValues.set(id, held);
    const running = { id, forgotten: false };
    this.runningWrites.add(running);
    try {
      const written = await write();
      // Deleted meanwhile: it has no stored value any more
      if (!running.forgotten) {
        this.storedReadOnly.set(id, held);
      }
      return written;
    } catch (e) {
      if (this.readOnlyValues.get(id) === held) {
        this.readOnlyValues.delete(id);
      }
      throw e;
    } finally {
      this.runningWrites.delete(running);
    }
  }

  /**
   * What is known of a read-only state without a read: the value held for it, or after a refused write the one the
   * database still holds. Undefined = it has no value yet.
   *
   * @param id State id (namespace-less)
   */
  private knownReadOnly(id: string): { val: ioBroker.StateValue; ts: number } | undefined {
    return this.readOnlyValues.get(id) ?? this.storedReadOnly.get(id);
  }

  /**
   * Read every stored value of this instance ONCE, at the start — `writeReadOnly` then compares in memory and never
   * reads a single state (fleet rule, round 77).
   */
  async primeReadOnly(): Promise<void> {
    const states = await this.adapter.getStatesAsync("*").catch(() => null);
    if (!states) {
      return;
    }
    const ns = `${this.adapter.namespace}.`;
    for (const [fullId, state] of Object.entries(states)) {
      if (state && fullId.startsWith(ns)) {
        const stored = { val: state.val, ts: state.ts };
        this.readOnlyValues.set(fullId.slice(ns.length), stored);
        this.storedReadOnly.set(fullId.slice(ns.length), stored);
        if (fullId.endsWith(".diag.tier") || fullId.endsWith(".info.tier")) {
          this.tierMoveStates.set(fullId, state);
        }
      }
    }
    this.readOnlyPrimed = true;
  }

  /**
   * Forget the in-memory value of every state at or below an id — a deleted state has no value any more, and the next
   * write of a re-created one must reach the database (js-controller sets only its `def` when it creates it).
   *
   * @param id State, channel or device id (namespace-less)
   */
  private forgetReadOnly(id: string): void {
    const gone = (key: string): boolean => key === id || key.startsWith(`${id}.`);
    for (const known of [this.readOnlyValues, this.storedReadOnly, this.temperatureUnits]) {
      for (const key of known.keys()) {
        if (gone(key)) {
          known.delete(key);
        }
      }
    }
    for (const running of this.runningWrites) {
      running.forgotten ||= gone(running.id);
    }
  }

  /**
   * Bring an existing temperature datapoint to the unit its device is set to (GV-11): the unit, its limits and the
   * value it holds change together, so nobody reads 22 °F for 22 °C. The value keeps its time and its confirmation —
   * a wish nobody confirmed stays unconfirmed (GV-13), and the state-change router ignores the adapter's own write.
   *
   * Everything that writes a temperature runs here, one step per datapoint at a time, and learns the unit when its
   * turn comes: a reading converted before the change and written after it would stand there as 22 °F.
   *
   * When the database refuses the change, the value is written in the unit the datapoint still carries, and the next
   * call tries again. Without a value to write the refusal is the caller's: a build that ran on would write the new
   * unit on the old value.
   *
   * @param id State id (namespace-less)
   * @param device The device whose setting names the unit
   * @param write Writes a value in that unit, once the datapoint carries it
   */
  showTemperatureUnit(
    id: string,
    device: Pick<GoveeDevice, "temperatureUnit">,
    write?: (unit: TemperatureUnit) => Promise<void>,
  ): Promise<void> {
    return this.inTurn(this.temperatureTurns, id, async () => {
      const unit = shownTemperatureUnit(device);
      try {
        await this.bringToUnit(id, unit);
      } catch (e) {
        if (!write) {
          throw e;
        }
        this.adapter.log.debug(`could not show ${id} in ${unit}: ${errText(e)}`);
        const carried = this.temperatureUnits.get(id);
        if (carried) {
          await write(carried);
        }
        return;
      }
      await write?.(unit);
    });
  }

  /**
   * The unit a temperature datapoint carries — what a value the user wrote there is meant in. Not the device's setting
   * while the database refuses the change ({@link showTemperatureUnit}).
   *
   * @param id State id (namespace-less)
   * @param device The device, for a datapoint this run has not looked at yet
   */
  carriedTemperatureUnit(id: string, device: Pick<GoveeDevice, "temperatureUnit">): TemperatureUnit {
    return this.temperatureUnits.get(id) ?? shownTemperatureUnit(device);
  }

  /**
   * The step behind {@link showTemperatureUnit}. Unit and value change together or not at all: when one of them is
   * refused, the datapoint gets its old unit and limits back.
   *
   * @param id State id (namespace-less)
   * @param unit The unit to show
   */
  private async bringToUnit(id: string, unit: TemperatureUnit): Promise<void> {
    if (this.isUnloading() || this.temperatureUnits.get(id) === unit) {
      return;
    }
    const common = (await this.adapter.getObjectAsync(id))?.common as Partial<ioBroker.StateCommon> | undefined;
    if (!common) {
      return;
    }
    const from = temperatureUnitOf(common.unit);
    if (from && from !== unit) {
      this.temperatureUnits.set(id, from);
      // A read-only state comes from memory, never one by one (fleet rule, round 77); only the adapter writes it.
      const known = this.knownReadOnly(id);
      const state =
        this.readOnlyPrimed && this.isReadOnlyState(id)
          ? known && { ...known, ack: true }
          : await this.adapter.getStateAsync(id);
      const before: Partial<ioBroker.StateCommon> = { unit: from };
      const after: Partial<ioBroker.StateCommon> = { unit };
      for (const key of ["min", "max"] as const) {
        const limit = common[key];
        if (typeof limit === "number") {
          before[key] = limit;
          after[key] = shownTemperature(limit, from, unit);
        }
      }
      try {
        await this.extendIfChanged(id, { common: after });
        if (typeof state?.val === "number" && !this.isUnloading()) {
          const val = shownTemperature(state.val, from, unit);
          const { ack, ts } = state;
          await this.writeNoted(id, val, () => this.adapter.setState(id, { val, ack, ts }), ts);
        }
      } catch (e) {
        await this.extendIfChanged(id, { common: before });
        throw e;
      }
    }
    this.temperatureUnits.set(id, unit);
  }

  /**
   * The measured temperature of a device whose account delivers none (GV-11): the number an earlier version took from
   * Govee's API had no unit. A device that will report its own temperature has the datapoint, empty until then — on a
   * new installation as after an update; any other loses it, by the user's two deletion options.
   *
   * @param device Govee device
   * @param willReport Whether its own status push carries the temperature
   */
  async settleMissingTemperature(device: GoveeDevice, willReport: boolean): Promise<void> {
    const prefix = this.devicePrefix(device);
    const id = `${prefix}.sensor.temperature`;
    // In the datapoint's turn: a reading that comes while it is being removed creates it anew, behind the removal
    await this.inTurn(this.temperatureTurns, id, async () => {
      if (!willReport) {
        await this.removeSyntheticStateOnce(prefix, "temperature");
        return;
      }
      await this.ensureSyntheticStateObject(prefix, "temperature", undefined, shownTemperatureUnit(device));
      await this.writeReadOnly(id, null);
    });
  }

  /**
   * Whether a state is one only the adapter writes — created read-only by this run from its definitions or as a
   * synthetic sensor/event state.
   *
   * @param id State id (namespace-less)
   */
  isReadOnlyState(id: string): boolean {
    if (this.readOnlyIds.has(id)) {
      return true;
    }
    // A synthetic sensor/event datapoint is read-only by construction (ensureSyntheticStateObject) — also when a write
    // reaches it before this run ensured its object.
    const parts = id.split(".");
    const stateId = parts[parts.length - 1];
    return (
      parts[0] === "devices" &&
      SYNTHETIC_STATE_META[stateId.toLowerCase()] !== undefined &&
      parts[parts.length - 2] === inferChannelFromStateId(stateId)
    );
  }

  /**
   * Write a value that does not go through `writeReadOnly` (a reading with its measurement time, a default) and keep
   * the in-memory value of a read-only state in step with it ({@link holdWhile}).
   *
   * @param id State id (namespace-less)
   * @param val The value written
   * @param write The write
   * @param ts The time it is written with, now by default
   */
  writeNoted<T>(id: string, val: ioBroker.StateValue, write: () => Promise<T>, ts: number = Date.now()): Promise<T> {
    return this.isReadOnlyState(id) ? this.holdWhile(id, { val, ts }, write) : write();
  }

  /**
   * Whether a read-only state is known to carry this value already — from memory, never a read.
   *
   * @param id State id (namespace-less)
   * @param val The value
   */
  holdsReadOnly(id: string, val: ioBroker.StateValue): boolean {
    return this.readOnlyValues.get(id)?.val === val;
  }

  /**
   * Clear the rollup — for startup and shutdown.
   *
   * "8 of 10 online" while nothing is being read is the same lie the per-device
   * markers tell. `devicesTotal` deliberately STAYS: how many devices exist did not
   * change just because nobody is looking. Only touches states that already exist,
   * so a fresh install does not get a rollup it never had.
   *
   * @param write How a read-only state is written — the start's writer or the stop's
   */
  private async clearDeviceRollup(write: (id: string, val: ioBroker.StateValue) => Promise<void>): Promise<void> {
    // Two targeted existence checks, not a scan of the whole tree: this runs
    // inside the host's one-second stop budget. A state this run created is
    // known from the ensure cache; otherwise one object read decides.
    const exists = async (id: string): Promise<boolean> =>
      this.ensuredStates.has(id) || (await this.adapter.getObjectAsync(id).catch(() => null)) != null;
    await Promise.all([
      exists("info.devicesOnline").then(ok => (ok ? write("info.devicesOnline", 0) : undefined)),
      exists("info.devicesAllOnline").then(ok => (ok ? write("info.devicesAllOnline", false) : undefined)),
    ]).catch(() => undefined);
  }

  /**
   * Clear the diagnostics layouts of earlier versions: v2.1.0 `info.diagnostics_*`,
   * the datapoints of the `diag` channel that later versions dropped, and since
   * 3.3.0 the channel itself — its last datapoint `diag.tier` moves to `info.tier`.
   * The new datapoints are created by the regular build before this runs. Once
   * per run and tree — until 3.1.0 every build of the device asked again (audit YAGNI-8).
   *
   * @param device Govee device
   */
  async migrateLegacyDiagnostics(device: GoveeDevice): Promise<void> {
    if (isAppGroup(device)) {
      return;
    }
    const prefix = this.devicePrefix(device);
    if (!this.firstThisRun(`${prefix}#legacy-diagnostics`)) {
      return;
    }
    for (const stale of ["diagnostics_export", "diagnostics_result", "diagnostics_tier"]) {
      await this.safeDeleteState(`${prefix}.info.${stale}`);
      this.stateChannelMap.delete(`${prefix}.${stale}`);
    }
    // 2.29.0: the report became a file, so `diag.result` — which held the whole
    // JSON, measured 67,917 characters on an H61BE — is gone. It cannot leave
    // on its own: `cleanupCloudOwnedStates` only sweeps the channels it manages
    // and `diag` is not one of them, so without this the fat datapoint would
    // sit in every upgraded install forever. The adapter owns its datapoint
    // inventory, so it clears it itself.
    await this.safeDeleteState(`${prefix}.diag.result`);
    this.stateChannelMap.delete(`${prefix}.result`);
    // 2.31.0: same for the export BUTTON. Flipping a state and then hunting for
    // the file was the long way round to what the admin card does in one press,
    // and the button was the half that left users stuck (a failed export could
    // only report itself in the log).
    await this.safeDeleteState(`${prefix}.diag.export`);
    this.stateChannelMap.delete(`${prefix}.export`);
    // 3.2.0: a report writes no value (DB-10, krobi 2026-10-06) — `lastExport`, the time of the last report, goes
    // the same way.
    await this.safeDeleteState(`${prefix}.diag.lastExport`);
    this.stateChannelMap.delete(`${prefix}.lastExport`);
    // 3.3.0: the trust tier lives in `info`, and the `diag` channel goes (krobi 2026-10-27: no folder just for
    // it). The map entry `${prefix}.tier` stays — it names the new datapoint.
    if (!(await this.moveTierToInfo(prefix))) {
      return;
    }
    await this.safeDeleteState(`${prefix}.diag`);
  }

  /**
   * Move `diag.tier` to `info.tier` through the fleet master `datapoint-move.ts` — the same datapoint under a new id,
   * so what the user hung on it goes along: the recording (its series stays under the old id), the value, the aliases
   * that point at it, its rooms and functions. The old object is written whole under `info.tier`, then the old
   * datapoint is deleted; the build runs after the move (`onCloudDataReady`) and writes today's definition over it —
   * the seed label is not the one of 3.2.1. An `info.tier` the build has made already is filled with what it lacks. A
   * no-op once moved.
   *
   * @param prefix The device prefix (`devices.<id>`)
   * @returns whether nothing is left under `diag` — a blocked move leaves the datapoint where it is
   */
  private async moveTierToInfo(prefix: string): Promise<boolean> {
    const ns = this.adapter.namespace;
    const old = `${prefix}.diag.tier`;
    const move = async (): Promise<boolean> => {
      const to = `${ns}.${prefix}.info.tier`;
      const { blocked } = await moveDatapoints(this.movePort(), `${ns}.${old}`, to, errText, { fill: true });
      if (blocked) {
        return false;
      }
      this.ensuredStates.delete(old);
      this.forgetReadOnly(old);
      this.tierMoveStates.delete(`${ns}.${old}`);
      return true;
    };
    // One datapoint, moved whole: a stop waits for it, and the next start takes up a move that never began
    return this.objectWrites.run(move, false);
  }

  /**
   * The adapter as the fleet's move master (`datapoint-move.ts`) reads it — each member the adapter's own; `setState`
   * takes the moved value as the state it writes, the value the old state held. The values of both ids come from the
   * start's bulk read ({@link tierMoveStates}); only a start whose bulk read failed asks the database for them.
   */
  private movePort(): DatapointMoveAdapter {
    const a = this.adapter;
    return {
      namespace: a.namespace,
      log: a.log,
      getObjectListAsync: params => a.getObjectListAsync(params),
      extendForeignObjectAsync: (id, part) => a.extendForeignObjectAsync(id, part),
      getForeignStatesAsync: ids =>
        this.readOnlyPrimed
          ? Promise.resolve(Object.fromEntries(ids.map(id => [id, this.tierMoveStates.get(id) ?? null])))
          : a.getForeignStatesAsync(ids),
      setState: (id, state) => a.setState(id, state),
      delForeignObjectAsync: id => a.delForeignObjectAsync(id),
      getForeignObjectsAsync: (pattern, type) => a.getForeignObjectsAsync(pattern, type),
      getForeignObjectAsync: id => a.getForeignObjectAsync(id),
      setForeignObject: (id, obj) => a.setForeignObject(id, obj as ioBroker.SettableObject),
    };
  }

  /**
   * B2 hard-cut migration: the LAN control colour states were renamed from
   * camelCase (`control.colorRgb` / `control.colorTemperature`) to snake_case
   * (`control.color_rgb` / `control.color_temperature`) for a consistent
   * state-tree spelling. Delete the old objects on upgraded installs so they
   * don't linger as dead duplicates next to the freshly-created snake_case
   * states. Existence-checked + idempotent (a no-op once migrated / on fresh
   * installs); works for devices AND groups (both carry these control states).
   * Users must update scripts that referenced the old ids.
   *
   * @param device Govee device or group
   */
  async migrateLegacyColorStateIds(device: GoveeDevice): Promise<void> {
    const prefix = this.devicePrefix(device);
    await this.safeDeleteState(`${prefix}.control.colorRgb`);
    await this.safeDeleteState(`${prefix}.control.colorTemperature`);
  }

  /**
   * Resolve full state path for a given device prefix and state ID.
   * Routes the state to the correct channel (control, scenes, music, snapshots).
   *
   * @param prefix Device object ID prefix
   * @param stateId State ID suffix
   * @param channel The value's own channel, where it knows one — wins over the
   *   map, which holds ONE channel per id (a setpoint and a reading sharing an
   *   id would otherwise share a path, audit C12)
   */
  resolveStatePath(prefix: string, stateId: string, channel?: string): string {
    const resolved = channel ?? this.stateChannelMap.get(`${prefix}.${stateId}`) ?? inferChannelFromStateId(stateId);
    return `${prefix}.${resolved}.${stateId}`;
  }

  /**
   * Lazily create the channel + state object for synthetic state IDs the
   * App-API poll and OpenAPI-MQTT pipeline write. Cloud-capability defs
   * for sensor SKUs (e.g. H5179) are often empty in OpenAPI v2, so the
   * usual `createDeviceStates` pass would not declare battery / temperature
   * / events.* — without this helper the first write logs
   * `info: <id> has no existing object`.
   *
   * Idempotent: skips when the meta table doesn't know the stateId, and
   * `setObjectNotExistsAsync` is itself a no-op for existing objects.
   *
   * @param prefix Device prefix (e.g. "devices.h5179-aabb")
   * @param stateId State ID without channel (e.g. "battery")
   * @param valueChannel The value's own channel — a value of another channel
   *   than the synthetic one (the `range/humidity` setpoint next to the
   *   `humidity` reading) is no synthetic datapoint and is left alone (C12)
   * @param unit The unit of a temperature — the one its device is set to (GV-11)
   */
  async ensureSyntheticStateObject(
    prefix: string,
    stateId: string,
    valueChannel?: string,
    unit?: TemperatureUnit,
  ): Promise<void> {
    const meta = SYNTHETIC_STATE_META[stateId.toLowerCase()];
    if (!meta) {
      return;
    }
    if (valueChannel !== undefined && valueChannel !== meta.channel) {
      return;
    }
    const channel = inferChannelFromStateId(stateId);
    const channelId = `${prefix}.${channel}`;
    const stateFullId = `${channelId}.${stateId}`;
    this.stateChannelMap.set(`${prefix}.${stateId}`, channel);
    // This runs on EVERY App-API poll (2 min) and every Cloud-events push, for
    // every value. Both objects only have to be created once per adapter run —
    // the same `ensuredStates` gate ensureState() uses for the info states.
    // Without it a five-sensor install issued ~30 object writes every two
    // minutes for objects that already existed. Every delete path
    // (safeDeleteState / forgetPrefix / cleanupCloudOwnedStates) drops its
    // ids from the cache again, so a removed object is re-created on the next
    // write instead of being written into the void.
    if (!this.ensuredStates.has(channelId)) {
      // Channel object first — sensors land in the sensor/ subtree, events in
      // events/. Without it the channel parent stays missing and Admin shows
      // the state directly under the device root.
      try {
        await this.extendIfChanged(channelId, {
          type: "channel",
          common: { name: channelName(channel) },
          native: {},
        });
        this.ensuredStates.add(channelId);
      } catch {
        /* retried on the next write */
      }
    }
    if (this.ensuredStates.has(stateFullId)) {
      return;
    }
    try {
      await this.extendIfChanged(stateFullId, {
        type: "state",
        common: {
          name: tName(meta.nameKey),
          ...(meta.descKey !== undefined ? { desc: tDesc(meta.descKey) } : {}),
          type: meta.type,
          role: meta.role,
          read: true,
          write: false,
          ...(meta.unit !== undefined ? { unit: unit ?? meta.unit } : {}),
          def: meta.type === "boolean" ? false : 0,
        },
        native: {},
      });
      this.ensuredStates.add(stateFullId);
      this.readOnlyIds.add(stateFullId);
    } catch {
      /* retried on the next write */
    }
  }

  /**
   * Run one tree build for a device after every earlier build for the same
   * device has finished. Two builds used to run interleaved — the cache-based
   * build of the start-up and the cloud-list build a moment later — and each
   * of them ends in {@link cleanupCloudOwnedStates} with ITS definitions:
   * whichever cleanup ran last deleted the datapoints only the other build
   * declared. Measured on the object inventory (2026-09-11): the heater's
   * `control.oscillation_toggle`, new in the cloud list, was gone on every
   * other start. The same interleaving let the older build leave its
   * `common.states` map on an object the newer build had already refreshed.
   * A failed build does not block the next one; builds for different devices
   * run side by side.
   *
   * @param device The device whose tree the build writes
   * @param build The build itself (info + LAN + cloud states)
   */
  runDeviceBuild(device: GoveeDevice, build: () => Promise<void>): Promise<void> {
    // Asked when the build's turn comes, not when it is queued: a delete in between is exactly what it must see.
    return this.inTurn(this.buildChain, this.devicePrefix(device), async () => {
      if (this.isLiveDevice(device)) {
        await build();
      }
    });
  }

  /**
   * Set who answers whether a device is one the adapter runs ({@link runDeviceBuild}).
   *
   * @param check The device manager's answer
   */
  setLiveDeviceCheck(check: (device: GoveeDevice) => boolean): void {
    this.isLiveDevice = check;
  }

  /**
   * Delete a device's whole tree because the user deleted it on its card in the device manager (yamaha's way, krobi
   * 2026-12-15 16:07). The device has left the device map before: a build running right now is awaited — it would
   * write objects behind the delete —, every later build is skipped ({@link setLiveDeviceCheck}). One recursive delete
   * is the whole removal: js-controller deletes the value of every state in the tree and its enum memberships with it,
   * as in {@link cleanupDevices}. Then the run forgets the tree, and its id is free again.
   *
   * @param device The deleted device
   * @returns how many datapoints went, or null when they could not be counted — the tree goes either way
   */
  async deleteDeviceTree(device: GoveeDevice): Promise<number | null> {
    const prefix = this.devicePrefix(device);
    await this.buildChain.get(prefix)?.catch(() => undefined);
    this.heldDeviceStates.delete(`${device.sku}:${device.deviceId}`);
    const datapoints = await this.adapter
      .getObjectViewAsync("system", "state", {
        startkey: `${this.adapter.namespace}.${prefix}.`,
        endkey: `${this.adapter.namespace}.${prefix}.${SORT_KEY_END}`,
      })
      .then(
        view => new Set((view?.rows ?? []).map(row => row.id)),
        () => null,
      );
    const { removed } = await this.remove(prefix, true);
    this.forgetPrefix(prefix);
    return datapoints === null ? null : removed.filter(id => datapoints.has(id)).length;
  }

  /**
   * Phase 1 — Info-States. Always-existing device metadata: info.name,
   * info.online (per-device for lights, global for groups), info.model,
   * info.serial, info.ip, info.type. For groups: info.members + cleanup
   * of legacy device-level info states.
   *
   * Idempotent. Called from every phase callback (LAN-Phase + Cloud-Phase
   * + Group-Phase) — extendObject de-duplicates so the cost is small.
   *
   * Never deletes states from MANAGED_CHANNELS. The info channel is not in
   * MANAGED_CHANNELS, so cleanup never touches its content.
   *
   * @param device Govee device
   */
  async createInfoStates(device: GoveeDevice): Promise<void> {
    // The id is decided once (DeviceIdRegistry) and never changes within a run; a tree of an older
    // rule moved at start (migrateDeviceIds). Until 2.41.0 a changed prefix deleted the old tree
    // here — recursively, without its values, recordings, rooms or aliases.
    const prefix = this.devicePrefix(device);
    const isGroup = isAppGroup(device);

    // Device object with online status indicator + type-aware icon. A group's own
    // info.online follows its members (krobi 2026-10-22: reachable while every member is).
    const onlineId = `${this.adapter.namespace}.${prefix}.info.online`;
    const icon = isGroup ? GROUP_ICON : iconForGoveeType(device.type);
    // The device name follows the Govee app, and it is written like every other
    // name in this file: without `preserve`. Until 2.37.1 this one call carried
    // `preserve: { common: ["name"] }` — the last one in the adapter — so a name
    // changed in the app never reached a tree that already had the device, and a
    // rename in the object tree outlived every correction. Names belong to the
    // adapter (fleet rule 2026-09-02); the user's place is `0_userdata`.
    // Memory-guided instead of preserved: createInfoStates re-runs on every
    // phase callback, so the write is skipped while name, icon and the online
    // pointer are unchanged — one write per device per process as before, plus
    // one whenever the app name really changes. The map is in-memory ONLY;
    // persisting it would rebuild exactly the defect the preserve removal fixes.
    const signature = JSON.stringify([device.name, icon, onlineId]);
    if (this.deviceObjectSignature.get(prefix) !== signature) {
      await this.extendIfChanged(prefix, {
        type: "device",
        common: {
          name: device.name,
          icon,
          statusStates: { onlineId },
        },
        native: {
          sku: device.sku,
          deviceId: device.deviceId,
          // The mark of the id rule — the only proof that this tree needs no move. A tree a failed
          // move left under its old id stays unmarked, so the next start moves it.
          ...(this.deviceIds.isUnmoved(prefix) ? {} : { idScheme: ID_SCHEME }),
        },
      });
      this.deviceObjectSignature.set(prefix, signature);
    }

    // Info channel — a group gets its name, members and reachability, no device metadata
    await this.extendIfChanged(`${prefix}.info`, {
      type: "channel",
      common: { name: tName("deviceInformation") },
      native: {},
    });

    // setStateChangedAsync (not setState) for the info metadata below:
    // createInfoStates re-runs on every phase callback (cloud refresh,
    // snapshot save/delete, …) with mostly identical values — only a real
    // change should write and bump the timestamp. No consumer reads the
    // ts/lc of these states as a freshness signal (grep-verified).
    await this.ensureState(`${prefix}.info.name`, {
      name: tName("stateName"),
      type: "string",
      role: "info.name",
      descKey: isGroup ? "descGroupName" : "descDeviceName",
    });
    await this.writeReadOnly(`${prefix}.info.name`, device.name);

    if (!isGroup) {
      await this.ensureState(`${prefix}.info.online`, {
        name: tName("online"),
        type: "boolean",
        role: "indicator.reachable",
        def: false,
        descKey: "descOnline",
      });
      this.onlineMarkerCache?.add(`${prefix}.info.online`);
      // info.online is written via syncInfoOnline (resolver-based, no
      // ts-rewrite-spam). The initial sync happens right after this method
      // returns — see syncInfoOnline. Direct write here was the source of
      // periodic false→true bounces (captured 2026-05-13).
      await this.ensureState(`${prefix}.info.model`, {
        name: tName("model"),
        type: "string",
        role: "info.model",
        def: "",
        descKey: "descModel",
      });
      await this.ensureState(`${prefix}.info.serial`, {
        name: tName("serialNumber"),
        type: "string",
        role: "info.serial",
        def: "",
        descKey: "descSerial",
      });
      // A BLE→gateway sensor (device.gateway set) reaches the cloud only via a
      // gateway and never has an own LAN IP — show which gateway it hangs off
      // (info.gateway) instead of a permanently-empty info.ip. Everything else
      // keeps info.ip as before.
      if (device.gateway) {
        await this.ensureState(`${prefix}.info.gateway`, {
          name: tName("gateway"),
          type: "string",
          role: "text",
          def: "",
          descKey: "descGateway",
        });
      } else {
        await this.ensureState(`${prefix}.info.ip`, {
          name: tName("ipAddress"),
          type: "string",
          role: "info.ip",
          def: "",
          descKey: "descIpAddress",
        });
      }
      // Device-type marker — "light", "thermometer", "heater" (Govee's type
      // without the "devices.types." prefix, `unknown` for a type outside the
      // list), so scripts filter `*.info.type === "light"` without parsing; the
      // value list labels it in the system language (readable values).
      await this.extendIfChanged(`${prefix}.info.type`, {
        type: "state",
        common: {
          name: tName("deviceType"),
          desc: tDesc("descDeviceType"),
          type: "string",
          role: "text",
          read: true,
          write: false,
          def: UNKNOWN_DEVICE_TYPE,
          states: infoTypeStates(),
        },
        native: {},
      });
      await this.writeReadOnly(`${prefix}.info.model`, device.sku);
      await this.writeReadOnly(`${prefix}.info.serial`, device.deviceId);
      if (device.gateway) {
        await this.writeReadOnly(`${prefix}.info.gateway`, device.gateway);
        // Drop a leftover info.ip from before the device was known to hang off a
        // gateway. Once-guarded — after the first pass the object tree is never
        // touched again (no per-refresh create/delete churn).
        await this.removeInfoStateOnce(prefix, "ip");
      } else if (device.lanIp) {
        await this.writeReadOnly(`${prefix}.info.ip`, device.lanIp);
      } else if (!(await this.hasStoredValue(`${prefix}.info.ip`))) {
        // A device the LAN scan has not found again (yet) keeps the address it last had — a start on the cached list
        // emptied it (fleet suite D6, CI 39408072351: a 500 from the Cloud); only a new state starts empty.
        await this.writeReadOnly(`${prefix}.info.ip`, "");
      }
      await this.writeReadOnly(`${prefix}.info.type`, infoTypeValue(device.type));
      // Initial info.online sync — see syncInfoOnline for the resolver.
      // Subsequent updates come from the periodic sync timer in main.ts
      // and from direct calls in onDeviceStateUpdate when state.online
      // arrives via the existing event paths.
      await this.syncInfoOnline(device);
    } else {
      // Group members: comma-separated device prefix IDs
      const memberIds = (device.groupMembers ?? []).map(m => this.deviceIds.idFor(m.sku, m.deviceId)).join(", ");
      await this.ensureState(`${prefix}.info.members`, {
        name: tName("members"),
        type: "string",
        role: "text",
        descKey: "descMembers",
      });
      await this.writeReadOnly(`${prefix}.info.members`, memberIds);
      // The object exists from the first build on; its VALUE is written by the
      // reachability rounds (first one ≤ 20 s after start). Created lazily on
      // that first round, the object appeared up to 20 s after the rest of the
      // group — the object tree of a fresh start was not the same twice, and
      // the CI start proof measured exactly that on 2026-09-15.
      await this.ensureGroupMembersUnreachableState(prefix);
      await this.ensureGroupOnlineState(prefix);

      // Legacy cleanup — groups never carry device-level info states or
      // diagnostics, but older installs had them. Drop any leftovers so the
      // tree reflects the current layout; once per run and group (YAGNI-8).
      if (this.firstThisRun(`${prefix}#legacy-group`)) {
        for (const staleId of [
          "model",
          "serial",
          "ip",
          "diagnostics_export",
          "diagnostics_result",
          "diagnostics_tier",
        ]) {
          await this.safeDeleteState(`${prefix}.info.${staleId}`);
        }
        // Groups never had a `diag` channel — drop any leftover from migrated installs.
        this.forgetReadOnly(`${prefix}.diag`);
        await this.remove(`${prefix}.diag`, true).catch(() => undefined);
      }
    }
  }

  /**
   * Phase 2 — LAN-States. Power, brightness, colorRgb, colorTemperature
   * (the LAN-default set defined by getDefaultLanStates). Pure additive:
   * never deletes from MANAGED_CHANNELS, no cleanup at end. Devices without
   * lanIp get no states (sensors/appliances/groups skip silently).
   *
   * @param device Govee device
   */
  async createLanStates(device: GoveeDevice): Promise<void> {
    const stateDefs = buildLanStateDefs(device, this.adapter.log, this.registry);
    if (stateDefs.length === 0) {
      this.adapter.log.debug(
        `buildLanStateDefs for ${device.sku} ${device.deviceId}: 0 states (no LAN IP / not a light) — LAN phase skipped`,
      );
      return;
    }
    this.adapter.log.debug(
      `buildLanStateDefs for ${device.sku} ${device.deviceId}: ${stateDefs.length} state(s) → writing to LAN channel`,
    );
    const prefix = this.devicePrefix(device);
    await this.writeStateDefsToChannels(prefix, stateDefs, "LAN");
  }

  /**
   * The channel of the light's own effects, for a model whose catalogue entry names some. It appears once there is a way
   * to send them that the model takes — an address in the network or the Govee account ({@link effectWays}) — and stays
   * from then on: a light that is not found at a start has lost no effect. Part of both phases, because a light without
   * an API key has no Cloud phase.
   *
   * @param device Govee device
   * @param account Whether a Govee account is entered
   */
  async createEffectStates(device: GoveeDevice, account: boolean): Promise<void> {
    const quirks = this.registry.getQuirks(device.sku);
    const effects = effectsOf(quirks);
    const ways = effectWays(quirks);
    if (effects.length === 0 || !((ways.lan && device.lanIp) || (ways.account && account))) {
      return;
    }
    await this.writeStateDefsToChannels(this.devicePrefix(device), effectStateDefs(effects), "Effects");
  }

  /**
   * Phase 3 — Cloud-States. Capability-derived states (scenes, music,
   * snapshots, sensor, events, segments, cloud-only control toggles) plus
   * synthetic local states (diagnostics, refresh_cloud, snapshot_local/...).
   * Runs cleanupCloudOwnedStates at the end to remove states no longer
   * present in stateDefs — but LAN-default ids in the control channel are
   * preserved via the LAN_STATE_IDS skip.
   *
   * @param device Govee device
   * @param stateDefs Cloud-owned state definitions from buildCloudStateDefs
   * @param segmentCount Settled segment count (DeviceManager.syncSegmentCount) for the segment tree
   * @param undecided `channel.stateId`s the definitions could not decide yet — derived
   *   together with them (`libraryDecidesPending`), kept by the cleanup
   */
  async createCloudStates(
    device: GoveeDevice,
    stateDefs: StateDefinition[],
    segmentCount: number,
    undecided: readonly string[] = [],
  ): Promise<void> {
    const prefix = this.devicePrefix(device);

    // Drop _segment_ marker entries — segments have their own dedicated
    // createSegmentStates pass (per-segment color/brightness states).
    const nonSegmentDefs = stateDefs.filter(d => !d.id.startsWith("_segment_"));
    await this.writeStateDefsToChannels(prefix, nonSegmentDefs, `Cloud ${device.sku}`);

    // Remove states no longer present in this Cloud-phase build. LAN_STATE_IDS
    // protects the LAN-default ids in the control channel — the LAN phase
    // owns those.
    await this.cleanupCloudOwnedStates(prefix, nonSegmentDefs, new Set(undecided));

    // Segment channel if device has segment caps
    if (stateDefs.some(d => d.id.startsWith("_segment_"))) {
      await this.createSegmentStates(device, segmentCount);
    } else if (isOneSurface(device, this.registry)) {
      await this.removeSegmentsOnce(prefix);
    }
  }

  /**
   * Take the segments an earlier version built away from a light that is one surface.
   *
   * @param prefix Device prefix
   */
  private async removeSegmentsOnce(prefix: string): Promise<void> {
    const id = `${prefix}.segments`;
    if (this.firstThisRun(id)) {
      this.forgetReadOnly(id);
      await this.remove(id, true);
    }
  }

  /**
   * Shared inner loop — group stateDefs by channel, create the channel
   * object once, then create each state. Called from createLanStates and
   * createCloudStates. Idempotent (extendObject).
   *
   * @param prefix Device prefix (e.g. "devices.h6172-abcd")
   * @param stateDefs State definitions to write
   * @param logTag Short tag for the per-phase debug log line
   */
  private async writeStateDefsToChannels(prefix: string, stateDefs: StateDefinition[], logTag: string): Promise<void> {
    const channelGroups = new Map<string, StateDefinition[]>();
    for (const def of stateDefs) {
      const channel = def.channel ?? "control";
      // The map answers for a value that names no channel. A projector report always names its own, and its `power`
      // and `brightness` must not take the lamp's; no report names an effect.
      if (channel !== EFFECTS_CHANNEL && !PROJECTOR_CHANNELS.includes(channel)) {
        this.stateChannelMap.set(`${prefix}.${def.id}`, channel);
      }
      if (!channelGroups.has(channel)) {
        channelGroups.set(channel, []);
      }
      channelGroups.get(channel)!.push(def);
    }

    this.adapter.log.debug(
      `createStates [${logTag}] ${prefix}: ${stateDefs.length} states in ${channelGroups.size} channel(s)`,
    );

    for (const [channel, defs] of channelGroups) {
      await this.extendIfChanged(`${prefix}.${channel}`, {
        type: "channel",
        common: { name: channelName(channel) },
        native: {},
      });

      for (const def of defs) {
        const common: Partial<ioBroker.StateCommon> = {
          name: def.name as ioBroker.StringOrTranslated,
          type: def.type,
          role: def.role,
          // Buttons are write-only triggers (role catalogue) — the adapter
          // already declares its io-package button (manualSyncDevices)
          // with read:false; capability-driven buttons now match (LOW).
          read: def.role === "button" ? false : true,
          write: def.write,
        };
        if (!def.write) {
          this.readOnlyIds.add(`${prefix}.${channel}.${def.id}`);
        }

        if (def.unit) {
          common.unit = def.unit;
        }
        if (def.min !== undefined) {
          common.min = def.min;
        }
        if (def.max !== undefined) {
          common.max = def.max;
        }
        if (def.states) {
          common.states = def.states;
        }
        if (def.def !== undefined) {
          common.def = def.def;
        }
        if (def.desc) {
          common.desc = def.desc as ioBroker.StringOrTranslated;
        }

        await this.extendIfChanged(`${prefix}.${channel}.${def.id}`, {
          type: "state",
          common: common,
          native: {
            capabilityType: def.capabilityType,
            capabilityInstance: def.capabilityInstance,
          },
        });

        // Existing tier datapoints from v2.6.0+ (diag.tier until 3.2.1) may carry translation-object
        // VALUES in common.states (the old buildCloudStateDefs wrote tLabel(...)
        // directly). extendObject deep-merges: stale keys absent from the fresh
        // map would survive with their object values — clearing the map before
        // rewriting it is what makes it exactly `fresh`. React Error #31 would
        // otherwise fatal-crash Admin on dropdown open (write:true states) or
        // any view that renders the value (write:false states like info.tier).
        if (def.states) {
          await this.repairCommonStatesIfBuggy(`${prefix}.${channel}.${def.id}`, def.states);
        }

        // Initialize or validate state value — a read-only state from the start's bulk read, never one by one
        // (fleet rule, round 77)
        if (def.def !== undefined) {
          const id = `${prefix}.${channel}.${def.id}`;
          const current =
            !def.write && this.readOnlyPrimed ? this.knownReadOnly(id) : await this.adapter.getStateAsync(id);
          if (this.isUnloading()) {
            return;
          }
          if (!current || current.val === undefined) {
            // Set default value for new states — only there: a stored null is a value (GV-32: color_rgb in
            // colour-temperature mode), and this loop runs again on every build
            const val = def.def;
            await this.writeNoted(id, val, () => this.adapter.setState(id, { val, ack: true }));
          } else if (def.states && !(String(current.val) in def.states)) {
            // Reset dropdown to default if current value is no longer valid
            this.adapter.log.debug(`Resetting stale dropdown: ${id} = "${String(current.val)}" → "${String(def.def)}"`);
            const val = def.def;
            await this.writeNoted(id, val, () => this.adapter.setState(id, { val, ack: true }));
          }
        }
      }
    }
  }

  /**
   * Rebuild a device's segments because their number or the user's manual list changed. In the device's build chain
   * ({@link runDeviceBuild}): beside a running build both wrote the same objects, and the older one's cleanup removed
   * the segment the newer one had just created (upgrade suite, 2026-12-22). {@link createSegmentStates} itself is the
   * step a running build calls.
   *
   * @param device Govee device
   * @param segmentCount Settled segment count, asked when the build's turn comes
   */
  rebuildSegments(device: GoveeDevice, segmentCount: () => number): Promise<void> {
    return this.runDeviceBuild(device, () => this.createSegmentStates(device, segmentCount()));
  }

  /**
   * Create segment channel with per-segment color + brightness states.
   *
   * The count is settled by the caller (`DeviceManager.syncSegmentCount`) —
   * this writer never decides or stores the device's segment count itself, it
   * builds the tree for the number it is given. Never more channels than the
   * protocol can address, whatever the caller delivered.
   *
   * @param device Govee device
   * @param segmentCount Settled segment count for the tree
   */
  async createSegmentStates(device: GoveeDevice, segmentCount: number): Promise<void> {
    const prefix = this.devicePrefix(device);

    await this.extendIfChanged(`${prefix}.segments`, {
      type: "channel",
      common: { name: tName("ledSegments") },
      native: {},
    });

    segmentCount = Math.min(Math.max(0, Math.floor(segmentCount)), SEGMENT_COUNT_MAX);

    // Effective segment list — honor manual override if active (cut-strip support)
    const validIndices =
      device.manualMode && Array.isArray(device.manualSegments) && device.manualSegments.length > 0
        ? device.manualSegments.slice().sort((a, b) => a - b)
        : Array.from({ length: segmentCount }, (_, i) => i);
    const reportedCount = validIndices.length;
    // The limits the device declares for one segment (fleet rule D16), else the protocol's 0–100
    const segmentBrightness = declaredSegmentBrightnessRange(device) ?? { min: 0, max: 100 };

    await this.ensureState(`${prefix}.segments.count`, {
      name: tName("segmentCount"),
      type: "number",
      role: "value",
      descKey: "descSegmentCount",
    });
    await this.writeReadOnly(`${prefix}.segments.count`, reportedCount);

    // Manual-mode toggle and list — user-writable for cut-strip overrides
    await this.extendIfChanged(`${prefix}.segments.manual_mode`, {
      type: "state",
      common: {
        name: tName("manualSegmentsActive"),
        type: "boolean",
        role: "switch",
        read: true,
        write: true,
        def: false,
        desc: tDesc("manualSegmentsDesc"),
      },
      native: {},
    });
    await this.extendIfChanged(`${prefix}.segments.manual_list`, {
      type: "state",
      common: {
        name: tName("manualSegmentList"),
        type: "string",
        role: "text",
        read: true,
        write: true,
        def: "",
        desc: tDesc("manualListDesc"),
      },
      native: {},
    });

    // Sync manual_mode / manual_list states back from the runtime device
    // (restored from cache on startup, or updated by the wizard). Using
    // ack=true keeps this out of the user-change handler path; written only on
    // a change (a user's unconfirmed write differs in `ack` and is confirmed).
    const manualModeVal = device.manualMode === true;
    const manualListVal =
      device.manualMode && Array.isArray(device.manualSegments) && device.manualSegments.length > 0
        ? device.manualSegments.join(",")
        : "";
    if (this.isUnloading()) {
      return;
    }
    await this.adapter.setStateChangedAsync(`${prefix}.segments.manual_mode`, {
      val: manualModeVal,
      ack: true,
    });
    await this.adapter.setStateChangedAsync(`${prefix}.segments.manual_list`, {
      val: manualListVal,
      ack: true,
    });

    for (const i of validIndices) {
      await this.extendIfChanged(`${prefix}.segments.${i}`, {
        type: "channel",
        common: { name: tNameWith("segmentChannel", i) },
        native: {},
      });

      await this.extendIfChanged(`${prefix}.segments.${i}.color`, {
        type: "state",
        common: {
          name: tNameWith("segmentColor", i),
          desc: tDesc("descSegmentColor"),
          type: "string",
          role: "level.color.rgb",
          read: true,
          write: true,
          def: "#000000", // avoid null in vis until the first write (LAN-only tier) — B6
        },
        native: {},
      });

      await this.extendIfChanged(`${prefix}.segments.${i}.brightness`, {
        type: "state",
        common: {
          name: tNameWith("segmentBrightness", i),
          desc: tDesc("descSegmentBrightness"),
          type: "number",
          role: "level.dimmer",
          read: true,
          write: true,
          min: segmentBrightness.min,
          max: segmentBrightness.max,
          unit: "%",
          def: segmentBrightness.min, // avoid null in vis until the first write (LAN-only tier) — B6
        },
        native: {},
      });
    }

    // Comfort command state for batch segment control
    await this.extendIfChanged(`${prefix}.segments.command`, {
      type: "state",
      common: {
        name: tName("batchSegmentCommand"),
        type: "string",
        role: "text",
        read: false,
        write: true,
        def: "",
        desc: tDesc("batchCommandDesc"),
      },
      native: {},
    });

    // Remove segment channels that aren't in the valid list (supports gaps for manual mode)
    await this.cleanupExcessSegments(prefix, validIndices);
  }

  /**
   * Remove segment sub-channels that are not in the valid-indices list.
   * Supports gaps (e.g. manual list "0-8,10-14" → segment 9 channel gets removed).
   *
   * @param prefix Device prefix
   * @param validIndices Valid segment indices (all others will be deleted)
   */
  private async cleanupExcessSegments(prefix: string, validIndices: number[]): Promise<void> {
    const valid = new Set(validIndices);
    const segPrefix = `${this.adapter.namespace}.${prefix}.segments.`;
    const existing = await this.adapter.getObjectViewAsync("system", "channel", {
      startkey: segPrefix,
      endkey: `${segPrefix}${SORT_KEY_END}`,
    });

    if (!existing?.rows) {
      return;
    }

    for (const row of existing.rows) {
      const localId = row.id.replace(`${this.adapter.namespace}.`, "");
      const segPart = localId.replace(`${prefix}.segments.`, "");
      const segIdx = parseInt(segPart, 10);
      if (!isNaN(segIdx) && !valid.has(segIdx)) {
        this.adapter.log.debug(`Removing excess segment: ${localId}`);
        this.forgetReadOnly(localId);
        // The recursive delete takes the values with it: js-controller 7.2.2
        // (`_deleteObjects`) deletes the state of every state object it
        // removes and drops its enum memberships — nothing resurrects into a
        // re-created segment after a length change.
        await this.remove(localId, true);
      }
    }
  }

  /**
   * Keep a device report that came before the tree was ready (statesReady) — merged per device, a later field over an
   * earlier one, an absent field kept: a push carries only what changed. Written by {@link releaseHeldDeviceStates}.
   * Dropping it lost the light's first LAN answer: with the account broker the next ask is a minute away (CI run
   * 39368511164, 2026-10-20).
   *
   * @param device Govee device
   * @param state The report's values
   */
  holdDeviceState(device: GoveeDevice, state: Partial<DeviceState>): void {
    const key = `${device.sku}:${device.deviceId}`;
    const held = this.heldDeviceStates.get(key);
    this.heldDeviceStates.set(key, { device, state: { ...held?.state, ...state } });
  }

  /**
   * Write every report held during the start, once — called when the tree is ready, after the start's cloud state read,
   * so a light's own LAN word lands last (GV-02).
   */
  async releaseHeldDeviceStates(): Promise<void> {
    const held = [...this.heldDeviceStates.values()];
    this.heldDeviceStates.clear();
    await Promise.all(held.map(h => this.updateDeviceState(h.device, h.state)));
  }

  /**
   * Update device state from any source (LAN, MQTT, Cloud).
   *
   * Writes are fire-and-forget and run in parallel — they're independent,
   * and the "does this state exist?" check that used to guard each write
   * was an extra object-read on the hot path (one MQTT push = one update
   * call). createDeviceStates has already run before any update lands,
   * so the states are guaranteed to exist; if one disappears (manual
   * deletion), the setState will reject and we swallow it.
   *
   * @param device Govee device
   * @param state Partial state update
   */
  async updateDeviceState(device: GoveeDevice, state: Partial<DeviceState>): Promise<void> {
    if (this.isUnloading() || !this.isLiveDevice(device)) {
      return;
    }
    const prefix = this.devicePrefix(device);
    const writes: Promise<unknown>[] = [];

    const set = (id: string, val: ioBroker.StateValue): void => {
      // setStateChangedAsync (not setState): the LAN devStatus poll (every
      // 30 s without MQTT, once a minute with it) re-delivers identical power / brightness
      // / colorRgb / colorTemperature each cycle — only write (and bump the
      // timestamp) on a real value change. Freshness lives on the device object
      // (lastLanReplyAt / lastSeenOnNetwork), not on these control-state ts.
      writes.push(this.adapter.setStateChangedAsync(id, { val, ack: true }).catch(() => undefined));
    };

    // info.online for Lights is owned by syncInfoOnline — direct writes here
    // would re-introduce the ts-rewrite-spam (every 2 min same value) and
    // the false-positive `true` writes from Cloud/MQTT paths.
    //
    // Sensors and appliances still get their marker updated HERE, so a fresh
    // signal shows within a second instead of waiting up to 20 s for the next
    // round. What is written is the RESOLVER's answer, not the raw flag: this
    // used to write `state.online` straight through and so bypassed the
    // gateway, whose reachability only the resolver applies. A battery sensor whose
    // gateway is down then flipped green on every account push and back to
    // grey on the next round. Same rule, two entry points — one answer.
    if (state.online !== undefined && device.type !== GOVEE_DEVICE_TYPE.LIGHT) {
      const onlineId = `${prefix}.info.online`;
      const resolved = resolveDeviceReachability(device).online;
      // Keep the rollup's cache in step: it counts from here rather than
      // reading the marker back, so a stale entry would mis-count devicesOnline
      // until the next 20 s round.
      this.resolvedOnline.set(onlineId, resolved);
      writes.push(this.writeReadOnly(onlineId, resolved).catch(() => undefined));
    }
    if (state.power !== undefined) {
      set(`${prefix}.control.power`, state.power);
    }
    if (state.brightness !== undefined) {
      set(`${prefix}.control.brightness`, state.brightness);
    }
    if (state.colorRgb !== undefined) {
      set(`${prefix}.control.color_rgb`, state.colorRgb);
    }
    if (state.colorTemperature !== undefined) {
      set(`${prefix}.control.color_temperature`, state.colorTemperature);
    }
    await Promise.all(writes);
  }

  /**
   * Create the general groups.info.online state (reflects Cloud connection).
   *
   * @param online Initial online value
   */
  async createGroupsOnlineState(online: boolean): Promise<void> {
    // The manifest folder `groups` is refreshed once, with the other manifest
    // objects (main.ts ensureManifestObjects).
    await this.extendIfChanged("groups.info", {
      type: "channel",
      common: { name: tName("groupsStatus") },
      native: {},
    });
    await this.ensureState("groups.info.online", {
      name: tName("cloudOnline"),
      type: "boolean",
      role: "indicator.reachable",
      descKey: "descCloudOnline",
    });
    this.onlineMarkerCache?.add("groups.info.online");
    await this.writeReadOnly("groups.info.online", online);
  }

  /**
   * Update the general groups online state.
   *
   * @param online Cloud connection status
   */
  async updateGroupsOnline(online: boolean): Promise<void> {
    await this.writeReadOnly("groups.info.online", online).catch(() => undefined);
  }

  /**
   * The group's `info.membersUnreachable` object — shared by the group build
   * (so the object is there from the start) and the reachability round (which
   * writes the value).
   *
   * @param prefix Group prefix (`groups.<key>`)
   */
  private async ensureGroupMembersUnreachableState(prefix: string): Promise<void> {
    await this.ensureState(`${prefix}.info.membersUnreachable`, {
      name: tName("membersUnreachable"),
      type: "string",
      role: "text",
      descKey: "descMembersUnreachable",
    });
  }

  /**
   * The group's `info.online` object — created with the group (the reachability
   * round writes the value) and counted among the online markers, so the start
   * and the stop mark it offline like every device.
   *
   * @param prefix Group prefix (`groups.<key>`)
   */
  private async ensureGroupOnlineState(prefix: string): Promise<void> {
    await this.ensureState(`${prefix}.info.online`, {
      name: tName("online"),
      type: "boolean",
      role: "indicator.reachable",
      def: false,
      descKey: "descGroupOnline",
    });
    this.onlineMarkerCache?.add(`${prefix}.info.online`);
  }

  /**
   * Update info.membersUnreachable and info.online for a group.
   *
   * Always keeps the state (existing) and writes a comma-separated list of the
   * unreachable members, or an empty string when all are online. Previously we
   * deleted the object on "all reachable" — but that produced a js-controller
   * WARN "State 'X.membersUnreachable' has no existing object" every ~2 minutes,
   * because parallel updateGroupReachability calls (LAN+MQTT status updates fire
   * almost simultaneously) could trigger a race condition between setState
   * (object exists) and safeDeleteState (object gone). Always keeping the state
   * present avoids that entirely.
   *
   * @param group BaseGroup device
   * @param memberDevices Resolved member devices
   */
  async updateGroupMembersUnreachable(group: GoveeDevice, memberDevices: GoveeDevice[]): Promise<void> {
    const prefix = this.devicePrefix(group);
    const stateId = `${prefix}.info.membersUnreachable`;

    // The resolver, not the raw flag: `state.online` is only ever written back
    // for lights and only when the answer was proven, so for every other member
    // kind it drifted from what `info.online` shows. The group listed a device
    // as unreachable that the tree showed as reachable, and the other way round.
    const unreachable = memberDevices
      .filter(m => !resolveDeviceReachability(m).online)
      .map(m => this.deviceIds.idFor(m.sku, m.deviceId));

    await this.ensureGroupMembersUnreachableState(prefix);
    await this.ensureGroupOnlineState(prefix);
    // Reachable while every member is (krobi 2026-10-22) — a group without a resolved member proves nothing
    await this.writeReadOnly(`${prefix}.info.online`, memberDevices.length > 0 && unreachable.length === 0);
    // setStateChangedAsync: reachability is re-evaluated on every online
    // signal — with an unconditional setState every devStatus poll reply
    // bumped ts on an unchanged (usually empty) value, spamming state
    // events and history adapters (M6; same class as the v2.9.0
    // info.online ts-rewrite fix).
    await this.writeReadOnly(stateId, unreachable.join(", "));
  }

  /**
   * Cleanup stale devices that no longer exist.
   *
   * Returns the prefixes of removed devices so callers (DeviceManager,
   * adapter-level maps) can drop their own entries for the same devices
   * and prevent unbounded map growth across the adapter's lifetime.
   *
   * @param currentDevices Current device list
   * @param listedPrefixes Tree prefixes an account list names — kept even when
   *   the device map lacks them (H6: a device the account lists exists)
   * @returns Prefixes of removed devices (e.g. "devices.h61be-1d6f")
   */
  async cleanupDevices(currentDevices: GoveeDevice[], listedPrefixes?: Set<string>): Promise<string[]> {
    const currentPrefixes = new Set(currentDevices.map(d => this.devicePrefix(d)));
    // A tree of an unfinished move belongs to no device yet: deleting it would lose what only stands there.
    for (const prefix of [...(listedPrefixes ?? []), ...this.deviceIds.reservedTrees()]) {
      currentPrefixes.add(prefix);
    }
    const removed: string[] = [];

    // Cleanup both devices/ and groups/ folders
    for (const folder of ["devices", "groups"]) {
      // getObjectViewAsync can throw on transient js-controller hiccups \u2014
      // wrapping it lets cleanupDevices proceed with the other folder
      // instead of bailing out of the whole cleanup pass.
      let existingObjects;
      try {
        existingObjects = await this.adapter.getObjectViewAsync("system", "device", {
          startkey: `${this.adapter.namespace}.${folder}.`,
          endkey: `${this.adapter.namespace}.${folder}.${SORT_KEY_END}`,
        });
      } catch (e) {
        this.adapter.log.debug(`cleanupDevices: getObjectViewAsync failed for ${folder}: ${errText(e)}`);
        continue;
      }

      if (!existingObjects?.rows) {
        continue;
      }

      for (const row of existingObjects.rows) {
        const localId = row.id.replace(`${this.adapter.namespace}.`, "");
        if (!currentPrefixes.has(localId)) {
          this.adapter.log.debug(`Removing stale device: ${localId}`);
          // One recursive delete is the whole removal: js-controller 7.2.2
          // (`_deleteObjects`) deletes the value of every state object in the
          // tree and drops its enum memberships. A separate pass over the
          // state table (until 2.38.1) was a second mechanism for the same
          // guarantee, N extra database calls per removed device.
          await this.remove(localId, true);
          this.forgetPrefix(localId);
          removed.push(localId);
        }
      }
    }
    return removed;
  }

  /**
   * One-shot orphan cleanup: a Govee app pseudo-device without a member path
   * (`PSEUDO_GROUP_SKUS`: `SameModeGroup`, `DreamViewScenic`) was built as a
   * generic device by earlier builds — `SameModeGroup` up to v2.21.0,
   * `DreamViewScenic` up to v2.39.x (audit M6). Intake skips them now, but a
   * tree created earlier lingers under `devices.<sku>_*` — it never re-enters
   * the device map, so {@link cleanupDevices} never reaps it. Deleting it is
   * knowledge, not absence: the SKU itself says it is no device. Delete such
   * orphan trees once on start, scoped to each pseudo SKU's prefix.
   *
   * @returns Prefixes of removed orphans (empty on a clean install)
   */
  async cleanupPseudoGroupOrphansOnce(): Promise<string[]> {
    const removed: string[] = [];
    for (const sku of PSEUDO_GROUP_SKUS) {
      const stem = `${this.adapter.namespace}.devices.${sku.toLowerCase()}_`;
      let existing;
      try {
        existing = await this.adapter.getObjectViewAsync("system", "device", {
          startkey: stem,
          endkey: `${stem}${SORT_KEY_END}`,
        });
      } catch (e) {
        this.adapter.log.debug(`cleanupPseudoGroupOrphansOnce: getObjectViewAsync failed: ${errText(e)}`);
        continue;
      }
      for (const row of existing?.rows ?? []) {
        const localId = row.id.replace(`${this.adapter.namespace}.`, "");
        // The recursive delete removes the values with the objects (js-controller
        // 7.2.2, `_deleteObjects`) — a removed pseudo-device keeps no data.
        await this.remove(localId, true).catch(() => undefined);
        this.forgetPrefix(localId);
        this.adapter.log.info(`Removed a leftover ${sku} pseudo-device (${localId})`);
        removed.push(localId);
      }
    }
    return removed;
  }

  /**
   * Phase 3 cleanup — remove Cloud-owned states that are no longer in the
   * current Cloud-phase stateDefs. Respects LAN_STATE_IDS so the LAN phase's
   * states in the control channel never get touched.
   *
   * The Cloud-owned channels (scenes, music, snapshots, sensor, events) are
   * 100% Cloud territory — anything not in cloudStateDefs there is stale.
   * The control channel is mixed: LAN-default ids (power, brightness, …)
   * belong to the LAN phase and are skipped via the LAN_STATE_IDS constant.
   *
   * Public for the v2.8.0 migration shot in main.ts.onReady — pure-LAN
   * devices need a one-time cleanupCloudOwnedStates(prefix, []) to wipe
   * scene/music/snapshot leftovers from prior versions.
   *
   * @param prefix Device prefix
   * @param cloudStateDefs Current Cloud-phase state definitions (non-segment)
   * @param undecided `channel.stateId`s whose source has not answered yet — kept, never swept
   */
  async cleanupCloudOwnedStates(
    prefix: string,
    cloudStateDefs: StateDefinition[],
    undecided: ReadonlySet<string> = new Set(),
  ): Promise<number> {
    // Build expected state set per channel
    const expectedByChannel = new Map<string, Set<string>>();
    for (const def of cloudStateDefs) {
      const channel = def.channel ?? "control";
      if (!expectedByChannel.has(channel)) {
        expectedByChannel.set(channel, new Set());
      }
      expectedByChannel.get(channel)!.add(def.id);
    }

    const devicePrefix = `${this.adapter.namespace}.${prefix}.`;
    const existing = await this.adapter.getObjectViewAsync("system", "state", {
      startkey: devicePrefix,
      endkey: `${devicePrefix}${SORT_KEY_END}`,
    });
    if (!existing?.rows) {
      return 0;
    }

    const totalsPerChannel = new Map<string, { seen: number; deleted: number }>();
    for (const row of existing.rows) {
      const rest = row.id.replace(devicePrefix, "");
      const dotIdx = rest.indexOf(".");
      if (dotIdx < 0) {
        continue;
      }
      const channel = rest.slice(0, dotIdx);
      const stateId = rest.slice(dotIdx + 1);
      if (!MANAGED_CHANNELS.includes(channel)) {
        continue;
      }
      // Two owners share the managed channels with the Cloud phase and must not
      // be swept as "stale":
      //  - control: the LAN-default ids belong to the LAN phase (L9).
      //  - sensor/events: the synthetic ids the App-API poll / Cloud-events push
      //    create ad hoc (battery, temperature, lack_water, …). They are
      //    not in any Cloud state-def, so each Cloud-phase rebuild used to delete
      //    them ("Removing stale state") and the next poll re-created them —
      //    object churn on every restart/refresh plus a value gap in between.
      // Count them as seen-but-not-deleted survivors so the "empty channel"
      // removal below doesn't delete the channel object out from under them.
      const foreignOwned =
        // Not known yet (a library that has not answered) is not "gone".
        undecided.has(`${channel}.${stateId}`) ||
        (channel === "control" && LAN_STATE_IDS.has(stateId)) ||
        ((channel === "sensor" || channel === "events") && SYNTHETIC_STATE_META[stateId.toLowerCase()] !== undefined);
      if (foreignOwned) {
        const survivors = totalsPerChannel.get(channel) ?? { seen: 0, deleted: 0 };
        survivors.seen++;
        totalsPerChannel.set(channel, survivors);
        continue;
      }
      const totals = totalsPerChannel.get(channel) ?? { seen: 0, deleted: 0 };
      totals.seen++;
      const validIds = expectedByChannel.get(channel) ?? new Set<string>();
      if (!validIds.has(stateId)) {
        const localId = row.id.replace(`${this.adapter.namespace}.`, "");
        this.adapter.log.debug(`Removing stale state: ${localId}`);
        this.ensuredStates.delete(localId);
        this.forgetReadOnly(localId);
        // Deleting a state object deletes its value too (js-controller 7.2.2,
        // `_delForeignObject`: `delForeignState` for `type: "state"`). A datapoint the user's deletion option keeps
        // is not counted — its channel stays with it.
        const { removed } = await this.remove(localId);
        if (removed.length > 0) {
          totals.deleted++;
        }
      }
      totalsPerChannel.set(channel, totals);
    }

    // Remove empty channel objects — no surviving states for this channel
    let deletedTotal = 0;
    for (const [channel, totals] of totalsPerChannel) {
      deletedTotal += totals.deleted;
      if (totals.deleted > 0 && totals.deleted === totals.seen) {
        this.adapter.log.debug(`Removing empty channel: ${prefix}.${channel}`);
        this.ensuredStates.delete(`${prefix}.${channel}`);
        await this.remove(`${prefix}.${channel}`).catch(() => undefined);
      }
    }
    return deletedTotal;
  }

  /**
   * The tree of a device — `devices.<sku>-<last 4>`, groups (BaseGroup) under `groups.`, decided once
   * per device and kept ({@link DeviceIdRegistry}). The human-readable name is `common.name`, never
   * part of the id.
   *
   * @param device Govee device
   */
  devicePrefix(device: GoveeDevice): string {
    return this.deviceIds.prefixFor(device.sku, device.deviceId);
  }

  /**
   * Finish every move an earlier start left, move every tree of an older id rule to its id under the
   * current one and record every tree — once per start, before anything else reads or touches the trees
   * (`migrateDeviceIds`). Values, recordings (as `aliasId`), aliases and rooms/functions move along.
   *
   * @returns how many trees moved
   */
  async migrateDeviceIds(): Promise<number> {
    // The one read of the device objects at the start also carries the addresses the user entered — no second read.
    const { moved, devices } = await migrateDeviceIds(this.adapter, this.deviceIds);
    this.enteredAtStart = enteredAddressesIn(devices);
    return moved;
  }

  /** The addresses the user entered per device, as the start read them from the device objects. */
  enteredAddresses(): readonly EnteredAddress[] {
    return this.enteredAtStart;
  }

  /**
   * Write the address the user entered for a device into its device object (`native.enteredIp`, yamaha's
   * `native.entered`): the next start reads it back, and the LAN search asks it (krobi 2026-12-15 16:07). Runs in the
   * device's build chain — the object of a light that answered a moment ago is built first. A device without its
   * object gets none written: an object of `native` alone would be no device.
   *
   * @param device The device
   * @param ip The address, or null to remove it
   */
  writeEnteredAddress(device: GoveeDevice, ip: string | null): Promise<void> {
    const prefix = this.devicePrefix(device);
    return this.runDeviceBuild(device, async () => {
      const existing = await this.adapter.getObjectAsync(prefix);
      if (existing?.type !== "device") {
        throw new Error(`the device object ${prefix} does not exist yet`);
      }
      await this.extendIfChanged(prefix, { native: { enteredIp: ip } });
    });
  }

  /**
   * Drop prefix + stateChannel entries for a device that was removed.
   * Prevents the maps from growing indefinitely across adapter lifetime.
   *
   * @param prefix Device prefix that was removed
   */
  private forgetPrefix(prefix: string): void {
    this.onlineMarkerCache?.delete(`${prefix}.info.online`);
    this.resolvedOnline.delete(`${prefix}.info.online`);
    this.forgetReadOnly(prefix);
    // A removed or re-prefixed device must get its device object written in
    // full again — a surviving signature would skip the write that rebuilds it.
    this.deviceObjectSignature.delete(prefix);
    // The tree is gone — its id is free for the next device that needs one.
    this.deviceIds.release(prefix);
    const stalePrefix = `${prefix}.`;
    for (const key of this.stateChannelMap.keys()) {
      if (key.startsWith(stalePrefix)) {
        this.stateChannelMap.delete(key);
      }
    }
    // Drop ensureState cache for this device too — a re-pair must run the
    // full extendObject path again so the new device's name/type get
    // applied (cache hit would skip the round-trip and keep stale common.*).
    // ensureState stores namespace-less ids (extendObject takes a relative
    // id), so match the same way as stateChannelMap above — the old namespaced
    // match never fired, so re-paired devices skipped info-state creation (M4).
    for (const id of this.ensuredStates) {
      if (id === prefix || id.startsWith(stalePrefix)) {
        this.ensuredStates.delete(id);
      }
    }
  }

  /**
   * Create a state if it doesn't exist. Cached after the first successful
   * `extendObject` so hot-path callers (e.g. `updateGroupMembersUnreachable`
   * fires per status update) skip the Redis round-trip.
   *
   * @param id State object ID
   * @param spec Name, value type, role and the catalogue key of the explanation;
   *   `def` where the state needs a sensible value before the first write (no
   *   `null` in the admin between create and first setState)
   */
  private async ensureState(
    id: string,
    spec: Pick<ioBroker.StateCommon, "name" | "type" | "role" | "def"> & { descKey: I18nKey },
  ): Promise<void> {
    // Not ensured while stopping: the object was not written (extendIfChanged), and the rollup's clearing asks the
    // ensure cache whether a state exists
    if (this.ensuredStates.has(id) || this.isUnloading()) {
      return;
    }
    // Every datapoint this builds is read-only and has no unit (audit YAGNI-3: the
    // eight positional parameters carried `write` and `unit` with one value each,
    // and `unit`/`def` could swap without a type error). Each of them carries an
    // explanation (3.3.0): the ones that once went without — name, model, serial
    // and the two counters — had no grant in the fleet register for being
    // self-explaining, and each has something to say beyond its name.
    const common: Partial<ioBroker.StateCommon> = {
      name: spec.name,
      type: spec.type,
      role: spec.role,
      desc: tDesc(spec.descKey),
      read: true,
      write: false,
    };
    if (spec.def !== undefined) {
      common.def = spec.def;
    }
    await this.extendIfChanged(id, {
      type: "state",
      common: common,
      native: {},
    });
    this.ensuredStates.add(id);
  }

  /**
   * Told every change of a device's shown reachability (`info.online`) — the diagnostics report keeps the history
   * (plan G4).
   */
  onReachabilityChange?: (
    device: GoveeDevice,
    change: { online: boolean; was: boolean | null; decidedBy: string; source?: string; lastEvidenceAt: number | null },
  ) => void;

  /**
   * Resolver-based info.online sync — one rule for every device kind, via
   * {@link resolveDeviceReachability}.
   *
   * The resolver decides; this method only writes. What it adds on top is the
   * `proven` distinction: a reachability that was HEARD (a LAN reply, or Govee
   * itself reporting) may be written back into `device.state.online` in both
   * directions; an UNPROVEN one — nobody said anything — may only ever raise it,
   * never lower it. Burning that ignorance in as if it were a measurement is
   * what made a device stay grey forever: the cache boots every device to
   * offline, and once the round had written that back, no path could undo it.
   *
   * Written with `setStateChangedAsync`, so an unchanged value neither rewrites
   * the state nor bumps its timestamp (the 2-min ts-rewrite-spam captured
   * 2026-05-13). The resolved value is also remembered per marker so the
   * rollup of the same round can count it without reading it back.
   *
   * For Lights: when the resolved online value changes, the internal
   * `device.state.online` is also updated so the `wasOffline` check of
   * `handleLanDiscovery` stays in sync.
   *
   * Skips BaseGroup devices — a group's `info.online` follows its members
   * (`updateGroupMembersUnreachable`).
   *
   * @param device Govee device to sync
   */
  async syncInfoOnline(device: GoveeDevice): Promise<void> {
    if (isAppGroup(device)) {
      return;
    }
    const prefix = this.devicePrefix(device);
    const stateId = `${prefix}.info.online`;

    const decision = resolveDeviceReachability(device);
    const { online: desiredOnline, proven } = decision;

    const before = this.resolvedOnline.get(stateId);
    if (before !== desiredOnline) {
      // every change of the shown reachability, for the diagnostics report (plan G4)
      this.onReachabilityChange?.(device, {
        online: desiredOnline,
        was: before ?? null,
        decidedBy: decision.decidedBy,
        ...(decision.source ? { source: decision.source } : {}),
        lastEvidenceAt: decision.lastEvidenceAt,
      });
    }
    this.resolvedOnline.set(stateId, desiredOnline);
    await this.writeReadOnly(stateId, desiredOnline).catch(() => undefined);

    // A derived value may raise the device's own flag but never lower it —
    // see the `proven` note above. Heard values write in both directions.
    if (device.type === GOVEE_DEVICE_TYPE.LIGHT && device.state.online !== desiredOnline && (proven || desiredOnline)) {
      device.state.online = desiredOnline;
    }
  }
}

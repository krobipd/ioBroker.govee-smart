import { declaredOptionValue, pickOption, resolveWorkModeStruct } from "../capability-mapper";
import { readOrder } from "../command-router";
import type { DeviceManager } from "../device-manager";
import { GOVEE_CAP_TYPE } from "../govee-constants";
import type { GoveeLanClient } from "../govee-lan-client";
import type { GroupFanoutHandler } from "../group-fanout";
import type { SnapshotHandler } from "../snapshot-handler";
import type { StateManager } from "../state-manager";
import { describeError } from "../error-category";
import {
  convertTemperature,
  shownTemperature,
  shownTemperatureUnit,
  targetUnitOf,
  type TemperatureUnit,
} from "../temperature";
import { coerceFiniteNumber, coerceSwitch, deviceLabel, errText, type GoveeDevice } from "../types";
import { parseSegmentList } from "../segment-list";
import { resolveStatesValue } from "../dropdown-labels";
import { optionLabelsFor } from "../value-labels";
import { loadCloudStates } from "./cloud-state-loader";
import * as cloudRetryHandler from "./cloud-retry-handler";
import type * as connectionState from "./connection-state";
import * as dropdownReset from "./dropdown-reset-helpers";
import { sendEffectCommand } from "./effect-command";
import { sendMusicCommand } from "./music-command";
import { confirmationFor } from "../confirmation";

/**
 * Adapter surface required by the state-change router. Includes everything
 * the onStateChange path touches (devices, snapshots, group-fanout, music
 * commands, dropdown reset, manual segments, generic capability routing).
 */
interface StateChangeRouterOwnAdapter {
  readonly log: ioBroker.Logger;
  readonly namespace: string;
  readonly unloading: boolean;
  readonly deviceManager: DeviceManager | null;
  readonly stateManager: StateManager | null;
  readonly snapshotHandler: SnapshotHandler | null;
  readonly groupFanout: GroupFanoutHandler | null;
  readonly lanClient: GoveeLanClient | null;
  getStateAsync(id: string): Promise<ioBroker.State | null | undefined>;
  setState(id: string, state: ioBroker.SettableState | ioBroker.StateValue): Promise<unknown>;
  getObjectAsync(id: string): Promise<unknown>;
}

/** The router's own surface plus what the Cloud reload, the manual sync and the reaper it calls need. */
export type StateChangeRouterAdapter = StateChangeRouterOwnAdapter &
  cloudRetryHandler.CloudRetryHandlerAdapter &
  connectionState.ConnectionStateAdapter;

/**
 * Ack a written datapoint after its command went out — unless a device report
 * confirms it (GV-13): then the report writes the device's own value with
 * ack, and until it arrives the user's write stays unconfirmed.
 *
 * @param adapter Router surface
 * @param device Target device
 * @param id Full state id
 * @param stateSuffix Datapoint below the device
 * @param val Value to ack
 * @param unreportable Whether the device's report cannot name the value sent
 * @returns true when the datapoint was acked here
 */
async function ackUnlessReported(
  adapter: StateChangeRouterAdapter,
  device: GoveeDevice,
  id: string,
  stateSuffix: string,
  val: ioBroker.StateValue,
  unreportable = false,
): Promise<boolean> {
  const command = dropdownReset.stateToCommand(stateSuffix);
  const channels = {
    lanListening: adapter.lanClient?.isListening() ?? false,
    brokerConnected: adapter.mqttClient?.connected ?? false,
    viaBroker: command !== null && adapter.deviceManager?.transportUsed(device, command) === "broker",
    unreportable,
  };
  if (confirmationFor(device, stateSuffix, channels) === "report") {
    return false;
  }
  await adapter.setState(id, { val, ack: true });
  return true;
}

/**
 * Locate a device by the state-tree prefix it owns. Linear scan because the
 * device count is small (typical Govee account has 5-30 devices) and the
 * call is cheap relative to the surrounding `setState`.
 *
 * @param adapter The adapter surface
 * @param localId The state id without the namespace
 */
export function findDeviceForState(adapter: StateChangeRouterAdapter, localId: string): GoveeDevice | undefined {
  if (!adapter.deviceManager || !adapter.stateManager) {
    return undefined;
  }
  for (const device of adapter.deviceManager.getDevices()) {
    const prefix = adapter.stateManager.devicePrefix(device);
    if (localId.startsWith(`${prefix}.`)) {
      return device;
    }
  }
  return undefined;
}

/**
 * Read a written value the way its datapoint means it — here, once, so every
 * path behind it compares, sends and confirms the same value.
 *
 * ioBroker does not convert what is written: a script or a visualisation may
 * write "false" or 0 to a switch and "50" to a number. Both are read in the
 * datapoint's own type.
 *
 * A dropdown (common.states) returns the canonical key (always String form),
 * so a user can write either the index ("1"), the index as a number (1) or
 * the label name ("Aurora", case-insensitive). Its reset sentinels (0/"0"/"")
 * and every other datapoint pass through unchanged. A value the datapoint
 * cannot carry returns ok=false with the reason, so the caller can warn and
 * skip the command.
 *
 * @param adapter The adapter surface
 * @param id The full state id
 * @param raw The written value
 */
export async function resolveWrittenValue(
  adapter: StateChangeRouterAdapter,
  id: string,
  raw: ioBroker.StateValue,
): Promise<{ val: ioBroker.StateValue; ok: true } | { ok: false; reason: string }> {
  if (raw === null || raw === undefined) {
    return { val: raw, ok: true };
  }
  const obj = (await adapter.getObjectAsync(id)) as { common?: { states?: unknown; type?: string } } | null | undefined;
  // A numeric datapoint is never a dropdown. An install upgrading from a
  // version where this state WAS one still carries the old `common.states`:
  // `extendObject` deep-merges, and that merge is deliberate elsewhere — a
  // light that has no scenes right now may get some later, and its dropdown
  // has to survive a build that carried none. Resolving a number against that
  // dead map makes every write miss and return ok:false, so the command is
  // dropped before the handler ever sees it (issue #47, the fan/kettle/
  // humidifier upgrade path). No state definition in this adapter combines
  // `type: "number"` with `states`, so this gate is inert everywhere else.
  if (obj?.common?.type === "number") {
    const val = coerceFiniteNumber(raw);
    return val === null ? { ok: false, reason: "Not a number" } : { val, ok: true };
  }
  if (obj?.common?.type === "boolean") {
    const val = coerceSwitch(raw);
    return val === null ? { ok: false, reason: "Neither on nor off" } : { val, ok: true };
  }
  if (raw === 0 || raw === "0" || raw === "" || (typeof raw !== "number" && typeof raw !== "string")) {
    return { val: raw, ok: true };
  }
  const states = obj?.common?.states;
  if (!states || typeof states !== "object") {
    return { val: raw, ok: true };
  }
  const map = states as Record<string, string>;
  // Govee's own word (`Auto`, `gearMode`) reaches the entry the system language
  // labels (`Automatik`, `Manuell`) — scripts written against 3.0.x keep working.
  const resolved =
    resolveStatesValue(raw, map) ??
    (typeof raw === "string"
      ? optionLabelsFor(raw)
          .map(label => resolveStatesValue(label, map))
          .find(r => r !== null)
      : null);
  if (resolved) {
    return { val: resolved.key, ok: true };
  }
  return { ok: false, reason: "Unknown dropdown value" };
}

/**
 * Build and send a work_mode STRUCT command. Reads the sibling dropdown and
 * combines both into one API call, the same way {@link sendMusicCommand} does
 * for music_setting — Govee requires both struct fields and rejects a bare
 * value with `code:400, msg:"Invalid parameter type"` (issue #47).
 *
 * @param adapter       Adapter surface
 * @param device        Target device
 * @param prefix        The device's state-tree prefix
 * @param changedSuffix Which datapoint the user wrote
 * @param newValue      The written value
 * @returns The value to ack on the written datapoint — for a level the one that went out after the mode's range cut
 *   it — or null when nothing was sent
 */
export async function sendWorkModeCommand(
  adapter: StateChangeRouterAdapter,
  device: GoveeDevice,
  prefix: string,
  changedSuffix: string,
  newValue: ioBroker.StateValue,
): Promise<ioBroker.StateValue> {
  const cap = device.capabilities.find(c => c.type === GOVEE_CAP_TYPE.WORK_MODE && c.instance === "workMode");
  if (!cap) {
    adapter.log.warn(`${deviceLabel(device)}: no work mode capability — ignoring the write`);
    return null;
  }
  const base = `${adapter.namespace}.${prefix}.control`;
  const changed = changedSuffix === "control.mode_value" ? "modeValue" : "workMode";
  const modeState = await adapter.getStateAsync(`${base}.work_mode`);
  const levelState = await adapter.getStateAsync(`${base}.mode_value`);

  const workModeKey = changed === "workMode" ? newValue : (modeState?.val ?? null);
  const modeValueKey = changed === "modeValue" ? newValue : (levelState?.val ?? null);

  const struct = resolveWorkModeStruct(cap, workModeKey, modeValueKey, changed);
  if (!struct) {
    adapter.log.warn(
      `${deviceLabel(device)}: could not resolve a work mode from ` +
        `${JSON.stringify(workModeKey)}/${JSON.stringify(modeValueKey)} — ignoring the write`,
    );
    return null;
  }
  await adapter.deviceManager!.sendCapabilityCommand(device, GOVEE_CAP_TYPE.WORK_MODE, "workMode", struct);
  return changed === "modeValue" && typeof newValue === "number" ? struct.modeValue : newValue;
}

/**
 * Build and send a temperature_setting STRUCT command.
 *
 * The struct is `{temperature, unit}` (`api-referenz.md:158`). `unit` is
 * `required: true` and comes from the capability's own `unit` FIELD — the
 * display string on the datapoint is an ioBroker label, not an API token.
 *
 * A heater that declares `autoStop` (H7131) gets that field in the same
 * STRUCT, from its own dropdown `control.auto_stop` (audit C-O2); either
 * datapoint can be the one written, the other is read from the tree.
 *
 * @param adapter       Adapter surface
 * @param device        Target device
 * @param prefix        The device's state-tree prefix
 * @param changedSuffix Which datapoint the user wrote
 * @param newValue      The written value
 * @returns The value to ack on the written datapoint — for the temperature the
 *   one that went out after the range clamp (N45), with its unit — or null when nothing was sent
 */
export async function sendTargetTemperatureCommand(
  adapter: StateChangeRouterAdapter,
  device: GoveeDevice,
  prefix: string,
  changedSuffix: string,
  newValue: ioBroker.StateValue,
): Promise<{ ack: ioBroker.StateValue; unit?: TemperatureUnit } | null> {
  const cap = device.capabilities.find(c => c.type === GOVEE_CAP_TYPE.TEMPERATURE_SETTING);
  if (!cap) {
    adapter.log.warn(`${deviceLabel(device)}: no temperature capability — ignoring the write`);
    return null;
  }
  const base = `${adapter.namespace}.${prefix}.control`;
  const autoStopChanged = changedSuffix === "control.auto_stop";
  const rawTemperature = autoStopChanged
    ? ((await adapter.getStateAsync(`${base}.target_temperature`))?.val ?? null)
    : newValue;
  const written = typeof rawTemperature === "number" ? rawTemperature : Number(rawTemperature);
  if (rawTemperature === null || rawTemperature === "" || !Number.isFinite(written)) {
    adapter.log.warn(
      autoStopChanged
        ? `${deviceLabel(device)}: no target temperature known yet — set it first, the auto stop goes out with it`
        : `${deviceLabel(device)}: ${JSON.stringify(newValue)} is not a temperature — ignoring the write`,
    );
    return null;
  }
  const fields = cap.parameters?.fields ?? [];
  const range = fields.find(f => f && f.fieldName === "temperature")?.range;
  // The user wrote in the unit the datapoint carries, the command goes out in the one Govee declares
  // (GV-11). A converted value goes out in whole degrees, and the datapoint is confirmed with what went out.
  const declared = targetUnitOf(device);
  if (!declared) {
    adapter.log.warn(`${deviceLabel(device)}: Govee names no unit for the target temperature — ignoring the write`);
    return null;
  }
  const shown =
    adapter.stateManager?.carriedTemperatureUnit(`${prefix}.control.target_temperature`, device) ??
    shownTemperatureUnit(device);
  const asked = shown === declared ? written : Math.round(convertTemperature(written, shown, declared));
  const temperature =
    range && typeof range.min === "number" && typeof range.max === "number"
      ? Math.min(Math.max(asked, range.min), range.max)
      : asked;

  const struct: Record<string, unknown> = { temperature };
  const unitField = fields.find(f => f && f.fieldName === "unit");
  if (typeof unitField?.defaultValue === "string" && unitField.defaultValue) {
    struct.unit = unitField.defaultValue;
  }
  const autoStopField = fields.find(f => f && f.fieldName === "autoStop");
  if (autoStopField && Array.isArray(autoStopField.options)) {
    const key = autoStopChanged ? newValue : ((await adapter.getStateAsync(`${base}.auto_stop`))?.val ?? null);
    const opt = key === null ? undefined : pickOption(autoStopField.options, key);
    if (opt) {
      struct.autoStop = opt.value;
    } else if (autoStopChanged) {
      adapter.log.warn(
        `${deviceLabel(device)}: ${JSON.stringify(newValue)} is no auto-stop option — ignoring the write`,
      );
      return null;
    }
  }
  await adapter.deviceManager!.sendCapabilityCommand(device, cap.type, cap.instance, struct);
  return autoStopChanged ? { ack: newValue } : { ack: shownTemperature(temperature, declared, shown), unit: shown };
}

/** What the manual-segment update needs. */
export interface ManualSegmentsAdapter {
  /** The device manager — null until the start built it. */
  readonly deviceManager: DeviceManager | null;
  /** The state manager — null until the start built it. */
  readonly stateManager: StateManager | null;
}

/**
 * Central entry point for manual-segment updates (the wizard and the
 * state-change router both end here). Sets the device flags, rebuilds the
 * segment tree (which writes manual_mode + manual_list with ack=true), and
 * persists to cache.
 *
 * @param adapter Adapter surface
 * @param device Target device
 * @param mode    Whether manual mode should be active
 * @param indices Physical indices when mode=true, ignored otherwise
 */
export async function applyManualSegments(
  adapter: ManualSegmentsAdapter,
  device: GoveeDevice,
  mode: boolean,
  indices?: number[],
): Promise<void> {
  // Both exist: the router and the wizard run only after the start has built them.
  device.manualMode = mode;
  device.manualSegments = mode && Array.isArray(indices) && indices.length > 0 ? indices.slice() : undefined;
  await adapter.stateManager!.rebuildSegments(device, () => adapter.deviceManager!.syncSegmentCount(device));
  adapter.deviceManager!.persistDeviceToCache(device);
}

/**
 * React to manual-segments state changes — parses list, forwards to
 * {@link applyManualSegments}. On parse error
 * disables manual mode so the rejected value doesn't survive in the state
 * tree.
 *
 * @param adapter The adapter surface
 * @param device The device
 * @param suffix The datapoint below the device
 * @param newValue The written value
 */
export async function handleManualSegmentsChange(
  adapter: StateChangeRouterAdapter,
  device: GoveeDevice,
  suffix: string,
  newValue: unknown,
): Promise<void> {
  const modeVal = suffix === "segments.manual_mode" ? Boolean(newValue) : device.manualMode === true;
  const listVal =
    suffix === "segments.manual_list"
      ? typeof newValue === "string"
        ? newValue
        : ""
      : Array.isArray(device.manualSegments)
        ? device.manualSegments.join(",")
        : "";

  if (!modeVal) {
    adapter.log.info(`${deviceLabel(device)}: manual segments disabled — strip treated as contiguous`);
    await applyManualSegments(adapter, device, false);
    return;
  }

  // Bounded by the physical length the tree is built from — the learned value
  // alone is unset on a strip nothing has measured yet. Then the bound is -1,
  // which parseSegmentList reads as "no length known": the protocol limit.
  const physical = adapter.deviceManager?.physicalSegmentCount(device) ?? 0;
  const parsed = parseSegmentList(listVal, physical - 1);
  if (parsed.error) {
    adapter.log.warn(`${deviceLabel(device)}: manual_list invalid (${parsed.error}) — disabling manual mode`);
    await applyManualSegments(adapter, device, false);
    return;
  }

  adapter.log.debug(
    `${deviceLabel(device)}: manual segments active — ${parsed.indices.length} physical indices (${listVal})`,
  );
  await applyManualSegments(adapter, device, true, parsed.indices);
}

/**
 * Generic Capability-Routing path for states not in STATE_TO_COMMAND.
 * Reads `native.capabilityType`/`capabilityInstance` from the state object
 * and routes via the Cloud API.
 *
 * @param adapter The adapter surface
 * @param device The device
 * @param id The full state id
 * @param stateSuffix The datapoint below the device
 * @param val The value to acknowledge
 */
export async function handleGenericCapabilityCommand(
  adapter: StateChangeRouterAdapter,
  device: GoveeDevice,
  id: string,
  stateSuffix: string,
  val: ioBroker.StateValue,
): Promise<void> {
  if (!adapter.deviceManager) {
    return;
  }
  const obj = (await adapter.getObjectAsync(id)) as
    { native?: { capabilityType?: unknown; capabilityInstance?: unknown } } | null | undefined;
  const capType = obj?.native?.capabilityType;
  const capInstance = obj?.native?.capabilityInstance;
  if (typeof capType === "string" && typeof capInstance === "string") {
    try {
      adapter.log.debug(
        `Routing to generic capability for ${deviceLabel(device)}: cap=${capType}/${capInstance} state=${stateSuffix} val=${JSON.stringify(val)}`,
      );
      // A dropdown key goes out as the value Govee declared for it (M16).
      const sendValue = declaredOptionValue(device.capabilities, capType, capInstance, val);
      await adapter.deviceManager.sendCapabilityCommand(device, capType, capInstance, sendValue);
      await ackUnlessReported(adapter, device, id, stateSuffix, val);
    } catch (err) {
      adapter.log.warn(`Command failed for ${deviceLabel(device)}: ${describeError(err)}`);
      adapter.log.debug(`Command failed for ${deviceLabel(device)} — raw: ${errText(err)}`);
    }
  } else {
    // No STATE_TO_COMMAND entry + no native capabilityType/Instance — nothing
    // we can route. Logging this is the bug-report-from-debug-log path for
    // "I wrote my state and the adapter ignored me".
    adapter.log.debug(
      `No handler matched for ${deviceLabel(device)} state=${stateSuffix} val=${JSON.stringify(val)} — writable state without command mapping or capability metadata, silently ignored`,
    );
  }
}

/**
 * Handle state changes from user (write operations). Central routing entry
 * point: refresh-button → cloud refetch; group → fan-out; snapshots → local
 * store; manual segments → handler; otherwise route via STATE_TO_COMMAND or
 * the generic capability path. Optimistic ack on success; warn on errors.
 *
 * @param adapter The adapter surface
 * @param id The full state id
 * @param state The state as written
 */
export async function onStateChange(
  adapter: StateChangeRouterAdapter,
  id: string,
  state: ioBroker.State | null | undefined,
): Promise<void> {
  // Silent early-skips for the noisy routine cases (ack=true is fired on
  // every setState we do ourselves; logging that would flood the debug
  // log). The remaining gates DO get a debug line because they're rare
  // and load-bearing for "why did the adapter ignore my write?" reports.
  if (!state || state.ack) {
    return;
  }
  if (!adapter.deviceManager || !adapter.stateManager) {
    adapter.log.debug(`onStateChange ignored ${id}: adapter not ready (deviceManager/stateManager missing)`);
    return;
  }
  if (adapter.unloading) {
    adapter.log.debug(`onStateChange ignored ${id}: adapter is unloading`);
    return;
  }

  // An unconfirmed wish this adapter wrote itself — a target temperature converted to a new unit
  // (`showTemperatureUnit`) — is no command.
  if (state.from === `system.adapter.${adapter.namespace}`) {
    return;
  }

  const localId = id.replace(`${adapter.namespace}.`, "");

  // Adapter-level "manually sync devices" button — pull the fresh account
  // device list and reconcile (add new / remove deleted) without a restart.
  // Not a devices.*/groups.* path, so handle it before that gate.
  if (localId === "info.manualSyncDevices") {
    if (state.val) {
      adapter.log.info("Manual device sync requested — refreshing the device list from your Govee account");
      // A button whose work failed stays unconfirmed (GV-13); the run said why.
      if (!(await cloudRetryHandler.syncDevicesManually(adapter))) {
        return;
      }
    }
    await adapter.setState(id, { val: false, ack: true });
    return;
  }

  if (!localId.startsWith("devices.") && !localId.startsWith("groups.")) {
    adapter.log.debug(`onStateChange ignored ${id}: not a devices.* / groups.* path`);
    return;
  }

  const device = findDeviceForState(adapter, localId);
  if (!device) {
    adapter.log.debug(`onStateChange ignored ${id}: no device matches this state path`);
    return;
  }

  const prefix = adapter.stateManager.devicePrefix(device);
  const stateSuffix = localId.slice(prefix.length + 1);
  adapter.log.debug(
    `onStateChange ${id}: device=${deviceLabel(device)} suffix=${stateSuffix} val=${JSON.stringify(state.val)}`,
  );
  // v2.9.1 — surface the user-write into the per-device diag log so a
  // "I set state X and the adapter ignored me" report has the write
  // attempt + the subsequent routing/skip logs in one place.
  adapter.deviceManager
    .getDiagnostics()
    .addLog(device.deviceId, "debug", `User-write ${stateSuffix}=${JSON.stringify(state.val)}`);

  const resolved = await resolveWrittenValue(adapter, id, state.val);
  if (!resolved.ok) {
    adapter.log.warn(`${resolved.reason} for ${id}: ${String(state.val)} — ignoring`);
    return;
  }
  const val = resolved.val;

  // Group fan-out: route commands to each member device. A group has no
  // report of its own — it is acked only when every member that has to take
  // the command took it without an error (GV-13); fanOut names the others.
  if (device.groupMembers) {
    const allTook = await adapter.groupFanout!.fanOut(device, stateSuffix, val);
    if (allTook) {
      const sent = readOrder(dropdownReset.stateToCommand(stateSuffix) ?? "", val) as ioBroker.StateValue;
      await adapter.setState(id, { val: sent, ack: true });
      await dropdownReset.resetAfterWrite(adapter, prefix, stateSuffix, val, state.ts);
    }
    return;
  }

  // Local snapshot commands (no Cloud/MQTT needed)
  if (stateSuffix === "snapshots.snapshot_save" && typeof val === "string" && val.trim()) {
    if (await ranLocally(adapter, device, () => adapter.snapshotHandler!.save(device, val.trim()))) {
      await adapter.setState(id, { val: "", ack: true });
    }
    return;
  }
  if (stateSuffix === "snapshots.snapshot_local") {
    if (val !== "0" && val !== 0) {
      if (!(await ranLocally(adapter, device, () => adapter.snapshotHandler!.restore(device, val)))) {
        return;
      }
      await dropdownReset.resetRelatedDropdowns(adapter, prefix, "snapshotLocal", state.ts);
    }
    await adapter.setState(id, { val, ack: true });
    return;
  }
  if (stateSuffix === "snapshots.snapshot_delete" && typeof val === "string" && val.trim()) {
    if (await ranLocally(adapter, device, () => adapter.snapshotHandler!.delete(device, val.trim()))) {
      await adapter.setState(id, { val: "", ack: true });
    }
    return;
  }

  // Per-device cloud refresh — "I just created a snapshot in the Govee Home
  // app, pull the new list for THIS light". Replaces the global
  // info.refresh_cloud_data button (removed in v2.7.0); see
  // DeviceManager.refreshSceneDataForDevice for the API-budget rationale.
  if (stateSuffix === "snapshots.refresh_cloud" && val) {
    // Confirmed only when the refresh reached Govee — a failed one stays unconfirmed (GV-13).
    let ran = false;
    if (adapter.deviceManager) {
      adapter.log.info(`Refresh cloud data for ${deviceLabel(device)}: re-fetching scenes and snapshots`);
      try {
        const result = await adapter.deviceManager.refreshSceneDataForDevice(device.deviceId);
        const changed = result.changed;
        ran = result.ran;
        if (changed) {
          // Rebuild the Cloud-state tree so the fresh snapshot_cloud / scene
          // dropdown options propagate to the ioBroker objects.
          // Scoped to the one refreshed device — the button is per-device by
          // design (Pattern 55); reloading every device burned the budget the
          // pattern exists to protect.
          await loadCloudStates(adapter, device);
        }
        // The user pressed the button — the result goes on info (logging strategy).
        if (ran) {
          adapter.log.info(
            `Refresh cloud data for ${deviceLabel(device)} done — ${changed ? "scenes and snapshots updated" : "nothing changed"}`,
          );
        } else {
          adapter.log.warn(`Refresh cloud data for ${deviceLabel(device)} failed: Govee did not answer every call`);
        }
      } catch (e) {
        adapter.log.warn(`Refresh cloud data for ${deviceLabel(device)} failed: ${describeError(e)}`);
      }
    }
    if (ran) {
      await adapter.setState(id, { val: false, ack: true });
    }
    return;
  }

  // Manual segments toggle/list — handler owns the ack because a parse
  // error rewrites manual_mode to false, and an outer ack with the
  // raw value would resurrect the rejected entry.
  if (stateSuffix === "segments.manual_mode" || stateSuffix === "segments.manual_list") {
    await handleManualSegmentsChange(adapter, device, stateSuffix, val);
    return;
  }

  const command = dropdownReset.stateToCommand(stateSuffix);

  if (!command) {
    await handleGenericCapabilityCommand(adapter, device, id, stateSuffix, val);
    return;
  }

  // Dropdown reset to the "no selection" sentinel — acknowledge without firing
  // a command. lightScene/diyScene/snapshot use 0 = "---"; the preset-scene
  // dropdown (control.scene) uses "" (its def). Writing that sentinel to
  // control.scene used to fall through to a spurious preset-scene command (L4).
  if (
    (command === "lightScene" || command === "diyScene" || command === "snapshot" || command === "scene") &&
    (val === "0" || val === 0 || val === "")
  ) {
    await adapter.setState(id, { val, ack: true });
    return;
  }

  // Scene speed: store on device, applied on next scene activation.
  // Persist to SKU cache so the user's choice survives a restart.
  if (command === "sceneSpeed") {
    const level = typeof val === "number" ? val : parseInt(String(val), 10);
    if (isNaN(level)) {
      adapter.log.warn(`Command failed for ${deviceLabel(device)}: scene speed ${JSON.stringify(val)} is no number`);
      return;
    }
    device.sceneSpeed = level;
    adapter.deviceManager?.persistDeviceToCache(device);
    await adapter.setState(id, { val, ack: true });
    return;
  }

  try {
    if (command === "workMode") {
      const sent = await sendWorkModeCommand(adapter, device, prefix, stateSuffix, val);
      if (sent !== null) {
        await ackUnlessReported(adapter, device, id, stateSuffix, sent);
      }
      return;
    }

    if (command === "targetTemperature") {
      const sent = await sendTargetTemperatureCommand(adapter, device, prefix, stateSuffix, val);
      const { ack, unit: sentIn } = sent ?? {};
      if (sentIn && typeof ack === "number") {
        // The user may have changed the unit in the Govee app while the command was under way (GV-11)
        await adapter.stateManager.showTemperatureUnit(`${prefix}.${stateSuffix}`, device, async unit => {
          await ackUnlessReported(adapter, device, id, stateSuffix, shownTemperature(ack, sentIn, unit));
        });
      } else if (sent) {
        await ackUnlessReported(adapter, device, id, stateSuffix, sent.ack);
      }
      return;
    }

    if (command === "music") {
      if (stateSuffix === "music.music_mode" && (val === "0" || val === 0)) {
        await adapter.setState(id, { val, ack: true });
        return;
      }
      // Ack only when something really went out. sendMusicCommand bails on two
      // paths that send nothing at all — no mode selected, and an index with
      // no numeric option. Acking those wrote the user's wish into the
      // datapoint as if the device had taken it (audit 2026-09-12, F2); the
      // mode sentinel keeps its own ack above.
      const sent = await sendMusicCommand(adapter, device, prefix, stateSuffix, val);
      if (!sent) {
        return;
      }
      await ackUnlessReported(
        adapter,
        device,
        id,
        stateSuffix,
        stateSuffix === "music.music_sensitivity" ? sent.sensitivity : val,
        !sent.reportable.includes(stateSuffix),
      );
      await dropdownReset.resetAfterWrite(adapter, prefix, stateSuffix, val, state.ts);
      return;
    }

    if (command === "effect") {
      // No report of a light names an effect, so the clean send confirms it (GV-13).
      const values = await sendEffectCommand(adapter, device, prefix, stateSuffix, val);
      for (const [suffix, sentValue] of Object.entries(values)) {
        await adapter.setState(`${adapter.namespace}.${prefix}.${suffix}`, { val: sentValue, ack: true });
      }
      if (val !== "0" && val !== 0 && val !== "") {
        await dropdownReset.resetAfterWrite(adapter, prefix, stateSuffix, val, state.ts);
      }
      return;
    }

    // Ack what went out — the LAN colour temperature is clamped to 2000–9000 K
    // even where the device declares a wider range (N19), a value written as
    // text goes out in its own type (readOrder). Where the device reports the
    // value, its report acks it instead (GV-13).
    const sent = ((await adapter.deviceManager.sendCommand(device, command, val)) ?? val) as ioBroker.StateValue;
    await ackUnlessReported(adapter, device, id, stateSuffix, sent);
    await dropdownReset.resetAfterWrite(adapter, prefix, stateSuffix, val, state.ts);
  } catch (err) {
    adapter.log.warn(`Command failed for ${deviceLabel(device)}: ${describeError(err)}`);
    adapter.log.debug(`Command failed for ${deviceLabel(device)} — raw: ${errText(err)}`);
  }
}

/**
 * Run a local snapshot command. One that fails — the device object did not take the list, or the restore replays a
 * command the router cannot place (F9) — ends like every other refused command: no ack, one warn with the reason, not
 * main's "onStateChange crashed" (GV-13).
 *
 * @param adapter Adapter surface
 * @param device The device the snapshot belongs to
 * @param run The command
 * @returns True when it ran and may be confirmed
 */
async function ranLocally(
  adapter: Pick<StateChangeRouterAdapter, "log">,
  device: GoveeDevice,
  run: () => Promise<void>,
): Promise<boolean> {
  try {
    await run();
    return true;
  } catch (err) {
    adapter.log.warn(`Command failed for ${deviceLabel(device)}: ${describeError(err)}`);
    adapter.log.debug(`Command failed for ${deviceLabel(device)} — raw: ${errText(err)}`);
    return false;
  }
}

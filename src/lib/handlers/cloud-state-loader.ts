import {
  LAN_STATE_IDS,
  mapCloudStateValues,
  planCloudCapabilityWrites,
  withCloudColorMode,
  ignoredCloudCapabilities,
  cloudModeKelvin,
  colorTableRange,
  type CloudStateValue,
} from "../capability-mapper";
import type { DeviceRegistry } from "../device-registry";
import type { DeviceManager } from "../device-manager";
import type { GoveeCloudClient } from "../govee-cloud-client";
import { GOVEE_CAP_TYPE, isAppGroup } from "../govee-constants";
import { limiterDeviceKey, applianceBudget, type RateLimiter } from "../rate-limiter";
import type { StateManager } from "../state-manager";
import {
  shownTemperature,
  shownTemperatureUnit,
  targetReadingsShown,
  targetUnitOf,
  withoutMeasuredTemperature,
  type TemperatureUnit,
} from "../temperature";
import { deviceLabel, logRejected, type CloudStateCapability, type GoveeDevice } from "../types";

/**
 * Adapter surface required by the cloud-state-loader helpers. Loose
 * `setState` for utils.Adapter structural matching.
 */
export interface CloudStateLoaderAdapter {
  /** The adapter log. */
  readonly log: ioBroker.Logger;
  /** The Cloud REST client — null without an API key. */
  readonly cloudClient: GoveeCloudClient | null;
  /** The device manager — null until the start built it. */
  readonly deviceManager: DeviceManager | null;
  /** The state manager — null until the start built it. */
  readonly stateManager: StateManager | null;
  /** The Cloud rate limiter. */
  readonly rateLimiter: RateLimiter | null;
  /** Catalog — the ignored capabilities and the colour range of a model. */
  readonly deviceRegistry: DeviceRegistry;
  /** Write one own state. */
  setState(id: string, state: ioBroker.SettableState | ioBroker.StateValue): Promise<unknown>;
  /** `setStateChangedAsync` of the real adapter — see applyCloudCapabilities. */
  setStateChanged(id: string, state: ioBroker.SettableState | ioBroker.StateValue): Promise<unknown>;
}

/** The datapoint a target temperature is written to. */
const TARGET_TEMPERATURE = "target_temperature";

/**
 * Measurement last written per state path (D9) — its time, for a temperature with the unit shown. It goes with the
 * device: one deleted and taken back in the same run has new, empty datapoints.
 */
const measuredWrites = new WeakMap<GoveeDevice, Map<string, string>>();

/**
 * The measurements already written for a device.
 *
 * @param device The device
 */
function measuredWritesOf(device: GoveeDevice): Map<string, string> {
  let map = measuredWrites.get(device);
  if (!map) {
    map = new Map();
    measuredWrites.set(device, map);
  }
  return map;
}

/**
 * Whether Govee's state answer says the device is offline — the `online`
 * capability with an explicit `false`. Absent or non-boolean counts as "no
 * statement", not as offline.
 *
 * @param caps The capabilities of one `/device/state` answer
 */
export function cloudReportsOffline(caps: CloudStateCapability[]): boolean {
  return caps.some(
    c =>
      c &&
      typeof c.type === "string" &&
      (c.type === GOVEE_CAP_TYPE.ONLINE || c.type === "online") &&
      c.state?.value === false,
  );
}

/**
 * Write the values of one `/device/state` answer — shared by the state load
 * (start, cloud recovery, the refresh button) and the read that corrects an
 * unconfirmed value after a failed command (issue #51).
 *
 * LAN-first: the LAN state IDs of a LAN-capable device are never overwritten.
 *
 * @param adapter Adapter surface
 * @param device  The device the answer belongs to
 * @param caps    The answer's capabilities
 * @param mode    `"set"` writes every value; `"changed"` (the load and the correction read) skips an
 *   unchanged one — `setStateChanged` compares value AND ack, so a user's
 *   unconfirmed wish is still overwritten by the device's confirmed value
 * @returns false when Govee reports the device offline and nothing was written
 */
export async function writeCloudStateValues(
  adapter: CloudStateLoaderAdapter,
  device: GoveeDevice,
  caps: CloudStateCapability[],
  mode: "set" | "changed",
): Promise<boolean> {
  if (!adapter.stateManager) {
    return false;
  }
  // Govee's memory of a device it cannot reach is not the device's state:
  // for an unplugged light the same answer carried `online: false` AND
  // `powerSwitch: 1`, `brightness: 100` (krobi's H70C5, unplugged for a
  // week, measured on the first 2.35.0 start) — the values of the last
  // contact. Written, they showed an unplugged light as switched on. The
  // online evidence is applied by the caller; the remembered values are not.
  if (cloudReportsOffline(caps)) {
    adapter.log.debug(
      `Cloud state for ${deviceLabel(device)}: Govee reports the device offline — its remembered values are not written`,
    );
    return false;
  }
  await targetUnitTakenOver(adapter, device, caps);
  const prefix = adapter.stateManager.devicePrefix(device);

  const writes: Promise<unknown>[] = [];
  // A capability the catalog marks as ignored by the device has no
  // datapoint (C-O3) — its reading goes nowhere.
  const ignored = ignoredCloudCapabilities(device.sku, adapter.deviceRegistry);
  // The API's measured temperature names no unit and is never written; a target temperature is read in the unit Govee
  // names and shown in the device's (GV-11).
  const known = withoutMeasuredTemperature(caps.filter(c => !ignored.has(c.instance)));
  const readingsIn = (unit: TemperatureUnit): CloudStateCapability[] =>
    targetReadingsShown(known, targetUnitOf(device), unit);
  const readings = readingsIn(shownTemperatureUnit(device));
  // One capability can carry two datapoints (work_mode → mode + level),
  // so the list is flattened first and the LAN-shadow rule below applies
  // per RESULT — same shape and same nesting level as before.
  // The colour mode is decided over the whole answer (GV-32); a LAN light's colour stays the LAN's (below).
  const mappedAll = withCloudColorMode(
    readings,
    readings.flatMap(cap => mapCloudStateValues(cap, device.capabilities)),
    colorTableRange(device, adapter.deviceRegistry),
    cloudModeKelvin(device, adapter.deviceRegistry),
  );
  for (const mapped of mappedAll) {
    if (device.lanIp && LAN_STATE_IDS.has(mapped.stateId)) {
      continue;
    }
    const statePath = adapter.stateManager.resolveStatePath(prefix, mapped.stateId, mapped.channel);
    const write = (val: ioBroker.StateValue): Promise<unknown> =>
      mode === "set"
        ? adapter.setState(statePath, { val, ack: true })
        : adapter.setStateChanged(statePath, { val, ack: true });
    // Fire-and-forget — States are created before the load runs; a rejection
    // here means the state was deleted out-of-band and can be safely ignored.
    writes.push(
      (mapped.stateId === TARGET_TEMPERATURE
        ? adapter.stateManager.showTemperatureUnit(statePath, device, async unit => {
            await write(targetIn(readingsIn(unit), device) ?? mapped.value);
          })
        : write(mapped.value)
      ).catch(logRejected(adapter.log, `write ${statePath}`)),
    );
  }
  await Promise.all(writes);
  adapter.log.debug(`Cloud state written for ${deviceLabel(device)}`);
  return true;
}

/**
 * A target temperature whose unit Govee names only beside the value has its datapoint once the device was built with
 * that unit: the build is awaited, so that the value finds its object.
 *
 * @param adapter Adapter surface
 * @param device The device
 * @param caps The answer
 */
async function targetUnitTakenOver(
  adapter: CloudStateLoaderAdapter,
  device: GoveeDevice,
  caps: CloudStateCapability[],
): Promise<void> {
  if (adapter.deviceManager?.noteTargetUnit(device, caps)) {
    await adapter.stateManager?.runDeviceBuild(device, () => Promise.resolve());
  }
}

/**
 * The target temperature of an answer whose readings stand in the datapoint's unit.
 *
 * @param readings The answer ({@link targetReadingsShown})
 * @param device The device
 */
function targetIn(readings: CloudStateCapability[], device: GoveeDevice): ioBroker.StateValue | undefined {
  return readings
    .flatMap(cap => mapCloudStateValues(cap, device.capabilities))
    .find(mapped => mapped.stateId === TARGET_TEMPERATURE)?.value;
}

/**
 * Load current state for Cloud devices and populate state values.
 * Called after the initial Cloud device list load, on Cloud recovery,
 * and (scoped via `only`) by the per-device refresh_cloud button.
 *
 * LAN-first: never overwrite LAN states with Cloud values. For
 * LAN-capable devices, the LAN state IDs are filtered out — Cloud only
 * fills the gaps the LAN client doesn't cover.
 *
 * Every /device/state call runs through the RateLimiter (status tier 1,
 * ahead of the scene-library loads — see the note at the call site): a
 * fleet-sized burst would otherwise
 * blow the per-minute safety budget and bypass the daily accounting —
 * including the 100/day appliance budget. On an exhausted budget the
 * calls queue and the values land when budget frees up.
 *
 * @param adapter Adapter surface
 * @param only    When set, load only this device (per-device refresh)
 */
export async function loadCloudStates(adapter: CloudStateLoaderAdapter, only?: GoveeDevice): Promise<void> {
  if (!adapter.cloudClient || !adapter.deviceManager || !adapter.stateManager) {
    return;
  }

  // App groups (BaseGroup) come in the cloud device list like devices, but
  // Govee keeps no state for them: every read answered `400 devices not exist`
  // (krobi's installation, 2.39.1) — one wasted call per group and start, and a
  // failure line in the group's report. The reachability refresh skips them too.
  const targets = adapter.deviceManager
    .getDevices()
    .filter(d => d.channels.cloud && d.capabilities.length > 0 && !isAppGroup(d) && (!only || d === only));

  for (const device of targets) {
    const loadOne = async (): Promise<void> => {
      if (!adapter.cloudClient || !adapter.stateManager) {
        return;
      }
      try {
        const caps = await adapter.cloudClient.getDeviceState(device.sku, device.deviceId);
        // The user deleted the device while its read waited for its turn: its tree is gone, nothing is written.
        if (!adapter.deviceManager?.getDevices().includes(device)) {
          return;
        }
        // Govee's own reachability rides along in this response and used to be
        // discarded — the value translator has no `online` branch. For a device
        // with no local API this is the ONLY evidence there is, so without it
        // such a device could never be shown as reachable at all.
        adapter.deviceManager?.applyCloudStateOnline(device, caps);
        // Only a change is written (round 104, GV-05): a restart or an upgrade loads the same values again.
        await writeCloudStateValues(adapter, device, caps, "changed");
      } catch (e) {
        // v2.9.1 — record failure with HTTP status (and HttpError.responseBody
        // when available) so the diag JSON shows why state-load failed instead
        // of just "could not load". Previously this catch was silent — Class
        // C2 of the v2.9.1 diag-coverage audit.
        if (adapter.deviceManager) {
          const status =
            e && typeof e === "object" && "statusCode" in e ? (e as { statusCode?: number }).statusCode : undefined;
          adapter.deviceManager
            .getDiagnostics()
            .recordApiFailure(device.deviceId, "/router/api/v1/device/state", e, status);
        }
        adapter.log.debug(`Could not load Cloud state for ${deviceLabel(device)}`);
      }
    };
    if (adapter.rateLimiter) {
      // With the device's allowance — the doc comment above has always claimed
      // these calls are covered by the 100/day appliance budget, and until now
      // none of them were: no budget was passed, so an appliance's state reads
      // only ever counted against the account-wide limit.
      // Status tier (1), not the scene-library tier (2): at start the library
      // loads of every light are already queued (five calls per light, eight
      // calls a minute), and a read queued BEHIND them at the same tier came
      // seven minutes after the start on a 12-device installation (measured
      // 2026-09-11, first start on 2.35.0) — the values a user looks at first
      // arrived last. A priority-1 call overtakes the queued tier-2 loads.
      await adapter.rateLimiter.tryExecute(
        loadOne,
        { kind: "device-read", deviceKey: limiterDeviceKey(device) },
        1,
        applianceBudget(device),
      );
    } else {
      await loadOne();
    }
  }

  if (targets.length > 0) {
    adapter.log.debug(`Cloud state load dispatched for ${targets.length} device(s) (rate-limited)`);
  }
}

/**
 * Apply a list of synthesized Cloud-state capabilities to a single device —
 * the App-API poll and OpenAPI-MQTT events both use this path so their
 * values flow through the same `mapCloudStateValue` pipeline that polled
 * Cloud states use.
 *
 * App-API and OpenAPI-MQTT deliver state IDs (battery, temperature,
 * humidity, lack_water, …) that the Cloud-capability pipeline doesn't
 * declare for sensor/appliance SKUs — the state objects therefore don't
 * exist yet on first write. ensureSyntheticStateObject creates them
 * lazily with the right channel + role + unit.
 *
 * @param adapter The adapter surface
 * @param device The device
 * @param reported The capabilities Govee reported
 */
export async function applyCloudCapabilities(
  adapter: CloudStateLoaderAdapter,
  device: GoveeDevice,
  reported: CloudStateCapability[],
): Promise<void> {
  if (!adapter.stateManager) {
    return;
  }
  const sm = adapter.stateManager;
  // A capability the catalog marks as ignored has no datapoint (C-O3), whichever way its value comes.
  const ignored = ignoredCloudCapabilities(device.sku, adapter.deviceRegistry);
  const caps = reported.filter(c => !ignored.has(c.instance));
  await targetUnitTakenOver(adapter, device, caps);
  const prefix = sm.devicePrefix(device);
  const readingsIn = (unit: TemperatureUnit): CloudStateCapability[] =>
    targetReadingsShown(caps, targetUnitOf(device), unit);
  const planned = planCloudCapabilityWrites(
    readingsIn(shownTemperatureUnit(device)),
    Boolean(device.lanIp),
    LAN_STATE_IDS,
    device.capabilities,
    colorTableRange(device, adapter.deviceRegistry),
    cloudModeKelvin(device, adapter.deviceRegistry),
  );
  // Every reading that comes this way is °C (`sensorTemperature` of the account list and of the push decoders); the
  // datapoint carries the unit the device is set to in the Govee app (GV-11).
  const isTemperature = (mapped: CloudStateValue): boolean =>
    mapped.stateId === "temperature" && mapped.channel === "sensor";
  const ensure = async (mapped: CloudStateValue, unit?: TemperatureUnit): Promise<void> => {
    await sm.ensureSyntheticStateObject(prefix, mapped.stateId, mapped.channel, unit);
    // v2.9.1 — mirror appliance/sensor values into device.state so the diag-
    // export `state` field is honest about non-Light runtime state. Without
    // this, `state` only ever held Light fields (power/brightness/color/
    // colorTemperature/scene) because handleLanStatus/handleMqttStatus were
    // the only writers — App-API + OpenAPI-MQTT routed straight to setState
    // without touching the in-memory device. Diag-export then showed an
    // empty `state: {online: ?}` for sensors / appliances even though the
    // real values lived in the state tree.
    if (mapped.value !== null && mapped.value !== undefined) {
      (device.state as Record<string, unknown>)[mapped.stateId] = mapped.value;
    }
  };
  // setStateChanged, not setState: this path runs on EVERY App-API poll (every
  // 2 minutes) and on every cloud event, and it re-sends the same reading each
  // time — 720 writes a day per value, each one bumping `ts`, firing every
  // subscription and landing in a history adapter that records "all values".
  // Every other repeating writer of this adapter suppresses the unchanged
  // write; this one did not (audit 2026-09-12, F6). Freshness is not carried by
  // `ts` here — `info.online` and `isSensorDataFresh` answer that question.
  //
  // A reading that carries its measurement time (the account list's `lastTime`) is written with that time as `ts`,
  // and like every other only when the value changed (fleet rule, round 104). The same measurement polled again is
  // never written over what a newer reading brought meanwhile.
  const measured = measuredWritesOf(device);
  const write = (statePath: string, mapped: CloudStateValue, unit?: TemperatureUnit): Promise<unknown> => {
    if (mapped.ts !== undefined) {
      // With its value: another unit or calibration shows the same measurement differently.
      const measurement = isTemperature(mapped) ? `${mapped.ts} ${String(mapped.value)} ${unit}` : String(mapped.ts);
      if (measured.get(statePath) === measurement) {
        return Promise.resolve();
      }
      measured.set(statePath, measurement);
      if (sm.holdsReadOnly(statePath, mapped.value)) {
        return Promise.resolve();
      }
      return adapter.setState(statePath, { val: mapped.value, ack: true, ts: mapped.ts }).catch((e: unknown) => {
        if (measured.get(statePath) === measurement) {
          measured.delete(statePath); // nothing was stored — the same measurement polled again is written
        }
        logRejected(adapter.log, `write ${statePath}`)(e);
      });
    }
    return adapter
      .setStateChanged(statePath, { val: mapped.value, ack: true })
      .catch(logRejected(adapter.log, `write ${statePath}`));
  };
  const writes = planned.map(mapped => {
    // Each value goes its own way — behind the creation of its own datapoint, never of the others': a newer reading
    // with fewer values would overtake it there and be overwritten.
    const store = async (value: CloudStateValue, unit?: TemperatureUnit): Promise<void> => {
      await ensure(value, unit);
      await write(sm.resolveStatePath(prefix, value.stateId, value.channel), value, unit);
    };
    if (!isTemperature(mapped) && mapped.stateId !== TARGET_TEMPERATURE) {
      return store(mapped);
    }
    // First the datapoint takes the unit, with the value it holds — then the reading is written in it. All in one
    // step of this datapoint: neither a change of the unit nor a second reading comes in between.
    const statePath = sm.resolveStatePath(prefix, mapped.stateId, mapped.channel);
    return sm.showTemperatureUnit(statePath, device, unit => {
      const value = isTemperature(mapped)
        ? typeof mapped.value === "number" && shownTemperature(mapped.value, "°C", unit)
        : targetIn(readingsIn(unit), device);
      return store(typeof value === "number" ? { ...mapped, value } : mapped, unit);
    });
  });
  await Promise.all(writes);

  // Remove a phantom `humidity` datapoint on a temp-only thermometer:
  // Govee reports `hum:0` for devices without a humidity sensor (e.g. H5109),
  // which older versions turned into a permanent `humidity=0` state
  // (#31 inspee). A device that declares sensorTemperature but not
  // sensorHumidity has no humidity sensor — drop the orphan once. A real
  // hygrometer (sensorHumidity capability) is never touched.
  const hasTempCap = device.capabilities.some(c => c.instance === "sensorTemperature");
  // Neither is one whose own report carries a humidity (a humidifier, `appliance-frames.ts`). A humidity the catalog
  // marks as none (H5310, a pool thermometer that sends 100 %) counts as not declared.
  const hasHumidity =
    caps.some(c => c.instance === "sensorHumidity") ||
    (!ignored.has("sensorHumidity") && device.capabilities.some(c => c.instance === "sensorHumidity"));
  if (hasTempCap && !hasHumidity) {
    await sm.removeSyntheticStateOnce(prefix, "humidity");
  }
}

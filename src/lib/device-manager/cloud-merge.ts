import type { DeviceRegistry } from "../device-registry";
import { GOVEE_CAP_TYPE, isPseudoGroupSku } from "../govee-constants";
import type { CloudDevice, CloudStateCapability, DeviceState, GoveeDevice, ReachabilitySource } from "../types";
import { cloudDeviceToGoveeDevice } from "./mapping";
import { deviceKey, isDevicePushFresh } from "./lookups";

/**
 * Adapter surface required by the cloud-merge helpers — DeviceManager
 * exposes `log`, `devices` and the instance's device catalog, plus a few
 * dispatch hooks the merge path fires when devices change.
 */
export interface CloudMergeAdapter {
  /** The adapter log. */
  readonly log: ioBroker.Logger;
  /** The devices, by session key. */
  readonly devices: Map<string, GoveeDevice>;
  /** This instance's device catalog. */
  readonly registry: DeviceRegistry;
  /** Fired when a device's cap-derived state changes (online flip etc.). */
  onDeviceUpdate?: ((device: GoveeDevice, state: Partial<DeviceState>) => void) | null;
  /** Optional one-shot SKU nudge. */
  maybeNudgeSeedSku(sku: string, displayName: string | undefined): void;
  /** Whether the user deleted the device on its card — such a device never comes back from a list. */
  isExcluded(sku: string, deviceId: string): boolean;
}

/**
 * Merge a Cloud device list into the registry. Updates existing entries
 * with refreshed name/capabilities/type and registers new ones via
 * {@link cloudDeviceToGoveeDevice}. Returns true when at least one new
 * device was added.
 *
 * @param adapter The adapter surface
 * @param cloudDevices The devices of Govee's Cloud list
 */
export function mergeCloudDevices(adapter: CloudMergeAdapter, cloudDevices: CloudDevice[]): boolean {
  let changed = false;
  if (!Array.isArray(cloudDevices)) {
    return false;
  }
  for (const cd of cloudDevices) {
    if (!cd || typeof cd.sku !== "string" || typeof cd.device !== "string") {
      continue;
    }
    // Govee's /user/devices returns app device-groups as pseudo-devices. BaseGroup
    // is supported (members resolved via the app-API group list, fan-out built in
    // capability-mapper); SameModeGroup and DreamViewScenic (every Feature Hub
    // group, homebridge-govee #1357) have no member-resolution path, so merging
    // them verbatim would build a generic light from their capabilities — state
    // reads and status requests against a group, a device forever grey, counted
    // in the totals (audit M6). Skip them.
    if (isPseudoGroupSku(cd.sku)) {
      adapter.log.debug(`Cloud: skipping ${cd.sku} pseudo-device ${cd.deviceName ?? cd.device} (not a real device)`);
      continue;
    }
    // Deleted on its card in the device manager: the account still lists it, the adapter does not take it back.
    if (adapter.isExcluded(cd.sku, cd.device)) {
      continue;
    }
    const existing = adapter.devices.get(deviceKey(cd.sku, cd.device));
    if (existing) {
      const name = cd.deviceName || existing.name;
      const capabilities = Array.isArray(cd.capabilities) ? cd.capabilities : [];
      const type = cd.type || existing.type;
      // A name, type or capability list the tree was built from changed (renamed in the app, a new capability): only a
      // changed list rebuilds the tree — after a restart the cache built it with the old values.
      if (
        name !== existing.name ||
        type !== existing.type ||
        JSON.stringify(capabilities) !== JSON.stringify(existing.capabilities)
      ) {
        changed = true;
      }
      existing.name = name;
      existing.capabilities = capabilities;
      existing.type = type;
      existing.channels.cloud = true;
    } else {
      const device = cloudDeviceToGoveeDevice(cd);
      adapter.devices.set(deviceKey(cd.sku, cd.device), device);
      changed = true;
      adapter.log.debug(`Cloud: New device ${cd.deviceName} (${cd.sku})`);
      adapter.maybeNudgeSeedSku(cd.sku, cd.deviceName);
    }

    const quirks = adapter.registry.getQuirks(cd.sku);
    if (quirks?.brokenPlatformApi) {
      adapter.log.debug(`${cd.sku} has known broken platform API metadata — capabilities may be incomplete`);
    }
  }
  return changed;
}

/**
 * Read the reachability signal out of a capability list and apply it.
 *
 * A capability list carries two very different things, and this function keeps
 * them apart because the resolver ranks them differently:
 *
 * 1. **An explicit `online` capability** — Govee STATING whether the device is
 *    reachable. Lands in `state.cloudReportedOnline` + `…At` and counts in both
 *    directions.
 * 2. **No such capability, but a non-empty list** — Govee delivered a reading,
 *    an event or a capability set, and said nothing about reachability. The
 *    payload exists because the device spoke, so it is evidence; it is only
 *    ever positive, and it lands in the weaker `state.cloudLivenessAt`.
 *
 * Both used to be written into slot 1, and that made the last writer win: an
 * event arriving seconds after Govee reported `online:false` replaced that
 * `false` with a fabricated `true` for the next 30 minutes. The architecture
 * doc has always required the opposite ("an explicit report beats the mere
 * arrival of a packet"); separate slots are what actually enforce it.
 *
 * Skip the onDeviceUpdate fire if device already-online + still-online,
 * but refresh `lastSeenOnNetwork` either way.
 *
 * @param adapter Device-manager surface (for the update callback)
 * @param device Target device
 * @param caps The capability list that just arrived
 * @param source Where the list came from — the report names it (`state.cloudReportedBy` / `cloudLivenessBy`)
 */
export function applyOnlineCap(
  adapter: Pick<CloudMergeAdapter, "log" | "onDeviceUpdate">,
  device: GoveeDevice,
  caps: CloudStateCapability[],
  source: ReachabilitySource,
): void {
  let online: boolean | undefined;
  for (const c of caps) {
    if (
      c &&
      typeof c.type === "string" &&
      (c.type === GOVEE_CAP_TYPE.ONLINE || c.type === "online") &&
      c.state &&
      typeof c.state.value === "boolean"
    ) {
      online = c.state.value;
      break;
    }
  }
  const now = Date.now();
  if (online === undefined) {
    if (caps.length === 0) {
      return;
    }
    // Arrival, not a statement. Never written into the report slot — see the
    // note above. `cloudLivenessAt` expires on the same clock, so this cannot
    // hold a device green forever either.
    device.state.cloudLivenessAt = now;
    device.state.cloudLivenessBy = source;
    device.lastSeenOnNetwork = now;
    if (device.state.online === true) {
      return;
    }
    device.state.online = true;
    adapter.onDeviceUpdate?.(device, { online: true });
    return;
  }
  // A polled "offline" yields to the device's own recent voice. Govee's list
  // flag is measured to stick on false while the device keeps talking (gateway
  // sensors, #18/#31) and to lag reality (2026-05-13 capture); a status packet
  // the device pushed minutes ago cannot lie about the device having spoken.
  // Bounded by the same evidence window as every other proof — a device that
  // then falls silent goes grey with the next poll after the window. An
  // explicit `cmd:"online"` packet is an event, not a poll, and never comes
  // through here (parseMqttStateUpdate), so it still wins in both directions.
  if (online === false && isDevicePushFresh(device.state, now)) {
    adapter.log.debug(
      `${device.sku} ${device.deviceId}: polled offline ignored — the device itself pushed ${Math.round((now - (device.state.devicePushAt ?? now)) / 1000)} s ago`,
    );
    return;
  }
  // Remember that Govee spoke at all — `syncInfoOnline` needs to tell "Govee
  // reports offline" apart from "Govee never reports for this device kind".
  device.state.cloudReportedOnline = online;
  device.state.cloudReportedBy = source;
  // Stamped so the proof can expire (CLOUD_ONLINE_EVIDENCE_TTL_MS). Without a
  // stamp a single "online" would read as reachable forever.
  device.state.cloudReportedOnlineAt = now;
  if (device.state.online === online && online === true) {
    device.lastSeenOnNetwork = now;
    return;
  }
  device.state.online = online;
  if (online) {
    device.lastSeenOnNetwork = now;
  }
  adapter.onDeviceUpdate?.(device, { online });
}

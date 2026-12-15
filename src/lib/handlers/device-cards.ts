// The device manager's cards (dm-utils; yamaha's way adapted to govee, krobi 2026-12-15 16:07): every device and app
// group the adapter runs, with the ways it reaches it right now, and deleting one for good. The card list is the device
// map itself — what the adapter runs is what the list shows.
import { GROUP_ICON, iconForGoveeType } from "../device-icons";
import type { DeviceManager, DeviceWays } from "../device-manager";
import type { ExcludedDevice, ExcludedDevices } from "../excluded-devices";
import { GOVEE_DEVICE_TYPE, isAppGroup } from "../govee-constants";
import type { GoveeLanClient } from "../govee-lan-client";
import { isLightAddress } from "../ipv4";
import type { StateManager } from "../state-manager";
import { LAN_PROBE_WAIT_MS } from "../timing-constants";
import { deviceLabel, normalizeDeviceId, type GoveeDevice, type LanDevice } from "../types";
import * as cloudRetryHandler from "./cloud-retry-handler";
import type { ConnectionStateAdapter } from "./connection-state";

/** One way the adapter reaches a device, in the order the card shows them. */
export type DeviceWay = keyof DeviceWays;

/** The order of the badges on a card: local first (GV-00). */
export const DEVICE_WAYS: readonly DeviceWay[] = ["lan", "account", "api"];

/** One card. */
export interface DeviceCard {
  /** The device's tree (`devices.h6008-1234`, `groups.basegroup-4567`) — unique, and where its datapoints hang. */
  id: string;
  /** The name Govee gives the device. */
  name: string;
  /** Govee's model. */
  sku: string;
  /** Govee's device id. */
  deviceId: string;
  /** The icon of the device object. */
  icon: string;
  /** The address the light answered the LAN search from this session, or null. */
  address: string | null;
  /** The address the user entered for the light, or null. */
  entered: string | null;
  /** A light — the one kind of device that speaks the LAN protocol, so the one whose address can be entered (GV-00). */
  light: boolean;
  /** The ways the adapter reaches the device right now. */
  ways: DeviceWay[];
  /** A Govee app group. */
  group: boolean;
}

/** What the cards need of the adapter. */
export interface DeviceCardsAdapter {
  /** The adapter log. */
  readonly log: ioBroker.Logger;
  /** The device manager — null until the start built it. */
  readonly deviceManager: DeviceManager | null;
  /** The state manager — null until the start built it. */
  readonly stateManager: StateManager | null;
  /** The devices the user deleted on their card — null until the start built it. */
  readonly excludedDevices: ExcludedDevices | null;
  /** The LAN client — null until the start built it. */
  readonly lanClient: GoveeLanClient | null;
}

/** What entering a light's address needs of the adapter beside the cards. */
export interface DeviceAddressAdapter {
  /**
   * Take a light's answer the way every answer to the LAN search goes: bind it, ask its state when due.
   *
   * @param lanDevice The answer
   */
  lanDiscovered(lanDevice: LanDevice): void;
}

/** What admitting a deleted device again needs beside the cards: the manual sync brings it back right away. */
export type DeviceCardsHost = DeviceCardsAdapter &
  DeviceAddressAdapter &
  cloudRetryHandler.CloudRetryHandlerAdapter &
  ConnectionStateAdapter;

/**
 * The cards, sorted by name — null while the start has not built the device manager yet.
 *
 * @param adapter Adapter surface
 */
export function deviceCards(adapter: DeviceCardsAdapter): DeviceCard[] | null {
  const devices = adapter.deviceManager;
  const states = adapter.stateManager;
  if (!devices || !states) {
    return null;
  }
  return devices
    .getDevices()
    .map(device => {
      const ways = devices.waysOf(device);
      const group = isAppGroup(device);
      return {
        id: states.devicePrefix(device),
        name: device.name,
        sku: device.sku,
        deviceId: device.deviceId,
        // The same icon the device object carries (StateManager.createInfoStates).
        icon: group ? GROUP_ICON : iconForGoveeType(device.type),
        address: ways.lan ? (device.lanIp ?? null) : null,
        entered: adapter.lanClient?.typedAddressOf(device.deviceId) ?? null,
        light: isLight(device),
        ways: DEVICE_WAYS.filter(way => ways[way]),
        group,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/**
 * Whether a device is a light — not an app group, of Govee's light type.
 *
 * @param device The device
 */
function isLight(device: GoveeDevice): boolean {
  return !isAppGroup(device) && device.type === GOVEE_DEVICE_TYPE.LIGHT;
}

/**
 * The card with this id, or undefined.
 *
 * @param adapter Adapter surface
 * @param id The card id (the device's tree)
 */
export function cardById(adapter: DeviceCardsAdapter, id: string): DeviceCard | undefined {
  return deviceCards(adapter)?.find(card => card.id === id);
}

/**
 * The three parts deleting and admitting need — refused while the start has not built them.
 *
 * @param adapter Adapter surface
 */
function partsOf(adapter: DeviceCardsAdapter): {
  devices: DeviceManager;
  states: StateManager;
  excluded: ExcludedDevices;
} {
  const { deviceManager: devices, stateManager: states, excludedDevices: excluded } = adapter;
  if (!devices || !states || !excluded) {
    throw new Error("the adapter is still starting");
  }
  return { devices, states, excluded };
}

/**
 * Delete the device of a card for good — the admin asked before (yamaha's way, krobi 2026-12-15 16:07). The order is
 * what keeps it gone:
 *
 * 1. The exclusion is written first: the account's list, the App API and the LAN search, arriving in between, ask it.
 *    A list that cannot be written deletes nothing (the write throws, the dialog says it) — the next list would bring
 *    the device back.
 * 2. The device leaves the device map, its cache file and its diagnostics buffers.
 * 3. Its tree goes through the fleet's removal (`object-removal.ts`): a datapoint the user records stays, with every
 *    object above it, while the deletion option `deleteRecordedStates` is off — otherwise it goes too, with
 *    `deleteRecordedHistory` its recorded data first. A build running right now finishes first, every later one is
 *    skipped.
 *
 * One info line names the device and the number of datapoints that went. A member of an app group simply drops out of the
 * group: a group resolves its members against the device map.
 *
 * @param adapter Adapter surface
 * @param id The card id (the device's tree)
 * @returns false when no device carries this card (it went in between)
 */
export async function deleteDeviceCard(adapter: DeviceCardsAdapter, id: string): Promise<boolean> {
  const { devices, states, excluded } = partsOf(adapter);
  const device = devices.getDevices().find(candidate => states.devicePrefix(candidate) === id);
  if (!device) {
    return false;
  }
  excluded.add({ sku: device.sku, deviceId: device.deviceId, tree: id, name: device.name });
  devices.forgetDeletedDevice(device.sku, device.deviceId);
  const datapoints = await states.deleteDeviceTree(device);
  adapter.log.info(
    datapoints === null
      ? `Device ${deviceLabel(device)} deleted with its datapoints`
      : `Device ${deviceLabel(device)} deleted — removed ${datapoints} datapoint(s)`,
  );
  return true;
}

/**
 * The devices the user deleted, in the order they were deleted.
 *
 * @param adapter Adapter surface
 */
export function excludedDeviceList(adapter: DeviceCardsAdapter): readonly ExcludedDevice[] {
  return partsOf(adapter).excluded.list();
}

/**
 * Admit deleted devices again: off the list, and the account's device list is read right away (the manual sync) — a
 * LAN light comes back with its next answer to the search, every 30 s. Without an API key there is no list to read.
 *
 * @param adapter Adapter surface
 * @param deviceIds Govee's device ids of the devices to admit
 * @returns the entries taken off the list
 */
export async function admitExcluded(adapter: DeviceCardsHost, deviceIds: readonly string[]): Promise<ExcludedDevice[]> {
  const lifted = partsOf(adapter).excluded.lift(deviceIds);
  if (lifted.length === 0) {
    return lifted;
  }
  adapter.log.info(`Admitted again: ${lifted.map(entry => `${entry.name} (${entry.sku})`).join(", ")}`);
  if (adapter.cloudClient) {
    await cloudRetryHandler.syncDevicesManually(adapter);
  }
  return lifted;
}

/**
 * The addresses the user entered, by Govee's device id — the dialogs refuse one of them for a second light. Also the
 * address of a light that has not answered yet in this run: it has no card until it does, its address is taken all the
 * same.
 *
 * @param adapter Adapter surface
 */
export function enteredAddressList(adapter: DeviceCardsAdapter): Array<{ deviceId: string; ip: string }> {
  return adapter.lanClient?.typedAddressList() ?? [];
}

/** What entering an address came to — the dialog says it in the admin's language. */
export type AddressOutcome =
  /** The light answered and is added (or its address is stored); `admitted` when it was on the excluded list. */
  | { kind: "stored"; device: GoveeDevice; admitted: boolean }
  /** The entered address is removed. */
  | { kind: "removed" }
  /** Nothing to change. */
  | { kind: "unchanged" }
  /** The light did not answer; the edit stored the address all the same. */
  | { kind: "storedSilent" }
  /** Nobody answered — nothing stored. */
  | { kind: "silent" }
  /** Another light answers at the address — nothing changed. */
  | { kind: "otherDevice"; answer: LanDevice }
  /** Not an address of the user's network. */
  | { kind: "invalid" }
  /** The LAN limit of the address refused the question — nothing changed. */
  | { kind: "limit" }
  /** The LAN channel cannot hear an answer — nothing changed. */
  | { kind: "notListening" };

/**
 * The parts entering an address needs — refused while the start has not built them.
 *
 * @param adapter Adapter surface
 */
function addressPartsOf(adapter: DeviceCardsAdapter): ReturnType<typeof partsOf> & { lan: GoveeLanClient } {
  const parts = partsOf(adapter);
  if (!adapter.lanClient) {
    throw new Error("the adapter is still starting");
  }
  return { ...parts, lan: adapter.lanClient };
}

/**
 * Store an entered address: in the device object, so the next start reads it back, then for the search of this run.
 *
 * @param adapter Adapter surface
 * @param device The light
 * @param ip The address, or null to remove it
 */
async function storeEnteredAddress(adapter: DeviceCardsAdapter, device: GoveeDevice, ip: string | null): Promise<void> {
  const { states, lan } = addressPartsOf(adapter);
  await states.writeEnteredAddress(device, ip);
  lan.setTypedAddress(device.deviceId, ip);
}

/**
 * Add a light by its address (yamaha's way adapted to govee, krobi 2026-12-15 16:07). The adapter asks the address
 * once; only the light that answers there tells who it is — its model and Govee's id. No answer stores nothing: an
 * address without a light behind it is no device. A light the user deleted is admitted again (adding the same lamp
 * again is the other way back beside "Excluded devices…"). The light is then bound like every answer to the search, its
 * address is written into its device object, and the search asks it from now on — also in `manual`, where it is the
 * only way the adapter finds a light.
 *
 * @param adapter Adapter surface
 * @param typed The address as typed
 */
export async function addLightByAddress(adapter: DeviceCardsHost, typed: string): Promise<AddressOutcome> {
  const { devices, excluded, lan } = addressPartsOf(adapter);
  const ip = typed.trim();
  if (!isLightAddress(ip)) {
    return { kind: "invalid" };
  }
  const probe = await lan.probe(ip, LAN_PROBE_WAIT_MS);
  if (probe.kind !== "answered") {
    return probe;
  }
  const answer = probe.device;
  const admitted = excluded.has(answer.sku, answer.device);
  if (admitted) {
    await admitExcluded(adapter, [answer.device]);
  }
  // The answer went the usual way already — a deleted light's was ignored there, so it goes again now.
  adapter.lanDiscovered(answer);
  const device = devices.deviceByLanIp(ip);
  if (!device) {
    throw new Error(`the light at ${ip} (${answer.sku}) could not be taken in`);
  }
  await storeEnteredAddress(adapter, device, ip);
  adapter.log.info(`Device ${deviceLabel(device)} added by its address ${ip}`);
  return { kind: "stored", device, admitted };
}

/**
 * Change or remove the address entered for a light. An empty address removes it — the light is then found by the
 * search alone. A new address is asked once: the same light answering stores it, another light answering changes
 * nothing, silence stores it all the same (the light may be off — the search keeps asking it).
 *
 * @param adapter Adapter surface
 * @param id The card id (the device's tree)
 * @param typed The address as typed
 */
export async function editLightAddress(adapter: DeviceCardsHost, id: string, typed: string): Promise<AddressOutcome> {
  const { devices, states, lan } = addressPartsOf(adapter);
  const device = devices.getDevices().find(candidate => states.devicePrefix(candidate) === id);
  if (!device || !isLight(device)) {
    throw new Error(`${id} is no light the adapter runs`);
  }
  const ip = typed.trim();
  const current = lan.typedAddressOf(device.deviceId);
  if (ip === "") {
    if (current === undefined) {
      return { kind: "unchanged" };
    }
    await storeEnteredAddress(adapter, device, null);
    adapter.log.info(`Device ${deviceLabel(device)}: entered address ${current} removed`);
    return { kind: "removed" };
  }
  if (!isLightAddress(ip)) {
    return { kind: "invalid" };
  }
  if (ip === current) {
    return { kind: "unchanged" };
  }
  const probe = await lan.probe(ip, LAN_PROBE_WAIT_MS);
  if (probe.kind === "limit" || probe.kind === "notListening") {
    return probe;
  }
  if (probe.kind === "answered" && normalizeDeviceId(probe.device.device) !== normalizeDeviceId(device.deviceId)) {
    return { kind: "otherDevice", answer: probe.device };
  }
  await storeEnteredAddress(adapter, device, ip);
  adapter.log.info(`Device ${deviceLabel(device)}: entered address ${ip}`);
  return probe.kind === "answered" ? { kind: "stored", device, admitted: false } : { kind: "storedSilent" };
}

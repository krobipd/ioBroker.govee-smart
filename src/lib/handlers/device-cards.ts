// The device manager's cards (dm-utils; yamaha's way adapted to govee, krobi 2026-12-15 16:07): every device and app
// group the adapter runs, with the ways it reaches it right now, and deleting one for good. The card list is the device
// map itself — what the adapter runs is what the list shows.
import { GROUP_ICON, iconForGoveeType } from "../device-icons";
import type { DeviceManager, DeviceWays } from "../device-manager";
import type { ExcludedDevice, ExcludedDevices } from "../excluded-devices";
import { isAppGroup } from "../govee-constants";
import type { StateManager } from "../state-manager";
import { deviceLabel } from "../types";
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
}

/** What admitting a deleted device again needs beside the cards: the manual sync brings it back right away. */
export type DeviceCardsHost = DeviceCardsAdapter & cloudRetryHandler.CloudRetryHandlerAdapter & ConnectionStateAdapter;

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
        ways: DEVICE_WAYS.filter(way => ways[way]),
        group,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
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
 * 3. Its tree goes, with every value, recording and room membership in it; a build running right now first, every
 *    later one is skipped.
 *
 * One info line names the device and the number of datapoints. A member of an app group simply drops out of the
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

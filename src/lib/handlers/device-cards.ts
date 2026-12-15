// The device manager's cards (dm-utils; yamaha's way adapted to govee, krobi 2026-12-15 16:07): every device and app
// group the adapter runs, with the ways it reaches it right now. The card list is the device map itself — what the
// adapter runs is what the list shows.
import { GROUP_ICON, iconForGoveeType } from "../device-icons";
import type { DeviceManager, DeviceWays } from "../device-manager";
import { isAppGroup } from "../govee-constants";
import type { StateManager } from "../state-manager";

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
  /** The device manager — null until the start built it. */
  readonly deviceManager: DeviceManager | null;
  /** The state manager — null until the start built it. */
  readonly stateManager: StateManager | null;
}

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

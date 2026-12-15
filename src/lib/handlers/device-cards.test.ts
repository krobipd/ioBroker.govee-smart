import { cardById, deviceCards, type DeviceCardsAdapter } from "./device-cards";
import type { DeviceWays } from "../device-manager";
import { GROUP_ICON, iconForGoveeType } from "../device-icons";
import type { GoveeDevice } from "../types";
import { createTestDevice } from "../../../test/test-helpers";

/**
 * A rig over the two managers the cards read: the device list, the ways per device and the tree per device.
 *
 * @param devices The devices the device manager holds
 * @param ways The ways per device id; a device missing here is reached on no way
 */
function rig(devices: GoveeDevice[], ways: Record<string, Partial<DeviceWays>> = {}): DeviceCardsAdapter {
  return {
    deviceManager: {
      getDevices: () => devices,
      waysOf: (device: GoveeDevice): DeviceWays => ({
        lan: false,
        account: false,
        api: false,
        ...ways[device.deviceId],
      }),
    } as never,
    stateManager: {
      devicePrefix: (device: GoveeDevice) =>
        `${device.sku === "BaseGroup" ? "groups" : "devices"}.${device.sku.toLowerCase()}-${device.deviceId.slice(-4)}`,
    } as never,
  };
}

describe("deviceCards", () => {
  it("is null while the start has not built the managers — the card list then stays empty", () => {
    expect(deviceCards({ deviceManager: null, stateManager: null })).toBeNull();
    expect(deviceCards({ ...rig([]), stateManager: null })).toBeNull();
    expect(deviceCards({ ...rig([]), deviceManager: null })).toBeNull();
  });

  it("a LAN light carries its address and the LAN badge, and the card id is its tree", () => {
    const light = createTestDevice({ sku: "H6160", deviceId: "AA:BB:CC:DD:EE:FF:00:11", lanIp: "192.168.1.100" });
    const [card] = deviceCards(rig([light], { [light.deviceId]: { lan: true } }))!;
    expect(card).toEqual({
      id: "devices.h6160-0:11",
      name: "Test Device",
      sku: "H6160",
      deviceId: "AA:BB:CC:DD:EE:FF:00:11",
      icon: iconForGoveeType("devices.types.light"),
      address: "192.168.1.100",
      ways: ["lan"],
      group: false,
    });
  });

  it("shows no address without the LAN way — a remembered address is no way the adapter has now", () => {
    const light = createTestDevice({ lanIp: "192.168.1.100" });
    const [card] = deviceCards(rig([light], { [light.deviceId]: { api: true } }))!;
    expect(card.address).toBeNull();
    expect(card.ways).toEqual(["api"]);
  });

  it("lists the badges local first, then the account, then the API (GV-00)", () => {
    const light = createTestDevice();
    const [card] = deviceCards(rig([light], { [light.deviceId]: { api: true, account: true, lan: true } }))!;
    expect(card.ways).toEqual(["lan", "account", "api"]);
  });

  it("an app group gets the group icon and says it is a group", () => {
    const group = createTestDevice({
      sku: "BaseGroup",
      deviceId: "12345678",
      name: "Living room",
      type: "group",
      lanIp: undefined,
    });
    const [card] = deviceCards(rig([group], { [group.deviceId]: { account: true } }))!;
    expect(card.icon).toBe(GROUP_ICON);
    expect(card.group).toBe(true);
    expect(card.id).toBe("groups.basegroup-5678");
  });

  it("a sensor gets the icon of its Govee type", () => {
    const sensor = createTestDevice({
      sku: "H5179",
      deviceId: "11:22",
      type: "devices.types.thermometer",
      lanIp: undefined,
    });
    const [card] = deviceCards(rig([sensor], { [sensor.deviceId]: { account: true } }))!;
    expect(card.icon).toBe(iconForGoveeType("devices.types.thermometer"));
    expect(card.group).toBe(false);
  });

  it("sorts by name, and two devices of the same name by their tree", () => {
    const b = createTestDevice({ sku: "H6160", deviceId: "00:02", name: "Strip" });
    const a = createTestDevice({ sku: "H6160", deviceId: "00:01", name: "Strip" });
    const first = createTestDevice({ sku: "H6199", deviceId: "00:03", name: "Desk" });
    const cards = deviceCards(rig([b, a, first]))!;
    expect(cards.map(card => card.id)).toEqual(["devices.h6199-0:03", "devices.h6160-0:01", "devices.h6160-0:02"]);
  });

  it("finds one card by its tree, and nothing for an unknown one", () => {
    const light = createTestDevice();
    const adapter = rig([light]);
    expect(cardById(adapter, "devices.h6160-0:11")?.deviceId).toBe(light.deviceId);
    expect(cardById(adapter, "devices.gone-1234")).toBeUndefined();
    expect(cardById({ deviceManager: null, stateManager: null }, "devices.h6160-0:11")).toBeUndefined();
  });
});

import { vi } from "vitest";

const sync = vi.hoisted(() => ({ calls: 0 }));
vi.mock("./cloud-retry-handler", () => ({
  syncDevicesManually: vi.fn(() => {
    sync.calls++;
    return Promise.resolve(true);
  }),
}));

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  admitExcluded,
  cardById,
  deleteDeviceCard,
  deviceCards,
  excludedDeviceList,
  type DeviceCardsAdapter,
  type DeviceCardsHost,
} from "./device-cards";
import type { DeviceWays } from "../device-manager";
import { GROUP_ICON, iconForGoveeType } from "../device-icons";
import { ExcludedDevices, EXCLUDED_FILE } from "../excluded-devices";
import type { GoveeDevice } from "../types";
import { createTestDevice, mockLog } from "../../../test/test-helpers";

/** No manager built yet — the start has not run. */
const UNSTARTED: DeviceCardsAdapter = { log: mockLog, deviceManager: null, stateManager: null, excludedDevices: null };

/**
 * The tree the rig's state manager names for a device.
 *
 * @param device the device
 */
const treeOf = (device: GoveeDevice): string =>
  `${device.sku === "BaseGroup" ? "groups" : "devices"}.${device.sku.toLowerCase()}-${device.deviceId.replace(/:/g, "").slice(-4).toLowerCase()}`;

/**
 * A rig over the managers the cards read and delete through: the device list, the ways per device, the tree per
 * device, the exclusion list. Every step of a delete is written into `steps`, in the order it ran.
 *
 * @param devices The devices the device manager holds
 * @param ways The ways per device id; a device missing here is reached on no way
 * @param excluded The exclusion list, or null before the start built it
 */
function rig(
  devices: GoveeDevice[],
  ways: Record<string, Partial<DeviceWays>> = {},
  excluded: ExcludedDevices | null = null,
): DeviceCardsAdapter & { steps: string[]; info: ReturnType<typeof vi.fn> } {
  const steps: string[] = [];
  const info = vi.fn();
  return {
    steps,
    info,
    log: { ...mockLog, info },
    deviceManager: {
      getDevices: () => devices,
      waysOf: (device: GoveeDevice): DeviceWays => ({
        lan: false,
        account: false,
        api: false,
        ...ways[device.deviceId],
      }),
      forgetDeletedDevice: (sku: string, deviceId: string) => {
        steps.push(`forget ${sku} ${deviceId} (excluded: ${String(excluded?.has(sku, deviceId))})`);
        const index = devices.findIndex(device => device.deviceId === deviceId);
        return index >= 0 ? devices.splice(index, 1)[0] : null;
      },
    } as never,
    stateManager: {
      devicePrefix: treeOf,
      deleteDeviceTree: (device: GoveeDevice) => {
        steps.push(`delete tree ${treeOf(device)}`);
        return Promise.resolve(device.name === "Uncounted" ? null : 12);
      },
    } as never,
    excludedDevices: excluded,
  };
}

describe("deviceCards", () => {
  it("is null while the start has not built the managers — the card list then stays empty", () => {
    expect(deviceCards(UNSTARTED)).toBeNull();
    expect(deviceCards({ ...rig([]), stateManager: null })).toBeNull();
    expect(deviceCards({ ...rig([]), deviceManager: null })).toBeNull();
  });

  it("a LAN light carries its address and the LAN badge, and the card id is its tree", () => {
    const light = createTestDevice({ sku: "H6160", deviceId: "AA:BB:CC:DD:EE:FF:00:11", lanIp: "192.168.1.100" });
    const [card] = deviceCards(rig([light], { [light.deviceId]: { lan: true } }))!;
    expect(card).toEqual({
      id: "devices.h6160-0011",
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
    expect(cards.map(card => card.id)).toEqual(["devices.h6199-0003", "devices.h6160-0001", "devices.h6160-0002"]);
  });

  it("finds one card by its tree, and nothing for an unknown one", () => {
    const light = createTestDevice();
    const adapter = rig([light]);
    expect(cardById(adapter, "devices.h6160-0011")?.deviceId).toBe(light.deviceId);
    expect(cardById(adapter, "devices.gone-1234")).toBeUndefined();
    expect(cardById(UNSTARTED, "devices.h6160-0011")).toBeUndefined();
  });
});

describe("deleting a device on its card (yamaha's way, 2026-12-15)", () => {
  let dir: string;
  let excluded: ExcludedDevices;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "govee-cards-"));
    excluded = new ExcludedDevices(dir, mockLog);
    excluded.load();
    sync.calls = 0;
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("writes the exclusion first, then the device leaves the map, then its tree goes — and one info line counts it", async () => {
    const desk = createTestDevice({ sku: "H6008", deviceId: "AA:BB:CC:DD:EE:FF:12:34", name: "Desk" });
    const hall = createTestDevice({ sku: "H6008", deviceId: "AA:BB:CC:DD:EE:FF:99:99", name: "Hall" });
    const adapter = rig([desk, hall], {}, excluded);
    expect(await deleteDeviceCard(adapter, "devices.h6008-1234")).toBe(true);
    expect(adapter.steps).toEqual([
      "forget H6008 AA:BB:CC:DD:EE:FF:12:34 (excluded: true)",
      "delete tree devices.h6008-1234",
    ]);
    expect(excludedDeviceList(adapter)).toEqual([
      { sku: "H6008", deviceId: "AA:BB:CC:DD:EE:FF:12:34", tree: "devices.h6008-1234", name: "Desk" },
    ]);
    // written to the file, so a restart keeps it gone
    expect(JSON.parse(fs.readFileSync(path.join(dir, EXCLUDED_FILE), "utf8"))).toHaveLength(1);
    expect(adapter.info.mock.calls).toEqual([["Device Desk (H6008) deleted — removed 12 datapoint(s)"]]);
    expect(deviceCards(adapter)!.map(card => card.name)).toEqual(["Hall"]);
  });

  it("names no number it could not count — the tree went anyway", async () => {
    const device = createTestDevice({ sku: "H6008", deviceId: "AA:BB:CC:DD:EE:FF:12:34", name: "Uncounted" });
    const adapter = rig([device], {}, excluded);
    await deleteDeviceCard(adapter, "devices.h6008-1234");
    expect(adapter.info.mock.calls).toEqual([["Device Uncounted (H6008) deleted with its datapoints"]]);
  });

  it("deletes nothing when the exclusion cannot be written — the next list would bring the device back", async () => {
    const device = createTestDevice({ sku: "H6008", deviceId: "AA:BB:CC:DD:EE:FF:12:34", name: "Desk" });
    // a folder where the file goes: the write fails
    fs.mkdirSync(path.join(dir, EXCLUDED_FILE));
    const adapter = rig([device], {}, excluded);
    await expect(deleteDeviceCard(adapter, "devices.h6008-1234")).rejects.toThrow();
    expect(adapter.steps).toEqual([]);
    expect(excluded.has("H6008", "AA:BB:CC:DD:EE:FF:12:34")).toBe(false);
    expect(adapter.info).not.toHaveBeenCalled();
  });

  it("a card whose device went in between deletes nothing and excludes nothing", async () => {
    const adapter = rig([], {}, excluded);
    expect(await deleteDeviceCard(adapter, "devices.h6008-1234")).toBe(false);
    expect(adapter.steps).toEqual([]);
    expect(excludedDeviceList(adapter)).toEqual([]);
  });

  it("refuses while the start has not built the parts", async () => {
    await expect(deleteDeviceCard(UNSTARTED, "devices.h6008-1234")).rejects.toThrow("the adapter is still starting");
    expect(() => excludedDeviceList(UNSTARTED)).toThrow("the adapter is still starting");
    await expect(admitExcluded(UNSTARTED as DeviceCardsHost, ["AA:BB"])).rejects.toThrow(
      "the adapter is still starting",
    );
  });

  it("admitting takes the device off the list and reads the account's device list right away", async () => {
    excluded.add({ sku: "H6008", deviceId: "AA:BB:CC:DD:EE:FF:12:34", tree: "devices.h6008-1234", name: "Desk" });
    excluded.add({ sku: "H6199", deviceId: "11:22:33:44:55:66:77:88", tree: "devices.h6199-7788", name: "TV" });
    const adapter = { ...rig([], {}, excluded), cloudClient: {} } as unknown as DeviceCardsHost & {
      info: ReturnType<typeof vi.fn>;
    };
    // any spelling of Govee's id
    const lifted = await admitExcluded(adapter, ["aabbccddeeff1234"]);
    expect(lifted.map(entry => entry.name)).toEqual(["Desk"]);
    expect(excludedDeviceList(adapter).map(entry => entry.name)).toEqual(["TV"]);
    expect(adapter.info.mock.calls).toEqual([["Admitted again: Desk (H6008)"]]);
    expect(sync.calls).toBe(1);
  });

  it("without an API key there is no list to read — a LAN light comes back with its next search answer", async () => {
    excluded.add({ sku: "H6008", deviceId: "AA:BB:CC:DD:EE:FF:12:34", tree: "devices.h6008-1234", name: "Desk" });
    const adapter = { ...rig([], {}, excluded), cloudClient: null } as unknown as DeviceCardsHost;
    await admitExcluded(adapter, ["AA:BB:CC:DD:EE:FF:12:34"]);
    expect(excludedDeviceList(adapter)).toEqual([]);
    expect(sync.calls).toBe(0);
  });

  it("admitting nobody writes nothing and reads no list", async () => {
    const adapter = { ...rig([], {}, excluded), cloudClient: {} } as unknown as DeviceCardsHost & {
      info: ReturnType<typeof vi.fn>;
    };
    expect(await admitExcluded(adapter, ["AA:BB"])).toEqual([]);
    expect(adapter.info).not.toHaveBeenCalled();
    expect(sync.calls).toBe(0);
  });
});

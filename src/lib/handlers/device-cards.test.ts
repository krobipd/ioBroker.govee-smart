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
  addLightByAddress,
  admitExcluded,
  cardById,
  deleteDeviceCard,
  deviceCards,
  editLightAddress,
  enteredAddressList,
  excludedDeviceList,
  type DeviceCardsAdapter,
  type DeviceCardsHost,
} from "./device-cards";
import type { LanProbe } from "../govee-lan-client";
import type { DeviceWays } from "../device-manager";
import { GROUP_ICON, iconForGoveeType } from "../device-icons";
import { ExcludedDevices, EXCLUDED_FILE } from "../excluded-devices";
import type { GoveeDevice, LanDevice } from "../types";
import { createTestDevice, mockLog } from "../../../test/test-helpers";

/** No manager built yet — the start has not run. */
const UNSTARTED: DeviceCardsAdapter = {
  log: mockLog,
  deviceManager: null,
  stateManager: null,
  excludedDevices: null,
  lanClient: null,
};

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
    lanClient: null,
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
      entered: null,
      light: true,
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

describe("entering a light's address on the cards (yamaha's way, 2026-12-15)", () => {
  let dir: string;
  let excluded: ExcludedDevices;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "govee-address-"));
    excluded = new ExcludedDevices(dir, mockLog);
    excluded.load();
    sync.calls = 0;
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /**
   * A rig whose LAN client answers every question with `answer`, and whose LAN discovery takes a light in the way the
   * device manager does: an unknown one is created, a known one gets the address. Every step is written into `steps`.
   *
   * @param devices The devices the adapter runs
   * @param answer What the asked address says
   * @param typed The addresses entered already, by device id
   */
  function addressRig(
    devices: GoveeDevice[],
    answer: LanProbe,
    typed: Record<string, string> = {},
  ): DeviceCardsHost & { steps: string[]; info: ReturnType<typeof vi.fn>; typed: Map<string, string> } {
    const steps: string[] = [];
    const entered = new Map(Object.entries(typed));
    const info = vi.fn();
    return {
      steps,
      info,
      typed: entered,
      log: { ...mockLog, info },
      cloudClient: null,
      excludedDevices: excluded,
      deviceManager: {
        getDevices: () => devices,
        waysOf: (): DeviceWays => ({ lan: false, account: false, api: false }),
        deviceByLanIp: (ip: string) => devices.find(device => device.lanIp === ip),
      } as never,
      stateManager: {
        devicePrefix: treeOf,
        writeEnteredAddress: (device: GoveeDevice, ip: string | null) => {
          steps.push(`write ${treeOf(device)} ${String(ip)}`);
          return Promise.resolve();
        },
      } as never,
      lanClient: {
        probe: (ip: string) => {
          steps.push(`probe ${ip}`);
          return Promise.resolve(answer);
        },
        typedAddressOf: (deviceId: string) => entered.get(deviceId),
        typedAddressList: () => [...entered].map(([deviceId, ip]) => ({ deviceId, ip })),
        setTypedAddress: (deviceId: string, ip: string | null) => {
          steps.push(`typed ${deviceId} ${String(ip)}`);
          if (ip === null) {
            entered.delete(deviceId);
          } else {
            entered.set(deviceId, ip);
          }
        },
      } as never,
      lanDiscovered: (lanDevice: LanDevice) => {
        steps.push(
          `discovered ${lanDevice.device} (excluded: ${String(excluded.has(lanDevice.sku, lanDevice.device))})`,
        );
        const known = devices.find(device => device.deviceId === lanDevice.device);
        if (known) {
          known.lanIp = lanDevice.ip;
        } else {
          devices.push(
            createTestDevice({ sku: lanDevice.sku, deviceId: lanDevice.device, name: "New", lanIp: lanDevice.ip }),
          );
        }
      },
    } as unknown as DeviceCardsHost & { steps: string[]; info: ReturnType<typeof vi.fn>; typed: Map<string, string> };
  }

  const ANSWER: LanProbe = {
    kind: "answered",
    device: { ip: "192.168.1.60", device: "AA:BB:CC:DD:EE:FF:00:60", sku: "H6076" },
  };

  it("adds the light that answers: bound like a search answer, its address in its device object, then in the search", async () => {
    const devices: GoveeDevice[] = [];
    const adapter = addressRig(devices, ANSWER);
    const outcome = await addLightByAddress(adapter, " 192.168.1.60 ");
    expect(outcome).toMatchObject({ kind: "stored", admitted: false });
    expect(adapter.steps).toEqual([
      "probe 192.168.1.60",
      "discovered AA:BB:CC:DD:EE:FF:00:60 (excluded: false)",
      "write devices.h6076-0060 192.168.1.60",
      "typed AA:BB:CC:DD:EE:FF:00:60 192.168.1.60",
    ]);
    expect(adapter.info.mock.calls).toEqual([["Device New (H6076) added by its address 192.168.1.60"]]);
    expect(enteredAddressList(adapter)).toEqual([{ deviceId: "AA:BB:CC:DD:EE:FF:00:60", ip: "192.168.1.60" }]);
    expect(deviceCards(adapter)![0]).toMatchObject({ entered: "192.168.1.60", light: true });
  });

  it("adding a light the user deleted admits it again first — adding the same lamp is the other way back", async () => {
    excluded.add({ sku: "H6076", deviceId: "AA:BB:CC:DD:EE:FF:00:60", tree: "devices.h6076-0060", name: "Desk" });
    const adapter = addressRig([], ANSWER);
    const outcome = await addLightByAddress(adapter, "192.168.1.60");
    expect(outcome).toMatchObject({ kind: "stored", admitted: true });
    expect(excludedDeviceList(adapter)).toEqual([]);
    // off the list before the answer goes the usual way — the discovery ignores an excluded light
    expect(adapter.steps[1]).toBe("discovered AA:BB:CC:DD:EE:FF:00:60 (excluded: false)");
    expect(adapter.info.mock.calls[0]).toEqual(["Admitted again: Desk (H6076)"]);
  });

  it("an address nobody answers at stores nothing — no device without the light that tells who it is", async () => {
    for (const answer of [{ kind: "silent" }, { kind: "limit" }, { kind: "notListening" }] as LanProbe[]) {
      const adapter = addressRig([], answer);
      expect(await addLightByAddress(adapter, "192.168.1.60")).toEqual(answer);
      expect(adapter.steps).toEqual(["probe 192.168.1.60"]);
      expect(adapter.info).not.toHaveBeenCalled();
    }
  });

  it("an address outside the user's own network is refused before anything is sent", async () => {
    for (const typed of ["8.8.8.8", "127.0.0.1", "239.255.255.250", "255.255.255.255", "192.168.1.300", "lamp", ""]) {
      const adapter = addressRig([], ANSWER);
      expect(await addLightByAddress(adapter, typed)).toEqual({ kind: "invalid" });
      expect(adapter.steps).toEqual([]);
    }
  });

  it("refuses while the start has not built the LAN client", async () => {
    const adapter = { ...addressRig([], ANSWER), lanClient: null } as unknown as DeviceCardsHost;
    await expect(addLightByAddress(adapter, "192.168.1.60")).rejects.toThrow("the adapter is still starting");
    await expect(editLightAddress(adapter, "devices.h6076-0060", "")).rejects.toThrow("the adapter is still starting");
  });

  it("an answer that binds no light is said, not swallowed", async () => {
    const adapter = { ...addressRig([], ANSWER), lanDiscovered: () => {} } as unknown as DeviceCardsHost;
    await expect(addLightByAddress(adapter, "192.168.1.60")).rejects.toThrow("could not be taken in");
  });

  describe("editing the address of a light", () => {
    const light = (): GoveeDevice =>
      createTestDevice({ sku: "H6076", deviceId: "AA:BB:CC:DD:EE:FF:00:60", name: "Desk", lanIp: "192.168.1.50" });

    it("the same light answering at the new address stores it and binds it there", async () => {
      const device = light();
      const adapter = addressRig([device], ANSWER, { [device.deviceId]: "192.168.1.50" });
      expect(await editLightAddress(adapter, "devices.h6076-0060", "192.168.1.60")).toMatchObject({ kind: "stored" });
      expect(adapter.steps).toEqual([
        "probe 192.168.1.60",
        "write devices.h6076-0060 192.168.1.60",
        "typed AA:BB:CC:DD:EE:FF:00:60 192.168.1.60",
      ]);
      expect(adapter.info.mock.calls).toEqual([["Device Desk (H6076): entered address 192.168.1.60"]]);
    });

    it("another light answering changes nothing", async () => {
      const adapter = addressRig([light()], {
        kind: "answered",
        device: { ip: "192.168.1.60", device: "11:22:33:44:55:66:77:88", sku: "H6199" },
      });
      expect(await editLightAddress(adapter, "devices.h6076-0060", "192.168.1.60")).toMatchObject({
        kind: "otherDevice",
        answer: { sku: "H6199" },
      });
      expect(adapter.steps).toEqual(["probe 192.168.1.60"]);
    });

    it("silence stores the address all the same — the light may be off, the search keeps asking it", async () => {
      const adapter = addressRig([light()], { kind: "silent" });
      expect(await editLightAddress(adapter, "devices.h6076-0060", "192.168.1.60")).toEqual({ kind: "storedSilent" });
      expect(adapter.steps.slice(1)).toEqual([
        "write devices.h6076-0060 192.168.1.60",
        "typed AA:BB:CC:DD:EE:FF:00:60 192.168.1.60",
      ]);
    });

    it("a refused or unheard question stores nothing", async () => {
      for (const answer of [{ kind: "limit" }, { kind: "notListening" }] as LanProbe[]) {
        const adapter = addressRig([light()], answer);
        expect(await editLightAddress(adapter, "devices.h6076-0060", "192.168.1.60")).toEqual(answer);
        expect(adapter.steps).toEqual(["probe 192.168.1.60"]);
      }
    });

    it("an empty field removes the entered address; with none entered, and with the same address, nothing happens", async () => {
      const device = light();
      const adapter = addressRig([device], ANSWER, { [device.deviceId]: "192.168.1.50" });
      expect(await editLightAddress(adapter, "devices.h6076-0060", "192.168.1.50")).toEqual({ kind: "unchanged" });
      expect(await editLightAddress(adapter, "devices.h6076-0060", "  ")).toEqual({ kind: "removed" });
      expect(adapter.steps).toEqual(["write devices.h6076-0060 null", "typed AA:BB:CC:DD:EE:FF:00:60 null"]);
      expect(adapter.info.mock.calls).toEqual([["Device Desk (H6076): entered address 192.168.1.50 removed"]]);
      expect(await editLightAddress(adapter, "devices.h6076-0060", "")).toEqual({ kind: "unchanged" });
      expect(await editLightAddress(adapter, "devices.h6076-0060", "8.8.8.8")).toEqual({ kind: "invalid" });
      expect(adapter.steps).toHaveLength(2);
    });

    it("only a light the adapter runs has an address to edit — no app group, no sensor, no card that went", async () => {
      // Govee lists an app group with the light type (test/fixtures/inventory/govee-cloud.json) — the group decides
      const group = createTestDevice({
        sku: "BaseGroup",
        deviceId: "12345678",
        type: "devices.types.light",
        lanIp: undefined,
      });
      const sensor = createTestDevice({ sku: "H5179", deviceId: "11:22", type: "devices.types.thermometer" });
      const adapter = addressRig([group, sensor], ANSWER);
      expect(deviceCards(adapter)!.map(card => card.light)).toEqual([false, false]);
      for (const id of ["groups.basegroup-5678", "devices.h5179-1122", "devices.gone-0000"]) {
        await expect(editLightAddress(adapter, id, "192.168.1.60")).rejects.toThrow("is no light the adapter runs");
      }
      expect(adapter.steps).toEqual([]);
    });
  });
});

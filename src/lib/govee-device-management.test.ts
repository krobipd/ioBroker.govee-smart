import { vi } from "vitest";

vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: vi.fn((key: string, arg?: string) => ({ en: arg === undefined ? key : `${key} ${arg}` })),
    translate: vi.fn((key: string) => key),
  },
}));

import type { AdapterInstance } from "@iobroker/adapter-core";
import { GoveeDeviceManagement } from "./govee-device-management";
import type { DeviceCardsAdapter } from "./handlers/device-cards";
import type { DeviceWays } from "./device-manager";
import type { GoveeDevice } from "./types";
import { createTestDevice, mockLog } from "../../test/test-helpers";

/** What dm-utils needs of the adapter: it listens for messages and answers through `sendTo`. */
interface FakeAdapter {
  namespace: string;
  log: typeof mockLog;
  on: ReturnType<typeof vi.fn>;
  sendTo: ReturnType<typeof vi.fn>;
}

/**
 * The device manager over a fake adapter and a host holding the given devices.
 *
 * @param devices The devices the adapter runs
 * @param ways The ways per device id
 */
function rig(
  devices: GoveeDevice[] | null,
  ways: Record<string, Partial<DeviceWays>> = {},
): { adapter: FakeAdapter; send: (command: string, message?: unknown) => Promise<unknown> } {
  const adapter: FakeAdapter = { namespace: "govee-smart.0", log: mockLog, on: vi.fn(), sendTo: vi.fn() };
  const host: DeviceCardsAdapter =
    devices === null
      ? { deviceManager: null, stateManager: null }
      : {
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
            devicePrefix: (device: GoveeDevice) => `devices.${device.sku.toLowerCase()}-${device.deviceId.slice(-2)}`,
          } as never,
        };
  new GoveeDeviceManagement(adapter as unknown as AdapterInstance, host);
  const listener = adapter.on.mock.calls.find(([event]) => event === "message")?.[1] as (obj: unknown) => void;
  let id = 0;
  return {
    adapter,
    send: async (command, message) => {
      adapter.sendTo.mockClear();
      listener({ command, message, from: "system.adapter.admin.0", callback: { id: ++id }, _id: id });
      for (let i = 0; i < 3; i++) {
        await new Promise(r => setImmediate(r));
      }
      expect(adapter.sendTo).toHaveBeenCalledTimes(1);
      const [to, answered, reply] = adapter.sendTo.mock.calls[0];
      expect([to, answered]).toEqual(["system.adapter.admin.0", command]);
      return reply;
    },
  };
}

describe("GoveeDeviceManagement — the device cards in the admin", () => {
  it("listens for the admin's messages from its constructor and creates no datapoint of its own", () => {
    const { adapter } = rig([]);
    expect(adapter.on).toHaveBeenCalledWith("message", expect.any(Function));
    // No communication state: the cards read the device's own `info.online`, the object tree stays as it is.
    expect(Object.keys(adapter).sort()).toEqual(["log", "namespace", "on", "sendTo"]);
  });

  it("names the identifier line as the IP address and speaks the current device-manager version", async () => {
    const { send } = rig([]);
    expect(await send("dm:instanceInfo")).toEqual({ apiVersion: "v3", identifierLabel: { en: "dmIpLabel" } });
  });

  it("one card per device: icon, name, model, address, the live reachability and one badge per way", async () => {
    const light = createTestDevice({ sku: "H6160", deviceId: "AA:11", name: "Desk", lanIp: "192.168.1.100" });
    const { send } = rig([light], { [light.deviceId]: { lan: true, api: true } });
    const reply = (await send("dm:loadDevices")) as { add: Array<Record<string, unknown>>; total: number };
    expect(reply.total).toBe(1);
    expect(reply.add).toHaveLength(1);
    expect(reply.add[0]).toMatchObject({
      id: "devices.h6160-11",
      name: "Desk",
      model: "H6160",
      identifier: "192.168.1.100",
      icon: expect.stringMatching(/^data:image\/svg\+xml/),
      status: {
        connection: {
          stateId: "govee-smart.0.devices.h6160-11.info.online",
          mapping: { true: "connected", false: "disconnected" },
        },
      },
      hasDetails: true,
    });
    expect(reply.add[0].indicators).toEqual([
      {
        id: "way-lan",
        value: true,
        text: { en: "dmWayLan" },
        tooltip: { en: "dmWayLanTooltip" },
        colorOn: "ok",
        order: 1,
      },
      {
        id: "way-api",
        value: true,
        text: { en: "dmWayApi" },
        tooltip: { en: "dmWayApiTooltip" },
        colorOn: "ok",
        order: 2,
      },
    ]);
  });

  it("a device reached on no way shows no badge and an empty address line", async () => {
    const sensor = createTestDevice({ sku: "H5179", deviceId: "BB:22", lanIp: undefined });
    const { send } = rig([sensor]);
    const reply = (await send("dm:loadDevices")) as { add: Array<Record<string, unknown>> };
    expect(reply.add[0].identifier).toBe("");
    expect(reply.add[0].indicators).toEqual([]);
  });

  it("an empty list while the start has not built the managers — never a hanging card list", async () => {
    const { send } = rig(null);
    expect(await send("dm:loadDevices")).toEqual({ add: [], total: 0, next: undefined });
  });

  it("the details panel names model, Govee's device id, the object id and the address", async () => {
    const light = createTestDevice({ sku: "H6160", deviceId: "AA:11", lanIp: "192.168.1.100" });
    const { send } = rig([light], { [light.deviceId]: { lan: true } });
    const reply = (await send("dm:deviceDetails", "devices.h6160-11")) as {
      id: string;
      schema: { items: Record<string, { text: unknown }> };
    };
    expect(reply.id).toBe("devices.h6160-11");
    expect(Object.fromEntries(Object.entries(reply.schema.items).map(([key, item]) => [key, item.text]))).toEqual({
      model: { en: "dmDetailsModel H6160" },
      deviceId: { en: "dmDetailsDeviceId AA:11" },
      tree: { en: "dmDetailsTree devices.h6160-11" },
      address: { en: "dmDetailsAddress 192.168.1.100" },
    });
  });

  it("the details of a card that is gone name only the object id — every other line a dash", async () => {
    const { send } = rig([]);
    const reply = (await send("dm:deviceDetails", "devices.gone-99")) as {
      schema: { items: Record<string, { text: unknown }> };
    };
    expect(reply.schema.items.model.text).toEqual({ en: "dmDetailsModel –" });
    expect(reply.schema.items.tree.text).toEqual({ en: "dmDetailsTree devices.gone-99" });
    expect(reply.schema.items.address.text).toEqual({ en: "dmDetailsAddress –" });
  });

  it("leaves every message that is not the device manager's to the adapter", async () => {
    const { adapter } = rig([]);
    const listener = adapter.on.mock.calls[0][1] as (obj: unknown) => void;
    listener({ command: "diagnostics", from: "system.adapter.admin.0", callback: { id: 1 }, _id: 1 });
    await new Promise(r => setImmediate(r));
    expect(adapter.sendTo).not.toHaveBeenCalled();
  });
});

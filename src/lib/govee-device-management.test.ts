import { vi } from "vitest";

vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: vi.fn((key: string, arg?: string) => ({ en: arg === undefined ? key : `${key} ${arg}` })),
    translate: vi.fn((key: string) => key),
  },
}));

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AdapterInstance } from "@iobroker/adapter-core";
import { buildExcludedForm, GoveeDeviceManagement } from "./govee-device-management";
import type { DeviceCardsHost } from "./handlers/device-cards";
import type { DeviceWays } from "./device-manager";
import { ExcludedDevices, EXCLUDED_FILE } from "./excluded-devices";
import type { GoveeDevice } from "./types";
import { createTestDevice } from "../../test/test-helpers";

/** What dm-utils needs of the adapter: it listens for messages and answers through `sendTo`. */
interface FakeAdapter {
  namespace: string;
  log: Record<"silly" | "debug" | "info" | "warn" | "error", ReturnType<typeof vi.fn>>;
  on: ReturnType<typeof vi.fn>;
  sendTo: ReturnType<typeof vi.fn>;
}

/**
 * The tree the rig's state manager names for a device.
 *
 * @param device the device
 */
const treeOf = (device: GoveeDevice): string => `devices.${device.sku.toLowerCase()}-${device.deviceId.slice(-2)}`;

/**
 * Let dm-utils' message chains settle.
 */
async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise(r => setImmediate(r));
  }
}

/**
 * The device manager over a fake adapter and a host holding the given devices.
 *
 * @param devices The devices the adapter runs; null before the start built the managers
 * @param ways The ways per device id
 * @param excluded The exclusion list
 */
function rig(
  devices: GoveeDevice[] | null,
  ways: Record<string, Partial<DeviceWays>> = {},
  excluded: ExcludedDevices | null = null,
): {
  adapter: FakeAdapter;
  steps: string[];
  post: (command: string, message?: unknown) => Promise<{ id: number; replies: unknown[] }>;
  send: (command: string, message?: unknown) => Promise<unknown>;
} {
  const log = { silly: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const adapter: FakeAdapter = { namespace: "govee-smart.0", log, on: vi.fn(), sendTo: vi.fn() };
  const steps: string[] = [];
  const host = {
    log,
    cloudClient: null,
    excludedDevices: excluded,
    deviceManager:
      devices === null
        ? null
        : {
            getDevices: () => devices,
            waysOf: (device: GoveeDevice): DeviceWays => ({
              lan: false,
              account: false,
              api: false,
              ...ways[device.deviceId],
            }),
            forgetDeletedDevice: (sku: string, deviceId: string) => {
              steps.push(`forget ${sku} ${deviceId}`);
              const index = devices.findIndex(device => device.deviceId === deviceId);
              return index >= 0 ? devices.splice(index, 1)[0] : null;
            },
          },
    stateManager:
      devices === null
        ? null
        : {
            devicePrefix: treeOf,
            deleteDeviceTree: (device: GoveeDevice) => {
              steps.push(`delete tree ${treeOf(device)}`);
              return Promise.resolve(7);
            },
          },
  } as unknown as DeviceCardsHost;
  new GoveeDeviceManagement(adapter as unknown as AdapterInstance, host);
  const listener = adapter.on.mock.calls.find(([event]) => event === "message")?.[1] as (obj: unknown) => void;
  let id = 0;
  const post = async (command: string, message?: unknown): Promise<{ id: number; replies: unknown[] }> => {
    adapter.sendTo.mockClear();
    const own = ++id;
    listener({ command, message, from: "system.adapter.admin.0", callback: { id: own }, _id: own });
    await settle();
    for (const [to, answered] of adapter.sendTo.mock.calls) {
      expect([to, answered]).toEqual(["system.adapter.admin.0", command]);
    }
    return { id: own, replies: adapter.sendTo.mock.calls.map(call => call[2] as unknown) };
  };
  return {
    adapter,
    steps,
    post,
    send: async (command, message) => {
      const { replies } = await post(command, message);
      expect(replies).toHaveLength(1);
      return replies[0];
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

  it("names the identifier line as the IP address and offers the way back for deleted devices", async () => {
    const { send } = rig([]);
    expect(await send("dm:instanceInfo")).toEqual({
      apiVersion: "v3",
      identifierLabel: { en: "dmIpLabel" },
      actions: [{ id: "excluded", icon: "lines", description: { en: "dmExcluded" }, disabled: false }],
    });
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

  it("every card can be deleted, and the admin asks first with a text that names the device (yamaha Y-13)", async () => {
    const light = createTestDevice({ sku: "H6160", deviceId: "AA:11", name: "Desk" });
    const { send } = rig([light]);
    const reply = (await send("dm:loadDevices")) as { add: Array<Record<string, unknown>> };
    expect(reply.add[0].actions).toEqual([
      {
        id: "delete",
        icon: "delete",
        description: { en: "dmDelete" },
        confirmation: { en: "dmDeleteConfirm Desk" },
        disabled: false,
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

describe("GoveeDeviceManagement — delete and the way back (yamaha's way, 2026-12-15)", () => {
  let dir: string;
  let excluded: ExcludedDevices;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "govee-dm-"));
    excluded = new ExcludedDevices(dir, { warn: () => {} });
    excluded.load();
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the card's delete excludes the device, removes it and answers with the card to drop", async () => {
    const light = createTestDevice({ sku: "H6160", deviceId: "AA:11", name: "Desk" });
    const { send, steps } = rig([light], {}, excluded);
    await send("dm:loadDevices");
    expect(await send("dm:deviceAction", { deviceId: "devices.h6160-11", actionId: "delete" })).toEqual({
      type: "result",
      result: { delete: "devices.h6160-11" },
      origin: expect.any(Number),
    });
    expect(steps).toEqual(["forget H6160 AA:11", "delete tree devices.h6160-11"]);
    expect(excluded.has("H6160", "AA:11")).toBe(true);
  });

  it("a delete that fails says why in a dialog and in the log, and reloads the cards — never a hanging admin", async () => {
    const light = createTestDevice({ sku: "H6160", deviceId: "AA:11", name: "Desk" });
    fs.mkdirSync(path.join(dir, EXCLUDED_FILE));
    const { adapter, post, steps } = rig([light], {}, excluded);
    await post("dm:loadDevices");
    const action = await post("dm:deviceAction", { deviceId: "devices.h6160-11", actionId: "delete" });
    expect(action.replies).toEqual([
      { type: "message", message: { en: expect.stringMatching(/^dmActionFailed /) }, origin: action.id },
    ]);
    expect(adapter.log.error).toHaveBeenCalledWith(
      expect.stringMatching(/^device manager: delete of devices.h6160-11 failed/),
    );
    // the user closes the dialog
    const closed = await post("dm:actionProgress", { origin: action.id });
    expect(closed.replies).toEqual([{ type: "result", result: { refresh: "devices" }, origin: action.id }]);
    expect(steps).toEqual([]);
  });

  it("'Excluded devices…' with nothing excluded says so and reloads nothing", async () => {
    const { post } = rig([], {}, excluded);
    await post("dm:instanceInfo");
    const action = await post("dm:instanceAction", { actionId: "excluded" });
    expect(action.replies).toEqual([{ type: "message", message: { en: "dmExcludedNone" }, origin: action.id }]);
    const closed = await post("dm:actionProgress", { origin: action.id });
    expect(closed.replies).toEqual([{ type: "result", result: { refresh: false }, origin: action.id }]);
  });

  it("'Excluded devices…' lists every deleted device with a checkbox and admits the ticked ones again", async () => {
    excluded.add({ sku: "H6008", deviceId: "AA:BB:CC:DD:EE:FF:12:34", tree: "devices.h6008-1234", name: "Desk" });
    excluded.add({ sku: "H6199", deviceId: "11:22:33:44:55:66:77:88", tree: "devices.h6199-7788", name: "TV" });
    const { post } = rig([], {}, excluded);
    await post("dm:instanceInfo");
    const action = await post("dm:instanceAction", { actionId: "excluded" });
    expect(action.replies).toEqual([
      {
        type: "form",
        form: {
          schema: buildExcludedForm(excluded.list()),
          title: { en: "dmExcludedTitle" },
          buttons: ["apply", "cancel"],
        },
        origin: action.id,
      },
    ]);
    const applied = await post("dm:actionProgress", { origin: action.id, data: { excluded0: false, excluded1: true } });
    expect(applied.replies).toEqual([{ type: "result", result: { refresh: true }, origin: action.id }]);
    expect(excluded.list().map(entry => entry.name)).toEqual(["Desk"]);
  });

  it("a cancelled or empty choice admits nobody", async () => {
    excluded.add({ sku: "H6008", deviceId: "AA:BB:CC:DD:EE:FF:12:34", tree: "devices.h6008-1234", name: "Desk" });
    const { post } = rig([], {}, excluded);
    await post("dm:instanceInfo");
    for (const data of [undefined, {}, { excluded0: false }]) {
      const action = await post("dm:instanceAction", { actionId: "excluded" });
      const answered = await post("dm:actionProgress", { origin: action.id, data });
      expect(answered.replies).toEqual([{ type: "result", result: { refresh: false }, origin: action.id }]);
    }
    expect(excluded.list()).toHaveLength(1);
  });

  it("the checkbox list names device, model and object id, and explains itself once", () => {
    const form = buildExcludedForm([
      { sku: "H6008", deviceId: "AA:BB:CC:DD:EE:FF:12:34", tree: "devices.h6008-1234", name: "Desk" },
      { sku: "H6199", deviceId: "11:22:33:44:55:66:77:88", tree: "devices.h6199-7788", name: "TV" },
    ]) as unknown as { items: Record<string, Record<string, unknown>> };
    expect(form.items).toEqual({
      excluded0: {
        type: "checkbox",
        label: "Desk (H6008, devices.h6008-1234)",
        help: { en: "dmExcludedHelp" },
        sm: 12,
      },
      excluded1: { type: "checkbox", label: "TV (H6199, devices.h6199-7788)", sm: 12 },
    });
  });
});

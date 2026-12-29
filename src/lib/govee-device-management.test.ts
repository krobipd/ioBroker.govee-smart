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
import { buildAddressForm, buildExcludedForm, GoveeDeviceManagement } from "./govee-device-management";
import type { LanProbe } from "./govee-lan-client";
import type { DeviceCardsHost } from "./handlers/device-cards";
import type { DeviceWays } from "./device-manager";
import { ExcludedDevices, EXCLUDED_FILE } from "./excluded-devices";
import type { GoveeDevice, LanDevice } from "./types";
import { createTestDevice } from "../../test/test-helpers";

/** What dm-utils needs of the adapter: it listens for messages and answers through `sendTo`. */
interface FakeAdapter {
  namespace: string;
  config: { discovery?: string };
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
 * @param lan The LAN side: the setting's mode, what an asked address says, the addresses entered by device id
 * @param lan.discovery the setting's mode
 * @param lan.answer what an asked address says
 * @param lan.typed the addresses entered by device id
 */
function rig(
  devices: GoveeDevice[] | null,
  ways: Record<string, Partial<DeviceWays>> = {},
  excluded: ExcludedDevices | null = null,
  lan: { discovery?: string; answer?: LanProbe; typed?: Record<string, string> } = {},
): {
  adapter: FakeAdapter;
  typed: Map<string, string>;
  steps: string[];
  post: (command: string, message?: unknown) => Promise<{ id: number; replies: unknown[] }>;
  send: (command: string, message?: unknown) => Promise<unknown>;
} {
  const log = { silly: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const adapter: FakeAdapter = {
    namespace: "govee-smart.0",
    config: { discovery: lan.discovery },
    log,
    on: vi.fn(),
    sendTo: vi.fn(),
  };
  const steps: string[] = [];
  const typed = new Map(Object.entries(lan.typed ?? {}));
  const host = {
    log,
    cloudClient: null,
    excludedDevices: excluded,
    lanClient: {
      probe: (ip: string) => {
        steps.push(`probe ${ip}`);
        return Promise.resolve(lan.answer ?? { kind: "silent" });
      },
      typedAddressOf: (deviceId: string) => typed.get(deviceId),
      typedAddressList: () => [...typed].map(([deviceId, ip]) => ({ deviceId, ip })),
      setTypedAddress: (deviceId: string, ip: string | null) => {
        if (ip === null) {
          typed.delete(deviceId);
        } else {
          typed.set(deviceId, ip);
        }
      },
    },
    lanDiscovered: (answer: LanDevice) => {
      steps.push(`discovered ${answer.device}`);
      if (devices && !devices.some(device => device.deviceId === answer.device)) {
        devices.push(createTestDevice({ sku: answer.sku, deviceId: answer.device, name: "New", lanIp: answer.ip }));
      }
    },
    deviceManager:
      devices === null
        ? null
        : {
            getDevices: () => devices,
            deviceByLanIp: (ip: string) => devices.find(device => device.lanIp === ip),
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
            writeEnteredAddress: (device: GoveeDevice, ip: string | null) => {
              steps.push(`write ${treeOf(device)} ${String(ip)}`);
              return Promise.resolve();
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
    typed,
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
    expect(Object.keys(adapter).sort()).toEqual(["config", "log", "namespace", "on", "sendTo"]);
  });

  it("names the identifier line as the IP address and offers '+ Add' and the way back for deleted devices", async () => {
    for (const discovery of [undefined, "mixed", "manual"]) {
      const { send } = rig([], {}, null, { discovery });
      expect(await send("dm:instanceInfo")).toEqual({
        apiVersion: "v3",
        identifierLabel: { en: "dmIpLabel" },
        actions: [
          { id: "add", icon: "add", description: { en: "dmAdd" }, disabled: false },
          { id: "excluded", icon: "lines", description: { en: "dmExcluded" }, disabled: false },
        ],
      });
    }
  });

  it("with the network search alone there is no address to enter — no '+ Add', no 'Edit IP address'", async () => {
    const light = createTestDevice({ sku: "H6160", deviceId: "AA:11", name: "Desk" });
    const { send } = rig([light], {}, null, { discovery: "search" });
    expect(((await send("dm:instanceInfo")) as { actions: Array<{ id: string }> }).actions.map(a => a.id)).toEqual([
      "excluded",
    ]);
    const reply = (await send("dm:loadDevices")) as { add: Array<{ actions: Array<{ id: string }> }> };
    expect(reply.add[0].actions.map(a => a.id)).toEqual(["delete"]);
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
    const sensor = createTestDevice({
      sku: "H5179",
      deviceId: "AA:11",
      name: "Desk",
      type: "devices.types.thermometer",
    });
    const { send } = rig([sensor]);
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
      entered: { en: "dmDetailsEntered –" },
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

describe("GoveeDeviceManagement — a light by its address (yamaha's way, 2026-12-15)", () => {
  const ANSWER: LanProbe = { kind: "answered", device: { ip: "192.168.1.60", device: "AA:60", sku: "H6076" } };
  let dir: string;
  let excluded: ExcludedDevices;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "govee-dm-address-"));
    excluded = new ExcludedDevices(dir, { warn: () => {} });
    excluded.load();
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a light card can have its address edited, offered before the delete; an app group's cannot", async () => {
    const light = createTestDevice({ sku: "H6160", deviceId: "AA:11", name: "Desk" });
    const group = createTestDevice({ sku: "BaseGroup", deviceId: "12345678", name: "Room", type: "group" });
    const { send } = rig([light, group]);
    const reply = (await send("dm:loadDevices")) as { add: Array<{ name: string; actions: Array<{ id: string }> }> };
    expect(reply.add.map(card => [card.name, card.actions.map(a => a.id)])).toEqual([
      ["Desk", ["edit", "delete"]],
      ["Room", ["delete"]],
    ]);
  });

  it("'+ Add' asks for the address, the light that answers is added and the card list reloads", async () => {
    const devices: GoveeDevice[] = [];
    const { post, steps, typed } = rig(devices, {}, excluded, { answer: ANSWER, typed: { "AA:99": "192.168.1.99" } });
    await post("dm:instanceInfo");
    const action = await post("dm:instanceAction", { actionId: "add" });
    expect(action.replies).toEqual([
      {
        type: "form",
        form: { schema: buildAddressForm(["192.168.1.99"], false), title: { en: "dmAddTitle" } },
        origin: action.id,
      },
    ]);
    const done = await post("dm:actionProgress", { origin: action.id, data: { ip: "192.168.1.60" } });
    expect(done.replies).toEqual([{ type: "result", result: { refresh: true }, origin: action.id }]);
    expect(steps).toEqual(["probe 192.168.1.60", "discovered AA:60", "write devices.h6076-60 192.168.1.60"]);
    expect(typed.get("AA:60")).toBe("192.168.1.60");
  });

  it("nobody answering says why — the LAN switch in the Govee app or port 4002 — and adds nothing", async () => {
    const { post, steps } = rig([], {}, excluded, { answer: { kind: "silent" } });
    await post("dm:instanceInfo");
    const action = await post("dm:instanceAction", { actionId: "add" });
    const said = await post("dm:actionProgress", { origin: action.id, data: { ip: "192.168.1.60" } });
    expect(said.replies).toEqual([{ type: "message", message: { en: "dmAddSilent 192.168.1.60" }, origin: action.id }]);
    const closed = await post("dm:actionProgress", { origin: action.id });
    expect(closed.replies).toEqual([{ type: "result", result: { refresh: false }, origin: action.id }]);
    expect(steps).toEqual(["probe 192.168.1.60"]);
  });

  it("a cancelled '+ Add' asks nobody", async () => {
    const { post, steps } = rig([], {}, excluded, { answer: ANSWER });
    await post("dm:instanceInfo");
    const action = await post("dm:instanceAction", { actionId: "add" });
    const closed = await post("dm:actionProgress", { origin: action.id });
    expect(closed.replies).toEqual([{ type: "result", result: { refresh: false }, origin: action.id }]);
    expect(steps).toEqual([]);
  });

  it("'Edit IP address' shows the entered address, and an empty field removes it", async () => {
    const light = createTestDevice({ sku: "H6160", deviceId: "AA:11", name: "Desk", lanIp: "192.168.1.100" });
    const { post, steps, typed } = rig([light], {}, excluded, { typed: { "AA:11": "192.168.1.50" } });
    await post("dm:loadDevices");
    const action = await post("dm:deviceAction", { deviceId: "devices.h6160-11", actionId: "edit" });
    expect(action.replies).toEqual([
      {
        type: "form",
        form: {
          schema: buildAddressForm([], true),
          title: { en: "dmEditTitle Desk" },
          data: { ip: "192.168.1.50" },
        },
        origin: action.id,
      },
    ]);
    const done = await post("dm:actionProgress", { origin: action.id, data: { ip: "" } });
    expect(done.replies).toEqual([{ type: "result", result: { refresh: "devices" }, origin: action.id }]);
    expect(steps).toEqual(["write devices.h6160-11 null"]);
    expect(typed.has("AA:11")).toBe(false);
  });

  it("a cancelled 'Edit IP address' leaves the entered address, an address field left empty in '+ Add' asks nobody", async () => {
    const light = createTestDevice({ sku: "H6160", deviceId: "AA:11", name: "Desk" });
    const { adapter, post, steps, typed } = rig([light], {}, excluded, { typed: { "AA:11": "192.168.1.50" } });
    await post("dm:loadDevices");
    const edit = await post("dm:deviceAction", { deviceId: "devices.h6160-11", actionId: "edit" });
    const cancelled = await post("dm:actionProgress", { origin: edit.id });
    expect(cancelled.replies).toEqual([{ type: "result", result: { refresh: "devices" }, origin: edit.id }]);
    await post("dm:instanceInfo");
    const add = await post("dm:instanceAction", { actionId: "add" });
    const empty = await post("dm:actionProgress", { origin: add.id, data: { ip: "  " } });
    expect(empty.replies).toEqual([{ type: "result", result: { refresh: false }, origin: add.id }]);
    expect(steps).toEqual([]);
    expect(typed.get("AA:11")).toBe("192.168.1.50");
    expect([adapter.log.warn, adapter.log.error].flatMap(line => line.mock.calls)).toEqual([]);
  });

  it("says what an entered address came to, each case in its own words", async () => {
    const outcome = async (ip: string, answer?: LanProbe): Promise<unknown> => {
      const light = createTestDevice({ sku: "H6160", deviceId: "AA:11", name: "Desk" });
      const { post } = rig([light], {}, excluded, { answer });
      await post("dm:loadDevices");
      const action = await post("dm:deviceAction", { deviceId: "devices.h6160-11", actionId: "edit" });
      const { replies } = await post("dm:actionProgress", { origin: action.id, data: { ip } });
      return (replies[0] as { message?: { en: string } }).message?.en;
    };
    expect(await outcome("lamp")).toBe("dmIpInvalid");
    expect(await outcome("192.168.1.60", { kind: "silent" })).toBe("dmEditSilent");
    expect(await outcome("192.168.1.60", { kind: "limit" })).toBe("dmProbeLimit");
    expect(await outcome("192.168.1.60", { kind: "notListening" })).toBe("dmProbeNotListening");
    const itself: LanProbe = { kind: "answered", device: { ip: "192.168.1.60", device: "AA:11", sku: "H6160" } };
    expect(await outcome("192.168.1.60", itself), "as asked — nothing to say").toBeUndefined();
  });

  it("'+ Add' with a light that was deleted before says that it is admitted again", async () => {
    excluded.add({ sku: "H6076", deviceId: "AA:60", name: "Lamp", tree: "devices.h6076-60" });
    const { post } = rig([], {}, excluded, { answer: ANSWER });
    await post("dm:instanceInfo");
    const action = await post("dm:instanceAction", { actionId: "add" });
    const said = await post("dm:actionProgress", { origin: action.id, data: { ip: "192.168.1.60" } });
    expect(said.replies).toEqual([
      { type: "message", message: { en: expect.stringContaining("dmAddAdmitted ") }, origin: action.id },
    ]);
    expect(excluded.has("H6076", "AA:60")).toBe(false);
  });

  it("another light answering at the new address is said and changes nothing", async () => {
    const light = createTestDevice({ sku: "H6160", deviceId: "AA:11", name: "Desk" });
    const { post, steps } = rig([light], { [light.deviceId]: { lan: true } }, excluded, { answer: ANSWER });
    await post("dm:loadDevices");
    const action = await post("dm:deviceAction", { deviceId: "devices.h6160-11", actionId: "edit" });
    // without an entered address the form shows the address the light answered from
    expect((action.replies[0] as { form: { data: unknown } }).form.data).toEqual({ ip: "192.168.1.100" });
    const said = await post("dm:actionProgress", { origin: action.id, data: { ip: "192.168.1.60" } });
    expect(said.replies).toEqual([{ type: "message", message: { en: "dmEditOther H6076 AA:60" }, origin: action.id }]);
    expect(steps).toEqual(["probe 192.168.1.60"]);
  });

  it("the form takes one address of the user's network that no other light was entered with — the edit also none", () => {
    const check = (schema: unknown, ip: unknown): boolean => {
      const validator = (schema as { items: { ip: { validator: string } } }).items.ip.validator;
      // the admin evaluates the text with `data` in scope
      return new Function("data", `return ${validator};`)({ ip }) as boolean;
    };
    const add = buildAddressForm(["192.168.1.99"], false);
    expect(["192.168.1.60", "10.0.0.7", "172.20.1.2", "169.254.3.4"].map(ip => check(add, ip))).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(
      ["", "192.168.1.99", "8.8.8.8", "127.0.0.1", "239.255.255.250", "192.168.1.256", "192.168.1", "lamp"].map(ip =>
        check(add, ip),
      ),
    ).toEqual([false, false, false, false, false, false, false, false]);
    // RFC 1918 ends at 172.31 and starts at 172.16 — the public neighbours on both sides stay out
    expect(["172.15.255.255", "172.32.0.1"].map(ip => check(add, ip))).toEqual([false, false]);
    const edit = buildAddressForm([], true);
    expect(check(edit, "")).toBe(true);
    expect(check(edit, "8.8.8.8")).toBe(false);
    expect((add as unknown as { items: { ip: Record<string, unknown> } }).items.ip).toMatchObject({
      label: { en: "dmIpField" },
      help: { en: "dmAddHelp" },
      validatorErrorText: { en: "dmIpInvalid" },
      validatorNoSaveOnError: true,
    });
  });
});

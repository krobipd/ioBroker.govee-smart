import { vi } from "vitest";

// The fan-out resolves music modes through the capability mapper, which reads
// its names from adapter-core's I18n — no js-controller in a unit test.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: vi.fn((key: string) => ({ en: key })),
    translate: vi.fn((key: string) => key),
  },
}));

import { GroupFanoutHandler, type GroupFanoutHost } from "./group-fanout";
import type { GoveeDevice } from "./types";
import { mockLog } from "../../test/test-helpers";

interface RecordedCommand {
  device: string;
  command: string;
  value: unknown;
}

interface RecordedMusic {
  device: string;
  prefix: string;
  suffix: string;
  value: unknown;
}

function makeMember(overrides: Partial<GoveeDevice> = {}): GoveeDevice {
  return {
    sku: "H6160",
    deviceId: "AA:BB:CC:01",
    name: "Member1",
    type: "devices.types.light",
    capabilities: [],
    scenes: [{ name: "Aurora", value: { paramId: 1 } }],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [{ name: "Spectrum", musicCode: 5, mode: 1 }],
    diyLibrary: [],
    skuFeatures: null,
    state: { online: true },
    channels: { lan: true, mqtt: false, cloud: true },
    lanIp: "10.0.0.1",
    ...overrides,
  };
}

function makeGroup(memberRefs: { sku: string; deviceId: string }[]): GoveeDevice {
  return {
    sku: "BaseGroup",
    deviceId: "1311",
    name: "TestGroup",
    type: "BaseGroup",
    capabilities: [],
    scenes: [],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    state: { online: true },
    channels: { lan: false, mqtt: false, cloud: true },
    groupMembers: memberRefs,
  };
}

function makeHost(opts: {
  devices: GoveeDevice[];
  commandToSuffix?: Record<string, string>;
  groupSceneStates?: Record<string, string>;
  groupMusicStates?: Record<string, string>;
  /** Per-member answer of sendMusicCommand (default: sent). */
  musicResult?: (device: GoveeDevice) => boolean;
}): {
  host: GroupFanoutHost;
  commands: RecordedCommand[];
  musicCalls: RecordedMusic[];
} {
  const commands: RecordedCommand[] = [];
  const musicCalls: RecordedMusic[] = [];
  const objects = new Map<string, ioBroker.Object>();
  if (opts.groupSceneStates) {
    objects.set("govee-smart.0.groups.basegroup_1311.scenes.light_scene", {
      common: { states: opts.groupSceneStates },
    } as unknown as ioBroker.Object);
  }
  if (opts.groupMusicStates) {
    objects.set("govee-smart.0.groups.basegroup_1311.music.music_mode", {
      common: { states: opts.groupMusicStates },
    } as unknown as ioBroker.Object);
  }
  const stateToCommandMap: Record<string, string> = {
    "control.power": "power",
    "control.brightness": "brightness",
    "control.color_rgb": "colorRgb",
    "scenes.light_scene": "lightScene",
    "music.music_mode": "music",
    "music.music_sensitivity": "music",
    "music.music_auto_color": "music",
    ...opts.commandToSuffix,
  };
  const host: GroupFanoutHost = {
    log: mockLog,
    namespace: "govee-smart.0",
    getDevices: () => opts.devices,
    sendCommand: (device, command, value) => {
      commands.push({ device: device.deviceId, command, value });
      return Promise.resolve();
    },
    devicePrefix: device =>
      device.sku === "BaseGroup"
        ? `groups.basegroup_${device.deviceId}`
        : `devices.${device.sku.toLowerCase()}_${device.deviceId.replace(/:/g, "").slice(-4).toLowerCase()}`,
    stateToCommand: suffix => stateToCommandMap[suffix],
    awaitsReport: () => false,
    getObject: id => Promise.resolve(structuredClone(objects.get(id) ?? null)),
    sendMusicCommand: (device, devicePrefix, stateSuffix, value) => {
      musicCalls.push({ device: device.deviceId, prefix: devicePrefix, suffix: stateSuffix, value });
      return Promise.resolve(opts.musicResult ? opts.musicResult(device) : true);
    },
  };
  return { host, commands, musicCalls };
}

describe("GroupFanoutHandler", () => {
  describe("fanOut — basic controls", () => {
    it("sends power to every online member", async () => {
      const m1 = makeMember({ deviceId: "AA:01" });
      const m2 = makeMember({ deviceId: "AA:02", state: { online: true } });
      const m3 = makeMember({ deviceId: "AA:03", state: { online: false } });
      const group = makeGroup([
        { sku: m1.sku, deviceId: m1.deviceId },
        { sku: m2.sku, deviceId: m2.deviceId },
        { sku: m3.sku, deviceId: m3.deviceId },
      ]);
      const { host, commands } = makeHost({ devices: [m1, m2, m3] });
      const handler = new GroupFanoutHandler(host);
      await handler.fanOut(group, "control.power", true);
      // m3 offline → skipped
      expect(commands).toHaveLength(2);
      expect(commands.map(c => c.device).sort()).toEqual(["AA:01", "AA:02"]);
    });

    it("an unplugged LAN member did not get the command — the group stays unconfirmed (GV-13)", async () => {
      const m1 = makeMember({ deviceId: "AA:01" });
      const unplugged = makeMember({
        deviceId: "AA:02",
        lanIp: "192.168.1.40",
        state: { online: false },
        channels: { lan: true, mqtt: false, cloud: true },
      });
      const group = makeGroup([
        { sku: m1.sku, deviceId: m1.deviceId },
        { sku: unplugged.sku, deviceId: unplugged.deviceId },
      ]);
      const { host, commands } = makeHost({ devices: [m1, unplugged] });
      expect(await new GroupFanoutHandler(host).fanOut(group, "control.power", true)).toBe(false);
      expect(commands.map(c => c.device)).toEqual(["AA:01"]);
    });

    it("a member switched over the account broker leaves the group unconfirmed until its report — no warning (K18)", async () => {
      const warns: string[] = [];
      const m1 = makeMember({ deviceId: "AA:01" });
      const m2 = makeMember({ deviceId: "AA:02" });
      const group = makeGroup([
        { sku: m1.sku, deviceId: m1.deviceId },
        { sku: m2.sku, deviceId: m2.deviceId },
      ]);
      const { host, commands } = makeHost({ devices: [m1, m2] });
      host.log = { ...mockLog, warn: (m: string) => warns.push(m) };
      host.awaitsReport = device => device.deviceId === "AA:02";
      const handler = new GroupFanoutHandler(host);
      expect(await handler.fanOut(group, "control.power", true)).toBe(false);
      expect(commands.map(c => c.device).sort()).toEqual(["AA:01", "AA:02"]);
      expect(warns).toEqual([]);
      host.awaitsReport = () => false;
      expect(await handler.fanOut(group, "control.power", true)).toBe(true);
    });

    it("forwards brightness verbatim", async () => {
      const m1 = makeMember();
      const group = makeGroup([{ sku: m1.sku, deviceId: m1.deviceId }]);
      const { host, commands } = makeHost({ devices: [m1] });
      const handler = new GroupFanoutHandler(host);
      await handler.fanOut(group, "control.brightness", 75);
      expect(commands[0]).toEqual(expect.objectContaining({ command: "brightness", value: 75 }));
    });

    it("no-op when no online members", async () => {
      const m1 = makeMember({ state: { online: false } });
      const group = makeGroup([{ sku: m1.sku, deviceId: m1.deviceId }]);
      const { host, commands } = makeHost({ devices: [m1] });
      const handler = new GroupFanoutHandler(host);
      await handler.fanOut(group, "control.power", true);
      expect(commands).toHaveLength(0);
    });

    it("a cloud-only member is sent to even while its (flapping) online flag is false — a member no channel reaches leaves the group unconfirmed", async () => {
      // Govee's cloud online marker flaps for lights without the local API while
      // control keeps working — the flag alone must not drop the member.
      const cloudOnly = makeMember({
        deviceId: "AA:09",
        lanIp: undefined,
        state: { online: false },
        channels: { lan: false, mqtt: false, cloud: true },
      });
      const noChannel = makeMember({
        deviceId: "AA:10",
        lanIp: undefined,
        state: { online: false },
        channels: { lan: false, mqtt: false, cloud: false },
      });
      const group = makeGroup([
        { sku: cloudOnly.sku, deviceId: cloudOnly.deviceId },
        { sku: noChannel.sku, deviceId: noChannel.deviceId },
      ]);
      const { host, commands } = makeHost({ devices: [cloudOnly, noChannel] });
      const handler = new GroupFanoutHandler(host);
      const allTook = await handler.fanOut(group, "control.power", true);
      expect(allTook).toBe(false);
      expect(commands.map(c => c.device)).toEqual(["AA:09"]);
    });

    it("no-op when group has no groupMembers", async () => {
      const group: GoveeDevice = { ...makeGroup([]), groupMembers: undefined };
      const { host, commands } = makeHost({ devices: [] });
      const handler = new GroupFanoutHandler(host);
      await handler.fanOut(group, "control.power", true);
      expect(commands).toHaveLength(0);
    });
  });

  describe("fanOut — result signals ack-worthiness (L3/A6)", () => {
    it("returns false and warns once when no members are reachable", async () => {
      const warns: string[] = [];
      const m1 = makeMember({ state: { online: false } });
      const group = makeGroup([{ sku: m1.sku, deviceId: m1.deviceId }]);
      const { host } = makeHost({ devices: [m1] });
      host.log = { ...mockLog, warn: (m: string) => warns.push(m) };
      const handler = new GroupFanoutHandler(host);
      const result = await handler.fanOut(group, "control.power", true);
      expect(result).toBe(false); // caller must NOT ack "success"
      expect(warns).toHaveLength(1);
    });

    it("names the actual reason: unreachable members, not '0 commands failed'", async () => {
      const warns: string[] = [];
      const m1 = makeMember({ state: { online: false } });
      const group = makeGroup([{ sku: m1.sku, deviceId: m1.deviceId }]);
      const { host } = makeHost({ devices: [m1] });
      host.log = { ...mockLog, warn: (m: string) => warns.push(m) };
      const handler = new GroupFanoutHandler(host);
      await handler.fanOut(group, "control.power", true);
      // "all 0 member command(s) failed" would be both nonsense and useless —
      // the user needs to know the members are offline.
      expect(warns[0]).toContain("no reachable members");
    });

    it("re-arms the warn-once after a recovery, so a later outage warns again", async () => {
      const warns: string[] = [];
      const m1 = makeMember({ deviceId: "AA:01" });
      const group = makeGroup([{ sku: m1.sku, deviceId: m1.deviceId }]);
      const { host } = makeHost({ devices: [m1] });
      host.log = { ...mockLog, warn: (m: string) => warns.push(m) };
      let fail = true;
      host.sendCommand = () => {
        if (fail) {
          return Promise.reject(new Error("unreachable"));
        }
        return Promise.resolve();
      };
      const handler = new GroupFanoutHandler(host);

      await handler.fanOut(group, "control.power", true);
      await handler.fanOut(group, "control.power", true);
      expect(warns).toHaveLength(1); // warn-once while it stays broken

      fail = false;
      expect(await handler.fanOut(group, "control.power", true)).toBe(true); // recovered

      fail = true;
      await handler.fanOut(group, "control.power", true);
      expect(warns).toHaveLength(2); // a NEW outage must be visible again
    });

    it("returns false and warns when every member command throws", async () => {
      const warns: string[] = [];
      const m1 = makeMember({ deviceId: "AA:01" });
      const m2 = makeMember({ deviceId: "AA:02" });
      const group = makeGroup([
        { sku: m1.sku, deviceId: m1.deviceId },
        { sku: m2.sku, deviceId: m2.deviceId },
      ]);
      const { host } = makeHost({ devices: [m1, m2] });
      host.log = { ...mockLog, warn: (m: string) => warns.push(m) };
      host.sendCommand = () => {
        return Promise.reject(new Error("unreachable"));
      };
      const handler = new GroupFanoutHandler(host);
      const result = await handler.fanOut(group, "control.power", true);
      expect(result).toBe(false);
      expect(warns).toHaveLength(1);
    });

    it("returns true when at least one member command succeeds", async () => {
      const m1 = makeMember({ deviceId: "AA:01" });
      const group = makeGroup([{ sku: m1.sku, deviceId: m1.deviceId }]);
      const { host } = makeHost({ devices: [m1] });
      const handler = new GroupFanoutHandler(host);
      const result = await handler.fanOut(group, "control.power", true);
      expect(result).toBe(true);
    });

    it("returns true on a dropdown reset (value 0) — a legit no-op", async () => {
      const m1 = makeMember({ deviceId: "AA:01" });
      const group = makeGroup([{ sku: m1.sku, deviceId: m1.deviceId }]);
      const { host, commands } = makeHost({ devices: [m1] });
      const handler = new GroupFanoutHandler(host);
      const result = await handler.fanOut(group, "scenes.light_scene", 0);
      expect(result).toBe(true);
      expect(commands).toHaveLength(0);
    });
  });

  describe("fanOut — scene matching by name", () => {
    it("a group whose members know none of the scene sends nothing — and reports it (C10)", async () => {
      const memberA = makeMember({ deviceId: "MA:02", scenes: [{ name: "Boring", value: { x: 1 } }] });
      const group = makeGroup([{ sku: memberA.sku, deviceId: memberA.deviceId }]);
      const { host, commands } = makeHost({ devices: [memberA], groupSceneStates: { 0: "---", 1: "Aurora" } });
      expect(await new GroupFanoutHandler(host).fanOut(group, "scenes.light_scene", "1")).toBe(false);
      expect(commands).toEqual([]);
    });

    it("a member that does not know the scene leaves the group unconfirmed — the one that knows it still gets it (GV-13)", async () => {
      const knows = makeMember({ deviceId: "MA:03", scenes: [{ name: "Aurora", value: { x: 2 } }] });
      const not = makeMember({ deviceId: "MA:04", scenes: [{ name: "Boring", value: { x: 1 } }] });
      const group = makeGroup([
        { sku: knows.sku, deviceId: knows.deviceId },
        { sku: not.sku, deviceId: not.deviceId },
      ]);
      const { host, commands } = makeHost({ devices: [knows, not], groupSceneStates: { 0: "---", 1: "Aurora" } });
      expect(await new GroupFanoutHandler(host).fanOut(group, "scenes.light_scene", "1")).toBe(false);
      expect(commands).toHaveLength(1);
    });

    it("looks up the group dropdown name and resolves to the per-member scene index", async () => {
      const memberA = makeMember({
        deviceId: "MA:01",
        scenes: [
          { name: "Boring", value: { x: 1 } },
          { name: "Aurora", value: { x: 2 } },
          { name: "Sunset", value: { x: 3 } },
        ],
      });
      const memberB = makeMember({
        deviceId: "MB:01",
        scenes: [
          { name: "Aurora", value: { y: 1 } },
          { name: "Different", value: { y: 2 } },
        ],
      });
      const group = makeGroup([
        { sku: memberA.sku, deviceId: memberA.deviceId },
        { sku: memberB.sku, deviceId: memberB.deviceId },
      ]);
      const { host, commands } = makeHost({
        devices: [memberA, memberB],
        groupSceneStates: { 0: "---", 1: "Aurora" },
      });
      const handler = new GroupFanoutHandler(host);
      await handler.fanOut(group, "scenes.light_scene", "1");
      // Aurora is index 2 in memberA, index 1 in memberB → 1-based → "2" and "1"
      const auroraA = commands.find(c => c.device === memberA.deviceId);
      const auroraB = commands.find(c => c.device === memberB.deviceId);
      expect(auroraA?.value).toBe(2);
      expect(auroraB?.value).toBe(1);
    });

    it("skips scene that no member has", async () => {
      const memberA = makeMember({ scenes: [{ name: "Aurora", value: {} }] });
      const group = makeGroup([{ sku: memberA.sku, deviceId: memberA.deviceId }]);
      const { host, commands } = makeHost({
        devices: [memberA],
        groupSceneStates: { 0: "---", 1: "MissingScene" },
      });
      const handler = new GroupFanoutHandler(host);
      await handler.fanOut(group, "scenes.light_scene", "1");
      expect(commands).toHaveLength(0);
    });

    it("ignores scene-reset (value=0)", async () => {
      const memberA = makeMember();
      const group = makeGroup([{ sku: memberA.sku, deviceId: memberA.deviceId }]);
      const { host, commands } = makeHost({ devices: [memberA] });
      const handler = new GroupFanoutHandler(host);
      await handler.fanOut(group, "scenes.light_scene", "0");
      expect(commands).toHaveLength(0);
    });
  });

  describe("fanOut — music", () => {
    // The members' declared music modes, verbatim: #44 (H6076, 0-based) and
    // #41 (H61E5, 1-based, "PianoKeys" where #25 writes "Piano Keys").
    const musicCap = (options: Array<{ name: string; value: number }>): GoveeDevice["capabilities"][number] => ({
      type: "devices.capabilities.music_setting",
      instance: "musicMode",
      parameters: { dataType: "STRUCT", fields: [{ fieldName: "musicMode", dataType: "ENUM", options }] },
    });
    const H6076_MODES = [
      "Energic",
      "Dynamic",
      "Calm",
      "Bounce",
      "Hopping",
      "Strike",
      "Vibrate",
      "Skittles",
      "Torch",
      "CandyCrush",
      "Fusion",
      "Luminous",
      "Separation",
    ].map((name, value) => ({ name, value }));
    const H61E5_MODES = [
      "Energic",
      "Rhythm",
      "Spectrum",
      "Rolling",
      "Separation",
      "Hopping",
      "PianoKeys",
      "Fountain",
      "DayAndNight",
      "Sprouting",
      "Shiny",
    ].map((name, i) => ({ name, value: i + 1 }));

    it("resolves the group's mode against each member's OWN declared list — not the app library (M5)", async () => {
      const a = makeMember({ deviceId: "MM:01", capabilities: [musicCap(H6076_MODES)], musicLibrary: [] });
      const b = makeMember({ deviceId: "MM:02", capabilities: [musicCap(H61E5_MODES)], musicLibrary: [] });
      const group = makeGroup([
        { sku: a.sku, deviceId: a.deviceId },
        { sku: b.sku, deviceId: b.deviceId },
      ]);
      const { host, musicCalls } = makeHost({ devices: [a, b], groupMusicStates: { 0: "---", 1: "Separation" } });
      const handler = new GroupFanoutHandler(host);
      await handler.fanOut(group, "music.music_mode", "1");
      // index in each member's own dropdown (1-based): H6076 13th, H61E5 5th
      expect(musicCalls.map(c => [c.device, c.value])).toEqual([
        ["MM:01", 13],
        ["MM:02", 5],
      ]);
    });

    it("matches a mode Govee writes differently on another model", async () => {
      const b = makeMember({ deviceId: "MM:02", capabilities: [musicCap(H61E5_MODES)], musicLibrary: [] });
      const group = makeGroup([{ sku: b.sku, deviceId: b.deviceId }]);
      const { host, musicCalls } = makeHost({ devices: [b], groupMusicStates: { 0: "---", 1: "Piano Keys" } });
      await new GroupFanoutHandler(host).fanOut(group, "music.music_mode", "1");
      expect(musicCalls.map(c => c.value)).toEqual([7]);
    });

    it("a member without music_setting does not count — nothing sent, no ack", async () => {
      const lanOnly = makeMember({ deviceId: "MM:03", capabilities: [] });
      const group = makeGroup([{ sku: lanOnly.sku, deviceId: lanOnly.deviceId }]);
      const { host, musicCalls } = makeHost({ devices: [lanOnly], groupMusicStates: { 0: "---", 1: "Spectrum" } });
      expect(await new GroupFanoutHandler(host).fanOut(group, "music.music_mode", "1")).toBe(false);
      expect(musicCalls).toEqual([]);
    });

    it("forwards sensitivity directly to sendMusicCommand", async () => {
      const m1 = makeMember();
      const group = makeGroup([{ sku: m1.sku, deviceId: m1.deviceId }]);
      const { host, musicCalls } = makeHost({ devices: [m1] });
      const handler = new GroupFanoutHandler(host);
      await handler.fanOut(group, "music.music_sensitivity", 80);
      expect(musicCalls).toHaveLength(1);
      expect(musicCalls[0].value).toBe(80);
    });

    // Audit 2026-09-12 follow-up (F10, 2026-09-14): sendMusicCommand answers
    // `false` when it sent nothing (LAN light: sensitivity/auto-colour cannot
    // be applied; unknown mode). The fan-out awaited it and counted the
    // member as reached anyway, so a group of LAN lights acked a sensitivity
    // write that no member took.
    it("a member whose music command was not sent does not count — no member sent, no ack", async () => {
      const m1 = makeMember({ deviceId: "MM:01" });
      const m2 = makeMember({ deviceId: "MM:02" });
      const group = makeGroup([
        { sku: m1.sku, deviceId: m1.deviceId },
        { sku: m2.sku, deviceId: m2.deviceId },
      ]);
      const { host, musicCalls } = makeHost({ devices: [m1, m2], musicResult: () => false });
      const handler = new GroupFanoutHandler(host);
      expect(await handler.fanOut(group, "music.music_sensitivity", 80)).toBe(false);
      expect(musicCalls).toHaveLength(2); // both were tried …
    });

    it("a music member that took nothing leaves the group unconfirmed (GV-13)", async () => {
      const m1 = makeMember({ deviceId: "MM:01", capabilities: [musicCap(H61E5_MODES)] });
      const m2 = makeMember({ deviceId: "MM:02", capabilities: [musicCap(H61E5_MODES)] });
      const group = makeGroup([
        { sku: m1.sku, deviceId: m1.deviceId },
        { sku: m2.sku, deviceId: m2.deviceId },
      ]);
      const { host } = makeHost({ devices: [m1, m2], musicResult: d => d.deviceId === "MM:02" });
      expect(await new GroupFanoutHandler(host).fanOut(group, "music.music_sensitivity", 80)).toBe(false);
    });

    it("a member without music does not count — every music member took the mode, the group is confirmed (krobi 2026-10-08)", async () => {
      const music = makeMember({ deviceId: "MM:01", capabilities: [musicCap(H61E5_MODES)], musicLibrary: [] });
      const plain = makeMember({ deviceId: "MM:05", capabilities: [] });
      const group = makeGroup([
        { sku: music.sku, deviceId: music.deviceId },
        { sku: plain.sku, deviceId: plain.deviceId },
      ]);
      const { host, musicCalls } = makeHost({ devices: [music, plain], groupMusicStates: { 0: "---", 1: "Spectrum" } });
      expect(await new GroupFanoutHandler(host).fanOut(group, "music.music_mode", "1")).toBe(true);
      expect(musicCalls.map(c => c.device)).toEqual(["MM:01"]);
    });

    it("ignores music-mode 0 (reset)", async () => {
      const m1 = makeMember();
      const group = makeGroup([{ sku: m1.sku, deviceId: m1.deviceId }]);
      const { host, commands, musicCalls } = makeHost({ devices: [m1] });
      const handler = new GroupFanoutHandler(host);
      await handler.fanOut(group, "music.music_mode", 0);
      expect(commands).toHaveLength(0);
      expect(musicCalls).toHaveLength(0);
    });
  });

  describe("resolveMembers", () => {
    it("filters out unknown member references", () => {
      const m1 = makeMember({ deviceId: "MK:01" });
      const group = makeGroup([
        { sku: m1.sku, deviceId: m1.deviceId },
        { sku: "Phantom", deviceId: "FF:FF" }, // not in devices list
      ]);
      const { host } = makeHost({ devices: [m1] });
      const handler = new GroupFanoutHandler(host);
      const resolved = handler.resolveMembers(group, [m1]);
      expect(resolved).toHaveLength(1);
      expect(resolved[0].deviceId).toBe("MK:01");
    });

    it("returns empty array for group with no members declared", () => {
      const group: GoveeDevice = { ...makeGroup([]), groupMembers: undefined };
      const { host } = makeHost({ devices: [] });
      const handler = new GroupFanoutHandler(host);
      expect(handler.resolveMembers(group, [])).toEqual([]);
    });
  });
});

describe("fanOut — members a group command did not reach while others took it (issue #51)", () => {
  const dns = (): Error =>
    Object.assign(new Error("getaddrinfo EAI_AGAIN openapi.api.govee.com"), {
      code: "EAI_AGAIN",
      hostname: "openapi.api.govee.com",
    });

  function bench(): {
    handler: GroupFanoutHandler;
    group: GoveeDevice;
    warns: string[];
    debugs: string[];
    failing: Set<string>;
  } {
    const warns: string[] = [];
    const debugs: string[] = [];
    const failing = new Set<string>();
    const m1 = makeMember({ deviceId: "AA:01", name: "TV" });
    const m2 = makeMember({ deviceId: "AA:02", name: "Shelf" });
    const m3 = makeMember({ deviceId: "AA:03", name: "Desk" });
    const group = makeGroup([
      { sku: m1.sku, deviceId: m1.deviceId },
      { sku: m2.sku, deviceId: m2.deviceId },
      { sku: m3.sku, deviceId: m3.deviceId },
    ]);
    const { host } = makeHost({ devices: [m1, m2, m3] });
    host.log = { ...mockLog, warn: (m: string) => warns.push(m), debug: (m: string) => debugs.push(m) };
    host.sendCommand = device => (failing.has(device.deviceId) ? Promise.reject(dns()) : Promise.resolve());
    return { handler: new GroupFanoutHandler(host), group, warns, debugs, failing };
  }

  it("names the member and the reason in words — the group stays unconfirmed while one member did not switch (GV-13)", async () => {
    const { handler, group, warns, failing } = bench();
    failing.add("AA:02");
    expect(await handler.fanOut(group, "control.power", true)).toBe(false);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("Command failed for");
    expect(warns[0]).toContain("Shelf");
    expect(warns[0]).not.toContain("TV");
    expect(warns[0]).toContain("openapi.api.govee.com could not be resolved");
  });

  it("the same member failing again is debug — a script writing to the group does not repeat the warning", async () => {
    const { handler, group, warns, debugs, failing } = bench();
    failing.add("AA:02");
    await handler.fanOut(group, "control.power", true);
    await handler.fanOut(group, "control.power", false);
    expect(warns).toHaveLength(1);
    expect(debugs.some(d => d.startsWith("Command failed for"))).toBe(true);
  });

  it("a member that took a command in between is warned about again", async () => {
    const { handler, group, warns, failing } = bench();
    failing.add("AA:02");
    await handler.fanOut(group, "control.power", true);
    failing.delete("AA:02");
    await handler.fanOut(group, "control.power", false);
    failing.add("AA:02");
    await handler.fanOut(group, "control.power", true);
    expect(warns).toHaveLength(2);
  });

  it("a new member in the list warns although the other one in it was named before", async () => {
    const { handler, group, warns, failing } = bench();
    failing.add("AA:02");
    await handler.fanOut(group, "control.power", true);
    failing.add("AA:01"); // AA:02 still failing and already named, AA:01 new
    await handler.fanOut(group, "control.power", false);
    expect(warns).toHaveLength(2);
    expect(warns[1]).toContain("TV");
    expect(warns[1]).toContain("Shelf");
  });

  it("when every member failed only the group line is written — the two warnings do not stack", async () => {
    const { handler, group, warns, failing } = bench();
    failing.add("AA:01");
    failing.add("AA:02");
    failing.add("AA:03");
    expect(await handler.fanOut(group, "control.power", true)).toBe(false);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("all 3 member command(s) failed");
  });

  it("all members took it: no line at all", async () => {
    const { handler, group, warns } = bench();
    await handler.fanOut(group, "control.power", true);
    expect(warns).toEqual([]);
  });
});

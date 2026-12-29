// GV-13 — A command that did not arrive stays unconfirmed (ack:false); the old value is not written back blindly. Then
// the adapter asks once, and the answer corrects the datapoint. Where Govee delivers a report of the device, only that
// report confirms: over LAN power, brightness, colour and colour temperature only once the status answer carries the value
// sent; with an account the values the device's status push carries. Where Govee delivers none — over LAN scene, snapshot,
// segments, gradient and music mode, over the cloud every command to a device without a push —, the adapter confirms what
// it sent without an error, or what Govee's server took with "success". The groups stand in gv13-groups.test.ts.
// krobi 2026-10-08 09:31: "in this concrete case a small exception to 'commands are always confirmed by the device'";
// 09:39: "gv13 fits like this"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// the router pulls capability-mapper → i18n → @iobroker/adapter-core, whose import-time controller lookup exits outside a
// js-controller.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: key }),
    translate: (key: string) => key,
  },
}));

import { FakeAdapter } from "../lib/adapter-fake";
import { DeviceIdRegistry } from "../lib/device-id";
import { DeviceManager } from "../lib/device-manager";
import { DeviceRegistry } from "../lib/device-registry";
import { GoveeCloudClient } from "../lib/govee-cloud-client";
import { GoveeLanClient } from "../lib/govee-lan-client";
import { writeCloudStateValues } from "../lib/handlers/cloud-state-loader";
import { onDeviceStateUpdate } from "../lib/handlers/device-events";
import { onStateChange } from "../lib/handlers/state-change-router";
import { StateManager } from "../lib/state-manager";
import type { CloudCapability, GoveeDevice, MqttStatusUpdate } from "../lib/types";

const log: ioBroker.Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  silly: () => {},
  level: "info",
};

const IP = "192.168.1.13";
const NS = "govee-smart.0";

const ON_OFF: CloudCapability = { type: "devices.capabilities.on_off", instance: "powerSwitch" };
/** The music modes of a strip — the adapter sends them over LAN itself. */
const MUSIC_MODES = [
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
];
const MUSIC = {
  type: "devices.capabilities.music_setting",
  instance: "musicMode",
  parameters: {
    dataType: "STRUCT",
    fields: [
      { fieldName: "musicMode", dataType: "ENUM", options: MUSIC_MODES.map((name, value) => ({ name, value })) },
    ],
  },
} as CloudCapability;
const BASIC: CloudCapability[] = [ON_OFF, { type: "devices.capabilities.range", instance: "brightness" }, MUSIC];
const COLOUR: CloudCapability[] = [
  { type: "devices.capabilities.color_setting", instance: "colorRgb" },
  { type: "devices.capabilities.color_setting", instance: "colorTemperatureK" },
];
/** What a strip takes over the API besides power, brightness, colour and music. */
const OF_A_STRIP = [
  { type: "devices.capabilities.dynamic_scene", instance: "lightScene" },
  { type: "devices.capabilities.dynamic_scene", instance: "diyScene" },
  { type: "devices.capabilities.dynamic_scene", instance: "snapshot" },
  {
    type: "devices.capabilities.mode",
    instance: "presetScene",
    parameters: { dataType: "ENUM", options: ["Reading", "Movie"].map((name, i) => ({ name, value: i + 1 })) },
  },
  { type: "devices.capabilities.segment_color_setting", instance: "segmentedColorRgb" },
  { type: "devices.capabilities.segment_color_setting", instance: "segmentedBrightness" },
  { type: "devices.capabilities.toggle", instance: "gradientToggle" },
] as CloudCapability[];
/** A switch the adapter has no command of its own for: its datapoint names the capability it writes. */
const SWITCH = { type: "devices.capabilities.toggle", instance: "oscillationToggle" };
const SWITCH_AT = "control.oscillation_toggle";
/** What an appliance takes: its modes with their levels, a target temperature in °C with the auto stop, a switch. */
const OF_AN_APPLIANCE = [
  {
    type: "devices.capabilities.work_mode",
    instance: "workMode",
    parameters: {
      dataType: "STRUCT",
      fields: [
        {
          fieldName: "workMode",
          dataType: "ENUM",
          options: [
            { name: "gearMode", value: 1 },
            { name: "Auto", value: 2 },
          ],
        },
        {
          fieldName: "modeValue",
          dataType: "ENUM",
          options: [
            {
              name: "gearMode",
              options: [
                { name: "Low", value: 1 },
                { name: "High", value: 3 },
              ],
            },
            { name: "Auto", defaultValue: 0 },
          ],
        },
      ],
    },
  },
  {
    type: "devices.capabilities.temperature_setting",
    instance: "targetTemperature",
    parameters: {
      dataType: "STRUCT",
      fields: [
        {
          fieldName: "autoStop",
          dataType: "ENUM",
          options: [
            { name: "Auto Stop", value: 1 },
            { name: "Maintain", value: 0 },
          ],
        },
        { fieldName: "temperature", dataType: "INTEGER", range: { min: 5, max: 30, precision: 1 } },
        { fieldName: "unit", dataType: "ENUM", defaultValue: "Celsius" },
      ],
    },
  },
  SWITCH,
] as CloudCapability[];

function light(extra: Partial<GoveeDevice>): GoveeDevice {
  return {
    sku: "H6199",
    deviceId: "AA:BB:CC:DD:EE:FF:00:13",
    name: "Desk",
    type: "devices.types.light",
    capabilities: BASIC,
    scenes: [],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    state: { online: true, cloudReportedOnlineAt: Date.now(), devicePushAt: Date.now() },
    channels: { lan: false, mqtt: false, cloud: true },
    ...extra,
  };
}

const SCENES = ["Aurora", "Sunset"].map((name, i) => ({ name, value: { id: 1 + i } }));
const SNAPSHOTS = ["Evening", "Morning"].map((name, i) => ({ name, value: 1 + i }));

/** A light on the LAN that answered a moment ago, with a scene, a snapshot and segments it takes over LAN. */
const lanLight = (): GoveeDevice =>
  light({
    lanIp: IP,
    lastLanReplyAt: Date.now(),
    channels: { lan: true, mqtt: false, cloud: true },
    scenes: SCENES,
    sceneLibrary: SCENES.map(({ name }, i) => ({ name, sceneCode: 10 + i, scenceParam: "" })),
    snapshots: SNAPSHOTS,
    snapshotBleCmds: SNAPSHOTS.map(({ name }) => ({ name, cmds: [["MwEBAAAAAAAAAAAAAAAAAAAAADM="]] })),
    segmentCount: 5,
  });
/** A light without LAN and without a Govee account: no report of it reaches the adapter. */
const cloudLight = (): GoveeDevice =>
  light({
    capabilities: [...BASIC, ...COLOUR, ...OF_A_STRIP],
    scenes: SCENES,
    diyScenes: ["Mine", "Yours"].map((name, i) => ({ name, value: { id: 3 + i } })),
    snapshots: SNAPSHOTS,
    segmentCount: 5,
  });
/** An appliance without a Govee account: Govee grants it a small number of calls a day of its own. */
const appliance = (): GoveeDevice =>
  light({ sku: "H7127", type: "devices.types.air_purifier", capabilities: [ON_OFF, ...OF_AN_APPLIANCE] });
/** A light without LAN whose status push arrives over the Govee account. */
const accountLight = (): GoveeDevice =>
  light({
    iotTopic: "GD/desk",
    channels: { lan: false, mqtt: true, cloud: true },
    capabilities: [...BASIC, ...COLOUR],
  });

/**
 * A precondition of the test, no statement of the rule: it ends the test with a plain error.
 *
 * @param ok whether it holds
 * @param what what was expected
 */
function need(ok: boolean, what: string): void {
  if (!ok) {
    throw new Error(`precondition: ${what}`);
  }
}

const SUCCESS = { code: 200, msg: "success", payload: {} };
const REFUSED = { code: 400, msg: "Parameter value out of range" };

/** Why a command does not arrive: Govee's server refuses it, the LAN socket reports an error, or there is no socket. */
type Failure = "refused" | "error" | "no socket";

/** One light in the adapter's own managers and handlers, over the fleet's stand-in for the database. */
interface Home {
  /** The user writes a datapoint of the light. */
  user(suffix: string, val: ioBroker.StateValue): Promise<void>;
  /** The light's LAN status answer. */
  lanAnswer(status: { onOff: number; brightness: number; color: number[]; kelvin: number }): Promise<void>;
  /** The light's own status push over the Govee account. */
  push(state: MqttStatusUpdate["state"]): Promise<void>;
  /** Later the adapter's periodic checks run, over the account and over the API. */
  later(minutes: number): Promise<void>;
  /** The datapoint as it stands. */
  shown(suffix: string): { val: unknown; ack: boolean } | undefined;
  /** How often the adapter asked the light for its state, over LAN, over the account or over the API. */
  asked(): number;
  /** From now on every command fails. */
  breaks(why: Failure): void;
  /** How many datagrams with a command went to the LAN socket, or to the place where it is missing. */
  sent(): number;
  /** How many commands arrived at Govee's server. */
  arrived(): number;
}

/**
 * @param dev the light
 * @param opts what happens to a command, and what Govee's API knows of the light
 * @param opts.fails why every command fails from the start
 * @param opts.power the power the API's state answer carries
 */
function home(dev: GoveeDevice, opts: { fails?: Failure; power?: number } = {}): Home {
  let failure: Failure | undefined;
  /** The datapoint the user wrote last. */
  let written = "";
  let asked = 0;
  let sent = 0;
  let arrived = 0;
  const registry = new DeviceRegistry({ data: { devices: {} } });
  const adapter = new FakeAdapter({ namespace: NS });
  const timers = {
    setInterval: () => undefined,
    clearInterval: () => undefined,
    clearTimeout: () => undefined,
    delay: () => Promise.resolve(),
    setTimeout: (cb: () => void) => {
      cb();
      return undefined;
    },
  } as never;
  const dm = new DeviceManager(log, timers, registry, new DeviceIdRegistry());
  const held = dm as unknown as { devices: Map<string, GoveeDevice>; deviceKey(sku: string, id: string): string };
  held.devices.set(held.deviceKey(dev.sku, dev.deviceId), dev);
  dm.setCloudClient(
    new GoveeCloudClient("key", log, ((request: { url: string }) => {
      let value: unknown = failure === "refused" ? REFUSED : SUCCESS;
      if (request.url.endsWith("/device/state")) {
        asked++;
        const capabilities = [{ ...ON_OFF, state: { value: opts.power ?? 0 } }];
        value = { code: 200, msg: "success", payload: { sku: dev.sku, device: dev.deviceId, capabilities } };
      } else {
        arrived++;
      }
      return Promise.resolve({ value, statusCode: 200 });
    }) as never),
  );
  // The adapter's own LAN client; the network alone is replaced
  const lanClient = new GoveeLanClient(log, timers);
  const sendSocket = {
    send: (
      data: Buffer,
      _from: number,
      _length: number,
      _port: number,
      _ip: string,
      done: (e: Error | null) => void,
    ) => {
      const { cmd } = (JSON.parse(data.toString()) as { msg: { cmd: string } }).msg;
      const question = cmd === "devStatus";
      // the change to the colour mode ahead of a segment arrives: the segment's own datagram is the one that fails
      const ahead = cmd === "colorwc" && written.startsWith("segments.");
      const fails = failure === "error" && !question && !ahead;
      if (question) {
        asked++;
      } else {
        sent++;
      }
      setImmediate(() => done(fails ? new Error("send ENETUNREACH") : null));
    },
  };
  Object.assign(lanClient, { isListening: () => true, sendSocket });
  dm.setLanClient(lanClient);
  const account = dev.iotTopic !== undefined;
  if (account) {
    dm.setStatusRequester(() => {
      asked++;
      return true;
    });
  }
  Object.assign(adapter, {
    unloading: false,
    statesReady: true,
    deviceManager: dm,
    deviceRegistry: registry,
    rateLimiter: null,
    groupFanout: null,
    snapshotHandler: null,
    cloudClient: null,
    cloudWasConnected: true,
    cloudOutage: { confirmed: false },
    openapiMqttClient: null,
    lastConnectionState: null,
    groupReachabilityPrimed: true,
    lanClient: dev.lanIp ? lanClient : null,
    mqttClient: account ? { connected: true } : null,
    setStateChanged: (id: string, state: ioBroker.SettableState) => adapter.setStateChangedAsync(id, state),
  });
  const states = new StateManager(adapter as never, registry);
  (adapter as unknown as { stateManager: StateManager }).stateManager = states;
  dm.setCallbacks({
    onUpdate: (d, state, changes) => onDeviceStateUpdate(adapter as never, d, state, changes),
    onLanDeviceReady: () => {},
    onCloudDataReady: () => {},
    onGroupMembersReady: () => {},
  });
  dm.setOnCloudStateRead(async (d, caps) => {
    await writeCloudStateValues(adapter as never, d, caps, "changed");
  });
  const id = (suffix: string): string => `${NS}.${states.devicePrefix(dev)}.${suffix}`;
  adapter.objects.set(id(SWITCH_AT), {
    type: "state",
    common: { type: "boolean", role: "switch", read: true, write: true },
    native: { capabilityType: SWITCH.type, capabilityInstance: SWITCH.instance },
  });
  const settled = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) {
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  const breaks = (why: Failure): void => {
    failure = why;
    if (why === "no socket") {
      Object.defineProperty(lanClient, "sendSocket", { get: () => (sent++, null) });
    }
  };
  if (opts.fails) {
    breaks(opts.fails);
  }
  return {
    user: async (suffix, val) => {
      written = suffix;
      const state = { val, ack: false, ts: Date.now(), lc: Date.now(), from: "system.adapter.admin.0" };
      adapter.states.set(id(suffix), state);
      await onStateChange(adapter as never, id(suffix), state);
      await settled();
    },
    lanAnswer: ({ onOff, brightness, color: [r, g, b], kelvin }) => {
      dm.handleLanStatus(IP, { onOff: onOff, brightness, color: { r, g, b }, colorTemInKelvin: kelvin });
      return settled();
    },
    push: state => {
      dm.handleMqttStatus({ sku: dev.sku, device: dev.deviceId, cmd: "status", state });
      return settled();
    },
    later: async minutes => {
      vi.setSystemTime(Date.now() + minutes * 60_000);
      dm.requestStaleStatuses();
      await dm.refreshExpiringReachability();
      await settled();
    },
    shown: suffix => {
      const state = adapter.states.get(id(suffix));
      return state && { val: state.val, ack: state.ack };
    },
    breaks,
    asked: () => asked,
    sent: () => sent,
    arrived: () => arrived,
  };
}

const POWER = "control.power";

/** What Govee delivers no report for over LAN: the datapoint, a value for it, and another one. */
const NO_REPORT = [
  ["a scene", "scenes.light_scene", "1", "2"],
  ["a snapshot", "snapshots.snapshot_cloud", "1", "2"],
  ["a segment's colour", "segments.0.color", "#00ff00", "#0000ff"],
  ["a segment's brightness", "segments.0.brightness", 30, 60],
  ["the gradient", "control.gradient_toggle", true, false],
  ["the music mode", "music.music_mode", "1", "2"],
] as const;

const BLUE = { onOff: 0, brightness: 10, color: [0, 0, 255], kelvin: 0 };
/** What the LAN status answer carries: the datapoint, a value for it, an answer with another value and one with this. */
const LAN_ANSWER = [
  ["power", POWER, true, BLUE, { ...BLUE, onOff: 1 }],
  ["brightness", "control.brightness", 40, BLUE, { ...BLUE, brightness: 40 }],
  ["colour", "control.color_rgb", "#ff0000", BLUE, { ...BLUE, color: [255, 0, 0] }],
  [
    "colour temperature",
    "control.color_temperature",
    4000,
    { ...BLUE, color: [0, 0, 0], kelvin: 2700 },
    { ...BLUE, color: [0, 0, 0], kelvin: 4000 },
  ],
] as const;

/** What the status push over the account carries, in the same order. */
const PUSH = [
  ["power", POWER, true, { onOff: 0 }, { onOff: 1 }],
  ["brightness", "control.brightness", 40, { brightness: 10 }, { brightness: 40 }],
  // a push carries colour and colour temperature side by side: only both together name the mode the light is in
  [
    "colour",
    "control.color_rgb",
    "#ff0000",
    { color: { r: 0, g: 0, b: 255 }, colorTemInKelvin: 0 },
    { color: { r: 255, g: 0, b: 0 }, colorTemInKelvin: 0 },
  ],
  [
    "colour temperature",
    "control.color_temperature",
    4000,
    { color: { r: 0, g: 0, b: 0 }, colorTemInKelvin: 2700 },
    { color: { r: 0, g: 0, b: 0 }, colorTemInKelvin: 4000 },
  ],
] as const;
/** The other value those first reports carry. */
const REPORTED: Record<string, ioBroker.StateValue> = {
  [POWER]: false,
  "control.brightness": 10,
  "control.color_rgb": "#0000ff",
  "control.color_temperature": 2700,
};

type Written = readonly [suffix: string, val: ioBroker.StateValue];
const MUSIC_CHOSEN = ["music.music_mode", "1"] as const;
/** Every command to a device without a push: the datapoint, a value for it, another one, the device, what comes first. */
const OVER_THE_CLOUD: Array<[string, ioBroker.StateValue, ioBroker.StateValue, () => GoveeDevice, Written?]> = [
  [POWER, true, false, cloudLight],
  ["control.brightness", 40, 10, cloudLight],
  ["control.color_rgb", "#ff0000", "#0000ff", cloudLight],
  ["control.color_temperature", 4000, 2700, cloudLight],
  ["scenes.light_scene", "1", "2", cloudLight],
  ["scenes.diy_scene", "1", "2", cloudLight],
  ["control.scene", "1", "2", cloudLight],
  ["snapshots.snapshot_cloud", "1", "2", cloudLight],
  ["segments.0.color", "#00ff00", "#0000ff", cloudLight],
  ["segments.0.brightness", 30, 60, cloudLight],
  ["segments.command", "1-3:#00ff00:30", "1-3:#0000ff:60", cloudLight],
  ["control.gradient_toggle", true, false, cloudLight],
  ["music.music_mode", "1", "2", cloudLight],
  ["music.music_sensitivity", 50, 20, cloudLight, MUSIC_CHOSEN],
  ["music.music_auto_color", true, false, cloudLight, MUSIC_CHOSEN],
  ["control.work_mode", "1", "2", appliance],
  ["control.mode_value", "3", "1", appliance, ["control.work_mode", "1"]],
  ["control.target_temperature", 22, 18, appliance],
  ["control.auto_stop", "1", "0", appliance, ["control.target_temperature", 22]],
  [SWITCH_AT, true, false, appliance],
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-08T10:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("GV-13 a command that did not arrive", () => {
  /**
   * The adapter knows another, confirmed value; then a command fails, and nothing answers for it.
   *
   * @param h the light
   * @param why why the command fails
   * @param target the datapoint and the value written
   * @param known the confirmed value it had before
   * @param asks whether the question that follows leaves the value open
   */
  const staysAsWritten = async (
    h: Home,
    why: Failure,
    target: Written,
    known: ioBroker.StateValue,
    asks = true,
  ): Promise<void> => {
    const [suffix, val] = target;
    expect(h.shown(suffix)).toEqual({ val: known, ack: true });
    h.breaks(why);
    const before = h.sent() + h.arrived();
    await h.user(suffix, val);
    need(h.sent() + h.arrived() > before, "the command went out");
    expect(h.shown(suffix)).toEqual({ val, ack: false });
    if (asks) {
      await h.later(1);
      await h.later(6);
      expect(h.shown(suffix)).toEqual({ val, ack: false });
    }
  };

  for (const [why, how] of [
    ["error", "the network refused"],
    ["no socket", "there was no connection for"],
  ] as const) {
    for (const [what, suffix, val, other] of LAN_ANSWER) {
      it(`over LAN: the ${what} ${how} stays unconfirmed with the value written, not the old one`, async () => {
        const h = home(lanLight());
        await h.lanAnswer({ ...other, color: [...other.color] });
        await staysAsWritten(h, why, [suffix, val], REPORTED[suffix]);
      });
    }
    for (const [what, suffix, val, other] of NO_REPORT) {
      it(`over LAN: ${what} ${how} stays unconfirmed with the value written, not the old one`, async () => {
        const h = home(lanLight());
        await h.user(suffix, other);
        await staysAsWritten(h, why, [suffix, val], other);
      });
    }
  }

  for (const [what, suffix, val, before] of PUSH) {
    it(`with an account: the ${what} Govee's server refused stays unconfirmed with the value written, not the old one`, async () => {
      const h = home(accountLight());
      await h.push(before);
      await staysAsWritten(h, "refused", [suffix, val], REPORTED[suffix]);
    });
  }

  for (const [suffix, val, other, dev, first] of OVER_THE_CLOUD) {
    it(`without a push: ${suffix} Govee's server refused stays unconfirmed with the value written, not the old one`, async () => {
      const h = home(dev());
      if (first) {
        await h.user(...first);
      }
      await h.user(suffix, other);
      // the API's answer carries the power: it corrects that datapoint, and leaves every other one open
      await staysAsWritten(h, "refused", [suffix, val], other, suffix !== POWER);
    });
  }

  for (const [what, suffix, val] of [["the power", POWER, true], ...NO_REPORT] as const) {
    it(`then the adapter asks the light once, over LAN after ${what}`, async () => {
      const h = home(lanLight(), { fails: "error" });
      await h.later(1);
      need(h.asked() === 0, "without a failed command there is no question");
      await h.user(suffix, val);
      need(h.sent() > 0, "the command went to the socket");
      await h.later(1);
      await h.later(6);
      expect(h.asked()).toBe(1);
    });
  }

  for (const [way, dev] of [
    ["over the Govee account", accountLight],
    ["over the API where there is no account", cloudLight],
    ["over the API where there is no account, an appliance too", appliance],
  ] as const) {
    it(`then the adapter asks the device once, ${way}`, async () => {
      const h = home(dev(), { fails: "refused" });
      await h.later(1);
      need(h.asked() === 0, "without a failed command there is no question");
      await h.user(POWER, true);
      await h.later(1);
      await h.later(6);
      expect(h.asked()).toBe(1);
    });
  }

  it("the answer over LAN corrects the datapoint", async () => {
    const off = { onOff: 0, brightness: 10, color: [0, 0, 255], kelvin: 0 };
    const h = home(lanLight(), { fails: "error" });
    await h.lanAnswer(off);
    await h.user(POWER, true);
    await h.lanAnswer(off);
    expect(h.shown(POWER)).toEqual({ val: false, ack: true });
  });

  it("the answer over the Govee account corrects the datapoint", async () => {
    const h = home(accountLight(), { fails: "refused" });
    await h.user(POWER, true);
    await h.later(1);
    await h.push({ onOff: 0 });
    expect(h.shown(POWER)).toEqual({ val: false, ack: true });
  });

  it("the answer over the API corrects the datapoint", async () => {
    const h = home(cloudLight(), { fails: "refused", power: 0 });
    await h.user(POWER, true);
    await h.later(1);
    expect(h.shown(POWER)).toEqual({ val: false, ack: true });
  });
});

describe("GV-13 where Govee delivers a report, only the report confirms", () => {
  for (const [what, suffix, wish, other, same] of LAN_ANSWER) {
    it(`over LAN the ${what} is unconfirmed after the clean send`, async () => {
      const h = home(lanLight());
      await h.user(suffix, wish);
      expect(h.shown(suffix)).toEqual({ val: wish, ack: false });
    });

    it(`over LAN the ${what} is not confirmed by a status answer that carries another value`, async () => {
      const h = home(lanLight());
      await h.user(suffix, wish);
      await h.lanAnswer({ ...other, color: [...other.color] });
      expect(h.shown(suffix)).not.toEqual({ val: wish, ack: true });
    });

    it(`over LAN the ${what} is confirmed by the status answer that carries the value sent`, async () => {
      const h = home(lanLight());
      await h.user(suffix, wish);
      await h.lanAnswer({ ...same, color: [...same.color] });
      expect(h.shown(suffix)).toEqual({ val: wish, ack: true });
    });
  }

  for (const [what, suffix, wish, before, after] of PUSH) {
    it(`with an account Govee's "success" does not confirm the ${what} the device's push carries`, async () => {
      const h = home(accountLight());
      await h.push(before);
      await h.user(suffix, wish);
      expect(h.shown(suffix)).toEqual({ val: wish, ack: false });
    });

    it(`with an account the device's push confirms the ${what}`, async () => {
      const h = home(accountLight());
      await h.push(before);
      await h.user(suffix, wish);
      await h.push(after);
      expect(h.shown(suffix)).toEqual({ val: wish, ack: true });
    });
  }
});

describe("GV-13 where Govee delivers no report, the clean send or Govee's success confirms", () => {
  for (const [what, suffix, val] of NO_REPORT) {
    it(`over LAN ${what} is confirmed by the clean send`, async () => {
      const h = home(lanLight());
      await h.user(suffix, val);
      need(h.sent() > 0, "the command went to the socket");
      expect(h.shown(suffix)).toEqual({ val, ack: true });
    });

    it(`over LAN ${what} is not confirmed after a send with an error`, async () => {
      const h = home(lanLight(), { fails: "error" });
      await h.user(suffix, val);
      need(h.sent() > 0, "the command went to the socket");
      expect(h.shown(suffix)).toEqual({ val, ack: false });
    });
  }

  for (const [suffix, val, , dev, first] of OVER_THE_CLOUD) {
    it(`over the cloud ${suffix} of a device without a push is confirmed by Govee's "success"`, async () => {
      const h = home(dev());
      if (first) {
        await h.user(...first);
      }
      const before = h.arrived();
      await h.user(suffix, val);
      need(h.arrived() > before, "the command arrived at Govee's server");
      expect(h.shown(suffix)).toEqual({ val, ack: true });
    });
  }
});

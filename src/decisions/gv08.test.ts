// GV-08 (govee part) — Rate limiting follows Govee's v2 documentation per actor: own pots for the device list, per device for
// reads and commands, the App interface separate. A command to device B never waits for device A.
// krobi 2026-09-22 10:13 chose "actor buckets after the v2 docs"; 2026-10-07 10:12: "one device must never block another"
import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, vi } from "vitest";

// device-manager pulls i18n → @iobroker/adapter-core, whose import-time controller lookup exits outside a js-controller.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: key }),
    translate: (key: string) => key,
  },
}));

import { CommandRouter } from "../lib/command-router";
import { DeviceManager } from "../lib/device-manager";
import { DeviceIdRegistry } from "../lib/device-id";
import { DeviceRegistry } from "../lib/device-registry";
import { loadCloudStates } from "../lib/handlers/cloud-state-loader";
import { makeReportSource } from "../lib/handlers/diagnostics-report";
import { RateLimiter, type CallLane } from "../lib/rate-limiter";
import type { GoveeDevice } from "../lib/types";

const log: ioBroker.Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  silly: () => {},
  level: "info",
};

const timers = {
  setInterval: () => undefined,
  clearInterval: () => undefined,
  clearTimeout: () => undefined,
  setTimeout: () => undefined,
  delay: () => Promise.resolve(),
} as never;

const call = (): Promise<void> => Promise.resolve();

/**
 * A light with a snapshot saved in the Govee app — its packets come over the App interface too.
 *
 * @param deviceId the id it carries
 */
function light(deviceId: string): GoveeDevice {
  return {
    sku: "H6199",
    deviceId,
    name: deviceId,
    type: "devices.types.light",
    capabilities: [
      {
        type: "devices.capabilities.on_off",
        instance: "powerSwitch",
        parameters: {
          dataType: "ENUM",
          options: [
            { name: "on", value: 1 },
            { name: "off", value: 0 },
          ],
        },
      },
      {
        type: "devices.capabilities.dynamic_scene",
        instance: "snapshot",
        parameters: { dataType: "ENUM", options: [{ name: "Evening", value: 1 }] },
      },
    ],
    scenes: [],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    state: { online: true },
    channels: { lan: false, mqtt: false, cloud: true },
  };
}

const A = light("AA:BB:CC:DD:EE:FF:00:0A");
const B = light("AA:BB:CC:DD:EE:FF:00:0B");

/** The pot a caller names; one that names none gets the limiter's own default. */
type Booked = CallLane | undefined;

/** The pot the running call was booked on. */
const running = new AsyncLocalStorage<{ lane: Booked }>();

/** A limiter with every window empty; a call that runs knows the pot it was booked on. */
function limiterOf(): RateLimiter {
  const limiter = new RateLimiter(log, timers, undefined, () => 1_000_000);
  const tracked = limiter.executeTracked.bind(limiter);
  limiter.executeTracked = (fn, lane, ...rest) => tracked(() => running.run({ lane }, fn), lane, ...rest);
  const tried = limiter.tryExecute.bind(limiter);
  limiter.tryExecute = (fn, lane, ...rest) => tried(() => running.run({ lane }, fn), lane, ...rest);
  return limiter;
}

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

const POTS = ["device list", "App interface", "commands to A", "commands to B", "reads of A", "reads of B"] as const;
type Pot = (typeof POTS)[number];

/** What reached Govee, each call filed by what it is, whoever made it. */
interface Reached {
  /** The pots the calls of each kind were booked on, each pot once. */
  pots: Record<Pot, Booked[]>;
  /** The calls to Govee's cloud that no limiter ran. */
  past: string[];
  /** Every call by its kind, in its order. */
  calls: string[];
}

/** Govee's servers: every call notes the pot it was booked on. */
function govee(): { reached: Reached; cloud: unknown; app: unknown } {
  const reached: Reached = {
    pots: {
      "device list": [],
      "App interface": [],
      "commands to A": [],
      "commands to B": [],
      "reads of A": [],
      "reads of B": [],
    },
    past: [],
    calls: [],
  };
  const book = (pot: Pot, lane: Booked): void => {
    if (!reached.pots[pot].some(known => JSON.stringify(known) === JSON.stringify(lane))) {
      reached.pots[pot].push(lane);
    }
  };
  const asked = <T>(what: string, pot: Pot, answer: T): Promise<T> => {
    const booked = running.getStore();
    reached.calls.push(what);
    if (booked) {
      book(pot, booked.lane);
    } else {
      reached.past.push(what);
    }
    return Promise.resolve(answer);
  };
  const appAnswer = (): Promise<unknown[]> => {
    reached.calls.push("App interface");
    book("App interface", running.getStore()?.lane);
    return Promise.resolve([]);
  };
  const who = (deviceId: string): "A" | "B" => (deviceId === A.deviceId ? "A" : "B");
  const listed = [A, B].map(({ sku, deviceId, name, type, capabilities }) => ({
    sku,
    device: deviceId,
    deviceName: name,
    type,
    capabilities,
  }));
  return {
    reached,
    cloud: {
      getDevices: () => asked("device list", "device list", listed),
      getDeviceState: (_sku: string, id: string) => asked(`state of ${who(id)}`, `reads of ${who(id)}`, []),
      // no DIY scene among them: only then the adapter asks for the DIY scenes on their own
      getScenes: (_sku: string, id: string) =>
        asked(`scenes of ${who(id)}`, `reads of ${who(id)}`, {
          lightScenes: [],
          diyScenes: [],
          snapshots: [{ name: "Evening", value: { id: 1 } }],
        }),
      getDiyScenes: (_sku: string, id: string) => asked(`DIY scenes of ${who(id)}`, `reads of ${who(id)}`, []),
      controlDevice: (_sku: string, id: string) => asked(`command to ${who(id)}`, `commands to ${who(id)}`, undefined),
    },
    app: {
      hasBearerToken: () => true,
      fetchSceneLibrary: appAnswer,
      fetchMusicLibrary: appAnswer,
      fetchDiyLibrary: appAnswer,
      fetchSkuFeatures: appAnswer,
      fetchSnapshots: appAnswer,
    },
  };
}

/** The scenes a light gets when the list was loaded come in the background. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

/**
 * The calls of the real callers for the lights A and B: the router its commands, the device manager the device list, the
 * scenes and the reachability, the state load of the start, and the live read of the diagnostics report.
 */
async function realCalls(): Promise<Reached> {
  const registry = new DeviceRegistry({ data: { devices: {} } });
  const { reached, cloud, app } = govee();
  const router = new CommandRouter(log, timers, registry);
  const dm = new DeviceManager(log, timers, registry, new DeviceIdRegistry());
  router.setCloudClient(cloud as never);
  dm.setCloudClient(cloud as never);
  dm.setApiClient(app as never);

  /**
   * One caller with every window empty, so that nothing of it waits. What it asks for is its own business.
   *
   * @param who the caller
   * @param run what it does with the limiter
   */
  const caller = async (who: string, run: (limiter: RateLimiter) => Promise<unknown>): Promise<void> => {
    const before = reached.calls.length;
    const limiter = limiterOf();
    router.setRateLimiter(limiter);
    dm.setRateLimiter(limiter);
    await run(limiter);
    await settle();
    need(reached.calls.length > before, `${who} reached Govee`);
  };

  await caller("the command", async () => {
    await router.sendCommand(A, "power", true);
    await router.sendCommand(B, "power", true);
  });
  await caller("the load", () => dm.loadFromCloud());
  await caller("the reachability check", () => dm.refreshExpiringReachability());
  const adapter = {
    log,
    cloudClient: cloud,
    deviceManager: dm,
    stateManager: { devicePrefix: (d: GoveeDevice) => `devices.${d.deviceId}` },
    deviceRegistry: registry,
    setState: () => Promise.resolve(),
    setStateChanged: () => Promise.resolve(),
  };
  await caller("the state load", limiter => loadCloudStates({ ...adapter, rateLimiter: limiter } as never));
  for (const x of ["A", "B"]) {
    const { deviceId } = x === "A" ? A : B;
    const device = dm.getDevices().find(d => d.deviceId === deviceId);
    if (!device) {
      throw new Error(`precondition: the adapter knows light ${x}`);
    }
    await caller("the refresh of a light", () => dm.refreshSceneDataForDevice(deviceId));
    await caller("the scenes of the report", () => dm.readLibrariesLive(device));
    await caller("the report", limiter =>
      makeReportSource({ ...adapter, rateLimiter: limiter } as never).readLive(deviceId),
    );
  }
  // Every kind of call arrived from one of them, so that no pot is judged empty.
  const kinds = ["A", "B"].flatMap(x => ["state of", "scenes of", "DIY scenes of", "command to"].map(k => `${k} ${x}`));
  for (const kind of ["device list", "App interface", ...kinds]) {
    need(reached.calls.includes(kind), `${kind} arrived`);
  }
  return reached;
}

/** The pots the real callers book. */
const realPots = async (): Promise<Record<Pot, Booked[]>> => (await realCalls()).pots;

/**
 * Spend calls on a pot until the limiter stops running them at once.
 *
 * @param limiter the limiter under test
 * @param lanes the pot to spend calls on
 * @param run what every call does
 */
async function drain(limiter: RateLimiter, lanes: Booked[], run = call): Promise<void> {
  for (const lane of lanes) {
    for (let i = 0; i < 200 && (await limiter.tryExecute(run, lane)); i++) {
      // the call ran at once
    }
  }
}

describe("GV-08 one pot per actor", () => {
  it("every call to Govee's cloud is booked on a pot", async () => {
    expect((await realCalls()).past).toEqual([]);
  });

  for (const spent of POTS) {
    it(`the pot of the ${spent} is its own: spent, it holds none of the others`, async () => {
      const pots = await realPots();
      const held = new Set<Pot>();
      for (const other of POTS.filter(p => p !== spent)) {
        for (const lane of pots[other]) {
          const limiter = new RateLimiter(log, timers, undefined, () => 1_000_000);
          await drain(limiter, pots[spent]);
          if (!(await limiter.tryExecute(call, lane))) {
            held.add(other);
          }
        }
      }
      expect([...held]).toEqual([]);
    });
  }

  // Govee's v2 reference, "Friendly Reminder": the device list 30 a minute per account, state and scenes 30 a minute per
  // device, control 2 a second per device with a burst of 6.
  for (const [pot, burst, perSecond] of [
    ["device list", 30, 30 / 60],
    ["reads of A", 30, 30 / 60],
    ["commands to A", 6, 2],
  ] as const) {
    it(`at once no more goes out on the ${pot} than Govee's v2 documentation allows`, async () => {
      let ran = 0;
      const limiter = new RateLimiter(log, timers, undefined, () => 1_000_000);
      await drain(limiter, (await realPots())[pot], () => Promise.resolve(void ran++));
      expect(ran).toBeLessThanOrEqual(burst);
    });

    it(`the pot of the ${pot} fills up again no faster than Govee's v2 documentation allows`, async () => {
      const lanes = (await realPots())[pot];
      let seconds = 0;
      let ran = 0;
      const limiter = new RateLimiter(log, timers, undefined, () => 1_000_000 + seconds * 1000);
      const over: string[] = [];
      for (; seconds <= 120; seconds++) {
        await drain(limiter, lanes, () => Promise.resolve(void ran++));
        const allowed = burst + perSecond * seconds;
        if (ran > allowed) {
          over.push(`${ran} calls after ${seconds} s, ${allowed} allowed`);
        }
      }
      expect(over).toEqual([]);
    });
  }

  it("a command to device B goes out while device A has commands waiting and one that never ends", async () => {
    const reached: string[] = [];
    const router = new CommandRouter(log, timers, new DeviceRegistry({ data: { devices: {} } }));
    router.setCloudClient({
      controlDevice: (_sku: string, deviceId: string) => {
        reached.push(deviceId);
        return deviceId === A.deviceId ? new Promise(() => undefined) : Promise.resolve();
      },
    } as never);
    router.setRateLimiter(new RateLimiter(log, timers, undefined, () => 1_000_000));
    for (let i = 0; i < 50; i++) {
      void router.sendCommand(A, "power", i % 2 === 0).catch(() => undefined);
    }
    void router.sendCommand(B, "power", true).catch(() => undefined);
    await new Promise(resolve => setImmediate(resolve));
    need(reached.includes(A.deviceId) && reached.length < 50, "device A has commands waiting");
    expect(reached).toContain(B.deviceId);
  });
});

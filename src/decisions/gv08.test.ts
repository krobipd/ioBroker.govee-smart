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

/** A light with a snapshot saved in the Govee app — its packets come over the App interface too. */
const WITH_SNAPSHOT: GoveeDevice = {
  ...A,
  capabilities: [
    ...A.capabilities,
    {
      type: "devices.capabilities.dynamic_scene",
      instance: "snapshot",
      parameters: { dataType: "ENUM", options: [{ name: "Evening", value: 1 }] },
    },
  ],
};

/** The pot a caller names; one that names none gets the limiter's own default. */
type Booked = CallLane | undefined;

/** The pot the running call was booked on. */
const running = new AsyncLocalStorage<{ lane: Booked }>();

/** A limiter that records the pot of every call the adapter books. */
function recording(): { limiter: RateLimiter; lanes: Booked[] } {
  const limiter = new RateLimiter(log, timers, undefined, () => 1_000_000);
  const lanes: Booked[] = [];
  const tracked = limiter.executeTracked.bind(limiter);
  limiter.executeTracked = (fn, lane, ...rest) => {
    lanes.push(lane);
    return tracked(() => running.run({ lane }, fn), lane, ...rest);
  };
  const tried = limiter.tryExecute.bind(limiter);
  limiter.tryExecute = (fn, lane, ...rest) => {
    lanes.push(lane);
    return tried(() => running.run({ lane }, fn), lane, ...rest);
  };
  return { limiter, lanes };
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

/** Govee's App interface: every call notes the pot it was booked on. */
function appInterface(): { client: unknown; lanes: Booked[] } {
  const lanes: Booked[] = [];
  const answer = (): Promise<unknown[]> => {
    lanes.push(running.getStore()?.lane);
    return Promise.resolve([]);
  };
  return {
    lanes,
    client: {
      hasBearerToken: () => true,
      fetchSceneLibrary: answer,
      fetchMusicLibrary: answer,
      fetchDiyLibrary: answer,
      fetchSkuFeatures: answer,
      fetchSnapshots: answer,
    },
  };
}

/**
 * The pots the real callers book: the router its commands, the device manager the device list, the state reads and what
 * it asks the App interface — when a light's scenes are loaded and for the diagnostics report.
 */
async function realPots(): Promise<Record<Pot, Booked[]>> {
  const empty = new DeviceRegistry({ data: { devices: {} } });
  const router = new CommandRouter(log, timers, empty);
  router.setCloudClient({ controlDevice: () => Promise.resolve() } as never);
  const commands = recording();
  router.setRateLimiter(commands.limiter);
  await router.sendCommand(A, "power", true);
  await router.sendCommand(B, "power", true);

  const cloud = {
    getDeviceState: () => Promise.resolve([]),
    getDevices: () => Promise.resolve([]),
    getScenes: () =>
      Promise.resolve({ lightScenes: [], diyScenes: [], snapshots: [{ name: "Evening", value: { id: 1 } }] }),
    getDiyScenes: () => Promise.resolve([]),
  };
  const dm = new DeviceManager(log, timers, empty, new DeviceIdRegistry());
  dm.setCloudClient(cloud as never);
  const list = recording();
  dm.setRateLimiter(list.limiter);
  await dm.loadFromCloud();
  const reads = recording();
  dm.setRateLimiter(reads.limiter);
  const devices = (dm as unknown as { devices: Map<string, GoveeDevice> }).devices;
  devices.set("A", { ...A, state: { online: true } });
  devices.set("B", { ...B, state: { online: true } });
  await dm.refreshExpiringReachability();

  const loader = new DeviceManager(log, timers, empty, new DeviceIdRegistry());
  const { sku, deviceId, name, type, capabilities } = WITH_SNAPSHOT;
  const listed = { sku, device: deviceId, deviceName: name, type, capabilities };
  loader.setCloudClient({ ...cloud, getDevices: () => Promise.resolve([listed]) } as never);
  await loader.loadFromCloud();
  const load = appInterface();
  loader.setApiClient(load.client as never);
  loader.setRateLimiter(recording().limiter);
  await loader.refreshSceneDataForDevice(deviceId);
  const report = appInterface();
  loader.setApiClient(report.client as never);
  loader.setRateLimiter(recording().limiter);
  await loader.readLibrariesLive(loader.getDevices()[0]);

  need(
    commands.lanes.length === 2 && list.lanes.length === 1 && reads.lanes.length === 2,
    "every caller booked its call",
  );
  need(load.lanes.length > 0 && report.lanes.length > 0, "the App interface was asked");
  return {
    "device list": list.lanes,
    "App interface": [...load.lanes, ...report.lanes],
    "commands to A": [commands.lanes[0]],
    "commands to B": [commands.lanes[1]],
    "reads of A": [reads.lanes[0]],
    "reads of B": [reads.lanes[1]],
  };
}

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

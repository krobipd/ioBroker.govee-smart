import { vi } from "vitest";
import { DeviceRegistry } from "../device-registry";

// device-events pulls capability-mapper → i18n → @iobroker/adapter-core,
// whose import-time controller lookup process.exits outside a js-controller.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: vi.fn((key: string) => ({ en: key })),
    translate: vi.fn((key: string) => key),
  },
}));

import {
  onCloudDataReady,
  onDeviceStateUpdate,
  onGroupMembersReady,
  onLanDeviceReady,
  onMqttSegmentEcho,
  onMusicReport,
  onProjectorReport,
  onSegmentBatchEcho,
  onTemperatureMissing,
} from "./device-events";
import type { StateDefinition } from "../capability-mapper";
import * as deviceReaper from "./device-reaper";
import type { DeviceState, GoveeDevice } from "../types";
import { createTestDevice, mockLog } from "../../../test/test-helpers";

interface Rig {
  // onDeviceStateUpdate has the widest adapter constraint (all four
  // intersected interfaces) — typing the rig against it keeps every
  // handler call in this suite assignable.
  adapter: Parameters<typeof onDeviceStateUpdate>[0];
  calls: string[];
  cloudDefs: StateDefinition[][];
  undecided: string[][];
  updates: Array<Partial<DeviceState>>;
  held: Array<Partial<DeviceState>>;
  dropdownResets: string[];
  reapCalls: number[];
  queue: Promise<void>[];
}

function makeRig(
  opts: { devices?: GoveeDevice[]; statesReady?: boolean; holdBuilds?: Array<() => Promise<void>> } = {},
): Rig {
  const calls: string[] = [];
  const cloudDefs: StateDefinition[][] = [];
  const undecided: string[][] = [];
  const updates: Array<Partial<DeviceState>> = [];
  const held: Array<Partial<DeviceState>> = [];
  const dropdownResets: string[] = [];
  const reapCalls: number[] = [];
  const queue: Promise<void>[] = [];
  const devices = opts.devices ?? [];

  const adapter = {
    log: mockLog,
    config: {},
    namespace: "govee-smart.0",
    deviceManager: {
      getDevices: () => devices,
      syncSegmentCount: (d: GoveeDevice) => d.segmentCount ?? 0,
      appApiAnswered: () => false,
    } as never,
    stateManager: {
      devicePrefix: (d: GoveeDevice) => `devices.${d.sku.toLowerCase()}`,
      // The real one chains builds per device; here it only records that the
      // build went through it and runs it.
      runDeviceBuild: (d: GoveeDevice, build: () => Promise<void>) => {
        calls.push(`runDeviceBuild:${d.deviceId}`);
        if (opts.holdBuilds) {
          // The real chain runs a build only after the previous one — held here
          // until the test lets it go.
          return new Promise<void>(resolve => opts.holdBuilds!.push(() => build().then(resolve)));
        }
        return build();
      },
      holdDeviceState: (_d: GoveeDevice, s: Partial<DeviceState>) => {
        held.push(s);
      },
      updateDeviceState: (_d: GoveeDevice, s: Partial<DeviceState>) => {
        updates.push(s);
        return Promise.resolve();
      },
      syncInfoOnline: () => {
        calls.push("syncInfoOnline");
        return Promise.resolve(false);
      },
      createInfoStates: () => {
        calls.push("createInfoStates");
        return Promise.resolve();
      },
      createLanStates: () => {
        calls.push("createLanStates");
        return Promise.resolve();
      },
      createEffectStates: (_d: GoveeDevice, account: boolean) => {
        calls.push(`createEffectStates:${account}`);
        return Promise.resolve();
      },
      createCloudStates: (_d: GoveeDevice, defs: StateDefinition[], segmentCount: number, pending: string[]) => {
        calls.push(`createCloudStates:${segmentCount}`);
        cloudDefs.push(defs);
        undecided.push(pending);
        return Promise.resolve();
      },
      migrateLegacyDiagnostics: () => {
        calls.push("migrateLegacyDiagnostics");
        return Promise.resolve();
      },
      updateDeviceTier: () => {
        calls.push("updateDeviceTier");
        return Promise.resolve();
      },
      updateGroupMembersUnreachable: () => Promise.resolve(undefined),
    } as never,
    localSnapshots: { getSnapshots: () => [{ name: "Snap" }] } as never,
    deviceRegistry: new DeviceRegistry({ data: { devices: {} } }),
    statesReady: opts.statesReady ?? false,
    stateCreationQueue: queue,
    setState: () => Promise.resolve(undefined),
    reapStaleDevices: () => {
      reapCalls.push(1);
      return Promise.resolve();
    },
    // ConnectionStateAdapter surface (updateConnectionState path)
    cloudClient: null,
    cloudWasConnected: false,
    diagnosticsLastRun: new Map<string, number>(),
    mqttClient: null,
    openapiMqttClient: null,
    lanClient: null,
    lanScanDone: false,
    cloudInitDone: false,
    appApiInitialPollDone: false,
    readyLogged: true, // checkAllReady untouched by these tests
    lastConnectionState: null,
    // GroupStateHelpersAdapter (dropdown reset reads/writes)
    getStateAsync: (id: string) => {
      // Pretend a scene dropdown is active so a reset write becomes observable.
      if (id.endsWith("scenes.light_scene")) {
        return Promise.resolve({ val: "2", ack: true } as ioBroker.State);
      }
      return Promise.resolve(null);
    },
    // GroupFanoutHandlerAdapter
    getObjectAsync: () => Promise.resolve(null),
    stateToCommand: () => null,
    sendMusicCommand: () => Promise.resolve(undefined),
  } as unknown as Parameters<typeof onDeviceStateUpdate>[0];

  // Observe dropdown resets through the shared setState.
  (adapter as { setState: unknown }).setState = (id: string, state: unknown) => {
    if ((state as { val: unknown }).val === "0") {
      dropdownResets.push(id);
    }
    return Promise.resolve();
  };

  return { adapter, calls, cloudDefs, undecided, updates, held, dropdownResets, reapCalls, queue };
}

describe("onDeviceStateUpdate", () => {
  it("mirrors the patch into the state manager", () => {
    const device = createTestDevice();
    const rig = makeRig({ devices: [device], statesReady: true });
    onDeviceStateUpdate(rig.adapter, device, { brightness: 50 });
    expect(rig.updates).toEqual([{ brightness: 50 }]);
  });

  it("before statesReady the patch is held for the release, never written and never dropped", () => {
    const device = createTestDevice();
    const rig = makeRig({ devices: [device], statesReady: false });
    onDeviceStateUpdate(rig.adapter, device, { colorRgb: null, colorTemperature: 4000 });
    expect(rig.updates).toEqual([]);
    expect(rig.held).toEqual([{ colorRgb: null, colorTemperature: 4000 }]);
  });

  it("an online flip on a Light triggers the fast syncInfoOnline path (<1s recovery, not the 20s timer)", () => {
    const device = createTestDevice(); // type light
    const rig = makeRig({ devices: [device], statesReady: true });
    onDeviceStateUpdate(rig.adapter, device, { online: true });
    expect(rig.calls).toContain("syncInfoOnline");
  });

  it("non-Light online updates do NOT call syncInfoOnline (applyOnlineCap → updateDeviceState owns it)", () => {
    const sensor = createTestDevice({ type: "devices.types.thermometer" });
    const rig = makeRig({ devices: [sensor], statesReady: true });
    onDeviceStateUpdate(rig.adapter, sensor, { online: true });
    expect(rig.calls).not.toContain("syncInfoOnline");
  });

  it("power-off resets the mode dropdowns — a device that is off cannot be 'playing Aurora'", async () => {
    const device = createTestDevice();
    const rig = makeRig({ devices: [device], statesReady: true });
    onDeviceStateUpdate(rig.adapter, device, { power: false });
    await new Promise(r => setImmediate(r));
    expect(rig.dropdownResets.some(id => id.endsWith("scenes.light_scene"))).toBe(true);
  });

  it("L11: a numeric 0 from the MQTT boundary counts as power-off too", async () => {
    const device = createTestDevice();
    const rig = makeRig({ devices: [device], statesReady: true });
    onDeviceStateUpdate(rig.adapter, device, { power: 0 as unknown as boolean });
    await new Promise(r => setImmediate(r));
    expect(rig.dropdownResets.length).toBeGreaterThan(0);
  });

  it("power-on does NOT reset dropdowns", async () => {
    const device = createTestDevice();
    const rig = makeRig({ devices: [device], statesReady: true });
    onDeviceStateUpdate(rig.adapter, device, { power: true });
    await new Promise(r => setImmediate(r));
    expect(rig.dropdownResets).toHaveLength(0);
  });

  // Audit 2026-09-12 (F7, reworked 2026-09-14): the LAN devStatus poll repeats
  // `power:false` every 30 s. The patch must keep carrying it (the datapoint
  // mirror is what corrects a value the device never took — a lost UDP
  // command), but only the TRANSITION resets the dropdowns. Paths that report
  // changes only (account push, cloud merge) pass no flag and keep resetting.
  it("a repeated power-off (no transition) still mirrors the value but does not reset the dropdowns", async () => {
    const device = createTestDevice();
    const rig = makeRig({ devices: [device], statesReady: true });
    onDeviceStateUpdate(rig.adapter, device, { power: false }, { powerFlipped: false });
    await new Promise(r => setImmediate(r));
    expect(rig.updates).toEqual([{ power: false }]);
    expect(rig.dropdownResets).toHaveLength(0);
  });

  it("a power-off transition resets the dropdowns, with and without the flag", async () => {
    const device = createTestDevice();
    const rig = makeRig({ devices: [device], statesReady: true });
    onDeviceStateUpdate(rig.adapter, device, { power: false }, { powerFlipped: true });
    await new Promise(r => setImmediate(r));
    const afterFlag = rig.dropdownResets.length;
    expect(afterFlag).toBeGreaterThan(0);
    onDeviceStateUpdate(rig.adapter, device, { power: false });
    await new Promise(r => setImmediate(r));
    expect(rig.dropdownResets.length).toBe(afterFlag * 2);
  });

  it("ignores value updates before statesReady — avoids the color_rgb start-race", () => {
    // A fast LAN devStatus arriving before createLanStates has drained the queue
    // must not write control.color_rgb onto a not-yet-created object. The next
    // poll/push re-delivers the value.
    const device = createTestDevice();
    const rig = makeRig({ devices: [device], statesReady: false });
    onDeviceStateUpdate(rig.adapter, device, { brightness: 50 });
    expect(rig.updates).toEqual([]);
  });
});

describe("onLanDeviceReady (phase 1)", () => {
  it("creates info + LAN states and queues the promise until statesReady (onReady drain-loop contract)", async () => {
    const device = createTestDevice();
    const rig = makeRig({ devices: [device], statesReady: false });
    onLanDeviceReady(rig.adapter, device, [device]);
    expect(rig.queue).toHaveLength(1);
    await Promise.all(rig.queue);
    expect(rig.calls).toEqual(expect.arrayContaining(["createInfoStates", "createLanStates"]));
    expect(rig.calls).not.toContain("createCloudStates");
  });

  it("after statesReady the promise is fire-and-forget (no unbounded queue growth)", () => {
    const device = createTestDevice();
    const rig = makeRig({ devices: [device], statesReady: true });
    onLanDeviceReady(rig.adapter, device, [device]);
    expect(rig.queue).toHaveLength(0);
  });

  it("runs its build through the state manager's per-device chain — a LAN build must not overtake a cloud build on the info channel", async () => {
    const device = createTestDevice();
    const rig = makeRig({ devices: [device], statesReady: false });
    onLanDeviceReady(rig.adapter, device, [device]);
    await Promise.all(rig.queue);
    expect(rig.calls[0]).toBe(`runDeviceBuild:${device.deviceId}`);
  });
});

describe("the effects of a light", () => {
  it("are built in both phases, and know whether a Govee account is entered", async () => {
    for (const [config, account] of [
      [{}, false],
      [{ goveeEmail: "a@b.c", goveePassword: "x" }, true],
    ] as const) {
      for (const phase of [onLanDeviceReady, onCloudDataReady]) {
        const device = createTestDevice();
        const rig = makeRig({ devices: [device], statesReady: false });
        (rig.adapter as unknown as { config: unknown }).config = config;
        phase(rig.adapter, device, [device]);
        await Promise.all(rig.queue);
        expect(rig.calls, phase.name).toContain(`createEffectStates:${account}`);
      }
    }
  });
});

describe("onCloudDataReady (phase 2)", () => {
  it("runs the full per-device pipeline: info → LAN → legacy migration → Cloud defs → tier", async () => {
    // The move of diag.tier writes the 3.2.1 object whole under info.tier — the build after it writes today's
    // definition; the build before it left the old labels on every upgraded installation (inventory upgrade suite)
    const device = createTestDevice();
    const rig = makeRig({ devices: [device], statesReady: false });
    onCloudDataReady(rig.adapter, device, [device]);
    await Promise.all(rig.queue);
    const pipeline = [
      "createInfoStates",
      "createLanStates",
      "migrateLegacyDiagnostics",
      "createCloudStates:15",
      "updateDeviceTier",
    ];
    expect(rig.calls.filter(call => pipeline.includes(call))).toEqual(pipeline);
  });

  it("runs its build through the state manager's per-device chain (the cache build and the cloud-list build must not interleave)", async () => {
    const device = createTestDevice();
    const rig = makeRig({ devices: [device], statesReady: false });
    onCloudDataReady(rig.adapter, device, [device]);
    await Promise.all(rig.queue);
    expect(rig.calls[0]).toBe(`runDeviceBuild:${device.deviceId}`);
  });

  it("gives a group with unresolved members no object tree at all", async () => {
    // An account without email + password never resolves group members
    // (loadGroupMembers bails without a bearer token). The cache path fires
    // this callback for the group on every restart, and it used to create the
    // device object, the info channel, the name and an empty members list —
    // objects a fresh install never creates, so the tree grew a shell that
    // nothing could ever fill. Measured on the object inventory: 262 objects
    // from a cold start, 266 from the same fixtures with a cache.
    const group = createTestDevice({ sku: "BaseGroup", groupMembers: undefined });
    const rig = makeRig({ devices: [group], statesReady: false });
    onCloudDataReady(rig.adapter, group, [group]);
    await Promise.all(rig.queue);
    expect(rig.calls).toEqual([]);
  });

  it("builds the tree for a group as soon as its members are there", async () => {
    const member = createTestDevice();
    const group = createTestDevice({
      sku: "BaseGroup",
      groupMembers: [{ sku: member.sku, deviceId: member.deviceId }],
    });
    const rig = makeRig({ devices: [group, member], statesReady: false });
    onCloudDataReady(rig.adapter, group, [group, member]);
    await Promise.all(rig.queue);
    expect(rig.calls).toEqual(expect.arrayContaining(["createInfoStates"]));
  });

  it("hands the tree builder the count the device manager settled — not 0, not its own guess", async () => {
    // The device manager owns device.segmentCount (syncSegmentCount); the
    // state manager only builds the tree for the number it is given. A wiring
    // slip here (0 / undefined) silently deletes every segment channel.
    const device = createTestDevice({ segmentCount: 7 });
    const rig = makeRig({ devices: [device], statesReady: false });
    onCloudDataReady(rig.adapter, device, [device]);
    await Promise.all(rig.queue);
    expect(rig.calls).toContain("createCloudStates:7");
  });

  it("feeds local snapshots into the cloud defs (snapshot_local dropdown carries the saved entries)", async () => {
    const device = createTestDevice();
    const rig = makeRig({ devices: [device], statesReady: false });
    onCloudDataReady(rig.adapter, device, [device]);
    await Promise.all(rig.queue);
    const localDef = rig.cloudDefs[0].find(d => d.id === "snapshot_local");
    expect(localDef).toBeDefined();
    expect(Object.values(localDef!.states!)).toContain("Snap");
  });

  it("derives the definitions when the build RUNS — a build queued before the scene library keeps scene_speed", async () => {
    // Until 3.1.0 the definitions were derived at the call: a build queued
    // behind another ran after the library had arrived, with the old list, and
    // its cleanup deleted scenes.scene_speed with the user's recording.
    const config = JSON.stringify([{ page: 0, defaultIndex: 2, moveIn: [242, 247, 252] }]);
    const device = createTestDevice({ sku: "H6199" });
    const held: Array<() => Promise<void>> = [];
    const rig = makeRig({ devices: [device], statesReady: false, holdBuilds: held });
    onCloudDataReady(rig.adapter, device, [device]);
    device.sceneLibrary = [{ name: "Easter", sceneCode: 11217, speedInfo: { supSpeed: true, speedIndex: 0, config } }];
    device.librariesCheckedAt = 1;
    await held[0]();
    expect(rig.cloudDefs[0].map(d => d.id)).toContain("scene_speed");
    expect(rig.undecided[0]).toEqual([]);
  });

  it("only a user without a Govee account loses the measured temperature at the build — with one it stays (GV-11)", async () => {
    for (const [goveePassword, expected] of [
      ["", [false]],
      ["secret", []],
    ] as const) {
      const device = createTestDevice({ sku: "H7131", temperatureReported: true });
      const rig = makeRig({ devices: [device], statesReady: false });
      const settled: boolean[] = [];
      Object.assign(rig.adapter, { config: { goveeEmail: "a@b.c", goveePassword } });
      Object.assign(rig.adapter.stateManager as object, {
        settleMissingTemperature: (_d: GoveeDevice, willReport: boolean) => {
          settled.push(willReport);
          return Promise.resolve();
        },
        showTemperatureUnit: () => Promise.resolve(),
      });
      onCloudDataReady(rig.adapter, device, [device]);
      await Promise.all(rig.queue);
      expect(settled).toEqual(expected);
      expect(rig.cloudDefs, "the build went on").toHaveLength(1);
    }
  });

  it("hands the cleanup what the unconfirmed scene library cannot decide yet", async () => {
    const device = createTestDevice();
    const rig = makeRig({ devices: [device], statesReady: false });
    onCloudDataReady(rig.adapter, device, [device]);
    await Promise.all(rig.queue);
    expect(rig.cloudDefs[0].map(d => d.id)).not.toContain("scene_speed");
    expect(rig.undecided[0]).toEqual(["scenes.scene_speed"]);
  });

  it("re-reaps stale devices only after the initial tree is ready (no churn during boot)", () => {
    const device = createTestDevice();
    const reap = vi.spyOn(deviceReaper, "reapStaleDevices").mockResolvedValue(undefined);
    try {
      const before = makeRig({ devices: [device], statesReady: false });
      onCloudDataReady(before.adapter, device, [device]);
      expect(reap).not.toHaveBeenCalled();

      const after = makeRig({ devices: [device], statesReady: true });
      onCloudDataReady(after.adapter, device, [device]);
      expect(reap).toHaveBeenCalledTimes(1);
      expect(reap).toHaveBeenCalledWith(after.adapter);
    } finally {
      reap.mockRestore();
    }
  });
});

describe("onTemperatureMissing (GV-11)", () => {
  it("settles in the device's build chain, and leaves a reading that arrived while it waited", async () => {
    for (const reported of [false, true]) {
      const holdBuilds: Array<() => Promise<void>> = [];
      const rig = makeRig({ statesReady: true, holdBuilds });
      const settled: boolean[] = [];
      (rig.adapter.stateManager as unknown as Record<string, unknown>).settleMissingTemperature = (
        _d: GoveeDevice,
        willReport: boolean,
      ) => {
        settled.push(willReport);
        return Promise.resolve();
      };
      const kettle = createTestDevice({ sku: "H7175" });
      onTemperatureMissing(rig.adapter, kettle, true);
      expect(settled).toEqual([]);
      expect(holdBuilds).toHaveLength(1);
      kettle.temperatureReported = reported;
      await holdBuilds[0]();
      expect(settled).toEqual(reported ? [] : [true]);
    }
  });
});

describe("onGroupMembersReady (phase 3)", () => {
  it("builds the group tree from the INTERSECTION of resolved member capabilities", async () => {
    const m1 = createTestDevice({ deviceId: "AA:01", lanIp: "10.0.0.1" });
    const m2 = createTestDevice({ deviceId: "AA:02", lanIp: "10.0.0.2" });
    const group = createTestDevice({
      sku: "BaseGroup",
      deviceId: "1311",
      lanIp: undefined,
      groupMembers: [
        { sku: m1.sku, deviceId: m1.deviceId },
        { sku: m2.sku, deviceId: m2.deviceId },
      ],
    });
    const rig = makeRig({ devices: [m1, m2, group], statesReady: false });
    onGroupMembersReady(rig.adapter, group, [m1, m2, group]);
    await Promise.all(rig.queue);
    // Both members are LAN-capable → the group gets the LAN-default control set.
    const ids = rig.cloudDefs[0].map(d => d.id);
    expect(ids).toEqual(expect.arrayContaining(["power", "brightness", "color_rgb", "color_temperature"]));
  });
});

describe("segment echo — one writer for a batch command and an AA A5 push", () => {
  function echoRig(held?: Array<() => Promise<void>>): {
    adapter: Parameters<typeof onSegmentBatchEcho>[0];
    writes: string[];
  } {
    const writes: string[] = [];
    const stored = new Map<string, unknown>();
    const write = (id: string, val: unknown): void => {
      stored.set(id, val);
      writes.push(`${id.replace("devices.h6199-0011.segments.", "")}=${String(val)}`);
    };
    const adapter = {
      log: mockLog,
      namespace: "govee-smart.0",
      deviceManager: null,
      stateManager: {
        devicePrefix: () => "devices.h6199-0011",
        runDeviceBuild: (_d: GoveeDevice, build: () => Promise<void>) => {
          if (held) {
            held.push(build);
            return Promise.resolve();
          }
          return build();
        },
      } as never,
      localSnapshots: null,
      deviceRegistry: new DeviceRegistry({ data: { devices: {} } }),
      statesReady: true,
      stateCreationQueue: [],
      setState: (id: string, state: { val: unknown }) => {
        write(id, state.val);
        return Promise.resolve();
      },
      setStateChanged: (id: string, state: { val: unknown }) => {
        if (!stored.has(id) || stored.get(id) !== state.val) {
          write(id, state.val);
        }
        return Promise.resolve();
      },
    } as unknown as Parameters<typeof onSegmentBatchEcho>[0];
    return { adapter, writes };
  }

  it("a batch echo writes colour and brightness only below the physical strip length", () => {
    const { adapter, writes } = echoRig();
    onSegmentBatchEcho(adapter, createTestDevice({ sku: "H6199", segmentCount: 2 }), {
      segments: [0, 1, 5],
      color: 0xff0000,
      brightness: 40,
    });
    expect(writes).toEqual(["0.color=#ff0000", "0.brightness=40", "1.color=#ff0000", "1.brightness=40"]);
  });

  it("a push echo writes each segment's own colour and brightness, capped the same way", () => {
    const { adapter, writes } = echoRig();
    onMqttSegmentEcho(adapter, createTestDevice({ sku: "H6199", segmentCount: 1 }), [
      { index: 0, r: 0, g: 255, b: 0, brightness: 7 },
      { index: 3, r: 0, g: 0, b: 255, brightness: 9 },
    ]);
    expect(writes).toEqual(["0.color=#00ff00", "0.brightness=7"]);
  });

  it("a push that repeats what stands writes nothing, one changed segment writes only its own value", () => {
    const { adapter, writes } = echoRig();
    const device = createTestDevice({ sku: "H6199", segmentCount: 2 });
    const push = (brightness: number): void =>
      onMqttSegmentEcho(adapter, device, [
        { index: 0, r: 255, g: 0, b: 0, brightness: 92 },
        { index: 1, r: 255, g: 0, b: 0, brightness },
      ]);
    push(92);
    writes.length = 0;
    push(92);
    expect(writes).toEqual([]);
    push(100);
    expect(writes).toEqual(["1.brightness=100"]);
  });

  it("an echo writes only what the command carried — brightness alone, colour alone", () => {
    const { adapter, writes } = echoRig();
    const device = createTestDevice({ sku: "H6199", segmentCount: 2 });
    onSegmentBatchEcho(adapter, device, { segments: [0], brightness: 55 });
    onSegmentBatchEcho(adapter, device, { segments: [1], color: 0x0000ff });
    expect(writes).toEqual(["0.brightness=55", "1.color=#0000ff"]);
  });

  it("an echo waits for the build of its device — a segment the build has yet to create gets its value after it", async () => {
    const held: Array<() => Promise<void>> = [];
    const { adapter, writes } = echoRig(held);
    onMqttSegmentEcho(adapter, createTestDevice({ sku: "H6199", segmentCount: 2 }), [
      { index: 1, r: 0, g: 255, b: 0, brightness: 7 },
    ]);
    expect(writes).toEqual([]);
    for (const build of held) {
      await build();
    }
    expect(writes).toEqual(["1.color=#00ff00", "1.brightness=7"]);
  });

  describe("a projector's report (H7073, issue #91)", () => {
    const projector = (extra: Partial<GoveeDevice> = {}): GoveeDevice =>
      createTestDevice({
        sku: "H7073",
        channels: { lan: false, mqtt: true, cloud: true },
        projectorBlock: [1, 57, 1, 1, 1, 1, 50, 1, 10, 1, 10, 100, 1, 50, 2, 0, 255, 0, 0, 0, 255],
        ...extra,
      });

    it("fills laser and aurora behind the running build", async () => {
      const held: Array<() => Promise<void>> = [];
      const { adapter, writes } = echoRig(held);
      onProjectorReport(adapter, projector());
      expect(writes).toEqual([]);
      await held[0]();
      expect(writes).toHaveLength(15);
      expect(writes).toContain("devices.h6199-0011.laser.brightness=57");
      expect(writes).toContain("devices.h6199-0011.aurora.colors=#00ff00,#0000ff");
    });

    it("writes nothing for a light whose tree has no such channels, and nothing without a report", () => {
      const { adapter, writes } = echoRig();
      onProjectorReport(adapter, projector({ channels: { lan: true, mqtt: true, cloud: false } }));
      onProjectorReport(adapter, projector({ projectorBlock: undefined }));
      expect(writes).toEqual([]);
    });
  });

  describe("a light's report of its music mode", () => {
    const strip = (): GoveeDevice =>
      createTestDevice({ sku: "H6199", channels: { lan: true, mqtt: true, cloud: true } });
    const AGO = 60_000;
    /**
     * Report `mode` 2 at 99 to a light whose dropdowns show the given values.
     *
     * @param shown Dropdown → value and how long ago it changed
     * @param lit Whether the light is on
     * @param device The light
     */
    const report = async (
      shown: Record<string, { val: string; ack?: boolean; ago: number }>,
      lit = true,
      device = strip(),
    ): Promise<string[]> => {
      const held: Array<() => Promise<void>> = [];
      const { adapter, writes } = echoRig(held);
      const now = Date.now();
      const host = {
        ...adapter,
        getStateAsync: (id: string) => {
          const s = shown[id.replace("govee-smart.0.devices.h6199-0011.", "")];
          return Promise.resolve(s ? { val: s.val, ack: s.ack ?? true, ts: now - s.ago, lc: now - s.ago } : null);
        },
      };
      onMusicReport(host as never, device, { mode: "2", sensitivity: 99, lit });
      for (const build of held) {
        await build();
      }
      return writes.map(w => w.replace(/^(govee-smart\.0\.)?devices\.h6199-0011\./, ""));
    };

    it("confirms the mode and the sensitivity it carries", async () => {
      expect(await report({ "music.music_mode": { val: "2", ack: false, ago: 2100 } })).toEqual([
        "music.music_sensitivity=99",
        "music.music_mode=2",
      ]);
    });

    it("a mode started in the Govee app ends a scene chosen before it, not one chosen in the last moment", async () => {
      const none = { val: "0", ago: AGO };
      expect(await report({ "music.music_mode": none, "scenes.light_scene": { val: "4", ago: AGO } })).toEqual([
        "music.music_sensitivity=99",
        "music.music_mode=2",
        "scenes.light_scene=0",
      ]);
      expect(await report({ "music.music_mode": none, "scenes.light_scene": { val: "4", ago: 500 } })).toEqual([
        "music.music_sensitivity=99",
        "music.music_mode=2",
      ]);
    });

    it("a mode started in the Govee app ends every other mode selection (K17)", async () => {
      const others = ["scenes.light_scene", "scenes.diy_scene", "snapshots.snapshot_cloud", "snapshots.snapshot_local"];
      const shown = Object.fromEntries(others.map(o => [o, { val: "3", ago: AGO }]));
      const writes = await report({ "music.music_mode": { val: "0", ago: AGO }, ...shown });
      expect(writes.filter(w => !w.startsWith("music.")).sort()).toEqual(others.map(o => `${o}=0`).sort());
    });

    it("a light that is off runs no mode: --- stays, a chosen mode is confirmed all the same", async () => {
      expect(await report({ "music.music_mode": { val: "0", ago: AGO } }, false)).toEqual([
        "music.music_sensitivity=99",
      ]);
      expect(await report({ "music.music_mode": { val: "2", ack: false, ago: 2100 } }, false)).toContain(
        "music.music_mode=2",
      );
    });

    it("a packet that crosses the end of the mode does not bring it back", async () => {
      expect(await report({ "music.music_mode": { val: "0", ago: 500 } })).toEqual(["music.music_sensitivity=99"]);
    });

    it("writes nothing for a light the LAN search alone knows", async () => {
      const lanOnly = createTestDevice({ sku: "H6199", channels: { lan: true, mqtt: true, cloud: false } });
      expect(await report({}, true, lanOnly)).toEqual([]);
    });
  });

  it("an unknown strip length drops every index", () => {
    const { adapter, writes } = echoRig();
    onSegmentBatchEcho(adapter, createTestDevice({ sku: "H6199", segmentCount: 0, capabilities: [] }), {
      segments: [0],
      brightness: 10,
    });
    expect(writes).toEqual([]);
  });
});

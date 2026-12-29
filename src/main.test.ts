import { vi, type Mock } from "vitest";
import type * as HttpClient from "./lib/http-client";

type HttpClientModule = typeof HttpClient;
import * as os from "node:os";
import * as fsReal from "node:fs";
import * as pathReal from "node:path";

// ---------------------------------------------------------------------------
// adapter-core stub — must be installed BEFORE main is imported, otherwise the
// real module calls process.exit outside a js-controller. Mirrors the fleet
// harness (reference_orchestration_test_harness): a minimal Adapter base class
// carrying an in-memory object/state store, so the REAL StateManager /
// DeviceManager / SkuCache / LocalSnapshotStore can run against it. Only the
// network-facing collaborators are replaced via main.ts's factory seams.
// ---------------------------------------------------------------------------
// Made in beforeAll, not at import: a run whose filter selects no test here still imports the file but skips
// every hook, so a directory made at import was never removed (one empty dir per filtered run, 2026-10-15).
let tmpRoot = "";
beforeAll(() => {
  tmpRoot = fsReal.mkdtempSync(pathReal.join(os.tmpdir(), "govee-main-test-"));
});
/**
 * Instance data directory handed to the adapter, swapped per setup() call.
 * Every test gets a fresh one: the SKU cache and the credentials file live
 * here, so a shared directory would let one test's leftovers change another
 * test's outcome — invisible in a green run, and it makes the mutation matrix
 * non-reproducible (a mutation reads as caught or survived by test order).
 */
let dataDirName = "instance-0";
/** Absolute path of the data dir the CURRENT test is using. */
function currentDataDir(): string {
  return pathReal.join(tmpRoot, dataDirName);
}
let dataDirSeq = 0;

// The app-version lookup (connection-state.refreshLiveAppVersion) calls the
// module-level httpsRequest with no seam, and onReady fires it on every start.
// Wrapped in a spy so the daily timer's body can be asserted (it is the only
// way to see WHICH request that callback makes). The spy answers the iTunes
// lookup itself: until 2026-09-14 it passed through to the real transport,
// and every setupReady() — fifty-odd per run, times nine CI jobs — opened a
// real HTTPS connection to Apple. Every other URL still passes through (none
// is expected; the afterAll below proves it), so a leak shows up as a failure
// and never as a request that left the machine.
// vi.hoisted: the mock factory below is hoisted above the imports and must not
// touch a module-level const that is still in its temporal dead zone.
const { ITUNES_LOOKUP, httpsRequestUrls } = vi.hoisted(() => ({
  ITUNES_LOOKUP: "https://itunes.apple.com/lookup",
  /** Every URL the spy saw, checked at the end: nothing but the iTunes lookup. */
  httpsRequestUrls: [] as string[],
}));
vi.mock("./lib/http-client", async importOriginal => {
  const actual = await importOriginal<HttpClientModule>();
  const spy = vi.fn((options: { url: string }) => {
    httpsRequestUrls.push(String(options.url));
    if (String(options.url).startsWith(ITUNES_LOOKUP)) {
      return Promise.resolve({ value: { resultCount: 1, results: [{ version: "6.9.99" }] }, statusCode: 200 });
    }
    return actual.httpsRequest(options as never);
  });
  return { ...actual, httpsRequest: spy };
});

vi.mock("@iobroker/adapter-core", () => {
  class Adapter {
    // info/warn/error stay the spies the tests read: the diagnostics log ring (plan G2) wraps every level, and a
    // wrapped spy is no spy any more. Its own tests are the master's; here only the wiring counts.
    public log = Object.defineProperties(
      { silly: vi.fn(), debug: vi.fn() },
      Object.fromEntries(
        (["info", "warn", "error"] as const).map(level => {
          const spy = vi.fn();
          return [level, { get: () => spy, set: () => undefined, enumerable: true }];
        }),
      ),
    ) as { silly: Mock; debug: Mock; info: Mock; warn: Mock; error: Mock };
    public namespace = "govee-smart.0";
    /** adapter-core sets it from the options — the scope of the adapter's notifications. */
    public name = "govee-smart";
    public adapterDir = "/tmp/govee-adapter";
    public version = "2.25.0";
    public config: Record<string, unknown> = {};
    /** In-memory object store — the real StateManager writes here. */
    public objects = new Map<string, Record<string, unknown>>();
    /** In-memory state store. */
    public states = new Map<string, { val: unknown; ack: boolean }>();
    /** meta.user file store used by LocalSnapshotStore. */
    public files = new Map<string, string>();
    /** Rooms and functions by full id — what the id move carries along. */
    public enums = new Map<string, Record<string, unknown>>();
    public on = vi.fn();
    public subscribeStatesAsync = vi.fn(async () => {});
    public sendTo = vi.fn();
    public registerNotification = vi.fn(async () => {});
    /** js-controller ends the process here; the test records the end instead. */
    public terminate = vi.fn();
    public setInterval = vi.fn(() => ({}));
    public clearInterval = vi.fn();
    public setTimeout = vi.fn(() => ({}));
    public clearTimeout = vi.fn();
    public delay = vi.fn(async () => {});
    public encrypt = (v: string): string => `enc:${v}`;
    public decrypt = (v: string): string => (v.startsWith("enc:") ? v.slice(4) : v);

    public setState = vi.fn((id: string, state: unknown) => {
      const s = state as { val?: unknown; ack?: boolean };
      this.states.set(id.replace(`${this.namespace}.`, ""), { val: s?.val, ack: s?.ack === true });
      return Promise.resolve();
    });
    public setStateAsync = this.setState;
    public setStateChangedAsync = vi.fn((id: string, state: unknown) => {
      const s = state as { val?: unknown; ack?: boolean };
      this.states.set(id.replace(`${this.namespace}.`, ""), { val: s?.val, ack: s?.ack === true });
      return Promise.resolve();
    });
    public getStateAsync = vi.fn((id: string) =>
      Promise.resolve(structuredClone(this.states.get(id.replace(`${this.namespace}.`, "")) ?? null)),
    );
    public getState = this.getStateAsync;
    public extendObject = vi.fn((id: string, obj: Record<string, unknown>) => {
      const key = id.replace(`${this.namespace}.`, "");
      const existing = this.objects.get(key) ?? {};
      // js-controller deep-merges `common` and `native` alike.
      this.objects.set(key, {
        ...existing,
        ...obj,
        common: { ...(existing.common ?? {}), ...(obj.common ?? {}) },
        native: { ...(existing.native ?? {}), ...(obj.native ?? {}) },
      });
      return Promise.resolve();
    });
    public extendObjectAsync = this.extendObject;
    public setObjectNotExistsAsync = vi.fn((id: string, obj: Record<string, unknown>) => {
      const key = id.replace(`${this.namespace}.`, "");
      if (!this.objects.has(key)) {
        this.objects.set(key, obj);
      }
      return Promise.resolve();
    });
    public getObjectAsync = vi.fn((id: string) =>
      Promise.resolve(structuredClone(this.objects.get(id.replace(`${this.namespace}.`, "")) ?? null)),
    );
    public delObjectAsync = vi.fn((id: string, opts?: { recursive?: boolean }) => {
      const key = id.replace(`${this.namespace}.`, "");
      if (opts?.recursive) {
        for (const k of [...this.objects.keys()]) {
          if (k === key || k.startsWith(`${key}.`)) {
            this.objects.delete(k);
          }
        }
      } else {
        this.objects.delete(key);
      }
      return Promise.resolve();
    });
    /** One object by full id — like js-controller: the object, its value and its enum entries go. */
    public delForeignObjectAsync = vi.fn((id: string) => {
      const key = id.replace(`${this.namespace}.`, "");
      this.objects.delete(key);
      this.states.delete(key);
      for (const e of this.enums.values()) {
        const common = (e as { common?: { members?: string[] } }).common;
        if (Array.isArray(common?.members)) {
          common.members = common.members.filter(m => m !== id);
        }
      }
      return Promise.resolve();
    });
    /** Every own object between two full ids, both included, sorted — js-controller's object list. */
    public getObjectListAsync = vi.fn((p: { startkey: string; endkey: string }) => {
      const rows = [...this.objects]
        .map(([k, v]) => ({ id: `${this.namespace}.${k}`, value: structuredClone(v) }))
        .filter(row => row.id >= p.startkey && row.id <= p.endkey)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return Promise.resolve({ rows });
    });
    /** A recording instance answers `deleteAll` like history, sql and influxdb. */
    public sendToAsync = vi.fn(() => Promise.resolve({ success: true }));
    public delStateAsync = vi.fn((id: string) => {
      this.states.delete(id.replace(`${this.namespace}.`, ""));
      return Promise.resolve();
    });
    public getObjectViewAsync = vi.fn((_d: string, type: string, p: { startkey: string; endkey: string }) => {
      const prefix = p.startkey.replace(`${this.namespace}.`, "");
      const rows: Array<{ id: string; value: unknown }> = [];
      for (const [k, v] of this.objects) {
        if (k.startsWith(prefix) && (v as { type?: string }).type === type) {
          rows.push({ id: `${this.namespace}.${k}`, value: structuredClone(v) });
        }
      }
      return Promise.resolve({ rows });
    });
    /** One object by full id: an enum, an own object, or the bare instance object. */
    public getForeignObjectAsync = vi.fn((id: string): Promise<unknown> => {
      if (id.startsWith("enum.")) {
        return Promise.resolve(structuredClone(this.enums.get(id) ?? null));
      }
      return Promise.resolve(
        id.startsWith(`${this.namespace}.`)
          ? structuredClone(this.objects.get(id.slice(this.namespace.length + 1)) ?? null)
          : { native: {} },
      );
    });
    /**
     * Own objects of one kind for `<namespace>.*` — like js-controller, a read without a type returns
     * states only (`type || "state"`); the enums come from their own map, no aliases exist here.
     */
    public getForeignObjectsAsync = vi.fn((pattern: string, type?: string) => {
      const out: Record<string, unknown> = {};
      if (pattern === "enum.*" && type === "enum") {
        return Promise.resolve(structuredClone(Object.fromEntries(this.enums)));
      }
      if (pattern === `${this.namespace}.*`) {
        for (const [k, v] of this.objects) {
          if ((v as { type?: string }).type === (type ?? "state")) {
            out[`${this.namespace}.${k}`] = structuredClone(v);
          }
        }
      }
      return Promise.resolve(out);
    });
    /** Every own object by full id — folders, devices, channels and states, as js-controller reads them. */
    public getAdapterObjectsAsync = vi.fn(() => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of this.objects) {
        if (["folder", "device", "channel", "state"].includes((v as { type?: string }).type ?? "")) {
          out[`${this.namespace}.${k}`] = structuredClone(v);
        }
      }
      return Promise.resolve(out);
    });
    // one bulk read of the instance's own states (relative pattern, like the controller)
    public getStatesAsync = vi.fn((pattern: string) => this.getForeignStatesAsync(`${this.namespace}.${pattern}`));
    /** By pattern the states that match, by a list every id asked for — null for one without a value. */
    public getForeignStatesAsync = vi.fn((pattern: string | string[]) => {
      if (Array.isArray(pattern)) {
        const own = (id: string): string => id.slice(this.namespace.length + 1);
        return Promise.resolve(
          Object.fromEntries(pattern.map(id => [id, structuredClone(this.states.get(own(id)) ?? null)])),
        );
      }
      const prefix = pattern.replace(/\*$/, "").replace(`${this.namespace}.`, "");
      const out: Record<string, unknown> = {};
      for (const [k, v] of this.states) {
        if (k.startsWith(prefix)) {
          out[`${this.namespace}.${k}`] = structuredClone(v);
        }
      }
      return Promise.resolve(out);
    });
    public setForeignObject = vi.fn((id: string, obj: Record<string, unknown>) => {
      if (id.startsWith(`${this.namespace}.`)) {
        this.objects.set(id.slice(this.namespace.length + 1), structuredClone(obj));
      } else if (id.startsWith("enum.")) {
        this.enums.set(id, structuredClone(obj));
      }
      return Promise.resolve();
    });
    /** Merges into own objects like `extendObject`; the instance object stays a recorded call only. */
    public extendForeignObjectAsync = vi.fn(async (id: string, obj: Record<string, unknown>) => {
      if (id.startsWith(`${this.namespace}.`)) {
        await this.extendObject(id, obj);
      }
    });
    public setForeignStateAsync = vi.fn((id: string, state: unknown) => this.setState(id, state));
    public readDirAsync = vi.fn(() => Promise.resolve([] as { file: string; isDir: boolean }[]));
    public readFileAsync = vi.fn((_meta: string, name: string) => {
      const f = this.files.get(name);
      if (f === undefined) {
        return Promise.reject(new Error("not found"));
      }
      return Promise.resolve({ file: f });
    });
    public writeFileAsync = vi.fn((_meta: string, name: string, data: string | Buffer) => {
      this.files.set(name, typeof data === "string" ? data : data.toString("utf-8"));
      return Promise.resolve();
    });
    public delFileAsync = vi.fn((_meta: string, name: string) => {
      this.files.delete(name);
      return Promise.resolve();
    });
    constructor(_opts: unknown) {}
  }
  return {
    Adapter,
    getAbsoluteInstanceDataDir: () => pathReal.join(tmpRoot, dataDirName),
    I18n: {
      init: vi.fn(async () => {}),
      getTranslatedObject: (k: string) => ({ en: k }),
      translate: (k: string, ...args: (string | number)[]) => (args.length > 0 ? `${k}:${args.join(",")}` : k),
    },
  };
});

import * as mainModule from "./main";
import { CLOUD_LIMITS, LAN_STATUS_REFRESH_MS, STALE_DEVICE_CLEANUP_DELAY_MS } from "./lib/timing-constants";
import { CloudControlRejected } from "./lib/govee-cloud-client";
import * as connectionState from "./lib/handlers/connection-state";
import * as cloudRetryHandler from "./lib/handlers/cloud-retry-handler";
import { applyManualSegments } from "./lib/handlers/state-change-router";
import {
  applyCloudCapabilities,
  writeCloudStateValues,
  type CloudStateLoaderAdapter,
} from "./lib/handlers/cloud-state-loader";
import { StateManager } from "./lib/state-manager";
import * as cloudCredsModule from "./lib/handlers/cloud-creds-handler";
import type { DeviceManager } from "./lib/device-manager";
import type { CloudStateCapability, GoveeDevice } from "./lib/types";
import { httpsRequest } from "./lib/http-client";
import type { CallGate } from "./lib/call-gate";
import { deriveGoveeClientId } from "./lib/govee-constants";

// main.ts exports nothing by name (compact mode needs a callable module.exports); the class rides on the factory.
const { GoveeAdapter } = mainModule as unknown as { GoveeAdapter: new () => ioBroker.Adapter };
type GoveeAdapter = ioBroker.Adapter;

beforeEach(() => {
  // Fresh instance data dir per test — see dataDirName above. Done here (not in
  // setup()) so a test can seed its cache BEFORE the adapter starts.
  dataDirName = `instance-${++dataDirSeq}`;
  fsReal.mkdirSync(currentDataDir(), { recursive: true });
});

afterAll(() => {
  fsReal.rmSync(tmpRoot, { recursive: true, force: true });
  // The unit suite is hermetic: the only request main.ts makes outside its
  // client seams is the iTunes lookup, and the spy answers that one itself.
  const foreign = httpsRequestUrls.filter(u => !u.startsWith(ITUNES_LOOKUP));
  expect(foreign, "httpsRequest reached a URL the spy does not answer").toEqual([]);
  expect(httpsRequestUrls.length, "the iTunes lookup runs on every start").toBeGreaterThan(0);
});

/** Minimal fakes for the network collaborators main.ts builds via its seams. */
interface Fakes {
  lan: {
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    requestStatus: ReturnType<typeof vi.fn>;
    setSendHook: ReturnType<typeof vi.fn>;
    setStatusRecordHook: ReturnType<typeof vi.fn>;
    setScanRecordHook: ReturnType<typeof vi.fn>;
    getDiagSnapshot: ReturnType<typeof vi.fn>;
    isListening: ReturnType<typeof vi.fn>;
    limitMemory: ReturnType<typeof vi.fn>;
    rememberLimits: ReturnType<typeof vi.fn>;
    setDiscovery: ReturnType<typeof vi.fn>;
    setTypedAddress: ReturnType<typeof vi.fn>;
    typedAddressOf: ReturnType<typeof vi.fn>;
    typedAddressList: ReturnType<typeof vi.fn>;
    rememberAccountAddress: ReturnType<typeof vi.fn>;
    forgetDevice: ReturnType<typeof vi.fn>;
    probe: ReturnType<typeof vi.fn>;
    /** The addresses entered per device id, as the fake holds them. */
    typed: Map<string, string>;
    onInterfaceError: ((m: string) => void) | null;
    onListenPortBusy: ((m: string) => void) | null;
    onListenReady: (() => void) | null;
    /** Captured (onDiscovery, onStatus, intervalMs, iface) from start(). */
    startArgs: unknown[];
  };
  mqtt: Record<string, ReturnType<typeof vi.fn>> & { connected: boolean };
  openapi: Record<string, ReturnType<typeof vi.fn>> & { connected: boolean };
  cloud: Record<string, ReturnType<typeof vi.fn>>;
  api: Record<string, ReturnType<typeof vi.fn>>;
  limiter: Record<string, ReturnType<typeof vi.fn>>;
  /** Args each factory was called with — proves the wiring passes the config through. */
  calls: { mqtt: unknown[][]; cloud: unknown[][]; openapi: unknown[][]; limiter: unknown[][]; lan: unknown[][] };
}

/**
 * Typed access to the private fields/methods the orchestration tests drive.
 *
 * @param adapter Adapter instance under test
 */
function internalOf(adapter: GoveeAdapter): {
  objects: Map<string, Record<string, unknown>>;
  states: Map<string, { val: unknown; ack: boolean }>;
  files: Map<string, string>;
  enums: Map<string, Record<string, unknown>>;
  config: Record<string, unknown>;
  log: Record<"silly" | "debug" | "info" | "warn" | "error", ReturnType<typeof vi.fn>>;
  extendObject: ReturnType<typeof vi.fn>;
  namespace: string;
  deviceManager: { getDevices(): GoveeDevice[]; [k: string]: unknown } | null;
  skuCache: unknown;
  stateManager: {
    devicePrefix(d: GoveeDevice): string;
    markAllOffline(): Promise<string[]>;
    markAllOfflineAtStop(): Promise<string[]>;
    writeDeviceRollup(): Promise<{ total: number; online: number }>;
    [k: string]: unknown;
  } | null;
  lanClient: unknown;
  mqttClient: unknown;
  openapiMqttClient: unknown;
  cloudClient: unknown;
  rateLimiter: unknown;
  channelStatus: { lan: string; cloud: string; mqtt: string; openapi: string };
  lanScanDone: boolean;
  statesReady: boolean;
  cloudInitDone: boolean;
  appApiInitialPollDone: boolean;
  stateCreationQueue: Promise<void>[];
  readyLogged: boolean;
  cloudWasConnected: boolean;
  unloading: boolean;
  setState: ReturnType<typeof vi.fn>;
  setStateChangedAsync: ReturnType<typeof vi.fn>;
  getStateAsync: ReturnType<typeof vi.fn>;
  setInterval: ReturnType<typeof vi.fn>;
  clearInterval: ReturnType<typeof vi.fn>;
  setTimeout: ReturnType<typeof vi.fn>;
  clearTimeout: ReturnType<typeof vi.fn>;
  sendTo: ReturnType<typeof vi.fn>;
  onReady: () => Promise<void>;
  onUnload: (cb: () => void) => void;
  clearStopInstanceFlag: () => Promise<boolean>;
  getForeignObjectAsync: ReturnType<typeof vi.fn>;
  extendForeignObjectAsync: ReturnType<typeof vi.fn>;
  localSnapshots: { getSnapshots(sku: string, deviceId: string): unknown[] } | null;
  readDirAsync: ReturnType<typeof vi.fn>;
  writeFileAsync: ReturnType<typeof vi.fn>;
  delFileAsync: ReturnType<typeof vi.fn>;
  delObjectAsync: ReturnType<typeof vi.fn>;
  onStateChange: (id: string, s: unknown) => Promise<void>;
  onMessage: (obj: unknown) => void;
  handlerHost: Parameters<typeof cloudRetryHandler.syncDevicesManually>[0];
  buildMessageRouterHost: () => Record<string, unknown>;
} {
  return adapter as unknown as ReturnType<typeof internalOf>;
}

/**
 * Let fire-and-forget promise chains settle.
 *
 * @param times How many macrotask turns to wait
 */
async function settle(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) {
    await new Promise(r => setImmediate(r));
  }
}

function makeDevice(o: Partial<GoveeDevice> = {}): GoveeDevice {
  return {
    sku: "H6172",
    deviceId: "AA:BB:CC:DD:EE:11",
    name: "Strip",
    type: "devices.types.light",
    capabilities: [],
    scenes: [],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    // Evidence, not just the flag — every consumer asks the resolver now, and
    // a bare `online: true` describes a device no production path can build.
    // Overriding `state` replaces this wholesale and so yields a genuinely
    // unreachable device, which is what the "Offline" fixtures below mean.
    state: { online: true, cloudReportedOnline: true, cloudReportedOnlineAt: Date.now() },
    channels: { lan: false, mqtt: false, cloud: false },
    ...o,
  };
}

/**
 * Build an adapter with fake network collaborators + a config.
 *
 * @param configOverrides Instance settings that replace the defaults
 */
function setup(configOverrides: Record<string, unknown> = {}): { adapter: GoveeAdapter; f: Fakes } {
  const adapter = new GoveeAdapter();
  const i = internalOf(adapter);
  Object.assign(i.config, { port: 4002, bind: "" }, configOverrides);

  const calls: Fakes["calls"] = { mqtt: [], cloud: [], openapi: [], limiter: [], lan: [] };
  const lan: Fakes["lan"] = {
    start: vi.fn((...args: unknown[]) => {
      lan.startArgs = args;
    }),
    stop: vi.fn(),
    requestStatus: vi.fn(),
    setSendHook: vi.fn(),
    setStatusRecordHook: vi.fn(),
    setScanRecordHook: vi.fn(),
    getDiagSnapshot: vi.fn(() => ({ seenDeviceIps: [], lastCommandSentMs: {} })),
    isListening: vi.fn(() => true),
    limitMemory: vi.fn(() => ({})),
    rememberLimits: vi.fn(),
    setDiscovery: vi.fn(),
    setTypedAddress: vi.fn((deviceId: string, ip: string | null) => {
      if (ip === null) {
        lan.typed.delete(deviceId);
      } else {
        lan.typed.set(deviceId, ip);
      }
    }),
    typedAddressOf: vi.fn((deviceId: string) => lan.typed.get(deviceId)),
    typedAddressList: vi.fn(() => [...lan.typed].map(([deviceId, ip]) => ({ deviceId, ip }))),
    rememberAccountAddress: vi.fn(),
    forgetDevice: vi.fn((deviceId: string) => lan.typed.delete(deviceId)),
    probe: vi.fn(() => Promise.resolve({ kind: "silent" })),
    typed: new Map(),
    onInterfaceError: null,
    onListenPortBusy: null,
    onListenReady: null,
    startArgs: [],
  };
  const mqtt = Object.assign(
    {
      connect: vi.fn(async () => {}),
      disconnect: vi.fn(),
      setPacketHook: vi.fn(),
      setOnAccountCall: vi.fn(),
      setVerificationCode: vi.fn(),
      setOnVerificationConsumed: vi.fn(),
      setOnVerificationFailed: vi.fn(),
      setOnAuthFailed: vi.fn(),
      setOnLoginBlocked: vi.fn(),
      setPersistedCredentials: vi.fn(),
      setLoginWait: vi.fn(),
      enableProbeMode: vi.fn(),
      setOnCredentialsRefresh: vi.fn(),
      getFailureReason: vi.fn(() => null),
      getFailureKey: vi.fn(() => null),
      requestStatus: vi.fn(() => true),
      limitMemory: vi.fn(() => ({})),
      rememberLimits: vi.fn(),
    },
    { connected: false },
  );
  const openapi = Object.assign(
    { connect: vi.fn(), disconnect: vi.fn(), limitMemory: vi.fn(() => ({})), rememberLimits: vi.fn() },
    { connected: false },
  );
  const cloud = {
    getDevices: vi.fn(() => Promise.resolve([])),
    getDeviceState: vi.fn(() => Promise.resolve([])),
    setResponseHook: vi.fn(),
    setContactHook: vi.fn(),
    getFailureReason: vi.fn(() => null),
    getFailureCategory: vi.fn(() => null),
    getLastRateLimit: vi.fn(() => null),
  };
  const api = {
    setEmail: vi.fn(),
    setBearerToken: vi.fn(),
    hasBearerToken: vi.fn(() => false),
    fetchDeviceList: vi.fn(() => Promise.resolve([])),
    fetchGroupMembers: vi.fn(() => Promise.resolve([])),
  };
  const limiter = {
    start: vi.fn(),
    stop: vi.fn(),
    tryExecute: vi.fn(async (fn: () => Promise<void>) => {
      await fn();
      return true;
    }),
    executeTracked: vi.fn(async (fn: () => Promise<void>) => fn()),
    getUsageSnapshot: vi.fn(() => null),
    remember: vi.fn(),
    memory: vi.fn(() => ({ lanes: {} })),
  };

  const seams = adapter as unknown as Record<string, unknown>;
  seams.makeLanClient = (...args: unknown[]) => {
    calls.lan.push(args);
    return lan;
  };
  seams.makeMqttClient = (...args: unknown[]) => {
    calls.mqtt.push(args);
    return mqtt;
  };
  seams.makeOpenapiMqttClient = (...args: unknown[]) => {
    calls.openapi.push(args);
    return openapi;
  };
  seams.makeCloudClient = (...args: unknown[]) => {
    calls.cloud.push(args);
    return cloud;
  };
  seams.makeApiClient = () => api;
  seams.makeRateLimiter = (...args: unknown[]) => {
    calls.limiter.push(args);
    return limiter;
  };

  return { adapter, f: { lan, mqtt, openapi, cloud, api, limiter, calls } as unknown as Fakes };
}

async function setupReady(configOverrides: Record<string, unknown> = {}): Promise<{ adapter: GoveeAdapter; f: Fakes }> {
  const ctx = setup(configOverrides);
  await internalOf(ctx.adapter).onReady();
  return ctx;
}

// ===========================================================================
describe("GoveeAdapter onReady — channel wiring", () => {
  it("LAN-only start: no cloud, no MQTT, LAN listener armed", async () => {
    const { adapter, f } = await setupReady();
    const i = internalOf(adapter);
    expect(f.lan.start).toHaveBeenCalledTimes(1);
    expect(i.cloudClient).toBeNull();
    expect(i.mqttClient).toBeNull();
    expect(i.openapiMqttClient).toBeNull();
    // "n/a" = channel not configured at all; only "on"/"off" are flipped by
    // the connection-state pass. LAN is always configured, so it is "off"
    // (no device discovered yet), never "n/a" — see the next test for "on".
    expect(i.channelStatus).toEqual({ lan: "off", cloud: "n/a", mqtt: "n/a", openapi: "n/a" });
    expect(i.log.info).toHaveBeenCalledWith(expect.stringContaining("Starting (LAN)"));
  });

  it("a discovered online device flips the LAN channel to on", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    expect(i.channelStatus.lan).toBe("off");
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set(
      "H6172_aabbccddee11",
      // A discovered LAN light carries the reply stamp — reachability for this
      // kind is the LAN reply, not a remembered boolean.
      makeDevice({ lanIp: "10.0.0.5", lastLanReplyAt: Date.now(), state: { online: true } }),
    );
    connectionState.updateConnectionState(
      adapter as unknown as Parameters<typeof connectionState.updateConnectionState>[0],
    );
    expect(i.channelStatus.lan).toBe("on");
    expect(i.states.get("info.connection")).toEqual({ val: true, ack: true });
    // All devices offline → the indicator must drop, LAN stack running or not.
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set(
      "H6172_aabbccddee11",
      // Silent for longer than the freshness window → unreachable.
      makeDevice({ lanIp: "10.0.0.5", lastLanReplyAt: undefined, state: { online: false } }),
    );
    connectionState.updateConnectionState(
      adapter as unknown as Parameters<typeof connectionState.updateConnectionState>[0],
    );
    // channelStatus.lan tracks "LAN produced devices", not their online state —
    // it stays "on". The indicator follows the devices and drops to false.
    expect(i.channelStatus.lan).toBe("on");
    expect(i.states.get("info.connection")).toEqual({ val: false, ack: true });
  });

  it("with an API key: cloud + cloud-events + rate limiter come up, budget passed through", async () => {
    const { adapter, f } = await setupReady({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(adapter);
    expect(i.cloudClient).not.toBeNull();
    expect(i.openapiMqttClient).not.toBeNull();
    expect(f.limiter.start).toHaveBeenCalled();
    // The per-actor budget of the v2 docs (2026-07-06) with margin — one object, not two numbers.
    expect(f.calls.limiter[0][2]).toEqual(CLOUD_LIMITS);
    // The fake cloud client comes up → the channel must report "on".
    expect(i.channelStatus.cloud).toBe("on");
    expect(i.log.info).toHaveBeenCalledWith(expect.stringContaining("Starting (LAN, Cloud)"));
  });

  it("every limiter remembers what the previous process left in the data folder, before its first call", async () => {
    // a restart within a window must not hand a counterpart a second window's worth (Werkbank round 171)
    const lane = (ends: number[]): Record<string, { seconds: number; ends: number[] }> => ({
      "x|0|account": { seconds: 60, ends },
    });
    fsReal.mkdirSync(currentDataDir(), { recursive: true });
    fsReal.writeFileSync(
      pathReal.join(currentDataDir(), "rate-limits.json"),
      JSON.stringify({ limiter: lane([1]), gate: lane([2]), lan: lane([3]), broker: lane([4]), events: lane([5]) }),
    );
    const ctx = setup({ apiKey: "12345678-1234-1234-1234-123456789abc", goveeEmail: "a@b.c", goveePassword: "pw" });
    const i = internalOf(ctx.adapter);
    const gate = (i as unknown as { callGate: { remember: (m: unknown) => void } }).callGate;
    const gateRemember = vi.spyOn(gate, "remember");
    await i.onReady();
    const { f } = ctx;
    expect(f.limiter.remember).toHaveBeenCalledWith(lane([1]));
    expect(gateRemember).toHaveBeenCalledWith(lane([2]));
    expect(f.lan.rememberLimits).toHaveBeenCalledWith(lane([3]));
    expect(f.mqtt.rememberLimits).toHaveBeenCalledWith(lane([4]));
    expect(f.openapi.rememberLimits).toHaveBeenCalledWith(lane([5]));
    expect(f.limiter.remember.mock.invocationCallOrder[0]).toBeLessThan(f.limiter.start.mock.invocationCallOrder[0]);
    expect(f.lan.rememberLimits.mock.invocationCallOrder[0]).toBeLessThan(f.lan.start.mock.invocationCallOrder[0]);
    expect(f.mqtt.rememberLimits.mock.invocationCallOrder[0]).toBeLessThan(f.mqtt.connect.mock.invocationCallOrder[0]);
    expect(f.openapi.rememberLimits.mock.invocationCallOrder[0]).toBeLessThan(
      f.openapi.connect.mock.invocationCallOrder[0],
    );
  });

  it("account credentials are trimmed before the MQTT login (issue #39)", async () => {
    // A stray space in the settings must NOT start a login with junk data.
    const blank = await setupReady({ goveeEmail: "   ", goveePassword: "  " });
    expect(internalOf(blank.adapter).mqttClient).toBeNull();
    expect(blank.f.calls.mqtt).toHaveLength(0);

    const real = await setupReady({ goveeEmail: "a@b.c", goveePassword: "pw" });
    expect(internalOf(real.adapter).mqttClient).not.toBeNull();
    expect(real.f.calls.mqtt[0].slice(0, 2)).toEqual(["a@b.c", "pw"]);
  });

  it("a pasted trailing space in the e-mail is stripped before the login, the password is not", async () => {
    // The admin card's "Connect" test trims the e-mail; the start-up login used
    // the raw value → "test OK, adapter says check email/password" on the same
    // input. A password may legitimately carry spaces, so it is passed verbatim.
    const { adapter, f } = await setupReady({ goveeEmail: " a@b.c ", goveePassword: " pw " });
    expect(f.calls.mqtt[0].slice(0, 2)).toEqual(["a@b.c", " pw "]);
    expect(f.api.setEmail).toHaveBeenCalledWith("a@b.c");
    void adapter;
  });

  it("warns about an API key that is not a UUID (typo / stale encryption)", async () => {
    const { adapter } = await setupReady({ apiKey: "not-a-uuid" });
    expect(internalOf(adapter).log.error).toHaveBeenCalledWith(
      expect.stringContaining("does not look like a valid key"),
    );
  });

  it("accepts a well-formed API key without the warning", async () => {
    const { adapter } = await setupReady({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    expect(internalOf(adapter).log.error).not.toHaveBeenCalledWith(
      expect.stringContaining("does not look like a valid key"),
    );
  });

  it("initialises the four info states and clears a stale verification flag", async () => {
    const { adapter } = setup();
    const i = internalOf(adapter);
    // Seed the flag a previous run could have left behind — without this the
    // assertion below would also pass on an adapter that never writes the
    // state at all (the "already satisfied before the tested path ran" trap).
    i.states.set("info.verificationPending", { val: true, ack: true });
    await i.onReady();
    for (const id of ["info.mqttConnected", "info.cloudConnected", "info.openapiMqttConnected"]) {
      expect(i.states.get(id)).toEqual({ val: false, ack: true });
    }
    // Post-onReady value: updateConnectionState runs at the end of onReady.
    // Without devices the indicator follows the LAN stack (connection-state.ts
    // "Without devices: connected = true when the LAN stack is running").
    expect(i.states.get("info.connection")).toEqual({ val: true, ack: true });
    // A leftover `true` would keep the connection card's code field open forever.
    expect(i.states.get("info.verificationPending")).toEqual({ val: false, ack: true });
  });

  it("refreshes a manifest object only when its text differs — a second pass writes none (round 61)", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const manifestIds = (
      JSON.parse(fsReal.readFileSync(pathReal.join(__dirname, "..", "io-package.json"), "utf8")) as {
        instanceObjects: Array<{ _id: string }>;
      }
    ).instanceObjects.map(o => o._id);
    const manifestWrites = (): string[] =>
      i.extendObject.mock.calls.map(c => String(c[0])).filter(id => manifestIds.includes(id));
    expect(manifestWrites().length).toBeGreaterThan(0);
    i.extendObject.mockClear();
    await (i as unknown as { ensureManifestObjects(): Promise<void> }).ensureManifestObjects();
    expect(manifestWrites()).toEqual([]);
  });

  it("removes the report store of 2.29.0–2.36.0 — files and the meta object", async () => {
    // The `diagnostics` meta object was an instanceObjects entry, so every
    // update recreated it; only the adapter can take the folder away. The
    // files inside would be orphaned without their meta object.
    const { adapter } = setup();
    const i = internalOf(adapter);
    i.objects.set("diagnostics", { type: "meta", common: { type: "meta.user" } });
    i.files.set("govee-smart_H61BE_ee11_v2.36.0_2026-09-14_231000.json", "{}");
    i.files.set("govee-smart_H61BE_ee11_v2.36.0_2026-09-14_231500.json", "{}");
    // The rig keeps one flat file map; only the report store lists these.
    i.readDirAsync.mockImplementation((meta: string) =>
      Promise.resolve(
        meta === "govee-smart.0.diagnostics" ? [...i.files.keys()].map(file => ({ file, isDir: false })) : [],
      ),
    );
    await i.onReady();
    const deleted = i.delFileAsync.mock.calls.filter(c => c[0] === "govee-smart.0.diagnostics");
    expect(deleted).toHaveLength(2);
    expect(i.files.size).toBe(0);
    expect(i.objects.has("diagnostics")).toBe(false);
  });

  it("carries the root snapshot store of 2.11.0–2.36.0 into the device objects and removes it", async () => {
    // Same mechanism as the report store: the meta object came from the
    // manifest, so only the adapter can take it away — but here the files are
    // user data (their saved snapshots) and move onto the device first.
    const { adapter } = setup();
    const i = internalOf(adapter);
    i.objects.set("snapshots", { type: "meta", common: { type: "meta.user" } });
    // A 2.x tree: the device object under the old id (`<sku>_<last 4>`), the file under the same key.
    i.objects.set("devices.h61be_ee11", {
      type: "device",
      common: { name: "Strip" },
      native: { sku: "H61BE", deviceId: "AA:BB:CC:DD:EE:11" },
    });
    const snap = { name: "Evening", power: true, brightness: 40, colorRgb: "#ff8800", colorTemperature: 0, savedAt: 7 };
    i.files.set("h61be_ee11.json", JSON.stringify({ snapshots: [snap] }));
    i.readDirAsync.mockImplementation((meta: string) =>
      Promise.resolve(
        meta === "govee-smart.0.snapshots" ? [...i.files.keys()].map(file => ({ file, isDir: false })) : [],
      ),
    );
    await i.onReady();
    // The tree moved to its 3.x id first, the file followed it there.
    expect(i.objects.has("devices.h61be_ee11")).toBe(false);
    const device = i.objects.get("devices.h61be-ee11") as { native: Record<string, unknown> };
    expect(JSON.parse(device.native.localSnapshots as string)).toEqual({ snapshots: [snap] });
    expect(device.native.sku).toBe("H61BE");
    expect(i.files.size).toBe(0);
    expect(i.objects.has("snapshots")).toBe(false);
    // And the moved values are what the dropdown will list.
    expect(i.localSnapshots!.getSnapshots("H61BE", "AA:BB:CC:DD:EE:11")).toEqual([snap]);
  });

  it("a 2.x tree takes its rooms and functions along — a room deleted meanwhile is not written back", async () => {
    const { adapter } = setup();
    const i = internalOf(adapter);
    i.objects.set("devices.h61be_ee11", {
      type: "device",
      common: { name: "Strip" },
      native: { sku: "H61BE", deviceId: "AA:BB:CC:DD:EE:11" },
    });
    i.objects.set("devices.h61be_ee11.control", { type: "channel", common: { name: "Control" }, native: {} });
    i.objects.set("devices.h61be_ee11.control.power", { type: "state", common: { name: "Power" }, native: {} });
    const old = "govee-smart.0.devices.h61be_ee11";
    i.enums.set("enum.rooms.living", {
      type: "enum",
      common: { name: "Living", members: [old, `${old}.control.power`, "hm-rpc.0.X.1.STATE"] },
    });
    // Listed when the move reads the rooms, gone by the time it writes them.
    i.enums.set("enum.functions.light", { type: "enum", common: { name: "Light", members: [old] } });
    i.getForeignObjectAsync.mockImplementation((id: string) =>
      Promise.resolve(
        !id.startsWith("enum.")
          ? structuredClone(i.objects.get(id.replace("govee-smart.0.", "")) ?? null)
          : id === "enum.functions.light"
            ? null
            : structuredClone(i.enums.get(id) ?? null),
      ),
    );
    await i.onReady();
    const moved = "govee-smart.0.devices.h61be-ee11";
    expect((i.enums.get("enum.rooms.living")?.common as { members: string[] }).members.sort()).toEqual(
      ["hm-rpc.0.X.1.STATE", moved, `${moved}.control.power`].sort(),
    );
    // The room that vanished during the move gets nothing written back: no carried id appears in it.
    expect((i.enums.get("enum.functions.light")?.common as { members: string[] }).members).not.toContain(moved);
    expect(
      (adapter as unknown as { setForeignObject: ReturnType<typeof vi.fn> }).setForeignObject,
    ).not.toHaveBeenCalledWith("enum.functions.light", expect.anything());
    // A room that is gone is nothing to report.
    expect(i.log.warn).not.toHaveBeenCalledWith(expect.stringContaining("could not be carried"));
    expect(i.objects.has("devices.h61be_ee11")).toBe(false);
  });

  it("an update straight from 2.x keeps the trust tier's value through both moves", async () => {
    // The id move comes before the one bulk read of the start: read earlier, the value stood under the old id only and
    // the second move (diag.tier → info.tier) found none.
    const { adapter } = setup();
    const i = internalOf(adapter);
    const native = { sku: "H61BE", deviceId: "AA:BB:CC:DD:EE:11" };
    i.objects.set("devices.h61be_ee11", { type: "device", common: { name: "Strip" }, native });
    i.objects.set("devices.h61be_ee11.diag", { type: "channel", common: { name: "Diagnostics" }, native: {} });
    i.objects.set("devices.h61be_ee11.diag.tier", { type: "state", common: { name: "Tier" }, native: {} });
    i.states.set("devices.h61be_ee11.diag.tier", { val: "verified", ack: true });
    await i.onReady();
    await (
      i.stateManager as unknown as { migrateLegacyDiagnostics(d: unknown): Promise<void> }
    ).migrateLegacyDiagnostics({ ...native, name: "Strip" });
    expect(i.states.get("devices.h61be-ee11.info.tier")).toMatchObject({ val: "verified", ack: true });
    expect([...i.objects.keys()].filter(id => id.includes("diag."))).toEqual([]);
  });

  it("the cleanup protects a listed device's tree under the id the state tree gave it", async () => {
    const { adapter } = setup();
    const i = internalOf(adapter);
    // Two devices of one model ending alike: the short id already belongs to the second one.
    i.objects.set("devices.h61be-ee11", {
      type: "device",
      common: { name: "B" },
      native: { sku: "H61BE", deviceId: "11:22:33:44:EE:11", idScheme: 3 },
    });
    i.objects.set("devices.h61be-aabbccddee11", {
      type: "device",
      common: { name: "A" },
      native: { sku: "H61BE", deviceId: "AA:BB:CC:DD:EE:11", idScheme: 3 },
    });
    await i.onReady();
    const listSource = (
      i.deviceManager as unknown as {
        listSource(ok: boolean, listed: Array<{ sku: string; deviceId: string }>): { trees: Set<string> };
      }
    ).listSource.bind(i.deviceManager);
    const { trees } = listSource(true, [
      { sku: "H61BE", deviceId: "AA:BB:CC:DD:EE:11" },
      { sku: "H61BE", deviceId: "11:22:33:44:EE:11" },
    ]);
    expect([...trees].sort()).toEqual(["devices.h61be-aabbccddee11", "devices.h61be-ee11"]);
  });

  it("a fresh install has no report store — the cleanup touches nothing", async () => {
    const { adapter } = setup();
    const i = internalOf(adapter);
    await i.onReady();
    expect(i.readDirAsync).not.toHaveBeenCalledWith("govee-smart.0.diagnostics", "");
    expect(i.delObjectAsync).not.toHaveBeenCalledWith("diagnostics");
  });

  it("drops the three removed orphan objects on an upgraded install", async () => {
    const { adapter } = setup();
    const i = internalOf(adapter);
    i.objects.set("info.refresh_cloud_data", { type: "state" });
    i.objects.set("info.appVersionDrift", { type: "state" });
    i.objects.set("info.wizardStatus", { type: "state" });
    await i.onReady();
    expect(i.objects.has("info.refresh_cloud_data")).toBe(false);
    expect(i.objects.has("info.appVersionDrift")).toBe(false);
    expect(i.objects.has("info.wizardStatus")).toBe(false);
  });

  it("subscribes to device and group states AND the manual-sync button", async () => {
    // The button lives under `info`, outside both wildcards — without its own
    // subscription a write never reaches onStateChange (dead from 2.17.0 to 2.27.1).
    const { adapter } = await setupReady();
    const sub = (adapter as unknown as { subscribeStatesAsync: ReturnType<typeof vi.fn> }).subscribeStatesAsync;
    expect(sub.mock.calls.map(c => c[0])).toEqual(["devices.*", "groups.*", "info.manualSyncDevices"]);
  });

  it("drops the old snake_case manual-sync object on an upgraded install", async () => {
    const { adapter } = setup();
    const i = internalOf(adapter);
    i.objects.set("info.manual_sync_devices", { type: "state" });
    await i.onReady();
    expect(i.objects.has("info.manual_sync_devices")).toBe(false);
  });

  it("a step that throws ends the start the fleet's way: one error line, the cleanup, exit code 6 (start-failure.ts)", async () => {
    const { adapter, f } = setup();
    const i = internalOf(adapter);
    f.lan.start.mockImplementation(() => {
      throw new Error("socket exploded");
    });
    await i.onReady();
    expect(i.log.error).toHaveBeenCalledWith("Start failed: socket exploded");
    expect(i.unloading).toBe(true);
    expect((adapter as unknown as { terminate: Mock }).terminate).toHaveBeenCalledWith("socket exploded", 6);
  });

  it("a light search mode no setting offers ends the start as a settings error: one error line, a notification, exit code 11", async () => {
    const { adapter, f } = setup({ discovery: "often" });
    const i = internalOf(adapter);
    const errors: string[] = [];
    i.log.error.mockImplementation((m: string) => void errors.push(m));
    await i.onReady();
    const text = 'The light search mode "often" is unknown — choose one under "Find lights" in the adapter settings';
    expect(errors).toEqual([`Settings: ${text}`]);
    expect((adapter as unknown as { registerNotification: Mock }).registerNotification).toHaveBeenCalledWith(
      "govee-smart",
      "userActionRequired",
      text,
    );
    expect((adapter as unknown as { terminate: Mock }).terminate).toHaveBeenCalledWith(text, 11);
    expect(f.lan.start).not.toHaveBeenCalled();
  });

  it("every mode the settings offer starts, and an instance without the key or with it emptied searches in the default mode", async () => {
    for (const discovery of ["mixed", "manual", "search", undefined, null]) {
      const { adapter, f } = await setupReady(discovery === undefined ? {} : { discovery });
      expect((adapter as unknown as { terminate: Mock }).terminate, String(discovery)).not.toHaveBeenCalled();
      const notify = (adapter as unknown as { registerNotification: Mock }).registerNotification;
      expect(notify, String(discovery)).not.toHaveBeenCalledWith(
        "govee-smart",
        "userActionRequired",
        expect.anything(),
      );
      expect(f.lan.setDiscovery, String(discovery)).toHaveBeenCalledWith(discovery ?? "mixed");
      expect(f.lan.start, String(discovery)).toHaveBeenCalled();
    }
  });
});

describe("GoveeAdapter onReady — timer bodies with no other caller", () => {
  // Audit 2026-09-12 (optimisation 3): both callbacks were armed by a test that
  // only looked at the interval, so their BODIES were unguarded — removing
  // `readyLogged = true` or the whole version refresh made nothing red.
  it("the 60 s safety timeout logs ready exactly once", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const timeoutCall = i.setTimeout.mock.calls.find(c => c[1] === 60_000);
    expect(timeoutCall, "ready safety timeout must be armed").toBeDefined();

    i.readyLogged = false;
    i.log.info.mockClear();
    (timeoutCall![0] as () => void)();
    expect(i.readyLogged).toBe(true);
    expect(i.log.info.mock.calls.flat().join(" ")).toMatch(/ready/i);

    // …and a second run of the same callback stays silent: the flag is what
    // keeps the line from appearing twice when a channel connects late.
    i.log.info.mockClear();
    (timeoutCall![0] as () => void)();
    expect(i.log.info).not.toHaveBeenCalled();
  });

  it("the daily timer really re-reads the Govee app version", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const versionCall = i.setInterval.mock.calls.find(c => c[1] === 24 * 60 * 60 * 1000);
    expect(versionCall, "app-version interval must be armed").toBeDefined();

    const http = vi.mocked(httpsRequest);
    http.mockClear();
    http.mockResolvedValueOnce({
      value: { resultCount: 1, results: [{ version: "9.9.9" }] },
    } as never);
    (versionCall![0] as () => void)();
    await settle();
    expect(http).toHaveBeenCalledTimes(1);
    expect(String((http.mock.calls[0][0] as { url: string }).url)).toContain("itunes.apple.com");
  });
});

describe("GoveeAdapter onReady — the device rollup", () => {
  // Audit 2026-09-12 (F8): the three summary datapoints were created by the
  // 20-second round only, so right after a start they did not exist yet. The
  // object-inventory run finishes before that on a fast machine — name, role,
  // type and description of the three were judged by no gate, and whether they
  // reached the committed inventory depended on machine speed.
  it("creates the three summary datapoints before the first 20 s round", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    expect(i.objects.has("info.devicesTotal")).toBe(true);
    expect(i.objects.has("info.devicesOnline")).toBe(true);
    expect(i.objects.has("info.devicesAllOnline")).toBe(true);
    // …and a restart says "nothing is being read right now" straight away,
    // because markAllOffline's clearDeviceRollup now finds them.
    expect(i.states.get("info.devicesOnline")?.val).toBe(0);
    expect(i.states.get("info.devicesAllOnline")?.val).toBe(false);
  });
});

describe("GoveeAdapter onReady — timers", () => {
  it("arms every recurring timer with its documented interval", async () => {
    const { adapter } = await setupReady({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const intervals = internalOf(adapter).setInterval.mock.calls.map(c => c[1]);
    expect(intervals).toContain(2 * 60 * 1000); // App-API poll
    expect(intervals).toContain(20_000); // info.online sync
    expect(intervals).toContain(24 * 60 * 60 * 1000); // app-version refresh
  });

  it("the App-API poll callback really polls — and marks the initial poll done", async () => {
    // A test that only asserts setInterval was called leaves the recurring poll
    // completely unguarded (fleet lesson: parcelapp M8 / beszel M1).
    const { adapter, f } = await setupReady({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(adapter);
    f.api.hasBearerToken.mockReturnValue(true);
    // pollAppApi short-circuits unless a non-light device needs the App API —
    // without this the fetch below never happens and the assertion is empty.
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set(
      "H5179_aabbccddee22",
      makeDevice({ sku: "H5179", type: "devices.types.thermometer", deviceId: "AA:BB:CC:DD:EE:22" }),
    );

    // 1) the recurring interval callback must reach the client.
    const pollCall = i.setInterval.mock.calls.find(c => c[1] === 2 * 60 * 1000);
    expect(pollCall, "App-API poll interval must be armed").toBeDefined();
    f.api.fetchDeviceList.mockClear();
    (pollCall![0] as () => void)();
    await settle();
    expect(f.api.fetchDeviceList).toHaveBeenCalledTimes(1);

    // 2) the initial delayed poll is a SECOND, independent trigger — sensors
    // would stay offline for the first two minutes without it.
    const initialCall = i.setTimeout.mock.calls.find(c => c[1] === 5_000);
    expect(initialCall, "initial App-API poll must be armed").toBeDefined();
    f.api.fetchDeviceList.mockClear();
    (initialCall![0] as () => void)();
    await settle();
    expect(f.api.fetchDeviceList).toHaveBeenCalledTimes(1);
    expect(i.appApiInitialPollDone).toBe(true);
  });

  // Audit 2026-09-12 (F5): the whole App-API block sat inside `if (config.apiKey)`,
  // although the poll runs on the ACCOUNT bearer token. An installation with
  // account credentials and no API key therefore never polled: no sensor
  // values, and `appApiInitialPollDone` stayed false, so checkAllReady only
  // ever passed through the 60 s safety timer.
  it("polls the App-API on an account-only installation (no API key)", async () => {
    const { adapter, f } = await setupReady({ goveeEmail: "user@example.com", goveePassword: "secret" });
    const i = internalOf(adapter);
    expect(i.cloudClient).toBeNull(); // no API key → no cloud client, as before
    f.api.hasBearerToken.mockReturnValue(true);
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set(
      "H5179_aabbccddee22",
      makeDevice({ sku: "H5179", type: "devices.types.thermometer", deviceId: "AA:BB:CC:DD:EE:22" }),
    );

    const pollCall = i.setInterval.mock.calls.find(c => c[1] === 2 * 60 * 1000);
    expect(pollCall, "App-API poll interval must be armed without an API key").toBeDefined();
    f.api.fetchDeviceList.mockClear();
    (pollCall![0] as () => void)();
    await settle();
    expect(f.api.fetchDeviceList).toHaveBeenCalledTimes(1);
    expect(i.appApiInitialPollDone).toBe(true);
  });

  it("arms no App-API timer on a LAN-only installation", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    expect(i.setInterval.mock.calls.some(c => c[1] === 2 * 60 * 1000)).toBe(false);
    expect(i.setTimeout.mock.calls.some(c => c[1] === 5_000)).toBe(false);
  });

  it("the online-sync callback re-evaluates every device's info.online", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const device = makeDevice({ lanIp: "10.0.0.5", lastLanReplyAt: Date.now() });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H6172_aabbccddee11", device);
    await (i.stateManager as unknown as { createInfoStates(d: GoveeDevice): Promise<void> }).createInfoStates(device);
    const syncCall = i.setInterval.mock.calls.find(c => c[1] === 20_000);
    // Only the adapter writes the marker: the round turns it with the light's own evidence.
    device.lastLanReplyAt = Date.now() - 10 * 60_000;
    (syncCall![0] as () => void)();
    await settle(5);
    expect(i.states.get("devices.h6172-ee11.info.online")?.val).toBe(false);
    device.lastLanReplyAt = Date.now();
    (syncCall![0] as () => void)();
    await settle(5);
    expect(i.states.get("devices.h6172-ee11.info.online")?.val).toBe(true);
  });

  it("the 20 s round re-evaluates info.connection — the last device aging out turns it false (B7)", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const device = makeDevice({ lanIp: "10.0.0.5", lastLanReplyAt: Date.now() });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H6172_aabbccddee11", device);
    const syncCall = i.setInterval.mock.calls.find(c => c[1] === 20_000);

    (syncCall![0] as () => void)();
    await settle(5);
    expect(i.states.get("info.connection")?.val).toBe(true);

    // The light's last LAN answer ages past the freshness window; no channel
    // event follows — only the round can notice.
    device.lastLanReplyAt = Date.now() - 10 * 60_000;
    (syncCall![0] as () => void)();
    await settle(5);
    expect(i.states.get("info.connection")?.val).toBe(false);
  });

  it("a 20 s round that fires after the stop touches no device (the database is closing)", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const device = makeDevice({ lanIp: "10.0.0.5", lastLanReplyAt: Date.now() });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H6172_aabbccddee11", device);
    const syncCall = i.setInterval.mock.calls.find(c => c[1] === 20_000);
    i.onUnload(() => undefined);
    const spy = vi.spyOn(StateManager.prototype, "syncInfoOnline");
    try {
      (syncCall![0] as () => void)();
      await settle(5);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("a throw inside the 20 s round stays in the round — no unhandled rejection that would end the process (M3, 3.1.0)", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const debugs: string[] = [];
    (adapter as unknown as { log: ioBroker.Logger }).log.debug = (m: string) => void debugs.push(m);
    // A synchronous throw inside the round (the rollup write throws before its own .catch).
    const spy = vi.spyOn(StateManager.prototype, "writeDeviceRollup").mockImplementation(() => {
      throw new Error("boom");
    });
    const rejections: unknown[] = [];
    const onRejection = (r: unknown): void => void rejections.push(r);
    process.on("unhandledRejection", onRejection);
    try {
      const syncCall = i.setInterval.mock.calls.find(c => c[1] === 20_000);
      (syncCall![0] as () => void)();
      await settle(5);
      expect(rejections).toEqual([]);
      expect(debugs.some(d => d.includes("Online sync round failed: boom"))).toBe(true);
    } finally {
      process.off("unhandledRejection", onRejection);
      spy.mockRestore();
    }
  });

  it("the first online-sync round rebuilds the group rollup even when nothing changed", async () => {
    // The rollup used to ride purely on CHANGES. After a restart on a stable
    // installation nothing ever changes, so info.membersUnreachable kept
    // whatever the last transition had written — measured live on 2026-09-03:
    // the value's timestamp was 28 h older than the running adapter.
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const devices = (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices;
    const member = makeDevice({ deviceId: "AA:BB:CC:DD:EE:11", state: { online: false } });
    const group = makeDevice({
      deviceId: "g1",
      sku: "BaseGroup",
      name: "living",
      groupMembers: [{ sku: "H6172", deviceId: "AA:BB:CC:DD:EE:11" }],
    });
    devices.set("H6172_aabbccddee11", member);
    devices.set("BaseGroup_g1", group);
    // A stale value from before the restart — nobody has re-checked it since.
    i.states.set("groups.basegroup-g1.info.membersUnreachable", { val: "", ack: true });

    const syncCall = i.setInterval.mock.calls.find(c => c[1] === 20_000);
    (syncCall![0] as () => void)();
    await settle(5);

    expect(i.states.get("groups.basegroup-g1.info.membersUnreachable")?.val).toBe("h6172-ee11");
  });

  it("a member that goes offline because nothing speaks for it any more is named by its group in the same round", async () => {
    // The group followed only a reachability that was HEARD: a member whose evidence ran out, or whose cloud path was
    // gone, showed offline itself while the group still called every member reachable (inventory outage, 2026-12-22).
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const devices = (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices;
    i.mqttClient = { connected: true }; // a cloud path works
    const member = makeDevice({ deviceId: "AA:BB:CC:DD:EE:11" });
    devices.set("H6172_aabbccddee11", member);
    devices.set(
      "BaseGroup_g1",
      makeDevice({
        deviceId: "g1",
        sku: "BaseGroup",
        name: "living",
        groupMembers: [{ sku: "H6172", deviceId: "AA:BB:CC:DD:EE:11" }],
      }),
    );
    const syncCall = i.setInterval.mock.calls.find(c => c[1] === 20_000);
    (syncCall![0] as () => void)();
    await settle(5);
    expect(i.states.get("groups.basegroup-g1.info.membersUnreachable")?.val).toBe("");
    expect(i.states.get("groups.basegroup-g1.info.online")?.val).toBe(true);

    i.mqttClient = { connected: false }; // the last cloud path is gone, nobody said the member is
    (syncCall![0] as () => void)();
    await settle(5);
    expect(i.states.get("devices.h6172-ee11.info.online")?.val).toBe(false);
    expect(i.states.get("groups.basegroup-g1.info.membersUnreachable")?.val).toBe("h6172-ee11");
    expect(i.states.get("groups.basegroup-g1.info.online")?.val).toBe(false);
  });

  it("a group whose device list arrives after the first round is judged in the next one", async () => {
    // The 20 s tick can fire while the cloud list is still loading.
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const devices = (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices;
    const syncCall = i.setInterval.mock.calls.find(c => c[1] === 20_000);

    // Round 1: no devices at all.
    (syncCall![0] as () => void)();
    await settle(5);

    // Round 2: the list has arrived, nothing has changed since — the rollup
    // must still be rebuilt.
    devices.set("H6172_aabbccddee11", makeDevice({ deviceId: "AA:BB:CC:DD:EE:11", state: { online: false } }));
    devices.set(
      "BaseGroup_g1",
      makeDevice({
        deviceId: "g1",
        sku: "BaseGroup",
        name: "living",
        groupMembers: [{ sku: "H6172", deviceId: "AA:BB:CC:DD:EE:11" }],
      }),
    );
    i.states.set("groups.basegroup-g1.info.membersUnreachable", { val: "", ack: true });
    (syncCall![0] as () => void)();
    await settle(5);
    expect(i.states.get("groups.basegroup-g1.info.membersUnreachable")?.val).toBe("h6172-ee11");
  });

  // Audit B6: onReady awaits the broker login and the Cloud start; a stop in
  // that window used to let the rest of the start run behind onUnload —
  // rate limiter, event broker, subscriptions, timers.
  it("a stop during the broker login ends the start — nothing starts behind onUnload (B6)", async () => {
    const { adapter, f } = setup({ apiKey: "key", goveeEmail: "a@b.c", goveePassword: "pw" });
    const i = internalOf(adapter);
    let release!: () => void;
    f.mqtt.connect.mockImplementation(() => new Promise<void>(r => (release = r)));
    const ready = i.onReady();
    await vi.waitFor(() => expect(f.mqtt.connect).toHaveBeenCalled());
    i.onUnload(() => undefined);
    release();
    await ready;
    expect(f.limiter.start).not.toHaveBeenCalled();
    expect(f.openapi.connect).not.toHaveBeenCalled();
    expect(
      (adapter as unknown as { subscribeStatesAsync: ReturnType<typeof vi.fn> }).subscribeStatesAsync,
    ).not.toHaveBeenCalled();
    expect(i.statesReady).toBe(false);
  });

  it("a stop during the id move ends the start — no LAN socket, no login, no Cloud (M1, 3.1.0)", async () => {
    const { adapter, f } = setup({ apiKey: "key", goveeEmail: "a@b.c", goveePassword: "pw" });
    const i = internalOf(adapter);
    let release!: () => void;
    const spy = vi
      .spyOn(StateManager.prototype, "migrateDeviceIds")
      .mockImplementation(() => new Promise<number>(r => (release = () => r(0))));
    try {
      const ready = i.onReady();
      await vi.waitFor(() => expect(spy).toHaveBeenCalled());
      i.onUnload(() => undefined);
      release();
      await ready;
      expect(f.lan.start).not.toHaveBeenCalled();
      expect(f.mqtt.connect).not.toHaveBeenCalled();
      expect(f.openapi.connect).not.toHaveBeenCalled();
      expect(i.statesReady).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("an id move that cannot read the object tree ends the start with one error line (M8, 3.1.0)", async () => {
    const { adapter, f } = setup({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(adapter);
    const errors: string[] = [];
    (adapter as unknown as { log: { error: Mock } }).log.error.mockImplementation((m: string) => void errors.push(m));
    const spy = vi.spyOn(StateManager.prototype, "migrateDeviceIds").mockRejectedValue(new Error("db down"));
    try {
      await i.onReady();
      // ONE error line: the start ends here, no later phase runs into the missing runtime.
      expect(errors).toEqual(["Start failed: Device id migration failed: db down"]);
      expect(f.lan.start).not.toHaveBeenCalled();
      expect(i.statesReady).toBe(false);
      expect((adapter as unknown as { terminate: Mock }).terminate).toHaveBeenCalledWith(
        "Device id migration failed: db down",
        6,
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("a stop while the saved account session loads starts no login (M1, 3.1.0)", async () => {
    const { adapter, f } = setup({ goveeEmail: "a@b.c", goveePassword: "pw" });
    const i = internalOf(adapter);
    let release!: () => void;
    const spy = vi
      .spyOn(cloudCredsModule, "loadPersistedCreds")
      .mockImplementation(() => new Promise(r => (release = () => r(null))));
    try {
      const ready = i.onReady();
      await vi.waitFor(() => expect(spy).toHaveBeenCalled());
      i.onUnload(() => undefined);
      release();
      await ready;
      expect(f.mqtt.connect).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("a stop during the Cloud start ends the start before the tree counts as ready (B6)", async () => {
    const { adapter, f } = setup({ apiKey: "key" });
    const i = internalOf(adapter);
    let release!: (v: unknown[]) => void;
    f.cloud.getDevices.mockImplementation(() => new Promise<unknown[]>(r => (release = r)));
    const ready = i.onReady();
    await vi.waitFor(() => expect(f.cloud.getDevices).toHaveBeenCalled());
    i.onUnload(() => undefined);
    release([]);
    await ready;
    expect(f.api.fetchGroupMembers).not.toHaveBeenCalled();
    expect(
      (adapter as unknown as { subscribeStatesAsync: ReturnType<typeof vi.fn> }).subscribeStatesAsync,
    ).not.toHaveBeenCalled();
    expect(i.statesReady).toBe(false);
  });

  /** A cached appliance: the start runs without a Cloud list, straight to the state read. */
  function cacheAppliance(): void {
    const dataDir = currentDataDir();
    fsReal.mkdirSync(pathReal.join(dataDir, "cache"), { recursive: true });
    fsReal.writeFileSync(
      pathReal.join(dataDir, "cache", "h7127_ee11.json"),
      JSON.stringify({
        sku: "H7127",
        deviceId: "AA:BB:CC:DD:EE:11",
        name: "H7127",
        type: "devices.types.air_purifier",
        capabilities: [{ type: "devices.capabilities.property", instance: "filterLifeTime" }],
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        cachedAt: Date.now(),
        lastSeenOnNetwork: Date.now(),
      }),
    );
  }

  it("a stop during the group-member load ends the start before the Cloud start counts as done (B6)", async () => {
    cacheAppliance();
    const { adapter, f } = setup({ apiKey: "key" });
    const i = internalOf(adapter);
    f.api.hasBearerToken.mockReturnValue(true);
    let release!: (v: unknown[]) => void;
    f.api.fetchGroupMembers.mockImplementation(() => new Promise<unknown[]>(r => (release = r)));
    const ready = i.onReady();
    await vi.waitFor(() => expect(f.api.fetchGroupMembers).toHaveBeenCalled());
    i.onUnload(() => undefined);
    release([]);
    await ready;
    expect(i.cloudInitDone).toBe(false);
  });

  it("a stop while the start waits for the state tree reads no device state behind onUnload (B6)", async () => {
    cacheAppliance();
    const { adapter, f } = setup({ apiKey: "key" });
    const i = internalOf(adapter);
    let release!: () => void;
    // A build still running when the start reaches the drain.
    (adapter as unknown as { stateCreationQueue: Promise<void>[] }).stateCreationQueue.push(
      new Promise<void>(r => (release = r)),
    );
    const ready = i.onReady();
    await vi.waitFor(() => expect(i.cloudInitDone).toBe(true));
    i.onUnload(() => undefined);
    release();
    await ready;
    expect(f.cloud.getDeviceState).not.toHaveBeenCalled();
  });

  it("a stop during the state read runs no migration behind onUnload (B6)", async () => {
    cacheAppliance();
    const { adapter, f } = setup({ apiKey: "key" });
    const i = internalOf(adapter);
    let release!: (v: unknown[]) => void;
    f.cloud.getDeviceState.mockImplementation(() => new Promise<unknown[]>(r => (release = r)));
    const ready = i.onReady();
    await vi.waitFor(() => expect(f.cloud.getDeviceState).toHaveBeenCalled());
    // A colour datapoint of the old camelCase name, once the tree is built —
    // the B2 migration after the read would delete it.
    i.objects.set("devices.h7127-ee11.control.colorRgb", {
      type: "state",
      common: { name: "colorRgb", type: "string", role: "level.color.rgb", read: true, write: true },
      native: {},
    });
    i.onUnload(() => undefined);
    release([]);
    await ready;
    expect(i.objects.has("devices.h7127-ee11.control.colorRgb")).toBe(true);
  });

  it("a stop during the start-up migrations leaves the tree not ready and unsubscribed (B6)", async () => {
    cacheAppliance();
    const { adapter } = setup({ apiKey: "key" });
    const i = internalOf(adapter);
    const host = adapter as unknown as {
      getObjectListAsync: (p: { startkey: string; endkey: string }) => Promise<unknown>;
      subscribeStatesAsync: ReturnType<typeof vi.fn>;
    };
    const original = host.getObjectListAsync.bind(adapter);
    let release: ((v: unknown) => void) | undefined;
    let migrationReached = false;
    host.getObjectListAsync = (p: { startkey: string; endkey: string }) => {
      // The B2 colour migration looks the old id up first (the fleet's removal lists it) — hold it there.
      if (p.startkey.endsWith("control.colorTemperature") && !release) {
        migrationReached = true;
        return new Promise(r => (release = r));
      }
      return original(p);
    };
    const ready = i.onReady();
    await vi.waitFor(() => expect(migrationReached).toBe(true));
    i.onUnload(() => undefined);
    release!({ rows: [] });
    await ready;
    expect(i.statesReady).toBe(false);
    expect(host.subscribeStatesAsync).not.toHaveBeenCalled();
  });

  it("a cloud start that answers after the stop marks nothing connected (B6)", async () => {
    const { adapter, f } = setup({ apiKey: "key" });
    const i = internalOf(adapter);
    let release!: (v: unknown[]) => void;
    f.cloud.getDevices.mockImplementation(() => new Promise<unknown[]>(r => (release = r)));
    const ready = i.onReady();
    await vi.waitFor(() => expect(f.cloud.getDevices).toHaveBeenCalled());
    i.onUnload(() => undefined);
    release([]);
    await ready;
    expect(i.states.get("info.cloudConnected")?.val).not.toBe(true);
  });

  it("onUnload clears every timer, stops the sub-clients and always calls back", async () => {
    const { adapter, f } = await setupReady({
      apiKey: "12345678-1234-1234-1234-123456789abc",
      goveeEmail: "a@b.c",
      goveePassword: "pw",
    });
    const i = internalOf(adapter);
    i.clearInterval.mockClear();
    i.clearTimeout.mockClear();
    const cb = vi.fn();
    i.onUnload(cb);
    // the callback comes after the last write — the limiter's file included, whose flush takes its own time
    await vi.waitFor(() => expect(cb).toHaveBeenCalled());

    expect(i.unloading).toBe(true);
    // 3 intervals (app-api poll, online sync, app-version) + the one-shot timers.
    expect(i.clearInterval.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(i.clearTimeout.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(f.lan.stop).toHaveBeenCalled();
    expect(f.mqtt.disconnect).toHaveBeenCalled();
    expect(f.openapi.disconnect).toHaveBeenCalled();
    expect(f.limiter.stop).toHaveBeenCalled();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(i.states.get("info.connection")).toEqual({ val: false, ack: true });
  });

  it("onUnload leaves every limiter's windows in the data folder before it calls back", async () => {
    const { adapter, f } = await setupReady({
      apiKey: "12345678-1234-1234-1234-123456789abc",
      goveeEmail: "a@b.c",
      goveePassword: "pw",
    });
    const i = internalOf(adapter);
    const lane = (end: number): Record<string, { seconds: number; ends: number[] }> => ({
      "x|0|account": { seconds: 60, ends: [end] },
    });
    f.limiter.memory.mockReturnValue(lane(1));
    f.lan.limitMemory.mockReturnValue(lane(3));
    f.mqtt.limitMemory.mockReturnValue(lane(4));
    f.openapi.limitMemory.mockReturnValue(lane(5));
    const callGate = (i as unknown as { callGate: { memory: () => unknown; close: () => void } }).callGate;
    const gateMemory = vi.spyOn(callGate, "memory").mockReturnValue(lane(2));
    const gateClose = vi.spyOn(callGate, "close");
    const file = pathReal.join(currentDataDir(), "rate-limits.json");
    let onDiskAtCallback: unknown;
    await new Promise<void>(resolve => {
      i.onUnload(() => {
        onDiskAtCallback = JSON.parse(fsReal.readFileSync(file, "utf8"));
        resolve();
      });
    });
    expect(f.limiter.memory.mock.invocationCallOrder[0]).toBeGreaterThan(f.limiter.stop.mock.invocationCallOrder[0]);
    // the gate is closed before its windows are taken: no request leaves that the next process would not count
    expect(gateMemory.mock.invocationCallOrder[0]).toBeGreaterThan(gateClose.mock.invocationCallOrder[0]);
    expect(onDiskAtCallback).toEqual({
      limiter: lane(1),
      gate: lane(2),
      lan: lane(3),
      broker: lane(4),
      events: lane(5),
    });
  });

  it("onUnload hands on the memory of a limiter this run never built", async () => {
    // no API key and no account: no rate limiter, no broker — what the previous process left for them stays
    const kept = { "x|0|account": { seconds: 86_400, ends: [Date.now() - 1000] } };
    fsReal.mkdirSync(currentDataDir(), { recursive: true });
    fsReal.writeFileSync(
      pathReal.join(currentDataDir(), "rate-limits.json"),
      JSON.stringify({ limiter: kept, broker: kept }),
    );
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const file = pathReal.join(currentDataDir(), "rate-limits.json");
    let onDiskAtCallback: { limiter?: unknown; broker?: unknown } | undefined;
    await new Promise<void>(resolve => {
      i.onUnload(() => {
        onDiskAtCallback = JSON.parse(fsReal.readFileSync(file, "utf8")) as typeof onDiskAtCallback;
        resolve();
      });
    });
    expect(onDiskAtCallback?.limiter).toEqual(kept);
    expect(onDiskAtCallback?.broker).toEqual(kept);
  });

  it("an unload before the start read the memory writes no file — it would wipe what the last run left", async () => {
    const { adapter } = setup({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(adapter);
    await new Promise<void>(resolve => i.onUnload(() => resolve()));
    expect(fsReal.existsSync(pathReal.join(currentDataDir(), "rate-limits.json"))).toBe(false);
  });

  it("onUnload waits for the limiter's file even when a state write fails first", async () => {
    const { adapter, f } = await setupReady({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(adapter);
    const memory = { "x|0|account": { seconds: 60, ends: [321] } };
    f.limiter.memory.mockReturnValue(memory);
    (i as unknown as { setState: () => Promise<never> }).setState = () =>
      Promise.reject(new Error("states DB already closed"));
    const file = pathReal.join(currentDataDir(), "rate-limits.json");
    const debug = vi.spyOn(i.log, "debug");
    let onDiskAtCallback: unknown;
    await new Promise<void>(resolve => {
      i.onUnload(() => {
        onDiskAtCallback = fsReal.existsSync(file) ? JSON.parse(fsReal.readFileSync(file, "utf8")) : undefined;
        resolve();
      });
    });
    expect((onDiskAtCallback as { limiter?: unknown } | undefined)?.limiter).toEqual(memory);
    expect(debug).toHaveBeenCalledWith(expect.stringContaining("final write rejected: states DB already closed"));
  });

  it("onUnload clears every timer handle the start-up armed — none is left ticking", async () => {
    const { adapter } = await setupReady({
      apiKey: "12345678-1234-1234-1234-123456789abc",
      goveeEmail: "a@b.c",
      goveePassword: "pw",
    });
    const i = internalOf(adapter);
    // The stub hands out a fresh handle object per call, so identity is exact.
    const armedIntervals = i.setInterval.mock.results.map(r => r.value);
    const armedTimeouts = i.setTimeout.mock.results.map(r => r.value);
    expect(armedIntervals.length).toBeGreaterThanOrEqual(3);
    expect(armedTimeouts.length).toBeGreaterThanOrEqual(3);

    i.onUnload(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 10));

    const clearedIntervals = i.clearInterval.mock.calls.map(c => c[0]);
    const clearedTimeouts = i.clearTimeout.mock.calls.map(c => c[0]);
    for (const h of armedIntervals) {
      expect(clearedIntervals, "every armed interval is cleared").toContain(h);
    }
    for (const h of armedTimeouts) {
      expect(clearedTimeouts, "every armed timeout is cleared").toContain(h);
    }
  });

  it("onUnload still calls back when a sub-client throws", async () => {
    const { adapter, f } = await setupReady();
    const i = internalOf(adapter);
    f.lan.stop.mockImplementation(() => {
      throw new Error("already gone");
    });
    const cb = vi.fn();
    i.onUnload(cb);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("a leftover stopInstance flag is corrected once and the startup stops there", async () => {
    // The entry lives in the manifest AND as a copy in the instance object; an update
    // merges and never removes, so without this the whole shutdown path stays dead on
    // every installation that jumped here from a version carrying it. Writing the object
    // makes the host restart us — carrying on would arm timers of a dying process.
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    i.getForeignObjectAsync.mockResolvedValueOnce({
      common: { supportedMessages: { stopInstance: true, custom: true, deviceManager: true } },
    });
    i.extendForeignObjectAsync.mockClear();
    i.setInterval.mockClear();
    i.log.error.mockClear();

    await i.onReady();

    // Only the entry — the list beside it switches message reception on (the device cards, the admin's cards).
    expect(i.extendForeignObjectAsync).toHaveBeenCalledWith(`system.adapter.${i.namespace}`, {
      common: { supportedMessages: { stopInstance: false } },
    });
    expect(i.setInterval).not.toHaveBeenCalled();
    // The start ENDS here — no phase runs into the missing runtime and logs a failure.
    expect(i.log.error).not.toHaveBeenCalled();
  });

  it("the list the manifest declares is never deleted — a false stopInstance beside it closes nothing", async () => {
    // Up to 3.2.1 the correction deleted the whole key (`null`): the manifest declared no list then, and the host
    // fell back to common.messagebox. Since 3.3.0 the update merges `custom` and `deviceManager` into the instance
    // object — deleting the key now would close the message box for good. A `{ stopInstance: false }` that the
    // correction of 2.27.0–2.30.0 left behind sits beside `custom: true` after the update and is harmless.
    for (const supportedMessages of [
      { custom: true, deviceManager: true },
      { stopInstance: false, custom: true, deviceManager: true },
    ]) {
      const { adapter } = await setupReady();
      const i = internalOf(adapter);
      i.getForeignObjectAsync.mockResolvedValueOnce(structuredClone({ common: { supportedMessages } }));
      i.extendForeignObjectAsync.mockClear();

      await i.onReady();

      expect(i.extendForeignObjectAsync).not.toHaveBeenCalledWith(
        `system.adapter.${i.namespace}`,
        expect.objectContaining({ common: expect.objectContaining({ supportedMessages: expect.anything() }) }),
      );
    }
  });

  it("the written correction must not loop: an instance carrying it is left alone", async () => {
    // After the correction the entry is false. If the guard treated that as "still
    // there", every start would write the object again and the host would restart
    // the instance every start.
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    i.getForeignObjectAsync.mockResolvedValueOnce({
      common: { supportedMessages: { stopInstance: false, custom: true, deviceManager: true } },
    });
    i.extendForeignObjectAsync.mockClear();

    await i.onReady();

    expect(i.extendForeignObjectAsync).not.toHaveBeenCalledWith(
      `system.adapter.${i.namespace}`,
      expect.objectContaining({ common: expect.objectContaining({ supportedMessages: expect.anything() }) }),
    );
  });

  it("a listen address stored under the old key is carried into bind once, and the startup stops there", async () => {
    // js-controller adds `bind` with the manifest default on the upgrade and keeps
    // `networkInterface` — the user's interface would be silently replaced by
    // 0.0.0.0. The value is moved, the old key deleted, and the write restarts us.
    const { adapter, f } = await setupReady();
    const i = internalOf(adapter);
    i.getForeignObjectAsync.mockResolvedValueOnce({ common: {} }); // the stop-flag check reads first
    i.getForeignObjectAsync.mockResolvedValueOnce({ native: { networkInterface: "192.168.1.9", bind: "0.0.0.0" } });
    i.extendForeignObjectAsync.mockClear();
    i.setInterval.mockClear();
    f.lan.start.mockClear();

    await i.onReady();

    expect(i.extendForeignObjectAsync).toHaveBeenCalledWith(`system.adapter.${i.namespace}`, {
      native: { bind: "192.168.1.9", networkInterface: null },
    });
    expect(i.setInterval).not.toHaveBeenCalled();
    expect(f.lan.start).not.toHaveBeenCalled();
  });

  it("settings no release reads any more are dropped once — the plaintext MQTT session of 2.1.x and pollInterval", async () => {
    // js-controller never deletes a native key. The blanked session fields of an old
    // installation and the poll interval of 0.9.x are nulled once; the write restarts us.
    const { adapter, f } = await setupReady();
    const i = internalOf(adapter);
    i.getForeignObjectAsync.mockResolvedValueOnce({ common: {} });
    i.getForeignObjectAsync.mockResolvedValueOnce({
      native: { bind: "0.0.0.0", port: 4002, pollInterval: 60, mqttBearerToken: "", mqttTokenExpiresAt: 0 },
    });
    i.extendForeignObjectAsync.mockClear();
    f.lan.start.mockClear();

    await i.onReady();

    expect(i.extendForeignObjectAsync).toHaveBeenCalledWith(`system.adapter.${i.namespace}`, {
      native: { pollInterval: null, mqttBearerToken: null, mqttTokenExpiresAt: null },
    });
    expect(f.lan.start).not.toHaveBeenCalled();
  });

  it("the extra scan addresses of 2.40.0 are dropped once — the network interface alone decides where discovery searches", async () => {
    const { adapter, f } = await setupReady();
    const i = internalOf(adapter);
    i.getForeignObjectAsync.mockResolvedValueOnce({ common: {} });
    i.getForeignObjectAsync.mockResolvedValueOnce({
      native: { bind: "0.0.0.0", port: 4002, scanTargets: "10.0.5.20" },
    });
    i.extendForeignObjectAsync.mockClear();
    f.lan.start.mockClear();

    await i.onReady();

    expect(i.extendForeignObjectAsync).toHaveBeenCalledWith(`system.adapter.${i.namespace}`, {
      native: { scanTargets: null },
    });
    expect(f.lan.start).not.toHaveBeenCalled();
  });

  it("an instance without the old key — or with the null the delete left behind — starts without a write", async () => {
    for (const native of [
      { bind: "0.0.0.0", port: 4002 },
      { bind: "192.168.1.9", port: 4002, networkInterface: null }, // the state after the one-time migration
      { bind: "0.0.0.0", port: 4002, pollInterval: null, mqttBearerToken: null }, // after the drop
    ]) {
      const { adapter } = await setupReady();
      const i = internalOf(adapter);
      i.getForeignObjectAsync.mockResolvedValueOnce({ common: {} });
      i.getForeignObjectAsync.mockResolvedValueOnce({ native: structuredClone(native) });
      i.extendForeignObjectAsync.mockClear();

      await i.onReady();

      expect(i.extendForeignObjectAsync).not.toHaveBeenCalledWith(
        `system.adapter.${i.namespace}`,
        expect.objectContaining({ native: expect.anything() }),
      );
    }
  });

  it("no leftover flag means the startup carries on", async () => {
    // Writing on every start would restart the instance every start — a loop.
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    i.extendForeignObjectAsync.mockClear();

    await i.onReady();

    expect(i.extendForeignObjectAsync).not.toHaveBeenCalledWith(
      `system.adapter.${i.namespace}`,
      expect.objectContaining({ common: expect.objectContaining({ supportedMessages: expect.anything() }) }),
    );
  });

  it("the startup marks everything offline BEFORE the first LAN scan can answer", async () => {
    // After a crash no shutdown code ran at all — the previous run's values would
    // stand until the 20-second sync catches up, plus 90 seconds of reply timeout
    // for a LAN light. The stamp has to land before any discovery can flip a
    // marker back to true, i.e. before the LAN client is even started.
    // onReady builds a FRESH state manager, so the spy goes on the prototype —
    // patching the existing instance would be discarded and prove nothing.
    const { adapter, f } = setup();
    const order: string[] = [];
    const marked = vi.spyOn(StateManager.prototype, "markAllOffline").mockImplementation(() => {
      order.push("markAllOffline");
      return Promise.resolve([]);
    });
    f.lan.start.mockImplementation((...args: unknown[]) => {
      f.lan.startArgs = args;
      order.push("lan.start");
    });

    await internalOf(adapter).onReady();
    marked.mockRestore();

    expect(order).toEqual(["markAllOffline", "lan.start"]);
  });

  it("onUnload marks the devices offline, not just the connection flags", async () => {
    // Writing only the four connection flags leaves every device standing green.
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const marked = vi.fn(() => Promise.resolve([] as string[]));
    i.stateManager!.markAllOfflineAtStop = marked;

    i.onUnload(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(marked).toHaveBeenCalled();
  });

  it("the 20-second round writes the rollup only AFTER every marker was re-evaluated", async () => {
    // Derived from exactly the markers that were just re-evaluated, so the count
    // can never drift away from what the individual devices say — a rollup
    // written before the markers would show the previous round's numbers.
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const devices = (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices;
    devices.set("a", makeDevice({ deviceId: "AA:01" }));
    devices.set("b", makeDevice({ deviceId: "AA:02" }));
    const order: string[] = [];
    (i.stateManager as unknown as { syncInfoOnline: unknown }).syncInfoOnline = () => {
      order.push("marker");
      return Promise.resolve(false);
    };
    i.stateManager!.writeDeviceRollup = () => {
      order.push("rollup");
      return Promise.resolve({ total: 0, online: 0 });
    };
    const syncCall = i.setInterval.mock.calls.find(c => c[1] === 20_000);
    expect(syncCall, "online-sync interval must be armed").toBeDefined();

    (syncCall![0] as () => void)();
    await settle(6);

    expect(order).toEqual(["marker", "marker", "rollup"]);
  });

  it("onUnload writes the final states BEFORE it reports back", async () => {
    // Fire-and-forget plus an immediate callback loses the write: the process is
    // gone before the value reaches the database, and every device keeps standing
    // green in the object tree while the instance is switched off.
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const order: string[] = [];
    const realSetState = adapter.setState.bind(adapter);
    adapter.setState = ((id: string, val: unknown) =>
      new Promise(resolve =>
        setTimeout(() => {
          order.push(`write:${id}`);
          void realSetState(id as never, val as never);
          resolve(undefined);
        }, 1),
      )) as unknown as typeof adapter.setState;

    i.onUnload(() => order.push("callback"));
    // the callback comes after the last write — the limiters' file included, whose flush takes its own time
    await vi.waitFor(() => expect(order).toContain("callback"));

    expect(order[order.length - 1]).toBe("callback");
    expect(order).toContain("write:info.connection");
  });

  it("calls back only once an object that was being created is through — its default value included", async () => {
    // fleet suite D4 (CI 50880515500): js-controller 8.0.2 writes the `def` of a new state itself, behind the object
    // (adapter.ts extendObject → setForeignStateAsync) — a stop in between called back before that write
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const order: string[] = [];
    const id = "info.devicesTotal";
    const sm = i.stateManager as unknown as {
      ensuredStates: Set<string>;
      ensureDeviceRollupStates(): Promise<void>;
    };
    sm.ensuredStates.delete(id);
    vi.spyOn(adapter, "getObjectAsync").mockResolvedValue(null);
    let objectStored: () => void = () => undefined;
    vi.spyOn(adapter, "extendObject").mockImplementation(async (written: string) => {
      order.push(`object:${written}`);
      await new Promise<void>(resolve => (objectStored = resolve));
      order.push(`default:${written}`);
    });

    const creating = sm.ensureDeviceRollupStates();
    await vi.waitFor(() => expect(order).toEqual([`object:${id}`]));
    i.onUnload(() => order.push("callback"));
    await settle();
    expect(order).not.toContain("callback");

    objectStored();
    await vi.waitFor(() => expect(order).toContain("callback"));
    await creating;
    // the object under way ends first, and the create behind it (the next rollup datapoint) no longer starts
    expect(order).toEqual([`object:${id}`, `default:${id}`, "callback"]);
  });

  it("an answer that comes in behind onUnload writes nothing — no handler reaches the database", async () => {
    // fleet suite D4 (CI 39408072351): a Cloud answer after the stop wrote info.cloudConnected and the device states
    // behind the unload callback — such a write never reaches the database
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    i.onUnload(() => undefined);
    await settle();
    const setState = vi.spyOn(adapter, "setState");
    const setStateChanged = vi.spyOn(adapter, "setStateChangedAsync");
    // only what comes after the stop counts — its own last words came before
    setState.mockClear();
    setStateChanged.mockClear();

    cloudRetryHandler.setCloudConnected(i.handlerHost, true);
    await i.handlerHost.setState("devices.h6172-ee11.snapshots.snapshot_save", { val: "", ack: true });
    await i.handlerHost.setStateChanged("devices.h6172-ee11.control.power", { val: true, ack: true });
    await settle();

    expect(setState).not.toHaveBeenCalled();
    expect(setStateChanged).not.toHaveBeenCalled();
  });
});

describe("GoveeAdapter — LAN discovery wiring", () => {
  // Until 2.39.x the scan asked only while the account broker was down ("no
  // duplicate traffic"). The push comes only on a change or every 1-11 min, and
  // only a read corrects a datapoint after a lost UDP command — so a light is
  // now also asked with the broker up, at most once per LAN_STATUS_REFRESH_MS
  // (audit B5; govee2mqtt serve.rs polls every 30 s).
  it("asks a light for its status on the scan — always without the broker, with it once its values are stale", async () => {
    const { adapter, f } = await setupReady({ goveeEmail: "a@b.c", goveePassword: "pw" });
    const onDiscovery = f.lan.startArgs[0] as (d: { ip: string; device: string; sku: string }) => void;
    const onStatus = f.lan.startArgs[1] as (ip: string, s: unknown) => void;
    const light = { ip: "10.0.0.5", device: "AA:BB:CC:DD:EE:11", sku: "H6172" };

    f.mqtt.connected = false;
    onDiscovery(light);
    onDiscovery(light);
    expect(f.lan.requestStatus).toHaveBeenCalledTimes(2);

    // Broker up, the light has just answered a devStatus → its values are
    // fresh, even though the last request lies past the interval.
    f.lan.requestStatus.mockClear();
    f.mqtt.connected = true;
    const dev = internalOf(adapter)
      .deviceManager!.getDevices()
      .find(d => d.lanIp === "10.0.0.5")!;
    dev.lastLanStatusAskedAt = Date.now() - LAN_STATUS_REFRESH_MS;
    onStatus("10.0.0.5", { onOff: 1, brightness: 50, color: { r: 1, g: 2, b: 3 }, colorTemInKelvin: 0 });
    onDiscovery(light);
    expect(f.lan.requestStatus).not.toHaveBeenCalled();

    // The last answer ages past the interval → one request, then quiet again
    // even though the light does not answer.
    dev.lastLanStatusAt = Date.now() - LAN_STATUS_REFRESH_MS;
    dev.lastLanStatusAskedAt = Date.now() - LAN_STATUS_REFRESH_MS;
    onDiscovery(light);
    expect(f.lan.requestStatus).toHaveBeenCalledTimes(1);
    expect(f.lan.requestStatus).toHaveBeenCalledWith("10.0.0.5");
    onDiscovery(light);
    expect(f.lan.requestStatus).toHaveBeenCalledTimes(1);
  });

  it("port 4002 taken by another process becomes a user-actionable problem, cleared once listening (audit A5)", async () => {
    const { adapter, f } = await setupReady();
    const i = internalOf(adapter);
    f.lan.onListenPortBusy!("Port 4002 is in use");
    expect(i.log.warn).toHaveBeenCalledWith(expect.stringContaining("LAN port 4002 is taken by another process"));
    f.lan.onListenReady!();
    expect(i.log.info).toHaveBeenCalledWith(expect.stringContaining("LAN listening on port 4002"));
  });

  it("the LAN-scan settle timer enables the account reconcile only afterwards", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const dm = i.deviceManager as unknown as { accountReconcileEnabled: boolean };
    expect(i.lanScanDone).toBe(false);
    expect(dm.accountReconcileEnabled).toBe(false);

    const scanTimer = i.setTimeout.mock.calls.find(c => c[1] === 3_000);
    expect(scanTimer, "LAN scan settle timer must be armed").toBeDefined();
    (scanTimer![0] as () => void)();
    expect(i.lanScanDone).toBe(true);
    expect(dm.accountReconcileEnabled).toBe(true);
  });

  it("a socket error on a pinned interface becomes a user-actionable problem", async () => {
    const { adapter, f } = await setupReady({ bind: "192.168.1.9" });
    const i = internalOf(adapter);
    // native.bind is the listen address the admin's port-conflict check reads —
    // and the one the LAN client binds (until 2.36.0 the key was networkInterface).
    expect(f.lan.startArgs[3]).toBe("192.168.1.9");
    f.lan.onInterfaceError!("selected IP is gone");
    expect(i.log.warn).toHaveBeenCalledWith(expect.stringContaining("LAN unavailable"));
    f.lan.onListenReady!();
    expect(i.log.info).toHaveBeenCalledWith(expect.stringContaining("LAN listening"));
  });

  it("every outgoing connection leaves from the chosen address — an address the host does not carry means any", async () => {
    // fleet master network-address.ts (krobi 2026-10-03 00:27): the chosen address is the only one the adapter uses
    const carried = Object.values(os.networkInterfaces())
      .flat()
      .find(a => a && !a.internal && a.family === "IPv4")?.address;
    expect(carried, "the test host carries no IPv4 address of its own").toBeDefined();
    const account = { apiKey: "12345678-1234-1234-1234-123456789abc", goveeEmail: "a@b.c", goveePassword: "pw" };
    const chosen = await setupReady({ ...account, bind: carried });
    const i = internalOf(chosen.adapter) as unknown as {
      mqttClient: { localAddress?: string };
      openapiMqttClient: { localAddress?: string };
      callGate: { https: () => (o: Record<string, unknown>) => Promise<unknown> };
      outboundHttps: () => (o: Record<string, unknown>) => Promise<unknown>;
    };
    expect(i.mqttClient.localAddress).toBe(carried);
    expect(i.openapiMqttClient.localAddress).toBe(carried);
    const sent: Array<Record<string, unknown>> = [];
    i.callGate = { https: () => o => (sent.push(o), Promise.resolve(null)) };
    await i.outboundHttps()({ method: "GET", url: "https://openapi.api.govee.com/x", headers: {} });
    expect(sent[0].localAddress).toBe(carried);

    const missing = await setupReady({ ...account, bind: "203.0.113.7" });
    const j = internalOf(missing.adapter) as unknown as typeof i;
    expect(j.mqttClient.localAddress).toBeUndefined();
    j.callGate = { https: () => o => (sent.push(o), Promise.resolve(null)) };
    await j.outboundHttps()({ method: "GET", url: "https://openapi.api.govee.com/x", headers: {} });
    expect(sent[1]).not.toHaveProperty("localAddress");
  });
});

describe("GoveeAdapter — segment echo caps", () => {
  /**
   * Wire a device into the real DeviceManager and return its state prefix.
   *
   * @param adapter Adapter whose DeviceManager receives the device
   * @param segmentCount Learned segment count, or undefined for none
   */
  function withSegmentDevice(
    adapter: GoveeAdapter,
    segmentCount: number | undefined,
  ): Promise<{ device: GoveeDevice; prefix: string }> {
    const i = internalOf(adapter);
    const device = makeDevice({ lanIp: "10.0.0.5", segmentCount });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H6172_aabbccddee11", device);
    return Promise.resolve({ device, prefix: i.stateManager!.devicePrefix(device) });
  }

  it("drops batch echo indices above the learned physical count", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const { device, prefix } = await withSegmentDevice(adapter, 3);
    // DeviceManager exposes onSegmentBatchUpdate as a write-only setter that
    // forwards into the CommandRouter — read the installed callback from there.
    const router = (
      i.deviceManager as unknown as {
        commandRouter: {
          onSegmentBatchUpdate?: (
            d: GoveeDevice,
            b: { segments: number[]; color?: number; brightness?: number },
          ) => void;
        };
      }
    ).commandRouter;
    router.onSegmentBatchUpdate!(device, { segments: [0, 2, 7, 40], color: 0xff0000, brightness: 50 });
    await settle();
    expect(i.states.has(`${prefix}.segments.0.color`)).toBe(true);
    expect(i.states.has(`${prefix}.segments.2.color`)).toBe(true);
    // 7 and 40 are above the real strip length — writing them produces the
    // js-controller "has no existing object" WARN for every echo index.
    expect(i.states.has(`${prefix}.segments.7.color`)).toBe(false);
    expect(i.states.has(`${prefix}.segments.40.color`)).toBe(false);
  });

  it("writes nothing at all while the physical count is still unknown", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const { device, prefix } = await withSegmentDevice(adapter, undefined);
    const router = (
      i.deviceManager as unknown as {
        commandRouter: { onSegmentBatchUpdate?: (d: GoveeDevice, b: { segments: number[]; color?: number }) => void };
      }
    ).commandRouter;
    router.onSegmentBatchUpdate!(device, { segments: [0, 1], color: 0x00ff00 });
    await settle();
    expect([...i.states.keys()].filter(k => k.startsWith(`${prefix}.segments.`))).toEqual([]);
  });

  // Audit 2026-09-12 (T5): switching the cap to effectiveSegmentCount survived
  // the whole suite, although ten lines of comment explain why it must not be
  // that one — effectiveSegmentCount takes the MAXIMUM of the physical count
  // and the user's manual list, so a manual claim reaching beyond the hardware
  // would open the filter for echo indices that have no state object.
  it("keeps the physical cap even when the user's manual list claims more segments", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const { device, prefix } = await withSegmentDevice(adapter, 3);
    // The user marked index 9 as in use — a claim about a cut strip, not
    // evidence about what the hardware echoes back.
    device.manualMode = true;
    device.manualSegments = [0, 1, 9];
    const dm = i.deviceManager as unknown as {
      onMqttSegmentUpdate: (
        d: GoveeDevice,
        s: { index: number; brightness: number; r: number; g: number; b: number }[],
      ) => void;
    };
    dm.onMqttSegmentUpdate(device, [
      { index: 1, brightness: 80, r: 255, g: 0, b: 0 },
      { index: 7, brightness: 80, r: 0, g: 255, b: 0 },
    ]);
    await settle();
    expect(i.states.get(`${prefix}.segments.1.color`)?.val).toBe("#ff0000");
    expect(i.states.has(`${prefix}.segments.7.color`)).toBe(false);
  });

  it("applies the same cap to the MQTT per-segment push", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const { device, prefix } = await withSegmentDevice(adapter, 2);
    const dm = i.deviceManager as unknown as {
      onMqttSegmentUpdate: (
        d: GoveeDevice,
        s: { index: number; brightness: number; r: number; g: number; b: number }[],
      ) => void;
    };
    dm.onMqttSegmentUpdate(device, [
      { index: 0, brightness: 80, r: 255, g: 0, b: 0 },
      { index: 5, brightness: 80, r: 0, g: 255, b: 0 },
    ]);
    await settle();
    expect(i.states.get(`${prefix}.segments.0.color`)?.val).toBe("#ff0000");
    expect(i.states.has(`${prefix}.segments.5.color`)).toBe(false);
  });
});

describe("GoveeAdapter — gateway sensors", () => {
  it("never writes info.ip for a gateway-connected sensor", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const sensor = makeDevice({
      sku: "H5109",
      deviceId: "11:22:33:44:55:66",
      type: "devices.types.thermometer",
      gateway: "H5042 (ihoment_H5042_C0DE)",
    });
    const dm = i.deviceManager as unknown as { onLanIpChanged: (d: GoveeDevice, ip: string) => void };
    dm.onLanIpChanged(sensor, "10.0.0.9");
    await settle();
    const prefix = i.stateManager!.devicePrefix(sensor);
    // A gateway sensor shows info.gateway; an info.ip value here would be an
    // orphan (the state object does not exist for this device).
    expect(i.states.has(`${prefix}.info.ip`)).toBe(false);
  });

  it("writes info.ip for a normal LAN device", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const light = makeDevice();
    const dm = i.deviceManager as unknown as { onLanIpChanged: (d: GoveeDevice, ip: string) => void };
    dm.onLanIpChanged(light, "10.0.0.5");
    await settle();
    const id = `${i.stateManager!.devicePrefix(light)}.info.ip`;
    expect(i.states.get(id)?.val).toBe("10.0.0.5");
    // read-only, compared in memory: the device build writing the same address afterwards reaches no database
    const stored = i.states.get(id);
    await (i.stateManager as unknown as StateManager).writeReadOnly(id, "10.0.0.5");
    expect(i.states.get(id)).toBe(stored);
    await (i.stateManager as unknown as StateManager).writeReadOnly(id, "10.0.0.6");
    expect(i.states.get(id)).not.toBe(stored);
  });

  it("a reading whose write failed is not held as written — the next equal one goes out", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const id = "devices.h5179-0003.sensor.temperature";
    vi.spyOn(adapter, "setState").mockRejectedValueOnce(new Error("DB closed"));
    await expect(i.handlerHost.setState(id, { val: 21.2, ack: true, ts: 1_770_838_320_000 })).rejects.toThrow(
      "DB closed",
    );
    await i.handlerHost.setStateChanged(id, { val: 21.2, ack: true });
    expect(i.states.get(id)?.val).toBe(21.2);
  });

  it("a reading a handler writes is held in memory — the value stored before it goes out again", async () => {
    const { adapter } = setup();
    const i = internalOf(adapter);
    const id = "devices.h5179-0003.sensor.temperature";
    i.states.set(id, { val: 20, ack: true });
    await i.onReady();
    expect((i.stateManager as unknown as StateManager).holdsReadOnly(id, 20)).toBe(true); // the start's bulk read
    await i.handlerHost.setState(id, { val: 21.2, ack: true, ts: 1_770_838_320_000 });
    expect(i.states.get(id)?.val).toBe(21.2);
    await i.handlerHost.setStateChanged(id, { val: 20, ack: true });
    expect(i.states.get(id)?.val).toBe(20);
  });
});

describe("GoveeAdapter — message handling", () => {
  it("answers an unknown sendTo command instead of leaving the caller hanging", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    i.onMessage({ command: "totallyUnknown", from: "system.adapter.admin.0", callback: { id: 1 } });
    await settle();
    expect(i.sendTo).toHaveBeenCalledWith(
      "system.adapter.admin.0",
      "totallyUnknown",
      expect.objectContaining({ error: expect.stringContaining("Unknown command") }),
      expect.anything(),
    );
  });

  it("answers a message that arrives before the start built the router with an error (B8)", () => {
    const { adapter } = setup();
    const i = internalOf(adapter);
    i.onMessage({ command: "diagnostics", from: "system.adapter.admin.0", callback: { id: 1 } });
    expect(i.sendTo).toHaveBeenCalledWith(
      "system.adapter.admin.0",
      "diagnostics",
      { error: "Adapter is starting" },
      { id: 1 },
    );
  });

  it("the device manager answers its dm:* messages over the REAL host — once, and never 'Adapter is starting'", async () => {
    // js-controller hands every message to every `message` listener: dm-utils' own, registered in its constructor
    // in prepareInstance, and the adapter's router. The cards read the host `buildHost()` assembles; a reader
    // missing there throws only at runtime (Fallstricke: buildHost), so this drives the real one.
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const lamp = makeDevice({ sku: "H6172", deviceId: "AA:BB:CC:DD:EE:11", name: "Desk", lanIp: "10.0.0.5" });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H6172_aabbccddee11", lamp);
    const listeners = (adapter as unknown as { on: Mock }).on.mock.calls
      .filter(([event]) => event === "message")
      .map(([, listener]) => listener as (obj: unknown) => void);
    expect(listeners).toHaveLength(2);

    i.sendTo.mockClear();
    const message = { command: "dm:loadDevices", from: "system.adapter.admin.0", callback: { id: 7 }, _id: 7 };
    for (const listener of listeners) {
      listener(message);
    }
    await settle();

    expect(i.sendTo).toHaveBeenCalledTimes(1);
    const [to, command, reply] = i.sendTo.mock.calls[0] as [string, string, { add: Array<Record<string, unknown>> }];
    expect([to, command]).toEqual(["system.adapter.admin.0", "dm:loadDevices"]);
    const prefix = i.stateManager!.devicePrefix(lamp);
    expect(reply.add).toEqual([
      expect.objectContaining({
        id: prefix,
        name: "Desk",
        model: "H6172",
        identifier: "10.0.0.5",
        status: expect.objectContaining({
          connection: expect.objectContaining({ stateId: `govee-smart.0.${prefix}.info.online` }),
        }),
      }),
    ]);
    expect((reply.add[0].indicators as Array<{ id: string }>).map(badge => badge.id)).toEqual(["way-lan"]);
  });

  it("deleting a card over the REAL host takes the device's tree, keeps it excluded on disk and says so once — its LAN reply asks nothing", async () => {
    // The delete reads the exclusion list, both managers and the log through `buildHost()` — the same trap as the
    // cards: a reader missing there would only throw when a user deletes.
    const { adapter, f } = await setupReady();
    const i = internalOf(adapter);
    const lamp = makeDevice({ sku: "H6172", deviceId: "AA:BB:CC:DD:EE:11", name: "Desk", lanIp: "10.0.0.5" });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H6172_aabbccddee11", lamp);
    await (i.stateManager as unknown as StateManager).createInfoStates(lamp);
    const prefix = i.stateManager!.devicePrefix(lamp);
    const tree = (): string[] => [...i.objects.keys()].filter(key => key === prefix || key.startsWith(`${prefix}.`));
    expect(tree().length).toBeGreaterThan(1);
    const listeners = (adapter as unknown as { on: Mock }).on.mock.calls
      .filter(([event]) => event === "message")
      .map(([, listener]) => listener as (obj: unknown) => void);
    const post = async (id: number, command: string, message?: unknown): Promise<void> => {
      for (const listener of listeners) {
        listener({ command, message, from: "system.adapter.admin.0", callback: { id }, _id: id });
      }
      await settle();
    };
    // the admin always loads the cards before it offers their actions
    await post(7, "dm:loadDevices");
    i.sendTo.mockClear();
    i.log.info.mockClear();

    await post(8, "dm:deviceAction", { deviceId: prefix, actionId: "delete" });

    expect(i.sendTo).toHaveBeenCalledTimes(1);
    expect(i.sendTo.mock.calls[0].slice(1, 3)).toEqual([
      "dm:deviceAction",
      expect.objectContaining({ type: "result", result: { delete: prefix } }),
    ]);
    expect(tree()).toEqual([]);
    expect(i.deviceManager!.getDevices()).not.toContain(lamp);
    const onDisk = JSON.parse(fsReal.readFileSync(pathReal.join(currentDataDir(), "excluded.json"), "utf8")) as unknown;
    expect(onDisk).toEqual([expect.objectContaining({ sku: "H6172", deviceId: "AA:BB:CC:DD:EE:11", tree: prefix })]);
    expect(i.log.info.mock.calls.flat().filter(line => String(line).includes("Desk"))).toEqual([
      expect.stringMatching(/^Device Desk \(H6172\) deleted — removed \d+ datapoint\(s\)$/),
    ]);
    // the deleted light still answers the search: it is neither bound nor asked for its status
    f.lan.requestStatus.mockClear();
    const onDiscovery = f.lan.startArgs[0] as (d: { ip: string; device: string; sku: string }) => void;
    onDiscovery({ ip: "10.0.0.5", device: "AA:BB:CC:DD:EE:11", sku: "H6172" });
    expect(f.lan.requestStatus).not.toHaveBeenCalled();
    expect(i.deviceManager!.getDevices()).toEqual([]);
  });

  it("a device deleted before the restart stays out after it — the start reads the list from the data folder", async () => {
    const deleted = [{ sku: "H6172", deviceId: "AA:BB:CC:DD:EE:11", tree: "devices.h6172-ee11", name: "Desk" }];
    fsReal.writeFileSync(pathReal.join(currentDataDir(), "excluded.json"), JSON.stringify(deleted));
    const { adapter, f } = await setupReady();
    const i = internalOf(adapter);
    const onDiscovery = f.lan.startArgs[0] as (d: { ip: string; device: string; sku: string }) => void;
    onDiscovery({ ip: "10.0.0.5", device: "AA:BB:CC:DD:EE:11", sku: "H6172" });
    expect(f.lan.requestStatus).not.toHaveBeenCalled();
    expect(i.deviceManager!.getDevices()).toEqual([]);
    // positive control: a light that was never deleted comes in the same way
    onDiscovery({ ip: "10.0.0.6", device: "AA:BB:CC:DD:EE:22", sku: "H6172" });
    expect(i.deviceManager!.getDevices().map(d => d.deviceId)).toEqual(["AA:BB:CC:DD:EE:22"]);
  });

  it("a restart hands the LAN search its mode and every entered address before it starts", async () => {
    // The entered address lives in the device object (yamaha's `native.entered`); the start reads it through the
    // one device view the id move reads anyway, and the search must know it before its first datagram.
    const { adapter, f } = setup({ discovery: "manual" });
    const i = internalOf(adapter);
    i.objects.set("devices.h6172-ee11", {
      type: "device",
      common: { name: "Desk" },
      native: { sku: "H6172", deviceId: "AA:BB:CC:DD:EE:11", idScheme: 3, enteredIp: "192.168.1.60" },
    });
    await i.onReady();
    expect(f.lan.setDiscovery).toHaveBeenCalledWith("manual");
    expect(f.lan.setTypedAddress).toHaveBeenCalledWith("AA:BB:CC:DD:EE:11", "192.168.1.60");
    const started = f.lan.start.mock.invocationCallOrder[0];
    expect(f.lan.setDiscovery.mock.invocationCallOrder[0]).toBeLessThan(started);
    expect(f.lan.setTypedAddress.mock.invocationCallOrder[0]).toBeLessThan(started);
  });

  it("'+ Add' over the REAL host takes the answering light in, keeps its address in the device object and says so once", async () => {
    // The add reads the LAN client, both managers, the exclusion list and `lanDiscovered` through `buildHost()` —
    // a member missing there would only throw when a user adds a light (Fallstricke: buildHost).
    const { adapter, f } = await setupReady();
    const i = internalOf(adapter);
    const onDiscovery = f.lan.startArgs[0] as (d: { ip: string; device: string; sku: string }) => void;
    const light = { ip: "192.168.1.60", device: "AA:BB:CC:DD:EE:60", sku: "H6172" };
    f.lan.probe.mockImplementation(() => {
      // the real client hands the answer the usual way before the asker goes on
      onDiscovery(light);
      return Promise.resolve({ kind: "answered", device: light });
    });
    const listeners = (adapter as unknown as { on: Mock }).on.mock.calls
      .filter(([event]) => event === "message")
      .map(([, listener]) => listener as (obj: unknown) => void);
    const post = async (id: number, command: string, message?: unknown): Promise<void> => {
      for (const listener of listeners) {
        listener({ command, message, from: "system.adapter.admin.0", callback: { id }, _id: id });
      }
      await settle();
    };
    await post(7, "dm:instanceInfo");
    i.sendTo.mockClear();
    await post(8, "dm:instanceAction", { actionId: "add" });
    expect(i.sendTo).toHaveBeenCalledTimes(1);
    expect(i.sendTo.mock.calls[0].slice(1, 3)).toEqual([
      "dm:instanceAction",
      expect.objectContaining({ type: "form", origin: 8 }),
    ]);
    i.sendTo.mockClear();
    i.log.info.mockClear();

    await post(9, "dm:actionProgress", { origin: 8, data: { ip: "192.168.1.60" } });

    expect(f.lan.probe).toHaveBeenCalledWith("192.168.1.60", expect.any(Number));
    expect(i.sendTo).toHaveBeenCalledTimes(1);
    expect(i.sendTo.mock.calls[0].slice(1, 3)).toEqual([
      "dm:actionProgress",
      expect.objectContaining({ type: "result", result: { refresh: true } }),
    ]);
    const added = i.deviceManager!.getDevices().find(d => d.deviceId === "AA:BB:CC:DD:EE:60");
    expect(added?.lanIp).toBe("192.168.1.60");
    const prefix = i.stateManager!.devicePrefix(added!);
    expect((i.objects.get(prefix) as { native: Record<string, unknown> }).native.enteredIp).toBe("192.168.1.60");
    expect(f.lan.setTypedAddress).toHaveBeenCalledWith("AA:BB:CC:DD:EE:60", "192.168.1.60");
    expect(i.log.info.mock.calls.flat().filter(line => String(line).includes("by its address"))).toEqual([
      expect.stringMatching(/^Device .+ added by its address 192\.168\.1\.60$/),
    ]);
  });

  it("the adapter's own handler leaves a dm:* message to dm-utils even before the router stands — no 'Adapter is starting'", () => {
    const { adapter } = setup();
    const i = internalOf(adapter);
    i.onMessage({ command: "dm:loadDevices", from: "system.adapter.admin.0", callback: { id: 1 } });
    expect(i.sendTo).not.toHaveBeenCalled();
  });

  it("stays silent when the message carries no callback (broadcast)", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    i.onMessage({ command: "totallyUnknown", from: "system.adapter.admin.0" });
    await settle();
    expect(i.sendTo).not.toHaveBeenCalled();
  });

  it("the device list carries every real device plus what the wizard filters on", async () => {
    // One list serves both halves of the Expert tab since 2.31.0. The
    // diagnostics half needs EVERY device — a report is wanted precisely when
    // one misbehaves — so reachability and segment count travel per entry
    // instead of being filtered out here. Groups stay out: they never had
    // diagnostics and cannot be measured.
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const devices = (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices;
    devices.set("a", makeDevice({ deviceId: "a", name: "WithSegments", segmentCount: 10 }));
    devices.set("b", makeDevice({ deviceId: "b", name: "NoSegments", segmentCount: 0 }));
    devices.set("c", makeDevice({ deviceId: "c", name: "Offline", segmentCount: 5, state: { online: false } }));
    devices.set("d", makeDevice({ deviceId: "d", sku: "BaseGroup", name: "Group", segmentCount: 5 }));

    const host = i.buildMessageRouterHost();
    const list = (host.getDeviceList as () => { value: string; label: string; online: boolean; segments: number }[])();
    expect(list.map(e => e.value)).toEqual(["H6172:a", "H6172:b", "H6172:c"]);
    expect(list.find(e => e.value === "H6172:a")).toMatchObject({ online: true, segments: 10 });
    expect(list.find(e => e.value === "H6172:b")).toMatchObject({ segments: 0 });
    expect(list.find(e => e.value === "H6172:c")).toMatchObject({ online: false, segments: 5 });

    // A light that ignores frames over the LAN cannot be measured, so the wizard is offered none of its segments.
    vi.spyOn(
      (adapter as unknown as { deviceRegistry: { getQuirks: () => unknown } }).deviceRegistry,
      "getQuirks",
    ).mockReturnValue({
      brokenLanFrames: true,
    });
    expect((host.getDeviceList as () => { segments: number }[])().map(e => e.segments)).toEqual([0, 0, 0]);
  });

  it("a sendTo response is only sent when the caller expects one", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const host = i.buildMessageRouterHost();
    const send = host.sendResponse as (obj: unknown, data: unknown) => void;

    send({ command: "x", from: "system.adapter.admin.0", callback: { id: 1 } }, { ok: true });
    expect(i.sendTo).toHaveBeenCalledTimes(1);

    i.sendTo.mockClear();
    send({ command: "x", from: "system.adapter.admin.0" }, { ok: true });
    send({ command: "x", callback: { id: 1 } }, { ok: true });
    expect(i.sendTo).not.toHaveBeenCalled();
  });
});

describe("GoveeAdapter — manual segments + manual sync", () => {
  it("applyManualSegments stores the indices and rebuilds the segment tree", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const device = makeDevice({ segmentCount: 6 });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H6172_aabbccddee11", device);
    await applyManualSegments(i.handlerHost, device, true, [0, 1, 4]);
    expect(device.manualMode).toBe(true);
    expect(device.manualSegments).toEqual([0, 1, 4]);
    const prefix = i.stateManager!.devicePrefix(device);
    expect(i.states.get(`${prefix}.segments.manual_mode`)?.val).toBe(true);
    expect(i.states.get(`${prefix}.segments.manual_list`)?.val).toBe("0,1,4");
    // Gap index 2/3/5 must not exist as a channel.
    expect(i.objects.has(`${prefix}.segments.2`)).toBe(false);
    expect(i.objects.has(`${prefix}.segments.4`)).toBe(true);
  });

  it("turning manual mode off clears the list", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const device = makeDevice({ segmentCount: 3, manualMode: true, manualSegments: [0, 2] });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H6172_aabbccddee11", device);
    await applyManualSegments(i.handlerHost, device, false);
    expect(device.manualMode).toBe(false);
    expect(device.manualSegments).toBeUndefined();
    const prefix = i.stateManager!.devicePrefix(device);
    expect(i.states.get(`${prefix}.segments.manual_list`)?.val).toBe("");
  });

  it("the manual-sync button reports a failed account refresh instead of failing silently", async () => {
    const { adapter, f } = await setupReady({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(adapter);
    f.cloud.getDevices.mockRejectedValue(new Error("network down"));
    i.log.warn.mockClear();
    await cloudRetryHandler.syncDevicesManually(i.handlerHost);
    expect(i.log.warn).toHaveBeenCalledWith(expect.stringContaining("Manual device sync failed"));
    // A running adapter whose loop counted the list as loaded arms a retry again.
    expect(i.setTimeout.mock.calls.some(c => c[1] === 300_000)).toBe(true);
  });

  it("a successful manual sync resolves the group members again — a group added in the app (M9)", async () => {
    const { adapter, f } = await setupReady({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(adapter);
    f.api.hasBearerToken.mockReturnValue(true);
    f.cloud.getDevices.mockResolvedValue([
      {
        sku: "H61BE",
        device: "AA:BB:CC:DD:EE:11",
        deviceName: "Strip",
        type: "devices.types.light",
        capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
      },
    ]);
    f.api.fetchGroupMembers.mockClear();
    await cloudRetryHandler.syncDevicesManually(i.handlerHost);
    expect(f.api.fetchGroupMembers).toHaveBeenCalledTimes(1);
  });

  it("the manual-sync button without an API key says what it needs and arms no retry", async () => {
    const { adapter, f } = await setupReady();
    const i = internalOf(adapter);
    i.log.warn.mockClear();
    const timersBefore = i.setTimeout.mock.calls.length;
    await cloudRetryHandler.syncDevicesManually(i.handlerHost);
    expect(i.log.info).toHaveBeenCalledWith(expect.stringContaining("needs the Cloud API key"));
    expect(i.log.warn).not.toHaveBeenCalledWith(expect.stringContaining("Manual device sync failed"));
    expect(i.setTimeout.mock.calls.slice(timersBefore).some(c => c[1] === 300_000)).toBe(false);
    expect(f.cloud.getDevices).not.toHaveBeenCalled();
  });

  const purifier = {
    sku: "H7127",
    device: "AA:BB:CC:DD:EE:12",
    deviceName: "Purifier",
    type: "devices.types.air_purifier",
    capabilities: [{ type: "devices.capabilities.property", instance: "filterLifeTime" }],
  };
  const strip = {
    sku: "H61BE",
    device: "AA:BB:CC:DD:EE:11",
    deviceName: "Strip",
    type: "devices.types.light",
    capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
  };

  it("a manual sync after a failed start shows the Cloud connected and stands the retry down (DRY-2)", async () => {
    const ctx = setup({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(ctx.adapter);
    ctx.f.cloud.getDevices.mockRejectedValueOnce(new Error("network down"));
    await i.onReady();
    await settle();
    const retry = i.setTimeout.mock.calls.find(c => c[1] === 300_000);
    expect(retry, "the failed start arms the retry").toBeDefined();
    ctx.f.cloud.getDevices.mockResolvedValue([strip]);
    await cloudRetryHandler.syncDevicesManually(i.handlerHost);
    await settle();
    expect(i.states.get("info.cloudConnected")?.val).toBe(true);
    i.log.info.mockClear();
    (retry![0] as () => void)();
    await settle();
    expect(i.log.info).not.toHaveBeenCalledWith("Govee Cloud connection restored");
  });

  it("a manual sync reads the start value of a device the list brought — never of a known one", async () => {
    const { adapter, f } = await setupReady({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(adapter);
    f.cloud.getDevices.mockResolvedValue([strip]);
    await cloudRetryHandler.syncDevicesManually(i.handlerHost);
    await settle();
    f.cloud.getDeviceState.mockClear();
    f.cloud.getDeviceState.mockResolvedValue([
      { type: "devices.capabilities.property", instance: "filterLifeTime", state: { value: 64 } },
    ]);
    f.cloud.getDevices.mockResolvedValue([strip, purifier]);
    await cloudRetryHandler.syncDevicesManually(i.handlerHost);
    await settle();
    expect(f.cloud.getDeviceState.mock.calls).toEqual([["H7127", "AA:BB:CC:DD:EE:12"]]);
  });

  it("the start value of a synced device lands in its tree even while the tree is still being built", async () => {
    const { adapter, f } = await setupReady({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(adapter);
    f.cloud.getDeviceState.mockResolvedValue([
      { type: "devices.capabilities.property", instance: "filterLifeTime", state: { value: 64 } },
    ]);
    // Hold the Cloud half of the new device's build until the sync has returned.
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    const original = StateManager.prototype.createCloudStates;
    const spy = vi.spyOn(StateManager.prototype, "createCloudStates").mockImplementation(async function (
      this: StateManager,
      ...args: Parameters<typeof original>
    ) {
      await held;
      return original.apply(this, args);
    });
    // js-controller warns "has no existing object" for a value written before its object.
    const orphanWrites: string[] = [];
    const setState = (adapter as unknown as { setState: (id: string, s: unknown) => Promise<void> }).setState;
    (adapter as unknown as { setState: unknown }).setState = (id: string, s: unknown) => {
      const local = id.replace(`${i.namespace}.`, "");
      if (local.startsWith("devices.h7127-ee12.") && !i.objects.has(local)) {
        orphanWrites.push(local);
      }
      return setState(id, s);
    };
    try {
      f.cloud.getDevices.mockResolvedValue([purifier]);
      const sync = cloudRetryHandler.syncDevicesManually(i.handlerHost);
      await settle(5);
      release();
      await sync;
      await settle(5);
      expect(i.states.get("devices.h7127-ee12.sensor.filter_life_time")?.val).toBe(64);
      expect(i.states.has("devices.h7127-ee12.control.filter_life_time")).toBe(false);
      expect(orphanWrites).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("a restored Cloud reads the states only after the trees the list queued are built", async () => {
    const ctx = setup({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(ctx.adapter);
    ctx.f.cloud.getDevices.mockRejectedValueOnce(new Error("network down"));
    await i.onReady();
    await settle();
    const retry = i.setTimeout.mock.calls.find(c => c[1] === 300_000);
    ctx.f.cloud.getDeviceState.mockResolvedValue([
      { type: "devices.capabilities.property", instance: "filterLifeTime", state: { value: 51 } },
    ]);
    ctx.f.cloud.getDevices.mockResolvedValue([purifier]);
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    const original = StateManager.prototype.createCloudStates;
    const spy = vi.spyOn(StateManager.prototype, "createCloudStates").mockImplementation(async function (
      this: StateManager,
      ...args: Parameters<typeof original>
    ) {
      await held;
      return original.apply(this, args);
    });
    const orphanWrites: string[] = [];
    const setState = (ctx.adapter as unknown as { setState: (id: string, s: unknown) => Promise<void> }).setState;
    (ctx.adapter as unknown as { setState: unknown }).setState = (id: string, s: unknown) => {
      const local = id.replace(`${i.namespace}.`, "");
      if (local.startsWith("devices.h7127-ee12.") && !i.objects.has(local)) {
        orphanWrites.push(local);
      }
      return setState(id, s);
    };
    try {
      (retry![0] as () => void)();
      await settle(5);
      release();
      await settle(10);
      expect(i.states.get("devices.h7127-ee12.sensor.filter_life_time")?.val).toBe(51);
      expect(orphanWrites).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("the handler view exposes live values, not copies — a flag flipped later reads through", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const host = (adapter as unknown as { handlerHost: { readyLogged: boolean; statesReady: boolean } }).handlerHost;
    expect(host.statesReady).toBe(true);
    expect(host.readyLogged).toBe(i.readyLogged);
    host.readyLogged = true; // a handler owns this flag and writes it back
    expect(i.readyLogged).toBe(true);
  });
});

describe("GoveeAdapter — state-change boundary", () => {
  it("a crashing state-change handler is caught and logged, not thrown", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const device = makeDevice({ lanIp: "10.0.0.5" });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H6172_aabbccddee11", device);
    const prefix = i.stateManager!.devicePrefix(device);
    // Blow up inside the router (not at a call site that has its own catch) —
    // the boundary in main.onStateChange must turn it into one warn line.
    (i.stateManager as unknown as { devicePrefix: unknown }).devicePrefix = () => {
      throw new Error("objects db down");
    };
    await i.onStateChange(`${i.namespace}.${prefix}.control.power`, { val: true, ack: false });
    expect(i.log.warn).toHaveBeenCalledWith(expect.stringContaining("onStateChange crashed"));
  });
});

describe("GoveeAdapter — a command the router cannot place anywhere", () => {
  // Audit 2026-09-12 follow-up (F9, 2026-09-14): resolveTransport answers
  // `skip` when a light has neither a LAN address nor a cloud channel — every
  // light in the seconds after a start, or one the scan never found. The skip
  // used to return normally, so the router acked control.power and the report
  // logged `ok:true` for a command that never left the adapter. Same class as
  // F1, on the light path; driven through the real DeviceManager + router.
  it("is neither acked nor reported as sent — one warn names the reason", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const light = makeDevice({ lanIp: undefined, channels: { lan: true, mqtt: false, cloud: false } });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H6172_aabbccddee11", light);
    const prefix = i.stateManager!.devicePrefix(light);
    i.setState.mockClear();
    i.log.warn.mockClear();

    await i.onStateChange(`${i.namespace}.${prefix}.control.power`, { val: true, ack: false });

    expect(i.setState.mock.calls.filter(c => String(c[0]).endsWith(".control.power"))).toHaveLength(0);
    const warns = i.log.warn.mock.calls.map(c => String(c[0]));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatch(/Command failed .*No channel available/);
  });
});

describe("GoveeAdapter onReady — state-creation drain", () => {
  it("waits for state-creation promises that are queued WHILE it is draining", async () => {
    const { adapter } = setup();
    const i = internalOf(adapter);
    let secondBatchRan = false;
    let statesReadyDuringSecondBatch: boolean | null = null;

    // A late LAN discovery pushes a fresh promise into the queue while onReady
    // awaits the first batch. A single Promise.all would flip statesReady with
    // that work still pending → an incomplete initial state tree.
    i.stateCreationQueue.push(
      Promise.resolve().then(() => {
        i.stateCreationQueue.push(
          new Promise<void>(resolve =>
            setTimeout(() => {
              secondBatchRan = true;
              statesReadyDuringSecondBatch = i.statesReady;
              resolve();
            }, 0),
          ),
        );
      }),
    );

    await i.onReady();
    expect(secondBatchRan).toBe(true);
    expect(statesReadyDuringSecondBatch).toBe(false);
    expect(i.statesReady).toBe(true);
    expect(i.stateCreationQueue).toHaveLength(0);
  });

  it("the legacy cloud-state cleanup writes no info line — an automatic correction is silent", async () => {
    const dataDir = currentDataDir();
    fsReal.mkdirSync(pathReal.join(dataDir, "cache"), { recursive: true });
    // A pure-LAN light (no API key ever): matches the migration condition on
    // EVERY start, so an unconditional info line is permanent log noise for
    // exactly the credential-less target group.
    fsReal.writeFileSync(
      pathReal.join(dataDir, "cache", "h6172_ee11.json"),
      JSON.stringify({
        sku: "H6172",
        deviceId: "AA:BB:CC:DD:EE:11",
        name: "Strip",
        type: "devices.types.light",
        capabilities: [],
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        lanIp: "10.0.0.5",
        cachedAt: Date.now(),
        lastSeenOnNetwork: Date.now(),
      }),
    );
    const ctx = setup();
    const i = internalOf(ctx.adapter);
    // The cached lanIp is deliberately NOT trusted on load — feed a discovery
    // frame from start() so the device really is LAN-bound when the migration
    // block runs later in onReady.
    ctx.f.lan.start.mockImplementation((...args: unknown[]) => {
      ctx.f.lan.startArgs = args;
      (args[0] as (d: { ip: string; device: string; sku: string }) => void)({
        ip: "10.0.0.5",
        device: "AA:BB:CC:DD:EE:11",
        sku: "H6172",
      });
    });
    await i.onReady();

    expect(i.deviceManager!.getDevices()[0].lanIp).toBe("10.0.0.5");
    const removedLines = i.log.info.mock.calls.filter(c => String(c[0]).includes("legacy cloud-owned state"));
    expect(removedLines).toHaveLength(0);
  });

  function seedLanLightWithLeftovers(ctx: ReturnType<typeof setup>): void {
    const dataDir = currentDataDir();
    fsReal.mkdirSync(pathReal.join(dataDir, "cache"), { recursive: true });
    fsReal.writeFileSync(
      pathReal.join(dataDir, "cache", "h6172_ee11.json"),
      JSON.stringify({
        sku: "H6172",
        deviceId: "AA:BB:CC:DD:EE:11",
        name: "Strip",
        type: "devices.types.light",
        capabilities: [],
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        cachedAt: Date.now(),
        lastSeenOnNetwork: Date.now(),
      }),
    );
    const i = internalOf(ctx.adapter);
    i.objects.set("devices.h6172-ee11.scenes.light_scene", { type: "state", common: {}, native: {} });
    ctx.f.lan.start.mockImplementation((...args: unknown[]) => {
      ctx.f.lan.startArgs = args;
      (args[0] as (d: { ip: string; device: string; sku: string }) => void)({
        ip: "10.0.0.5",
        device: "AA:BB:CC:DD:EE:11",
        sku: "H6172",
      });
    });
  }

  it("without an API key the pure-LAN leftovers go — the purpose the migration names", async () => {
    const ctx = setup();
    seedLanLightWithLeftovers(ctx);
    const i = internalOf(ctx.adapter);
    await i.onReady();
    expect(i.objects.has("devices.h6172-ee11.scenes.light_scene")).toBe(false);
  });

  it("with an API key a light without capabilities yet keeps its Cloud datapoints (M8)", async () => {
    // A failed Cloud start leaves a LAN light without capabilities — the
    // migration took its scenes with their values, rooms and history.
    const ctx = setup({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    ctx.f.cloud.getDevices.mockRejectedValue(new Error("network down"));
    seedLanLightWithLeftovers(ctx);
    const i = internalOf(ctx.adapter);
    await i.onReady();
    expect(i.objects.has("devices.h6172-ee11.scenes.light_scene")).toBe(true);
  });
});

describe("GoveeAdapter — cache vs cloud start", () => {
  it("a cache hit skips the cloud device fetch; the Cloud datapoints wait for the first accepted call", async () => {
    // Pre-seed a cache file so DeviceManager.loadFromCache() finds a device.
    const dataDir = currentDataDir();
    fsReal.mkdirSync(pathReal.join(dataDir, "cache"), { recursive: true });
    fsReal.writeFileSync(
      pathReal.join(dataDir, "cache", "h5179_ee11.json"),
      JSON.stringify({
        sku: "H5179",
        deviceId: "AA:BB:CC:DD:EE:11",
        name: "Thermo",
        type: "devices.types.thermometer",
        capabilities: [{ type: "devices.capabilities.property", instance: "sensorTemperature" }],
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        cachedAt: Date.now(),
        lastSeenOnNetwork: Date.now(),
      }),
    );
    const { adapter, f } = await setupReady({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(adapter);
    expect(i.log.info).toHaveBeenCalledWith(expect.stringContaining("Loaded 1 device(s) from cache"));
    // No lights in the cache → no cloud refetch needed.
    expect(f.cloud.getDevices).not.toHaveBeenCalled();
    expect(i.cloudWasConnected).toBe(true);
    // The cache is not a Cloud contact — nothing talked to Govee yet.
    expect(i.states.get("info.cloudConnected")).toEqual({ val: false, ack: true });
    expect(i.cloudInitDone).toBe(true);
    // The first call Govee accepts turns both datapoints on.
    const contact = f.cloud.setContactHook.mock.calls[0][0] as (o: string) => void;
    contact("ok");
    expect(i.states.get("info.cloudConnected")).toEqual({ val: true, ack: true });
    expect(i.states.get("groups.info.online")).toEqual({ val: true, ack: true });
  });

  it("reads device states even when the cache alone was enough, but never for a light (issue #47)", async () => {
    // An account with no light: loadFromCache() returns true and the whole
    // cloud phase is skipped, so /device/state was never called and every
    // `property` sensor stayed on its default forever.
    //
    // Since 2.35.0 the read runs once, after the drain, for every cloud device;
    // a light with a local API is protected by the loader's own LAN guard
    // (its address is set by the scan long before the read — pinned below).
    const dataDir = currentDataDir();
    fsReal.mkdirSync(pathReal.join(dataDir, "cache"), { recursive: true });
    const cached = (sku: string, id: string, type: string, caps: unknown[]): string =>
      JSON.stringify({
        sku,
        deviceId: id,
        name: sku,
        type,
        capabilities: caps,
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        cachedAt: Date.now(),
        lastSeenOnNetwork: Date.now(),
      });
    fsReal.writeFileSync(
      pathReal.join(dataDir, "cache", "h7127_ee11.json"),
      cached("H7127", "AA:BB:CC:DD:EE:11", "devices.types.air_purifier", [
        { type: "devices.capabilities.property", instance: "filterLifeTime" },
      ]),
    );
    const ctx = setup({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(ctx.adapter);
    // Return a real reading — asserting only that the call fired would prove
    // the plumbing, not the thing the user reported (filter life stuck at 0).
    ctx.f.cloud.getDeviceState.mockResolvedValue([
      { type: "devices.capabilities.property", instance: "filterLifeTime", state: { value: 73 } },
    ]);
    await i.onReady();
    await settle();

    expect(ctx.f.cloud.getDevices).not.toHaveBeenCalled();
    expect(ctx.f.cloud.getDeviceState).toHaveBeenCalledWith("H7127", "AA:BB:CC:DD:EE:11");
    expect(i.states.get("devices.h7127-ee11.sensor.filter_life_time")).toEqual({ val: 73, ack: true });
    expect(i.cloudInitDone).toBe(true);
  });

  it("an installation with a light AND an appliance reads the appliance's state after the tree exists", async () => {
    // Pins the order for the cache-miss path. Until 2.35.0 that path called the
    // loader BEFORE the state-creation drain and relied on the callbacks having
    // finished during loadFromCloud's own awaits (they had — measured). The
    // read now sits after the drain on both paths; this test fails if it is
    // ever moved back and the objects are not there at read time.
    const dataDir = currentDataDir();
    fsReal.mkdirSync(pathReal.join(dataDir, "cache"), { recursive: true });
    const cached = (sku: string, deviceId: string, type: string, capabilities: unknown[]): string =>
      JSON.stringify({
        sku,
        deviceId,
        name: sku,
        type,
        capabilities,
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        cachedAt: Date.now(),
        lastSeenOnNetwork: Date.now(),
      });
    fsReal.writeFileSync(
      pathReal.join(dataDir, "cache", "h6172_ee22.json"),
      cached("H6172", "AA:BB:CC:DD:EE:22", "devices.types.light", [
        { type: "devices.capabilities.on_off", instance: "powerSwitch" },
      ]),
    );
    fsReal.writeFileSync(
      pathReal.join(dataDir, "cache", "h7127_ee11.json"),
      cached("H7127", "AA:BB:CC:DD:EE:11", "devices.types.air_purifier", [
        { type: "devices.capabilities.property", instance: "filterLifeTime" },
      ]),
    );
    const ctx = setup({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(ctx.adapter);
    // A light in the cache makes loadFromCache() return false — the cloud list
    // is fetched, and this is the path the reporter's neighbours with lights take.
    ctx.f.cloud.getDevices.mockResolvedValue([
      {
        sku: "H6172",
        device: "AA:BB:CC:DD:EE:22",
        deviceName: "Strip",
        type: "devices.types.light",
        capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
      },
      {
        sku: "H7127",
        device: "AA:BB:CC:DD:EE:11",
        deviceName: "Purifier",
        type: "devices.types.air_purifier",
        capabilities: [{ type: "devices.capabilities.property", instance: "filterLifeTime" }],
      },
    ]);
    const objectExistedAtRead: boolean[] = [];
    ctx.f.cloud.getDeviceState.mockImplementation((sku: string) => {
      if (sku !== "H7127") {
        return Promise.resolve([]);
      }
      objectExistedAtRead.push(i.objects.has("devices.h7127-ee11.sensor.filter_life_time"));
      return Promise.resolve([
        { type: "devices.capabilities.property", instance: "filterLifeTime", state: { value: 73 } },
      ]);
    });
    await i.onReady();
    await settle();

    expect(ctx.f.cloud.getDevices).toHaveBeenCalled();
    expect(objectExistedAtRead, "the state read happens after the tree exists").toEqual([true]);
    expect(i.states.get("devices.h7127-ee11.sensor.filter_life_time")).toEqual({ val: 73, ack: true });
    expect(i.states.has("devices.h7127-ee11.control.filter_life_time"), "no stray write in the wrong channel").toBe(
      false,
    );
  });

  it("a status push during the start-up seed read is held and written after it — the device's own word wins", async () => {
    // The account broker is connected before the state tree exists. A push in
    // that window must not be written (no channel known yet → control.*) and
    // must not be lost either: it is the device's newest word, and the seed
    // read it races is a cloud call that can fail. Held, released after the
    // seed — so its value, not the seed's, is what the tree shows.
    const dataDir = currentDataDir();
    fsReal.mkdirSync(pathReal.join(dataDir, "cache"), { recursive: true });
    fsReal.writeFileSync(
      pathReal.join(dataDir, "cache", "h7127_ee11.json"),
      JSON.stringify({
        sku: "H7127",
        deviceId: "AA:BB:CC:DD:EE:11",
        name: "H7127",
        type: "devices.types.air_purifier",
        capabilities: [{ type: "devices.capabilities.property", instance: "filterLifeTime" }],
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        cachedAt: Date.now(),
        lastSeenOnNetwork: Date.now(),
      }),
    );
    const ctx = setup({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(ctx.adapter);
    ctx.f.cloud.getDeviceState.mockImplementation(() => {
      // The push lands while the seed read is in flight: device known, tree
      // created, gate still closed. The 2026-09-10 export's `aa 19` frame —
      // filter 73 %; the seed answers 72.
      (i.deviceManager as unknown as { handleMqttStatus(u: unknown): void }).handleMqttStatus({
        sku: "H7127",
        device: "AA:BB:CC:DD:EE:11",
        cmd: "status",
        transaction: "o_1789018372832",
        state: { onOff: 0 },
        op: { command: ["qhkA//8GAEkAAAAAAAAAAAAAAPw="] },
      });
      return Promise.resolve([
        { type: "devices.capabilities.property", instance: "filterLifeTime", state: { value: 72 } },
      ]);
    });
    await i.onReady();
    await settle();

    expect(ctx.f.cloud.getDeviceState).toHaveBeenCalledWith("H7127", "AA:BB:CC:DD:EE:11");
    expect(
      i.states.get("devices.h7127-ee11.sensor.filter_life_time"),
      "the held push is written after the seed",
    ).toEqual({
      val: 73,
      ack: true,
    });
    expect(
      i.states.has("devices.h7127-ee11.control.filter_life_time"),
      "nothing was written into the wrong channel",
    ).toBe(false);
  });

  it("a light with a local API keeps its LAN-owned values through the start-up state read (LAN-first on the wiring)", async () => {
    // The state read returns values for every cloud device now — for the
    // first time since v0.1.0 — and a light with a local API is a target too.
    // Its power, brightness, colour and colour temperature belong to the LAN
    // (CLAUDE.md, hard rule): the loader skips them while `lanIp` is set. The
    // UDP scan is started at the top of onReady and has answered long before
    // the cloud phase and the drain are over, so `lanIp` is there when the
    // read runs. The loader's guard is unit-tested on its own; this pins the
    // chain scan → cache merge → cloud merge → read, which is what Task 3
    // rewires.
    const dataDir = currentDataDir();
    fsReal.mkdirSync(pathReal.join(dataDir, "cache"), { recursive: true });
    fsReal.writeFileSync(
      pathReal.join(dataDir, "cache", "h6172_ee22.json"),
      JSON.stringify({
        sku: "H6172",
        deviceId: "AA:BB:CC:DD:EE:22",
        name: "Strip",
        type: "devices.types.light",
        capabilities: [
          { type: "devices.capabilities.on_off", instance: "powerSwitch" },
          { type: "devices.capabilities.range", instance: "brightness" },
        ],
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        cachedAt: Date.now(),
        lastSeenOnNetwork: Date.now(),
      }),
    );
    const ctx = setup({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(ctx.adapter);
    // The scan answers for THIS light — the id the cache and the cloud list carry.
    ctx.f.lan.start.mockImplementation((onDevice: (d: unknown) => void) => {
      onDevice({ ip: "192.168.1.22", device: "AA:BB:CC:DD:EE:22", sku: "H6172" });
    });
    ctx.f.cloud.getDevices.mockResolvedValue([
      {
        sku: "H6172",
        device: "AA:BB:CC:DD:EE:22",
        deviceName: "Strip",
        type: "devices.types.light",
        capabilities: [
          { type: "devices.capabilities.on_off", instance: "powerSwitch" },
          { type: "devices.capabilities.range", instance: "brightness" },
        ],
      },
    ]);
    // The cloud claims ON at 42 % — the LAN has said nothing of the kind.
    ctx.f.cloud.getDeviceState.mockResolvedValue([
      { type: "devices.capabilities.on_off", instance: "powerSwitch", state: { value: 1 } },
      { type: "devices.capabilities.range", instance: "brightness", state: { value: 42 } },
    ]);
    await i.onReady();
    await settle();

    expect(ctx.f.cloud.getDeviceState, "the light IS read — its cloud-only values may flow").toHaveBeenCalledWith(
      "H6172",
      "AA:BB:CC:DD:EE:22",
    );
    expect(i.states.get("devices.h6172-ee22.control.power")?.val, "power stays the LAN's word").not.toBe(true);
    expect(i.states.get("devices.h6172-ee22.control.brightness")?.val, "brightness stays the LAN's word").not.toBe(42);
  });

  it("skips a LAN-discovered light on the cached path — LAN owns those values", async () => {
    // The light cannot come from the cache: loadFromCache() returns false the
    // moment one is present, and then this branch never runs. It arrives from
    // the UDP scan, which runs in parallel and can add a light AFTER the cache
    // decided. A scan-discovered light carries no cloud capabilities, so the
    // loader never targets it.
    const dataDir = currentDataDir();
    fsReal.mkdirSync(pathReal.join(dataDir, "cache"), { recursive: true });
    fsReal.writeFileSync(
      pathReal.join(dataDir, "cache", "h7127_ee11.json"),
      JSON.stringify({
        sku: "H7127",
        deviceId: "AA:BB:CC:DD:EE:11",
        name: "Purifier",
        type: "devices.types.air_purifier",
        capabilities: [{ type: "devices.capabilities.property", instance: "filterLifeTime" }],
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        cachedAt: Date.now(),
        lastSeenOnNetwork: Date.now(),
      }),
    );
    const ctx = setup({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(ctx.adapter);
    ctx.f.cloud.getDeviceState.mockResolvedValue([]);
    // The account list names the purifier — an empty list next to a known
    // device is retried once instead of read (2.40.0), and that is not what
    // this test is about.
    ctx.f.cloud.getDevices.mockResolvedValue([
      {
        sku: "H7127",
        device: "AA:BB:CC:DD:EE:11",
        deviceName: "Purifier",
        type: "devices.types.air_purifier",
        capabilities: [{ type: "devices.capabilities.property", instance: "filterLifeTime" }],
      },
    ]);
    // The UDP scan answers the moment it is started — i.e. after the cache
    // decided there is no light, and before the cached branch runs its loop.
    ctx.f.lan.start.mockImplementation((onDevice: (d: unknown) => void) => {
      onDevice({ ip: "192.168.1.50", device: "AA:BB:CC:DD:EE:22", sku: "H6076" });
    });
    await i.onReady();
    await settle();

    expect(ctx.f.cloud.getDeviceState).toHaveBeenCalledWith("H7127", "AA:BB:CC:DD:EE:11");
    expect(ctx.f.cloud.getDeviceState).not.toHaveBeenCalledWith("H6076", "AA:BB:CC:DD:EE:22");
  });

  it("a light with no local API is reachable when Govee's state read says so", async () => {
    // The reported regression (krobi + Joylancer, five models): such a light
    // showed as unreachable while it still controlled fine. The evidence was
    // there all along — Govee's `/device/state` response carries the device's
    // reachability — but the value translator has no `online` branch, so the
    // adapter discarded it and the device had no evidence at all.
    //
    // 2.29.0 tried to close that by inferring reachability from the cloud
    // CHANNEL instead. That reported two unplugged strips as reachable on the
    // live system. This is the honest source.
    const dataDir = currentDataDir();
    fsReal.mkdirSync(pathReal.join(dataDir, "cache"), { recursive: true });
    fsReal.writeFileSync(
      pathReal.join(dataDir, "cache", "h6172_ee11.json"),
      JSON.stringify({
        sku: "H6172",
        deviceId: "AA:BB:CC:DD:EE:11",
        name: "Cloud Strip",
        type: "devices.types.light",
        capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        cachedAt: Date.now(),
        lastSeenOnNetwork: Date.now(),
      }),
    );
    const ctx = setup({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(ctx.adapter);
    ctx.f.cloud.getDevices.mockResolvedValue([
      {
        sku: "H6172",
        device: "AA:BB:CC:DD:EE:11",
        deviceName: "Cloud Strip",
        type: "devices.types.light",
        capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
      },
    ]);
    // Govee says the device is online — this is the bit that used to be thrown away.
    ctx.f.cloud.getDeviceState.mockResolvedValue([
      { type: "devices.capabilities.online", instance: "online", state: { value: true } },
    ]);
    await i.onReady();
    await settle();

    const device = i.deviceManager!.getDevices()[0];
    expect(device.lanIp).toBeFalsy();

    const syncCall = i.setInterval.mock.calls.find(c => c[1] === 20_000);
    (syncCall![0] as () => void)();
    await settle();

    expect(i.states.get("devices.h6172-ee11.info.online")).toEqual({ val: true, ack: true });
  });

  it("an unplugged light with no local API stays unreachable — no evidence, no green", async () => {
    // Measured on the live system 2026-09-03: two strips of krobi's are
    // physically unplugged. 2.29.0 showed both as reachable.
    const dataDir = currentDataDir();
    fsReal.mkdirSync(pathReal.join(dataDir, "cache"), { recursive: true });
    fsReal.writeFileSync(
      pathReal.join(dataDir, "cache", "h6172_ee11.json"),
      JSON.stringify({
        sku: "H6172",
        deviceId: "AA:BB:CC:DD:EE:11",
        name: "Unplugged Strip",
        type: "devices.types.light",
        capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        cachedAt: Date.now(),
        lastSeenOnNetwork: Date.now(),
      }),
    );
    const ctx = setup({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(ctx.adapter);
    ctx.f.cloud.getDevices.mockResolvedValue([
      {
        sku: "H6172",
        device: "AA:BB:CC:DD:EE:11",
        deviceName: "Unplugged Strip",
        type: "devices.types.light",
        capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
      },
    ]);
    // Govee returns nothing about reachability — the account knows the device,
    // the device itself says nothing.
    ctx.f.cloud.getDeviceState.mockResolvedValue([]);
    await i.onReady();
    await settle();

    const syncCall = i.setInterval.mock.calls.find(c => c[1] === 20_000);
    (syncCall![0] as () => void)();
    await settle();

    expect(i.states.get("devices.h6172-ee11.info.online")).toEqual({ val: false, ack: true });
  });

  it("an explicit offline from Govee wins over everything else", async () => {
    // The direction that must keep working: when Govee itself says the device
    // is offline, that is the answer — no channel state, no cache value and no
    // later poll may talk it up.
    const dataDir = currentDataDir();
    fsReal.mkdirSync(pathReal.join(dataDir, "cache"), { recursive: true });
    fsReal.writeFileSync(
      pathReal.join(dataDir, "cache", "h6172_ee11.json"),
      JSON.stringify({
        sku: "H6172",
        deviceId: "AA:BB:CC:DD:EE:11",
        name: "Cloud Strip",
        type: "devices.types.light",
        capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        cachedAt: Date.now(),
        lastSeenOnNetwork: Date.now(),
      }),
    );
    const ctx = setup({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(ctx.adapter);
    ctx.f.cloud.getDevices.mockResolvedValue([
      {
        sku: "H6172",
        device: "AA:BB:CC:DD:EE:11",
        deviceName: "Cloud Strip",
        type: "devices.types.light",
        capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
      },
    ]);
    ctx.f.cloud.getDeviceState.mockResolvedValue([
      { type: "devices.capabilities.online", instance: "online", state: { value: false } },
    ]);
    await i.onReady();
    await settle();

    const syncCall = i.setInterval.mock.calls.find(c => c[1] === 20_000);
    (syncCall![0] as () => void)();
    await settle();

    expect(i.states.get("devices.h6172-ee11.info.online")).toEqual({ val: false, ack: true });
    // …and the device carries Govee's word, so nothing derives around it later.
    expect(i.deviceManager!.getDevices()[0].state.cloudReportedOnline).toBe(false);
  });

  it("an empty cache goes to the cloud and records the outcome", async () => {
    const { adapter, f } = await setupReady({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(adapter);
    expect(f.cloud.getDevices).toHaveBeenCalled();
    // Empty account → loadFromCloud resolves ok, so cloudConnected is true.
    expect(i.states.get("info.cloudConnected")?.val).toBe(true);
    expect(i.statesReady).toBe(true);
  });
});

// ===========================================================================
// Wiring. Every callback main.ts hands to a collaborator is one line of glue —
// and one line of glue is exactly what left the manual-sync button dead for ten
// releases. These pull the registered callbacks back out of the fakes and fire
// them.
// ===========================================================================
describe("GoveeAdapter — callback wiring", () => {
  function fullSetup(extra: Record<string, unknown> = {}): Promise<{ adapter: GoveeAdapter; f: Fakes }> {
    return setupReady({
      apiKey: "12345678-1234-1234-1234-123456789abc",
      goveeEmail: "a@b.c",
      goveePassword: "pw",
      ...extra,
    });
  }
  const firstArg = <T>(fn: ReturnType<typeof vi.fn>): T => {
    expect(fn, "callback must have been registered").toHaveBeenCalled();
    return fn.mock.calls[0][0] as T;
  };

  it("the admin login test counts into the live client's login window — never a fresh one per click (H2, 3.1.0)", async () => {
    const { adapter, f } = await fullSetup();
    const live = firstArg<(account: string) => number>(f.mqtt.setLoginWait);
    const host = internalOf(adapter).buildMessageRouterHost();
    const probe = host.createMqttProbeClient as (email: string, password: string) => unknown;
    // one mock stands for both clients — only the probe's own call counts
    f.mqtt.setLoginWait.mockClear();
    probe("a@b.c", "pw");
    expect(f.mqtt.enableProbeMode).toHaveBeenCalled();
    expect(f.mqtt.setLoginWait.mock.calls.at(-1)?.[0]).toBe(live);
    // the answer is the call gate's, for exactly the account asked
    const account = deriveGoveeClientId("a@b.c");
    const now = Date.now();
    (adapter as unknown as { callGate: CallGate }).callGate.remember({
      [`Govee account login|0|account ${account}`]: { seconds: 3600, ends: [now, now, now] },
    });
    expect(live(account)).toBeGreaterThan(3_590_000);
    expect(live(deriveGoveeClientId("other@b.c"))).toBe(0);
  });

  it("MQTT verification: 'pending' opens the code field + nudges, 'consumed' remembers the code outside the settings", async () => {
    const { adapter, f } = await fullSetup({ mqttVerificationCode: "123456" });
    const i = internalOf(adapter);
    expect(f.mqtt.setVerificationCode).toHaveBeenCalledWith("123456");
    const onFailed = firstArg<(reason: string) => void>(f.mqtt.setOnVerificationFailed);
    onFailed("pending");
    await settle();
    expect(i.states.get("info.verificationPending")).toEqual({ val: true, ack: true });
    expect(i.log.warn).toHaveBeenCalledWith(expect.stringContaining("requires a verification code"));

    // Govee accepted the code → it is remembered as spent in the data folder; the settings stay as the user left them
    // (round 170: the adapter never writes its own instance `native` at runtime).
    i.extendForeignObjectAsync.mockClear();
    firstArg<() => void>(f.mqtt.setOnVerificationConsumed)();
    await vi.waitFor(() => expect(cloudCredsModule.usableVerificationCode(currentDataDir(), "123456")).toBe(""));
    expect(i.extendForeignObjectAsync).not.toHaveBeenCalledWith(`system.adapter.${i.namespace}`, expect.anything());
  });

  it("MQTT 'failed' verification remembers the rejected code and names the rejection", async () => {
    const { adapter, f } = await fullSetup({ mqttVerificationCode: "999999" });
    const i = internalOf(adapter);
    i.extendForeignObjectAsync.mockClear();
    firstArg<(reason: string) => void>(f.mqtt.setOnVerificationFailed)("failed");
    await vi.waitFor(() => expect(cloudCredsModule.usableVerificationCode(currentDataDir(), "999999")).toBe(""));
    expect(i.log.warn).toHaveBeenCalledWith(expect.stringContaining("rejected the verification code"));
    expect(i.extendForeignObjectAsync).not.toHaveBeenCalledWith(`system.adapter.${i.namespace}`, expect.anything());
  });

  it("a start does not send a code Govee already consumed or rejected", async () => {
    await cloudCredsModule.markVerificationCodeUsed(currentDataDir(), "123456");
    const { f } = await fullSetup({ mqttVerificationCode: "123456" });
    expect(f.mqtt.setVerificationCode).toHaveBeenCalledWith("");
  });

  it("the login test checks and remembers a spent code in the instance data folder (the REAL host)", async () => {
    const { adapter } = await fullSetup();
    const host = internalOf(adapter).buildMessageRouterHost();
    const usable = host.usableVerificationCode as (code: string) => string;
    const mark = host.markVerificationCodeUsed as (code: string) => void;
    expect(usable(" 777777 ")).toBe("777777");
    mark("777777");
    await vi.waitFor(() => expect(usable("777777")).toBe(""));
    expect(cloudCredsModule.usableVerificationCode(currentDataDir(), "777777")).toBe("");
  });

  it("MQTT auth-failed and login-blocked surface as actionable warnings", async () => {
    const { adapter, f } = await fullSetup();
    const i = internalOf(adapter);
    firstArg<() => void>(f.mqtt.setOnAuthFailed)();
    firstArg<() => void>(f.mqtt.setOnLoginBlocked)();
    expect(i.log.warn).toHaveBeenCalledWith(expect.stringContaining("rejected the account login"));
    expect(i.log.warn).toHaveBeenCalledWith(expect.stringContaining("stopped accepting the account login"));
  });

  it("MQTT connection flips: connected writes the flags, resolves the problems and re-checks ready; disconnected clears", async () => {
    const { adapter, f } = await fullSetup();
    const i = internalOf(adapter);
    const onConnection = f.mqtt.connect.mock.calls[0][1] as (c: boolean) => void;
    firstArg<() => void>(f.mqtt.setOnAuthFailed)(); // an open problem to be resolved
    onConnection(true);
    await settle();
    expect(i.states.get("info.mqttConnected")).toEqual({ val: true, ack: true });
    expect(i.states.get("info.verificationPending")).toEqual({ val: false, ack: true });
    expect(i.log.info).toHaveBeenCalledWith(expect.stringContaining("account login accepted"));
    onConnection(false);
    await settle();
    expect(i.states.get("info.mqttConnected")).toEqual({ val: false, ack: true });
  });

  it("an MQTT status push reaches the device manager and the packet hook feeds the diagnostics", async () => {
    const { adapter, f } = await fullSetup();
    const i = internalOf(adapter);
    const device = makeDevice({ lanIp: "10.0.0.5", state: { online: true, power: false } });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H6172_aabbccddee11", device);
    const onStatus = f.mqtt.connect.mock.calls[0][0] as (u: unknown) => void;
    onStatus({ sku: "H6172", device: "AA:BB:CC:DD:EE:11", state: { onOff: 1, brightness: 40 } });
    expect(device.state.power).toBe(true);
    expect(device.state.brightness).toBe(40);

    firstArg<(d: string, t: string, p: unknown) => void>(f.mqtt.setPacketHook)("AA:BB:CC:DD:EE:11", "GA/t", {
      hex: "aa01",
    });
    const diag = (
      i.deviceManager as unknown as {
        getDiagnostics(): { generate(d: GoveeDevice, v: string): Promise<Record<string, unknown>> };
      }
    ).getDiagnostics();
    expect((await diag.generate(device, "x")).lastMqttPackets).toEqual([
      expect.objectContaining({ hex: "aa01", topic: "GA/t" }),
    ]);
  });

  it("a fresh bearer token from the MQTT login is handed to the App-API client", async () => {
    const { f } = await fullSetup();
    const onToken = f.mqtt.connect.mock.calls[0][2] as (t: string) => void;
    onToken("fresh-bearer");
    expect(f.api.setBearerToken).toHaveBeenCalledWith("fresh-bearer");
  });

  it("the first token after the start resolves the members of a known app group (M9)", async () => {
    const { adapter, f } = await fullSetup();
    const i = internalOf(adapter);
    (i.deviceManager as any).devices.set("basegroup:1234567", {
      sku: "BaseGroup",
      deviceId: "1234567",
      name: "Living room",
      type: "devices.types.light",
      capabilities: [],
      channels: { lan: false, mqtt: false, cloud: true },
    });
    f.api.fetchGroupMembers.mockClear();
    f.api.hasBearerToken.mockReturnValue(true);
    const onToken = f.mqtt.connect.mock.calls[0][2] as (t: string) => void;
    onToken("fresh-bearer");
    await new Promise(r => setTimeout(r, 0));
    expect(f.api.fetchGroupMembers).toHaveBeenCalledTimes(1);
  });

  it("the report's control paths come from the SAME router a real write uses", async () => {
    // The routing must not drift from the behaviour it describes: if the report
    // computed it separately, a quirk override would show in one and not the
    // other — and the report would send me chasing the wrong cause.
    const { adapter } = await fullSetup();
    const i = internalOf(adapter);
    const diag = (
      i.deviceManager as unknown as {
        getDiagnostics(): {
          controlPathProvider: ((d: GoveeDevice, ids: string[]) => Array<Record<string, unknown>>) | null;
        };
      }
    ).getDiagnostics();
    expect(diag.controlPathProvider, "provider must be wired").toBeTruthy();
    const dev = makeDevice({ lanIp: "10.0.0.9" });
    const paths = diag.controlPathProvider!(dev, ["control.power", "info.online"]);
    // "info.online" maps to no command at all — it must not appear.
    expect(paths).toHaveLength(1);
    expect(paths[0]).toMatchObject({ stateId: "control.power", command: "power" });
    expect(String(paths[0].transport)).toBeTruthy();
  });

  it("a rejected login reaches the diagnostics report — with the reason, never the credentials", async () => {
    // Two filed issues are exactly this case ("email not registered with Govee",
    // "too many logins — account blocked"). Until 2.30.0 the report showed a
    // dead push channel and no reason at all, so the two were indistinguishable
    // from "the user never entered an account".
    const { adapter, f } = await fullSetup();
    const i = internalOf(adapter);
    const diag = (
      i.deviceManager as unknown as { getDiagnostics(): { recordAccountCall: (...a: unknown[]) => void } }
    ).getDiagnostics();
    const rec = vi.spyOn(diag, "recordAccountCall");
    firstArg<(ep: string, ok: boolean, s?: number, m?: string) => void>(f.mqtt.setOnAccountCall)(
      "/account/rest/account/v2/login",
      false,
      400,
      "Incorrect user name or password",
    );
    expect(rec).toHaveBeenCalledWith("/account/rest/account/v2/login", false, 400, "Incorrect user name or password");
  });

  it("refreshed MQTT credentials are persisted to the instance data directory", async () => {
    const { f } = await fullSetup();
    firstArg<(c: unknown) => void>(f.mqtt.setOnCredentialsRefresh)({
      bearerToken: "bt",
      iotEndpoint: "iot.example",
      p12Cert: "cert",
      p12Pass: "pass",
      accountId: "acc",
      accountTopic: "GA/acc",
      tokenExpiresAt: Date.now() + 3_600_000,
    });
    // The callback persists on the handler's own promise chain — wait until the file is there.
    // The old budget was 50 x 10 ms and ran out on a loaded CI worker, turning main red
    // (run #34156073616, ubuntu 24.x); a generous one costs nothing, because a passing test
    // leaves on the first pass.
    const file = pathReal.join(currentDataDir(), "mqtt-credentials.json");
    let stored: { bearerToken?: unknown } | null = null;
    for (let attempt = 0; attempt < 500 && !stored; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      try {
        stored = JSON.parse(fsReal.readFileSync(file, "utf-8")) as { bearerToken?: unknown };
      } catch {
        stored = null;
      }
    }
    // Say WHICH of the two failed — a missing file and a missing field are different
    // defects, and the old assertion reported both as "expected undefined".
    expect(stored, `no readable ${file} within 5 s`).not.toBeNull();
    // Encrypted at rest, sealed the fleet master's way (data-file.ts secrets)
    expect(stored?.bearerToken).toEqual({ $encrypted: 'enc:"bt"' });
  });

  it("Cloud responses and Cloud-events raw payloads land in the per-device diagnostics", async () => {
    const { adapter, f } = await fullSetup();
    const i = internalOf(adapter);
    const device = makeDevice({ deviceId: "AA:BB:CC:DD:EE:11" });
    firstArg<(d: string, e: string, b: unknown) => void>(f.cloud.setResponseHook)("AA:BB:CC:DD:EE:11", "/router/x", {
      v: 1,
    });
    const onRaw = f.openapi.connect.mock.calls[0][2] as (raw: string) => void;
    onRaw(JSON.stringify({ sku: "H6172", device: "AA:BB:CC:DD:EE:11", capabilities: [] }));
    onRaw("{ not json"); // must not throw
    const diag = (
      i.deviceManager as unknown as {
        getDiagnostics(): { generate(d: GoveeDevice, v: string): Promise<Record<string, unknown>> };
      }
    ).getDiagnostics();
    const report = await diag.generate(device, "x");
    expect((report.apiHistory as Record<string, unknown[]>)["/router/x"]).toHaveLength(1);
    expect(report.lastMqttPackets).toEqual([expect.objectContaining({ topic: "openapi-events" })]);
    // An event that names no device belongs to none — it is not filed under an empty id.
    const spy = vi.spyOn(diag as unknown as { addMqttPacket: (...a: unknown[]) => void }, "addMqttPacket");
    onRaw(JSON.stringify({ sku: "H6172", capabilities: [] }));
    expect(spy).not.toHaveBeenCalled();
  });

  it("Cloud-events connection state is mirrored to info.openapiMqttConnected and events reach the device manager", async () => {
    const { adapter, f } = await fullSetup();
    const i = internalOf(adapter);
    const onConnection = f.openapi.connect.mock.calls[0][1] as (c: boolean) => void;
    onConnection(true);
    await settle();
    expect(i.states.get("info.openapiMqttConnected")).toEqual({ val: true, ack: true });

    const sensor = makeDevice({
      sku: "H5179",
      deviceId: "AA:BB:CC:DD:EE:22",
      type: "devices.types.thermometer",
      state: { online: false },
    });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H5179_aabbccddee22", sensor);
    const onEvent = f.openapi.connect.mock.calls[0][0] as (e: unknown) => void;
    onEvent({
      sku: "H5179",
      device: "AA:BB:CC:DD:EE:22",
      capabilities: [{ type: "devices.capabilities.online", instance: "online", state: { value: true } }],
    });
    expect(sensor.state.online).toBe(true);
  });

  it("a LAN status reply is routed by source IP into the device manager", async () => {
    const { adapter, f } = await fullSetup();
    const i = internalOf(adapter);
    const device = makeDevice({ lanIp: "10.0.0.5", state: { online: true } });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H6172_aabbccddee11", device);
    const onStatus = f.lan.startArgs[1] as (ip: string, s: unknown) => void;
    onStatus("10.0.0.5", { onOff: 1, brightness: 77, color: { r: 1, g: 2, b: 3 }, colorTemInKelvin: 0 });
    expect(device.state.brightness).toBe(77);
    expect(device.state.colorRgb).toBe("#010203");
  });

  it("a segment-count change rebuilds the segment tree with the settled count", async () => {
    const { adapter } = await fullSetup();
    const i = internalOf(adapter);
    const device = makeDevice({ lanIp: "10.0.0.5", segmentCount: 3 });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H6172_aabbccddee11", device);
    const dm = i.deviceManager as unknown as { onSegmentCountChanged?: (d: GoveeDevice) => void };
    expect(dm.onSegmentCountChanged, "count-change callback must be wired").toBeDefined();
    dm.onSegmentCountChanged!(device);
    await settle(5);
    const prefix = i.stateManager!.devicePrefix(device);
    expect(i.objects.has(`${prefix}.segments.2`)).toBe(true);
    expect(i.objects.has(`${prefix}.segments.3`)).toBe(false);
  });

  // The upgrade suite on a slow machine (2026-12-22): the light's report came while the start still built its tree with
  // the count Govee's device list gives. The rebuild ran beside that build, both wrote the same objects, and the older
  // one's cleanup removed the segment the newer one had just created.
  it.each([
    [
      "a reported segment count",
      (i: ReturnType<typeof internalOf>, device: GoveeDevice): Promise<void> => {
        device.segmentCount = 3;
        (i.deviceManager as unknown as { onSegmentCountChanged: (d: GoveeDevice) => void }).onSegmentCountChanged(
          device,
        );
        return Promise.resolve();
      },
    ],
    [
      "a manual segment list",
      (i: ReturnType<typeof internalOf>, device: GoveeDevice): Promise<void> =>
        applyManualSegments(i as never, device, true, [0, 1, 2]),
    ],
  ])("%s waits for the build of the same device that is still running", async (_name, change) => {
    const { adapter } = await fullSetup();
    const i = internalOf(adapter);
    const device = makeDevice({ lanIp: "10.0.0.5", segmentCount: 2 });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H6172_aabbccddee11", device);
    const sm = i.stateManager as unknown as StateManager;
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const running = sm.runDeviceBuild(device, async () => {
      await gate;
      await sm.createSegmentStates(device, 2);
    });
    const changed = change(i, device);
    await settle(5);
    const prefix = sm.devicePrefix(device);
    expect(i.objects.has(`${prefix}.segments.0`), "nothing is written beside the running build").toBe(false);
    release();
    await Promise.all([running, changed]);
    await settle(5);
    expect(i.objects.has(`${prefix}.segments.2`), "the newer build's segment stays").toBe(true);
  });

  it("the stale-device cleanup timer really reaps — object tree cleanup runs with the live list", async () => {
    const { adapter, f } = await fullSetup();
    const i = internalOf(adapter);
    // Reaping needs a KNOWN population, and the rig's account is empty — an
    // empty list is precisely what must never drive a removal. So hand the
    // account one device and load it before firing the timer.
    f.cloud.getDevices.mockResolvedValue([
      {
        sku: "H61BE",
        device: "AA:BB:CC:DD:EE:11",
        deviceName: "Strip",
        type: "devices.types.light",
        capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
      },
    ]);
    await (i.deviceManager as unknown as { loadFromCloud: () => Promise<unknown> }).loadFromCloud();
    const cleanup = vi.fn(() => Promise.resolve([] as string[]));
    (i.stateManager as unknown as { cleanupDevices: unknown }).cleanupDevices = cleanup;
    const timer = i.setTimeout.mock.calls.find(c => c[1] === STALE_DEVICE_CLEANUP_DELAY_MS);
    expect(timer, "stale-device cleanup timer must be armed").toBeDefined();
    (timer![0] as () => void)();
    await settle(5);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("a cache start that lost a light keeps the light's tree and gets the light back (H6)", async () => {
    // Measured mechanism (audit 2026-09-24, H6): a light is cached only once
    // its scenes are checked, so a restart inside its scene job left a cache
    // with the sensor alone. That start read no Cloud list, the account list
    // answered, and the cleanup compared against the MAP — the light's tree
    // went, with its values, rooms and history.
    const dataDir = currentDataDir();
    fsReal.mkdirSync(pathReal.join(dataDir, "cache"), { recursive: true });
    fsReal.writeFileSync(
      pathReal.join(dataDir, "cache", "h5179_ee11.json"),
      JSON.stringify({
        sku: "H5179",
        deviceId: "AA:BB:CC:DD:EE:11",
        name: "Thermo",
        type: "devices.types.thermometer",
        capabilities: [{ type: "devices.capabilities.property", instance: "sensorTemperature" }],
        scenes: [],
        diyScenes: [],
        snapshots: [],
        sceneLibrary: [],
        musicLibrary: [],
        diyLibrary: [],
        skuFeatures: null,
        cachedAt: Date.now(),
        lastSeenOnNetwork: Date.now(),
      }),
    );
    const { adapter, f } = await setupReady({
      apiKey: "12345678-1234-1234-1234-123456789abc",
      goveeEmail: "a@b.c",
      goveePassword: "pw",
    });
    const i = internalOf(adapter);
    expect(f.cloud.getDevices).not.toHaveBeenCalled(); // the cache alone was enough
    // The lost light's tree from the last session.
    i.objects.set("devices.h600d-ee7e", { type: "device", common: { name: "Bulb" }, native: {} });
    i.objects.set("devices.h600d-ee7e.control.power", { type: "state", common: {}, native: {} });
    f.api.hasBearerToken.mockReturnValue(true);
    f.api.fetchDeviceList.mockResolvedValue([
      { sku: "H5179", device: "AA:BB:CC:DD:EE:11", deviceName: "Thermo", lastData: { online: true }, settings: {} },
      { sku: "H600D", device: "AA:BB:CC:DD:EE:7E", deviceName: "Bulb", lastData: { online: true }, settings: {} },
    ] as never);
    f.cloud.getDevices.mockResolvedValue([
      {
        sku: "H600D",
        device: "AA:BB:CC:DD:EE:7E",
        deviceName: "Bulb",
        type: "devices.types.light",
        capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
      },
    ]);
    const pollCall = i.setInterval.mock.calls.find(c => c[1] === 2 * 60 * 1000);
    (pollCall![0] as () => void)();
    await settle(6);
    const timer = i.setTimeout.mock.calls.find(c => c[1] === STALE_DEVICE_CLEANUP_DELAY_MS);
    (timer![0] as () => void)();
    await settle(10);

    expect(i.objects.has("devices.h600d-ee7e")).toBe(true);
    expect(f.cloud.getDevices).toHaveBeenCalledTimes(1);
    expect(i.deviceManager!.getDevices().some(d => d.sku === "H600D")).toBe(true);
  });

  it("the cleanup timer deletes NOTHING while the device population is unknown", async () => {
    // The timer is armed in onReady and fires no matter what any channel
    // achieved. With the cloud down and no cache, the device map is empty —
    // and reaping against an empty map deleted all 249 device objects of a
    // seeded installation plus their state history (measured 2026-09-07 on the
    // real adapter). The rig's account is empty, which is the same "nothing
    // plausible answered" state.
    const { adapter } = await fullSetup();
    const i = internalOf(adapter);
    const cleanup = vi.fn(() => Promise.resolve([] as string[]));
    (i.stateManager as unknown as { cleanupDevices: unknown }).cleanupDevices = cleanup;
    const timer = i.setTimeout.mock.calls.find(c => c[1] === STALE_DEVICE_CLEANUP_DELAY_MS);
    expect(timer, "stale-device cleanup timer must be armed").toBeDefined();
    (timer![0] as () => void)();
    await settle(5);
    expect(cleanup).not.toHaveBeenCalled();
  });
});

describe("GoveeAdapter — cloud capability writes over the REAL host object", () => {
  // Same class of hole as the diagnostics export below: the handlers only ever
  // see the host view `buildHost()` assembles, and `const host = {} as
  // AdapterHost` means a method missing there is NOT a type error. Audit
  // 2026-09-12 (F6) added `setStateChanged` to that view — a rig declaring it
  // on its own fake would prove nothing about the real one.
  it("writes an App-API reading once and a repeat not again — compared in memory, never read back (round 77)", async () => {
    const { adapter } = await setupReady({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(adapter);
    const sensor = makeDevice({ sku: "H5179", type: "devices.types.thermometer", deviceId: "AA:BB:CC:DD:EE:33" });
    sensor.lanIp = undefined;
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H5179_aabbccddee33", sensor);
    await (i.stateManager as unknown as { createInfoStates(d: GoveeDevice): Promise<void> }).createInfoStates(sensor);
    const prefix = i.stateManager!.devicePrefix(sensor);

    i.setStateChangedAsync.mockClear();
    i.setState.mockClear();
    i.getStateAsync.mockClear();
    const bridge = (
      i.deviceManager as unknown as {
        onCloudCapabilities: ((d: GoveeDevice, caps: unknown[]) => void) | null;
      }
    ).onCloudCapabilities;
    expect(bridge, "main wires the cloud-capability bridge").toBeTruthy();
    const reading = [{ type: "devices.capabilities.property", instance: "battery", state: { value: 75 } }];
    bridge!(sensor, reading);
    await settle(4);
    bridge!(sensor, reading);
    await settle(4);

    const battery = (c: unknown[]): boolean => String(c[0]).endsWith(".sensor.battery");
    expect(i.states.get(`${prefix}.sensor.battery`)?.val).toBe(75);
    expect(i.setState.mock.calls.filter(battery)).toHaveLength(1);
    expect(i.setStateChangedAsync.mock.calls.some(battery)).toBe(false);
    expect(i.getStateAsync.mock.calls.some(battery)).toBe(false);
  });
});

describe("GoveeAdapter — a LAN answer during the start reaches its datapoints", () => {
  // CI run 39368511164 (2026-10-20, inventory suite "counterpart gone and back"): the light's first devStatus answer came
  // 4 s before statesReady and was dropped; with the account broker up the next ask is a minute away, so color_rgb kept
  // its default. Over the real host: the answer is held and lands once the tree is ready.
  it("holds a devStatus answer that comes before statesReady and writes it at ready", async () => {
    const { adapter, f } = setup({ goveeEmail: "a@b.c", goveePassword: "pw" });
    const i = internalOf(adapter);
    let release!: () => void;
    f.mqtt.connect.mockImplementation(() => new Promise<void>(r => (release = r)));
    const ready = i.onReady();
    await vi.waitFor(() => expect(f.mqtt.connect).toHaveBeenCalled());
    const onDiscovery = f.lan.startArgs[0] as (d: { ip: string; device: string; sku: string }) => void;
    const onStatus = f.lan.startArgs[1] as (ip: string, s: unknown) => void;
    onDiscovery({ ip: "10.0.0.5", device: "AA:BB:CC:DD:EE:11", sku: "H6172" });
    onStatus("10.0.0.5", { onOff: 1, brightness: 80, color: { r: 255, g: 120, b: 0 }, colorTemInKelvin: 4000 });
    expect(i.statesReady).toBe(false);
    release();
    await ready;
    await settle(4);
    expect(i.statesReady).toBe(true);
    const light = i.deviceManager!.getDevices().find(d => d.lanIp === "10.0.0.5")!;
    const prefix = i.stateManager!.devicePrefix(light);
    expect(i.states.get(`${prefix}.control.color_rgb`)?.val).toBeNull();
    expect(i.states.get(`${prefix}.control.color_temperature`)?.val).toBe(4000);
    expect(i.states.get(`${prefix}.control.brightness`)?.val).toBe(80);
  });
});

describe("GoveeAdapter — the LAN poll keeps control.power honest", () => {
  // Audit 2026-09-12 (F7), reworked 2026-09-14. The first cut put `power` into
  // a devStatus patch only when it differed from device.state — but
  // device.state is what the DEVICE last reported, and a command acks the
  // datapoint without touching it. A lost UDP packet therefore left
  // control.power at `true` (acked) while the device stayed off, and no poll
  // ever corrected it again. This is that exact picture, over the real
  // StateManager and the real handler chain.
  it("a devStatus reply corrects a datapoint that drifted after a lost command", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const light = makeDevice({ lanIp: "10.0.0.7", lastLanReplyAt: Date.now() });
    light.state.power = false; // the device last reported OFF …
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H6172_aabbccddee11", light);
    const prefix = i.stateManager!.devicePrefix(light);
    i.states.set(`${prefix}.control.power`, { val: true, ack: true }); // … the datapoint says ON (acked, packet lost)
    expect(i.statesReady).toBe(true); // setupReady drains the creation queue; the mirror is live

    (i.deviceManager as unknown as DeviceManager).handleLanStatus("10.0.0.7", {
      onOff: 0,
      brightness: 40,
      color: { r: 0, g: 0, b: 0 },
      colorTemInKelvin: 0,
    });
    await settle(4);

    expect(i.states.get(`${prefix}.control.power`)?.val).toBe(false);
  });

  it("a devStatus reply writes the colour as #rrggbb in lower case", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const light = makeDevice({ lanIp: "10.0.0.7", lastLanReplyAt: Date.now() });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H6172_aabbccddee11", light);
    const prefix = i.stateManager!.devicePrefix(light);

    (i.deviceManager as unknown as DeviceManager).handleLanStatus("10.0.0.7", {
      onOff: 1,
      brightness: 40,
      color: { r: 255, g: 0, b: 171 },
      colorTemInKelvin: 0,
    });
    await settle(4);

    expect(i.states.get(`${prefix}.control.color_rgb`)?.val).toBe("#ff00ab");
  });
});

/**
 * Ask the fleet's report jobs for one device's report over the message host, the way the card does: start, then fetch
 * until it is ready.
 *
 * @param host The assembled message host
 * @param key The device key (`sku:deviceId`)
 */
async function fetchReport(host: unknown, key: string): Promise<{ fileName: string; content: string }> {
  const ask = (host as { handleDiagnostics: (payload: unknown) => Promise<unknown> }).handleDiagnostics;
  const started = (await ask({ action: "start", device: key })) as { job: string };
  for (let n = 0; n < 50; n++) {
    const answer = (await ask({ action: "result", job: started.job })) as Record<string, unknown>;
    if (!answer.pending) {
      return answer as { fileName: string; content: string };
    }
    await settle();
  }
  throw new Error("the report never got ready");
}

describe("GoveeAdapter — the diagnostics export over the REAL host object", () => {
  it("hands the report back in the answer and keeps no copy, over the assembled host", async () => {
    // 2.29.0 shipped this broken: the handlers never get `this`, only the host
    // view `buildHost()` assembles, and a method was missing from it. Every
    // test passed because each rig declared the method on its own fake —
    // nothing drove the real host. On the live system the export died with
    // "writeFileAsync is not a function".
    //
    // The admin card is the ONLY caller, so this drives the real fleet report
    // jobs — the same seam, one path fewer to be wrong on. The answer is the
    // only copy: nothing lands in a file store, no value is written (DB-10).
    const { adapter, f } = await setupReady({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(adapter);
    f.cloud.getDevices.mockResolvedValue([
      {
        sku: "H61BE",
        device: "AA:BB:CC:DD:EE:11",
        deviceName: "Strip",
        type: "devices.types.light",
        capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
      },
    ]);
    await cloudRetryHandler.syncDevicesManually(i.handlerHost);
    await settle();

    const device = i.deviceManager!.getDevices()[0];
    const prefix = i.stateManager!.devicePrefix(device);
    const host = i.buildMessageRouterHost();
    const result = await fetchReport(host, i.stateManager!.devicePrefix(device).split(".").pop()!);
    await settle(6);

    // Nothing is written anywhere — the file store of 2.29.0–2.36.0 is gone.
    expect(i.files.size).toBe(0);
    expect(i.writeFileAsync).not.toHaveBeenCalled();
    // The card gets the content along with the name, so one press produces the
    // download — the name tells the recipient which device and version.
    // The fleet's file name (DB-12): adapter, the device's tree id, version, UTC time.
    expect(result.fileName).toMatch(/^govee-smart_h61be-ee11_v.*\.json$/);
    expect(JSON.parse(result.content).device.sku).toBe("H61BE");
    // The object tree and the control paths come through the real host too (DB-03). 3.2.0 read the values with
    // `getForeignStatesAsync`, which `buildHost()` did not carry: the read threw, the report swallowed it, and every
    // report since stood with `objectTree: null` and `controlPaths: null`.
    const report = JSON.parse(result.content) as { objectTree: Array<{ id: string }>; controlPaths: unknown[] };
    expect(report.objectTree.map(e => e.id)).toContain("control.power");
    expect(report.controlPaths).toEqual(
      expect.arrayContaining([expect.objectContaining({ stateId: "control.power" })]),
    );
    // A report writes no value (DB-10) — the device has no datapoint for one either, and since 3.3.0 no diag
    // channel at all: the tier lives in info.
    expect([...i.states.keys()].filter(id => id.startsWith(`${prefix}.diag.`))).toEqual([]);
  });

  it("the wired report carries the start time and never a group's digit id (issue #50)", async () => {
    const before = Date.now();
    const { adapter, f } = await setupReady({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(adapter);
    f.cloud.getDevices.mockResolvedValue([
      {
        sku: "H61BE",
        device: "AA:BB:CC:DD:EE:11",
        deviceName: "Strip",
        type: "devices.types.light",
        capabilities: [{ type: "devices.capabilities.on_off", instance: "powerSwitch" }],
      },
    ]);
    await cloudRetryHandler.syncDevicesManually(i.handlerHost);
    await settle();
    const device = i.deviceManager!.getDevices()[0];
    // A group is known to the adapter; its id is digits only, so only the
    // wired id lookup can keep it out of a report that mentions it.
    const dm = i.deviceManager as unknown as DeviceManager;
    (dm as unknown as { devices: Map<string, GoveeDevice> }).devices.set("BaseGroup_98765432", {
      ...device,
      sku: "BaseGroup",
      deviceId: "98765432",
    });
    dm.getDiagnostics().addLog(device.deviceId, "info", "member of group 98765432");
    // An instance in compact mode says so in its report.
    (adapter as unknown as { common: { compact?: boolean } }).common = { compact: true };
    const host = i.buildMessageRouterHost();
    const result = await fetchReport(host, i.stateManager!.devicePrefix(device).split(".").pop()!);
    await settle(6);
    expect(result.content).not.toContain("98765432");
    expect(result.content).toMatch(/member of group group-\d+/);
    const startedAt = JSON.parse(result.content).environment.startedAt as string;
    expect(startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // The zero point of this run — onReady's start, not the epoch or the process.
    expect(Date.parse(startedAt)).toBeGreaterThanOrEqual(before - 1000);
    expect(Date.parse(startedAt)).toBeLessThanOrEqual(Date.now());
    expect(JSON.parse(result.content).environment.compactMode).toBe(true);
  });
});

// ===========================================================================
describe("start-up with more lights than the minute window holds (issue #46, 2026-09-22)", () => {
  // The reporter's install: eight cloud-only bulbs, eight calls per minute.
  // The scene answers of the lights beyond the window arrive minutes after
  // onReady. Measured on 2.31.1 and 2.37.1: they reached neither the cache
  // nor the dropdown — every start refetched, `scenes.light_scene` stayed
  // at `---`. This bench holds every tracked call after the first, then
  // releases them, and expects the tree and the cache to carry the answer.
  const light = (id: string): Record<string, unknown> => ({
    sku: "H600D",
    device: id,
    deviceName: `Bulb ${id.slice(-2)}`,
    type: "devices.types.light",
    capabilities: [
      { type: "devices.capabilities.on_off", instance: "powerSwitch" },
      {
        type: "devices.capabilities.dynamic_scene",
        instance: "lightScene",
        parameters: { dataType: "ENUM", options: [] },
      },
    ],
  });

  function holdingLimiter(f: Fakes, immediate: number): { release: (pending: () => number) => Promise<void> } {
    const held: Array<() => Promise<void>> = [];
    let ran = 0;
    const limiter = f.limiter as unknown as {
      executeTracked: (fn: () => Promise<void>, lane?: { kind: string }) => Promise<void>;
    };
    limiter.executeTracked = (fn: () => Promise<void>, lane?: { kind: string }) => {
      // the device list runs through the limiter too — the bench holds only the scene calls
      if (lane?.kind === "account-list") {
        return fn();
      }
      if (ran < immediate) {
        ran++;
        return fn();
      }
      return new Promise<void>((resolve, reject) => {
        held.push(() => fn().then(resolve, reject));
      });
    };
    return {
      // Jobs interleave and enqueue their next call from a microtask after
      // the previous one resolved — so the loop keeps going while any scene
      // job is still open, not only while something is held right now.
      release: async (pending: () => number) => {
        for (let i = 0; i < 500 && (held.length > 0 || pending() > 0); i++) {
          const next = held.shift();
          if (next) {
            await next();
          } else {
            await new Promise(r => setImmediate(r));
          }
        }
      },
    };
  }

  it("a light whose scenes were queued gets its dropdown and its cache entry once the call ran; the next start has them from the cache", async () => {
    const dataDir = currentDataDir();
    const ctx = setup({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i = internalOf(ctx.adapter);
    ctx.f.cloud.getDevices.mockResolvedValue([light("AA:BB:CC:DD:EE:01"), light("AA:BB:CC:DD:EE:02")]);
    (ctx.f.cloud as unknown as Record<string, unknown>).getScenes = vi.fn(() =>
      Promise.resolve({
        lightScenes: [{ name: "Sunrise", value: { id: 1, paramId: 11 } }],
        diyScenes: [],
        snapshots: [],
      }),
    );
    (ctx.f.cloud as unknown as Record<string, unknown>).getDiyScenes = vi.fn(() => Promise.resolve([]));
    // Jobs interleave: both scene calls, then both DIY calls. Holding all but
    // the first call keeps every job open until the release below.
    const gate = holdingLimiter(ctx.f, 1);
    await i.onReady();
    await settle(6);

    const dropdown = (id: string): Record<string, string> | undefined =>
      (i.objects.get(`devices.h600d-${id}.scenes.light_scene`) as { common?: { states?: Record<string, string> } })
        ?.common?.states;
    // Nothing invented while waiting: a dropdown shows only what Govee already answered — the light
    // whose call is held shows the placeholder alone (the definitions are derived when the build runs,
    // so a light whose scene answer is already in may show it).
    const shown = [dropdown("ee01"), dropdown("ee02")].map(d => Object.values(d ?? {}));
    expect(shown).toContainEqual(["---"]);
    for (const labels of shown) {
      expect(labels.every(l => l === "---" || l === "Sunrise")).toBe(true);
    }

    const dm = i.deviceManager as unknown as {
      whenSceneLoadsSettled: () => Promise<void>;
      pendingSceneLoads: Set<unknown>;
    };
    await gate.release(() => dm.pendingSceneLoads.size);
    await dm.whenSceneLoadsSettled();
    await settle();

    expect(dropdown("ee01")).toEqual({ 0: "---", 1: "Sunrise" });
    expect(dropdown("ee02")).toEqual({ 0: "---", 1: "Sunrise" });
    const cached = JSON.parse(
      fsReal.readFileSync(pathReal.join(dataDir, "cache", "h600d_aabbccddee02.json"), "utf8"),
    ) as {
      scenes: unknown[];
      scenesChecked?: boolean;
    };
    expect(cached.scenes).toHaveLength(1);
    expect(cached.scenesChecked).toBe(true);

    // Second start, same data directory: the cache phase builds the dropdown
    // before any cloud call — no wait for the window this time.
    const ctx2 = setup({ apiKey: "12345678-1234-1234-1234-123456789abc" });
    const i2 = internalOf(ctx2.adapter);
    ctx2.f.cloud.getDevices.mockResolvedValue([light("AA:BB:CC:DD:EE:01"), light("AA:BB:CC:DD:EE:02")]);
    holdingLimiter(ctx2.f, 0); // nothing fits — everything queues
    await i2.onReady();
    await settle();
    const dropdown2 = (
      i2.objects.get("devices.h600d-ee02.scenes.light_scene") as {
        common?: { states?: Record<string, string> };
      }
    )?.common?.states;
    expect(dropdown2).toEqual({ 0: "---", 1: "Sunrise" });
  });
});

// ===========================================================================
describe("scenario issue #46 — a command Govee refused as 'device offline' is not sent again (GV-15)", () => {
  it("no ack at the refusal, one warn; the bulb's own push later sends nothing and acks nothing", async () => {
    const { adapter, f } = await setupReady({
      apiKey: "12345678-1234-1234-1234-123456789abc",
      goveeEmail: "a@b.c",
      goveePassword: "pw",
    });
    const i = internalOf(adapter);
    const bulb = makeDevice({
      sku: "H600D",
      deviceId: "AA:BB:CC:DD:EE:7E",
      lanIp: undefined,
      lastLanSeenAt: undefined,
      channels: { lan: false, mqtt: true, cloud: true },
      state: { online: false, power: false },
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
    });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H600D_aabbccddee7e", bulb);
    const prefix = i.stateManager!.devicePrefix(bulb);
    // Govee refuses the first control call (the bulb dropped off the Wi-Fi),
    // accepts the next — the measured 13:13 / 13:14 → 13:16 sequence.
    let refusals = 1;
    const controls: unknown[] = [];
    (f.cloud as unknown as Record<string, unknown>).controlDevice = vi.fn((...args: unknown[]) => {
      if (refusals > 0) {
        refusals--;
        return Promise.reject(
          new CloudControlRejected("Cloud control rejected for H600D/x/powerSwitch: code=400 — Device is offline."),
        );
      }
      controls.push(args);
      return Promise.resolve();
    });
    i.setState.mockClear();
    i.log.warn.mockClear();

    await i.onStateChange(`${i.namespace}.${prefix}.control.power`, { val: true, ack: false });
    expect(i.setState.mock.calls.filter(c => String(c[0]).endsWith(".control.power"))).toHaveLength(0);
    expect(i.log.warn.mock.calls.map(c => String(c[0]))).toEqual([expect.stringMatching(/Command failed .*offline/i)]);

    // 2 min 4 s later in the export: the bulb's own status push (still off).
    const onStatus = f.mqtt.connect.mock.calls[0][0] as (u: unknown) => void;
    onStatus({
      sku: "H600D",
      device: "AA:BB:CC:DD:EE:7E",
      cmd: "status",
      transaction: `x_${Date.now()}008`,
      state: { onOff: 0 },
    });
    await settle();

    // Govee received the refused call — a second send would be an extra call,
    // minutes late (GV-15). The push mirrors the bulb's own state, still off.
    expect(controls).toHaveLength(0);
    expect(i.states.get(`${prefix}.control.power`)).toEqual({ val: false, ack: true });
  });
});

// ===========================================================================
describe("scenario issue #47 — the status request over the account broker keeps a talking device green", () => {
  it("the 2-minute tick asks a quiet cloud-only light after the list handed it its topic; its answer stamps the push and the list's `false` yields", async () => {
    const { adapter, f } = await setupReady({
      apiKey: "12345678-1234-1234-1234-123456789abc",
      goveeEmail: "a@b.c",
      goveePassword: "pw",
    });
    const i = internalOf(adapter);
    f.api.hasBearerToken.mockReturnValue(true);
    const light = makeDevice({
      sku: "H600D",
      deviceId: "AA:BB:CC:DD:EE:7E",
      lanIp: undefined,
      lastLanSeenAt: undefined,
      channels: { lan: false, mqtt: true, cloud: true },
      state: { online: false },
    });
    (i.deviceManager as unknown as { devices: Map<string, GoveeDevice> }).devices.set("H600D_aabbccddee7e", light);
    // Govee's account list: `online:false` (81 of 81 recordings) — and the topic.
    f.api.fetchDeviceList.mockResolvedValue([
      {
        sku: "H600D",
        device: "AA:BB:CC:DD:EE:7E",
        deviceName: "Bulb",
        lastData: { online: false },
        settings: { topic: "GD/0123456789abcdef0123456789abcdef" },
      },
    ] as never);
    const pollCall = i.setInterval.mock.calls.find(c => c[1] === 2 * 60 * 1000);
    const timeoutsBefore = i.setTimeout.mock.calls.length;
    (pollCall![0] as () => void)();
    await settle(6);

    // The list said false and won (the old picture) — and the request was
    // staggered onto the adapter's timer (the harness records timers, so the
    // scheduled callback is fired by hand).
    expect(light.iotTopic).toBe("GD/0123456789abcdef0123456789abcdef");
    const staggered = i.setTimeout.mock.calls.slice(timeoutsBefore).filter(c => c[1] === 0);
    expect(staggered).toHaveLength(1);
    (staggered[0][0] as () => void)();
    expect(f.mqtt.requestStatus).toHaveBeenCalledWith("GD/0123456789abcdef0123456789abcdef", expect.any(Number), 2);

    // The answer, 903 ms later in the measurement: an ordinary status packet
    // carrying the request's transaction.
    const onStatus = f.mqtt.connect.mock.calls[0][0] as (u: unknown) => void;
    onStatus({
      sku: "H600D",
      device: "AA:BB:CC:DD:EE:7E",
      cmd: "status",
      transaction: `v_${Date.now()}000`,
      state: { onOff: 0, result: 1 },
    });
    await settle();
    expect(light.state.devicePushAt).toBeTypeOf("number");

    // The next list poll says false again — the device's own voice holds.
    (pollCall![0] as () => void)();
    await settle(6);
    expect(light.state.online).toBe(true);
    // The marker follows on the 20-second round.
    const syncCall = i.setInterval.mock.calls.find(c => c[1] === 20_000);
    (syncCall![0] as () => void)();
    await settle(5);
    expect(i.states.get(`${i.stateManager!.devicePrefix(light)}.info.online`)?.val).toBe(true);
  });
});

describe("GoveeAdapter — a value arrives while its datapoint is being created", () => {
  type Common = Record<string, unknown>;
  type Listener = (id: string) => Promise<void>;
  /** What one datapoint shows and which of its writes changed nothing. */
  interface Seen {
    shown: { val: unknown; ack: unknown; unit: unknown };
    unchanged: string[];
  }

  /**
   * The database as js-controller drives it: every call takes its time, and behind a created or extended state object
   * it reads the state and writes the `def` where there is no value (8.0.2 `adapter.ts` `_setObjectWithDefaultValue`, `_extendObject`).
   *
   * @param adapter The adapter under test
   * @param onDefault Runs between the read that finds no value and the write of the `def` — a slow database there
   */
  function likeController(
    adapter: GoveeAdapter,
    onDefault: Listener = () => Promise.resolve(),
  ): { unchanged: string[]; orphans: string[] } {
    const i = internalOf(adapter);
    const unchanged: string[] = [];
    const orphans: string[] = [];
    const own = (id: string): string => id.replace(`${i.namespace}.`, "");
    const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
    const put = (id: string, state: { val?: unknown; ack?: boolean }): void => {
      const before = i.states.get(own(id));
      const now = { val: state.val, ack: state.ack === true };
      if (!i.objects.has(own(id))) {
        orphans.push(own(id));
      }
      if (before && before.val === now.val && before.ack === now.ack) {
        unchanged.push(`${own(id)} = ${String(now.val)}`);
      }
      i.states.set(own(id), now);
    };
    vi.spyOn(adapter, "setState").mockImplementation((async (id: string, state: { val?: unknown; ack?: boolean }) => {
      await turn();
      put(id, state);
    }) as never);
    vi.spyOn(adapter, "setStateChangedAsync").mockImplementation((async (
      id: string,
      state: { val?: unknown; ack?: boolean },
    ) => {
      await turn();
      const before = i.states.get(own(id));
      if (before?.val !== state.val || before?.ack !== (state.ack === true)) {
        put(id, state);
      }
    }) as never);
    const read = i.objects;
    vi.spyOn(adapter, "getObjectAsync").mockImplementation((async (id: string) => {
      await turn();
      return structuredClone(read.get(own(id)) ?? null);
    }) as never);
    vi.spyOn(adapter, "extendObject").mockImplementation((async (
      id: string,
      patch: { type?: string; common?: Common; native?: Common },
    ) => {
      await turn();
      const before = (i.objects.get(own(id)) ?? {}) as { type?: string; common?: Common; native?: Common };
      const common = { ...before.common, ...patch.common };
      i.objects.set(own(id), { ...before, ...patch, common, native: { ...before.native, ...patch.native } });
      if ((patch.type ?? before.type) === "state" && common.def !== undefined) {
        await turn();
        if (!i.states.has(own(id))) {
          await onDefault(own(id));
          await turn();
          put(id, { val: common.def, ack: true });
        }
      }
    }) as never);
    return { unchanged, orphans };
  }

  const raw = (hex: string): string => Buffer.from(hex, "hex").toString("base64");
  /**
   * 20 bytes with their checksum, as every frame but the H5106's.
   *
   * @param hex The bytes that say something
   */
  const frame = (hex: string): string => {
    const bytes = Buffer.alloc(20);
    Buffer.from(hex.replaceAll(" ", ""), "hex").copy(bytes);
    bytes[19] = bytes.subarray(0, 19).reduce((sum, b) => sum ^ b, 0);
    return bytes.toString("base64");
  };
  const recorded = (sku: string): string[] =>
    (
      JSON.parse(fsReal.readFileSync(`test/fixtures/inventory/govee-${sku.toLowerCase()}-status.json`, "utf8")) as {
        op: { command: string[] };
      }
    ).op.command;
  const MEASURED = { type: "devices.capabilities.property", instance: "sensorTemperature" };
  const HUMIDITY = { type: "devices.capabilities.property", instance: "sensorHumidity" };
  const TARGET = {
    type: "devices.capabilities.temperature_setting",
    instance: "targetTemperature",
    parameters: {
      dataType: "STRUCT",
      fields: [
        { fieldName: "temperature", dataType: "INTEGER", range: { min: 5, max: 30, precision: 1 } },
        { fieldName: "unit", dataType: "ENUM", defaultValue: "Celsius" },
      ],
    },
  };
  /** Govee's answer that names a target of 22 °C. */
  const answer = [{ ...TARGET, state: { value: { targetTemperature: 22, unit: "Celsius" } } }];
  const DEVICE_ID = "AA:BB:CC:DD:EE:FF:00:12";

  /** One device over the REAL host, StateManager and DeviceManager, with an account. */
  interface House {
    device: GoveeDevice;
    host: CloudStateLoaderAdapter;
    /** The device's own status push. */
    push(...command: string[]): void;
    /** The account's device list. */
    account(settings: Record<string, unknown>, lastData?: Record<string, unknown>): void;
    /** The values written before their object was there — js-controller warns about each. */
    orphans: string[];
    /** What one datapoint shows once everything has settled. */
    seen(id: string): Promise<Seen>;
    /** The database refuses a datapoint the unit °F this many times, by default until it is called again with 0. */
    refuseFahrenheit(id: string, times?: number): void;
    /** The user writes a datapoint; returns what went out to Govee. */
    write(id: string, val: number): Promise<unknown[]>;
  }

  /**
   * Start the adapter with one device whose tree is built.
   *
   * @param sku The model
   * @param onDefault See {@link likeController}
   * @param capabilities What Govee's API declares
   */
  async function house(
    sku: string,
    onDefault?: Listener,
    capabilities: unknown[] = [MEASURED, HUMIDITY],
  ): Promise<House> {
    const { adapter } = await setupReady({ goveeEmail: "user@example.com", goveePassword: "secret" });
    const i = internalOf(adapter);
    const device = makeDevice({ sku, deviceId: DEVICE_ID, name: sku, capabilities: capabilities as never });
    const dm = i.deviceManager as unknown as {
      devices: Map<string, GoveeDevice>;
      setApiClient(client: unknown): void;
      pollAppApi(): Promise<void>;
      handleMqttStatus(update: unknown): void;
      onCloudDataReady(d: GoveeDevice, all: GoveeDevice[]): void;
    };
    dm.devices.set(`${sku}_aabbccddeeff0012`, device);
    dm.onCloudDataReady(device, [device]);
    await settle(20);
    const { unchanged, orphans } = likeController(adapter, onDefault);
    const path = `${i.stateManager!.devicePrefix(device)}.`;
    type Extend = (id: string, patch: { common?: Common }) => Promise<unknown>;
    const extend = vi.mocked(adapter.extendObject).getMockImplementation() as unknown as Extend;
    const refusals = new Map<string, number>();
    vi.spyOn(adapter, "extendObject").mockImplementation(((id: string, patch: { common?: Common }) => {
      const left = refusals.get(id) ?? 0;
      if (left > 0 && patch.common?.unit === "°F") {
        refusals.set(id, left - 1);
        return Promise.reject(new Error("object database gone"));
      }
      return extend(id, patch);
    }) as never);
    return {
      device,
      orphans,
      host: i.handlerHost as unknown as CloudStateLoaderAdapter,
      push: (...command: string[]): void => dm.handleMqttStatus({ sku, device: DEVICE_ID, state: {}, op: { command } }),
      account: (settings: Record<string, unknown>, lastData: Record<string, unknown> = {}): void => {
        dm.setApiClient({
          hasBearerToken: () => true,
          fetchDeviceList: () =>
            Promise.resolve([
              { sku, device: DEVICE_ID, deviceName: sku, settings, lastData: { online: true, ...lastData } },
            ]),
        });
        void dm.pollAppApi();
      },
      refuseFahrenheit: (id: string, times = Infinity): void => void refusals.set(path + id, times),
      async write(id: string, val: number): Promise<unknown[]> {
        const send = vi.fn((..._args: unknown[]) => Promise.resolve());
        (i.deviceManager as unknown as { sendCapabilityCommand: typeof send }).sendCapabilityCommand = send;
        i.states.set(path + id, { val, ack: false });
        await i.onStateChange(`${i.namespace}.${path}${id}`, { val, ack: false, from: "system.adapter.admin.0" });
        return send.mock.calls.map(call => call[3]);
      },
      async seen(id: string): Promise<Seen> {
        await settle(120);
        const state = i.states.get(path + id);
        const { common } = (i.objects.get(path + id) ?? {}) as { common?: Common };
        return {
          shown: { val: state?.val, ack: state?.ack, unit: common?.unit },
          unchanged: unchanged.filter(line => line.startsWith(path + id)),
        };
      },
    };
  }

  it("the account names °F between the creation of a temperature and its default (CI 51832923850)", async () => {
    let switched = false;
    const h = await house("H7131", async id => {
      if (id.endsWith(".sensor.temperature") && !switched) {
        switched = true;
        h.account({ fahOpen: true });
        await settle(100);
      }
    });
    h.push(...recorded("H7131"));
    expect(await h.seen("sensor.temperature")).toEqual({ shown: { val: 72, ack: true, unit: "°F" }, unchanged: [] });
    expect(switched).toBe(true);
  });

  it("a second reading while the first one creates the datapoint", async () => {
    let again = false;
    const running: { house?: House } = {};
    const second = async (id: string): Promise<void> => {
      if (id.endsWith(".sensor.humidity") && !again) {
        again = true;
        running.house?.push(raw("076c0000011770f830152c000001271000000001"));
        await settle(100);
      }
    };
    const h = (running.house = await house("H5106", second, []));
    h.push(raw("076c0000011770f830152c000001271000000001"));
    expect(await h.seen("sensor.humidity")).toEqual({ shown: { val: 54.2, ack: true, unit: "%" }, unchanged: [] });
    expect(await h.seen("sensor.temperature")).toEqual({ shown: { val: 19, ack: true, unit: "°C" }, unchanged: [] });
    expect(again).toBe(true);
  });

  it("an older reading that still waits for another datapoint never overwrites a newer one", async () => {
    let newer = false;
    const running: { house?: House } = {};
    const second = async (id: string): Promise<void> => {
      if (id.endsWith(".sensor.battery") && !newer) {
        newer = true;
        const { host, device } = running.house!;
        void applyCloudCapabilities(host, device, [{ ...HUMIDITY, state: { value: 60 } }]);
        await settle(100);
      }
    };
    const h = (running.house = await house("H5106", second));
    void applyCloudCapabilities(h.host, h.device, [
      { ...HUMIDITY, state: { value: 50 } },
      { type: MEASURED.type, instance: "battery", state: { value: 80 } },
    ]);
    expect(await h.seen("sensor.humidity")).toMatchObject({ shown: { val: 60 }, unchanged: [] });
    expect(newer).toBe(true);
  });

  it("a target temperature read while the unit changes stands in the new one, whatever comes when", async () => {
    const wrong: string[] = [];
    for (const way of ["read", "event"] as const) {
      for (let readAt = 0; readAt <= 40; readAt++) {
        const h = await house("H7130", undefined, [TARGET]);
        h.account({ fahOpen: true });
        await settle(readAt);
        void (way === "read"
          ? writeCloudStateValues(h.host, h.device, answer, "changed")
          : applyCloudCapabilities(h.host, h.device, answer));
        const { shown, unchanged } = await h.seen("control.target_temperature");
        if (shown.val !== 71.6 || shown.unit !== "°F" || unchanged.length > 0) {
          wrong.push(`${way} ${readAt}: ${JSON.stringify({ shown, unchanged })}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it.each(["read", "event"] as const)(
    "a target temperature (%s) that waits behind another write stands in the unit of its turn",
    async way => {
      const h = await house("H7130", undefined, [TARGET]);
      const sm = h.host.stateManager!;
      let release = (): void => {};
      const held = new Promise<void>(resolve => (release = resolve));
      void sm.showTemperatureUnit(`${sm.devicePrefix(h.device)}.control.target_temperature`, h.device, () => held);
      await settle(10);
      void (way === "read"
        ? writeCloudStateValues(h.host, h.device, answer, "changed")
        : applyCloudCapabilities(h.host, h.device, answer));
      await settle(10);
      h.account({ fahOpen: true });
      await settle(60);
      expect(h.device.temperatureUnit).toBe("°F");
      release();
      expect(await h.seen("control.target_temperature")).toEqual({
        shown: { val: 71.6, ack: true, unit: "°F" },
        unchanged: [],
      });
    },
  );

  // Govee declares the capability without a unit and names it beside the value: 77 °F, then 80 °F.
  const range = { min: 41, max: 95, precision: 1 };
  const SILENT = { ...TARGET, parameters: { dataType: "INTEGER", range } };
  const beside = (value: unknown): CloudStateCapability[] => [{ ...SILENT, state: { value } }];
  it.each(["read", "event"] as const)(
    "a target temperature whose unit stands only beside the value (%s) has its datapoint before the value",
    async way => {
      const h = await house("H7130", undefined, [SILENT]);
      expect((await h.seen("control.target_temperature")).shown.unit, "no unit, no target temperature").toBeUndefined();
      const arrives = (value: unknown): void =>
        void (way === "read"
          ? writeCloudStateValues(h.host, h.device, beside(value), "changed")
          : applyCloudCapabilities(h.host, h.device, beside(value)));
      arrives({ targetTemperature: 77, unit: "Fahrenheit" });
      expect(await h.seen("control.target_temperature")).toEqual({
        shown: { val: 25, ack: true, unit: "°C" },
        unchanged: [],
      });
      expect(h.orphans).toEqual([]);
      arrives({ targetTemperature: 86 });
      expect((await h.seen("control.target_temperature")).shown, "read in the unit named before").toMatchObject({
        val: 30,
      });
      expect(await h.write("control.target_temperature", 20)).toEqual([{ temperature: 68 }]);
    },
  );

  it("a newer answer never stands behind the one whose build it waited for", async () => {
    const h = await house("H7130", undefined, [SILENT]);
    void writeCloudStateValues(h.host, h.device, beside({ targetTemperature: 77, unit: "Fahrenheit" }), "changed");
    void applyCloudCapabilities(h.host, h.device, beside({ targetTemperature: 86 }));
    expect((await h.seen("control.target_temperature")).shown).toEqual({ val: 30, ack: true, unit: "°C" });
  });

  it("a unit the database refuses leaves every reading in the one the datapoint carries", async () => {
    const h = await house("H7131");
    h.push(...recorded("H7131"));
    expect((await h.seen("sensor.temperature")).shown).toEqual({ val: 22.22, ack: true, unit: "°C" });
    h.refuseFahrenheit("sensor.temperature");
    h.account({ fahOpen: true });
    await settle(60);
    expect(h.device.temperatureUnit).toBe("°F");
    void applyCloudCapabilities(h.host, h.device, [{ ...MEASURED, state: { value: 25 } }]);
    expect((await h.seen("sensor.temperature")).shown).toEqual({ val: 25, ack: true, unit: "°C" });
    h.refuseFahrenheit("sensor.temperature", 0);
    h.push(...recorded("H7131"));
    expect((await h.seen("sensor.temperature")).shown).toEqual({ val: 72, ack: true, unit: "°F" });
  });

  it("a build whose unit change is refused never writes the new unit on the old value", async () => {
    const h = await house("H7130", undefined, [TARGET]);
    void applyCloudCapabilities(h.host, h.device, answer);
    expect((await h.seen("control.target_temperature")).shown).toEqual({ val: 22, ack: true, unit: "°C" });
    h.refuseFahrenheit("control.target_temperature", 1);
    h.account({ fahOpen: true });
    expect((await h.seen("control.target_temperature")).shown).toEqual({ val: 22, ack: true, unit: "°C" });
  });

  it("a target temperature is sent and confirmed in the unit the datapoint still carries (GV-13)", async () => {
    const h = await house("H7130", undefined, [TARGET]);
    void applyCloudCapabilities(h.host, h.device, answer);
    await settle(60);
    h.refuseFahrenheit("control.target_temperature");
    h.account({ fahOpen: true });
    await settle(60);
    expect(h.device.temperatureUnit).toBe("°F");
    expect(await h.write("control.target_temperature", 24)).toEqual([{ temperature: 24, unit: "Celsius" }]);
    expect((await h.seen("control.target_temperature")).shown).toEqual({ val: 24, ack: true, unit: "°C" });
  });

  // Every thermometer with an own push or a reading in the account list, whatever moment the setting and the next
  // reading arrive at. The last reading is the one that has to stand there, in °F.
  const kettle = [frame("aa 10 01 23 28"), frame("aa 1f 08 01")];
  it.each<[string, string[], string[], Record<string, unknown>, number]>([
    ["H7131", recorded("H7131"), recorded("H7131"), {}, 72],
    ["H7130", ["qhoBAJyEgQEakAAAAAAAAAAAAKM="], ["qhoBAJyEgQEakAAAAAAAAAAAAKM="], {}, 68],
    ["H7133", [frame("aa 1a 00 00 00 00 00 00 00 00 80 0b 33 5d")], [], {}, 73.4],
    ["H5140", recorded("H5140"), ["qgpICKQQdwPjhwEAAAAAAAAAAEU="], {}, 70.2],
    ["H5106", [raw("076c0000011770f830152c000001271000000001")], [], {}, 66.2],
    ["H7175", [frame("aa 10 01 22 60")], kettle, {}, 90],
    ["H5179", [], [], { tem: 2222, hum: 5000, lastTime: 1_770_838_320_000 }, 72],
  ])("%s: no write without a change and no wrong value, whatever comes when", async (sku, first, second, list, val) => {
    const wrong: string[] = [];
    for (let accountAt = 0; accountAt <= 12; accountAt++) {
      for (let secondAt = 0; secondAt <= 12; secondAt += 2) {
        const h = await house(sku);
        if (first.length > 0) {
          h.push(...first);
        } else {
          h.account({}, list);
        }
        for (let turn = 0; turn <= 12; turn++) {
          if (turn === accountAt) {
            h.account({ fahOpen: true }, list);
          }
          if (turn === secondAt && second.length > 0) {
            h.push(...second);
          }
          await settle(1);
        }
        const seen = await h.seen("sensor.temperature");
        const right = seen.shown.val === val && seen.shown.unit === "°F" && seen.unchanged.length === 0;
        if (!right) {
          wrong.push(`${accountAt}/${secondAt}: ${JSON.stringify(seen)}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});

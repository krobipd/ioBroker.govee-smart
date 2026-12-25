import { I18n } from "@iobroker/adapter-core";
import * as utils from "@iobroker/adapter-core";
import * as path from "node:path";
import { ActionableProblems } from "./lib/actionable-problems";
import { DeviceRegistry } from "./lib/device-registry";
import { ExcludedDevices } from "./lib/excluded-devices";
import { failStart, SettingsError } from "./lib/start-failure";
import { GoveeDeviceManagement } from "./lib/govee-device-management";
import type * as deviceCards from "./lib/handlers/device-cards";
import { brokerStatusRequester, DeviceManager } from "./lib/device-manager";
import { effectiveSegmentCount, resolveDeviceReachability } from "./lib/device-manager/lookups";
import { GoveeApiClient } from "./lib/govee-api-client";
import { CallGate } from "./lib/call-gate";
import type { HttpsRequestFn } from "./lib/http-client";
import { carriesAddress, chosenAddress } from "./lib/network-address";
import { GoveeCloudClient } from "./lib/govee-cloud-client";
import { GoveeLanClient, discoveryModeOf, unknownDiscoveryMode } from "./lib/govee-lan-client";
import { GoveeMqttClient, LoginWindow } from "./lib/govee-mqtt-client";
import { GoveeOpenapiMqttClient } from "./lib/govee-openapi-mqtt-client";
import { LocalSnapshotStore } from "./lib/local-snapshots";
import { migrateNativeKeys, type NativeKeyMigration } from "./lib/native-key-migration";
import { installLogPrefix, type ChannelStatusSnapshot } from "./lib/log-prefix";
import { SnapshotHandler } from "./lib/snapshot-handler";
import { GroupFanoutHandler } from "./lib/group-fanout";
import { MessageRouter, type MessageRouterHost } from "./lib/message-router";
import { CloudOutage } from "./lib/cloud-outage";
import type { CloudRetryLoop } from "./lib/cloud-retry";
import * as cloudCreds from "./lib/handlers/cloud-creds-handler";
import * as cloudRetryHandler from "./lib/handlers/cloud-retry-handler";
import * as cloudStateLoader from "./lib/handlers/cloud-state-loader";
import * as connectionState from "./lib/handlers/connection-state";
import * as deviceEvents from "./lib/handlers/device-events";
import * as groupFanoutHandler from "./lib/handlers/group-fanout-handler";
import type * as dropdownReset from "./lib/handlers/dropdown-reset-helpers";
import * as snapshotHandlerGlue from "./lib/handlers/snapshot-handler-glue";
import * as stateChangeRouter from "./lib/handlers/state-change-router";
import * as wizardHandler from "./lib/handlers/wizard-handler";
import { RateLimiter } from "./lib/rate-limiter";
import { loadLimitMemory, saveLimitMemory, type LimitMemory } from "./lib/limit-memory";
import type { SegmentWizard } from "./lib/segment-wizard";
import { tDesc, tName } from "./lib/i18n";
import { SkuCache } from "./lib/sku-cache";
import { StateManager } from "./lib/state-manager";
// AdapterConfig is augmented globally in src/lib/adapter-config.d.ts —
// TypeScript picks it up via tsconfig.json `include`, no value-import needed.
import { deviceLabel, errText, logRejected, type LanDevice } from "./lib/types";
import type * as diagnosticsHandler from "./lib/handlers/diagnostics-handler";
import * as diagnosticsHandlerImpl from "./lib/handlers/diagnostics-handler";
import * as diagnosticsReport from "./lib/handlers/diagnostics-report";
import { ReportJobs } from "./lib/diagnostics/report-jobs";
import { LogRing } from "./lib/diagnostics/log-ring";
import * as legacyCleanup from "./lib/handlers/legacy-cleanup";
import * as appVersion from "./lib/handlers/app-version";
import * as deviceReaper from "./lib/handlers/device-reaper";
import * as onlineSync from "./lib/handlers/online-sync";
import * as accountCredentials from "./lib/account-credentials";
import * as accountHandler from "./lib/handlers/account-handler";
import {
  APP_API_INITIAL_DELAY_MS,
  APP_API_POLL_INTERVAL_MS,
  APP_VERSION_CHECK_INTERVAL_MS,
  CLOUD_LIMITS,
  type CloudLimits,
  LAN_SCAN_INITIAL_WAIT_MS,
  LAN_SCAN_INTERVAL_MS,
  ONLINE_SYNC_INTERVAL_MS,
  READY_SAFETY_TIMEOUT_MS,
  STALE_DEVICE_CLEANUP_DELAY_MS,
} from "./lib/timing-constants";
import { deriveGoveeClientId, isAppGroup } from "./lib/govee-constants";
import { coveredBy } from "./lib/known-objects";
import { ObjectWrites } from "./lib/object-write";

// Rate-limit defaults moved to lib/timing-constants.ts as CLOUD_FULL_LIMITS so
// every module that touches Govee budgeting reads the same canonical values.

/**
 * The one surface the handler modules (`src/lib/handlers/`) see: the
 * intersection of every handler's own `XxxAdapter` contract. `GoveeAdapter`
 * implements it ONCE in {@link GoveeAdapter.buildHost} over its private runtime
 * and passes that object — never itself — to the handlers. So the adapter's
 * fields stay private, each handler still gets exactly the members its contract
 * names, and the handlers follow the same host pattern as the extracted classes
 * (`WizardHost`, `SnapshotHandlerHost`, `GroupFanoutHost`, `MessageRouterHost`,
 * `CloudRetryHost`) instead of reaching into public adapter fields.
 */
type AdapterHost = cloudCreds.CloudCredsAdapter &
  cloudRetryHandler.CloudRetryHandlerAdapter &
  cloudStateLoader.CloudStateLoaderAdapter &
  connectionState.ConnectionStateAdapter &
  deviceEvents.DeviceEventsAdapter &
  groupFanoutHandler.GroupFanoutHandlerAdapter &
  dropdownReset.GroupStateHelpersAdapter &
  snapshotHandlerGlue.SnapshotHandlerGlueAdapter &
  stateChangeRouter.StateChangeRouterAdapter &
  wizardHandler.WizardHandlerAdapter &
  diagnosticsHandler.DiagnosticsProvidersHost &
  diagnosticsReport.DiagnosticsReportAdapter &
  legacyCleanup.LegacyCleanupAdapter &
  accountHandler.AccountHandlerAdapter &
  onlineSync.OnlineSyncAdapter &
  deviceCards.DeviceCardsAdapter &
  deviceCards.DeviceAddressAdapter;

/** What the start phases of onReady hand each other. */
interface StartContext {
  /** The instance configuration. */
  config: ioBroker.AdapterConfig;
  /** The account e-mail, trimmed — what the login sends. */
  accountEmail: string;
  /** E-mail and password are both set. */
  hasAccountCreds: boolean;
  /** The instance data directory. */
  dataDir: string;
  /** The App-API client (set by wireRuntime). */
  apiClient?: GoveeApiClient;
  /** The saved account credentials (set by openAccount). */
  cachedCreds?: Awaited<ReturnType<typeof cloudCreds.loadPersistedCreds>>;
  /** The device list came from the cache. */
  cachedOk: boolean;
  /** The Cloud start without a cache (set by startCloud). */
  cloudInit?: Awaited<ReturnType<typeof cloudRetryHandler.cloudInitWithTimeout>>;
  /** The state read of the start may run: the cloud client exists and the account answered (cache or live list). */
  cloudStateReadable: boolean;
}

/**
 * Rides on the compact-mode factory below so the orchestration unit tests can
 * drive the lifecycle handlers directly (fleet harness, see
 * `reference_orchestration_test_harness`). The runtime entry point below still
 * constructs it the same way.
 */
class GoveeAdapter extends utils.Adapter {
  /**
   * Settings keys renamed by earlier releases, carried over once on the first start after
   * the update (fleet helper `native-key-migration`, listen-port standard 2026-09-15):
   * `networkInterface` → `bind` since 2.37.0; an empty legacy value becomes "0.0.0.0", the
   * form the admin's port-conflict check reads (it skips an instance whose `bind` is falsy).
   * Dropped (nothing reads them any more): `pollInterval` (until 0.9.6) and the plaintext MQTT
   * session of 2.1.0–2.1.2, which a cleanup of its own blanked until 2.40.0 — blanking left the
   * keys in every installation, and next to a drop it would have written them back on every start.
   * `scanTargets` (2.40.0 only): extra scan addresses beside the network interface selector —
   * the selected interface alone decides where discovery searches since 2.41.0.
   * `encryptedNative` / `protectedNative` inside `common` (declared there since 2.1.0): the manifest
   * carries both at its root, and js-controller never removes a key from the instance's `common`.
   */
  private static readonly NATIVE_KEY_MIGRATIONS: NativeKeyMigration[] = [
    { from: "networkInterface", to: "bind", coerce: v => (typeof v === "string" && v.trim()) || "0.0.0.0" },
    { drop: "pollInterval" },
    { drop: "mqttBearerToken" },
    { drop: "mqttIotEndpoint" },
    { drop: "mqttP12Cert" },
    { drop: "mqttP12Pass" },
    { drop: "mqttAccountId" },
    { drop: "mqttAccountTopic" },
    { drop: "mqttTokenExpiresAt" },
    { drop: "scanTargets" },
    // The experimental switch is gone (GV-25, krobi 2026-11-03): every catalog correction applies to its model.
    { drop: "experimentalQuirks" },
    // Since 3.3.0 `supportedMessages` declares what the adapter receives; the host no longer reads `messagebox`.
    { commonDrop: "messagebox" },
    { commonDrop: "encryptedNative" },
    { commonDrop: "protectedNative" },
  ];
  // ── Test seams ────────────────────────────────────────────────────────────
  // Network-facing collaborators are built through overridable factory fields
  // instead of inline `new` calls, so the orchestration tests can drive onReady
  // without sockets, TLS or a live Govee account. The state-facing ones
  // (StateManager, DeviceManager, SkuCache, LocalSnapshotStore) deliberately
  // run FOR REAL against the stub adapter — that is what makes the state-tree
  // assertions meaningful (hassemu hybrid pattern). Production behaviour is
  // unchanged: every default is the same constructor call as before.
  /** The short windows of api-limits.json for this instance — every HTTP client waits at it (GV-08). */
  private readonly callGate = new CallGate(ms => this.delay(ms));
  /**
   * The chosen network address every outgoing connection leaves from (`native.bind`, fleet master network-address.ts:
   * the only address the adapter listens, sends and connects on); undefined for every address, or when no interface of
   * this host carries it (the LAN client warns about that once). Set in prepareInstance.
   */
  private localAddress: string | undefined = undefined;
  /** The call gate's request function, leaving from the chosen network address. */
  private outboundHttps(): HttpsRequestFn {
    const gated = this.callGate.https();
    return options => gated(this.localAddress ? { ...options, localAddress: this.localAddress } : options);
  }
  /**
   * @param log Adapter logger forwarded to the LAN client
   * @param timers Adapter timer wrapper
   */
  private makeLanClient: (log: ioBroker.Logger, timers: GoveeAdapter) => GoveeLanClient = (log, timers) =>
    new GoveeLanClient(log, timers);
  /**
   * @param email Govee account email
   * @param password Govee account password
   * @param log Adapter logger
   * @param timers Adapter timer wrapper
   */
  private makeMqttClient: (
    email: string,
    password: string,
    log: ioBroker.Logger,
    timers: GoveeAdapter,
  ) => GoveeMqttClient = (email, password, log, timers) =>
    new GoveeMqttClient(email, password, log, timers, this.outboundHttps());
  /**
   * @param apiKey Govee Cloud API key
   * @param log Adapter logger
   * @param timers Adapter timer wrapper
   */
  private makeOpenapiMqttClient: (
    apiKey: string,
    log: ioBroker.Logger,
    timers: GoveeAdapter,
  ) => GoveeOpenapiMqttClient = (apiKey, log, timers) => new GoveeOpenapiMqttClient(apiKey, log, timers);
  /**
   * @param apiKey Govee Cloud API key
   * @param log Adapter logger
   */
  private makeCloudClient: (apiKey: string, log: ioBroker.Logger) => GoveeCloudClient = (apiKey, log) =>
    new GoveeCloudClient(apiKey, log, this.outboundHttps());
  /** @param log Adapter logger */
  private makeApiClient: (log: ioBroker.Logger) => GoveeApiClient = log =>
    new GoveeApiClient(log, this.outboundHttps());
  /**
   * @param log Adapter logger
   * @param timers Adapter timer wrapper
   * @param limits The per-actor Cloud budget
   */
  private makeRateLimiter: (log: ioBroker.Logger, timers: GoveeAdapter, limits: CloudLimits) => RateLimiter = (
    log,
    timers,
    limits,
  ) => new RateLimiter(log, timers, limits);
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * This instance's device catalog (devices.json). Built first in onReady and
   * handed to every module that applies quirks — never a module-level value,
   * so nothing one instance holds leaks into another in compact mode.
   */
  private deviceRegistry!: DeviceRegistry;
  private deviceManager: DeviceManager | null = null;
  /** The devices the user deleted on their card (`excluded.json`) — read once per start, before the first list. */
  private excludedDevices: ExcludedDevices | null = null;
  private stateManager: StateManager | null = null;
  private lanClient: GoveeLanClient | null = null;
  private mqttClient: GoveeMqttClient | null = null;
  /**
   * One login window per Govee account (keyed by its derived client id): the
   * live client and every "Test login" probe count into the same one, so a
   * user testing repeatedly cannot log in more often than the adapter itself
   * (the probe used to be a fresh client with an empty window each click).
   */
  private readonly loginWindows = new Map<string, LoginWindow>();
  private openapiMqttClient: GoveeOpenapiMqttClient | null = null;
  /** Registry surfacing user-actionable problems (verification, credentials). */
  private actionableProblems!: ActionableProblems;
  private cloudClient: GoveeCloudClient | null = null;
  /** Shared Cloud budget — the cloud-state loader budgets its /device/state calls on it too. */
  private rateLimiter: RateLimiter | null = null;
  /** What the instance's limiters carry over a restart (limit-memory.ts) — read first in prepareInstance. */
  private limitMemory: LimitMemory | undefined = undefined;
  /** Repeating timer for the App-API poll (sensor-state pull). */
  private appApiPollTimer: ioBroker.Interval | undefined;
  /**
   * One-shot timer for the FIRST app-api poll (5s after start) — kept as a
   * handle so onUnload can clear it before it fires into the void.
   */
  private appApiInitialTimer: ioBroker.Timeout | undefined;
  /** One-shot timer for the cloud-init 60 s safety timeout — same pattern; armed by the cloud-retry handler. */
  private cloudInitTimer: ioBroker.Timeout | undefined;
  /**
   * Last info.connection value — cached so not every device update issues an
   * unnecessary setState (H4). Maintained by the connection-state handler.
   */
  private lastConnectionState: boolean | null = null;
  // === Lifecycle flags (adapter boot sequence) ===
  // checkAllReady() checks all 5 preconditions at once — they run in parallel,
  // not a linear STATE_MACHINE pattern, because the channels connect
  // independently.
  /** The initial LAN-scan wait has elapsed. */
  private lanScanDone = false;
  /** The initial state tree has been built. */
  private statesReady = false;
  /** The Cloud init phase has finished. */
  private cloudInitDone = false;
  /** The first App-API poll has completed. */
  private appApiInitialPollDone = false;
  /** Guard so the "ready" summary is logged once. */
  private readyLogged = false;
  /** Cloud was connected at least once — for the "restored" log after a down. */
  private cloudWasConnected = false;
  /** What `info.cloudConnected` / `groups.info.online` carry now — see `cloudRetryHandler.setCloudConnected`. */
  private cloudConnectedShown = false;
  /** Whether real Cloud calls say Govee is down (issue #51) — `cloudRetryHandler.onCloudContact`. */
  private readonly cloudOutage = new CloudOutage();
  /**
   * js-controller and admin versions, read once at start. The diagnostics
   * report states them, and a bug report without them costs one round-trip
   * every time. Read once rather than per export: they cannot change while the
   * process runs — a controller or admin update restarts every instance.
   */
  private hostVersions: diagnosticsHandler.HostVersions = {};
  /** When this run's onReady began — the zero point of every timeline in a diagnostics report. */
  private startedAt = Date.now();
  /** Daily interval for the app-version-drift check against the app store. */
  private appVersionCheckTimer: ioBroker.Interval | undefined;
  /**
   * 20 s Timer that re-evaluates `info.online` for every device via
   * StateManager.syncInfoOnline. Drives the offline-transition for Lights
   * (TTL-based on lastLanReplyAt) and the no-op write-suppression for all
   * devices. Cleared synchronously in onUnload.
   */
  private onlineSyncTimer: ioBroker.Interval | undefined;
  // === Sub-Komponenten ===
  private skuCache: SkuCache | null = null;
  private localSnapshots: LocalSnapshotStore | null = null;
  private snapshotHandler: SnapshotHandler | null = null;
  private groupFanout: GroupFanoutHandler | null = null;
  private messageRouter: MessageRouter | null = null;
  /** Current channel status — pulled by the log-prefix wrapper on every log call. */
  private channelStatus: ChannelStatusSnapshot = { lan: "n/a", cloud: "n/a", mqtt: "n/a", openapi: "n/a" };
  /** State-creation promises queued by the device-events handler until the initial tree is ready. */
  private stateCreationQueue: Promise<void>[] = [];
  private lanScanTimer: ioBroker.Timeout | undefined;
  private cleanupTimer: ioBroker.Timeout | undefined;
  private readyTimer: ioBroker.Timeout | undefined;
  /** Undefined until the cloud-retry handler's first ensureCloudRetry() call. */
  private cloudRetry: CloudRetryLoop | undefined;
  /** Lazily instantiated by the wizard handler's `runWizardStep`. */
  private segmentWizard: SegmentWizard | null = null;
  /** Per-device timestamp of the last diagnostics export — throttle gate. */
  /**
   * Set true at the start of onUnload — async paths (onStateChange,
   * applyCloudCapabilities, retrySceneData, …) check this between awaits
   * and bail before further setState against a torn-down adapter.
   */
  private unloading = false;
  /** The object writes and deletes under way — `onUnload` waits for them before its callback. */
  private readonly objectWrites = new ObjectWrites(() => this.unloading);
  /** The handler-facing view of this adapter — see {@link AdapterHost}. */
  private readonly handlerHost: AdapterHost;
  /** The adapter's log at every level, for the diagnostics report (fleet master, plan G2). */
  private readonly logRing = new LogRing();
  /** The fleet's diagnostics report jobs (DB-01: in memory until the card fetches the report). */
  private readonly reportJobs: ReportJobs<diagnosticsReport.LiveReading>;

  /** @param options Adapter options */
  public constructor(options: Partial<utils.AdapterOptions> = {}) {
    super({ ...options, name: "govee-smart" });
    this.handlerHost = this.buildHost();
    this.reportJobs = new ReportJobs(diagnosticsReport.makeReportSource(this.handlerHost));
    this.on("ready", this.onReady.bind(this));
    this.on("stateChange", this.onStateChange.bind(this));
    // The message handler is registered in prepareInstance, right after I18n.init — js-controller delivers messages
    // before onReady has finished, and an answer that translates before I18n.init throws (fleet check
    // i18n-before-messages).
    this.on("unload", this.onUnload.bind(this));
    // No process-level unhandledRejection/uncaughtException handlers: in
    // compact mode they catch OTHER adapters' errors, mislabel them as
    // govee-smart and suppress Node's default crash-exit. The structural
    // protection is the boundary try/catch in every async entry point
    // (onReady/onStateChange/onMessage) plus `.catch()` on all callbacks.
  }

  /**
   * The login window of a Govee account — created on first use.
   *
   * @param email Account e-mail (trimmed like the login does)
   */
  private loginWindowFor(email: string): LoginWindow {
    const key = deriveGoveeClientId(email.trim());
    let window = this.loginWindows.get(key);
    if (!window) {
      window = new LoginWindow();
      this.loginWindows.set(key, window);
    }
    return window;
  }

  /**
   * Build the handler-facing view over the private runtime. Accessors, not
   * copies: every member reads (and, where a handler owns the value, writes)
   * the live field, so the handlers see exactly what the adapter sees.
   */
  private buildHost(): AdapterHost {
    const host = {} as AdapterHost;
    const read = (key: keyof AdapterHost, get: () => unknown): void => {
      Object.defineProperty(host, key, { get, enumerable: true });
    };
    const readWrite = <T>(key: keyof AdapterHost, get: () => T, set: (v: T) => void): void => {
      Object.defineProperty(host, key, { get, set, enumerable: true });
    };
    const method = (key: keyof AdapterHost, fn: (...args: never[]) => unknown): void => {
      Object.defineProperty(host, key, { value: fn, enumerable: true });
    };
    // Platform surface the handlers use
    read("log", () => this.log);
    read("namespace", () => this.namespace);
    read("version", () => this.version);
    read("config", () => this.config);
    // A read-only state (`common.write: false`) is compared in memory, never read back one by one (fleet rule, round
    // 77): the change-only write of the handlers goes through writeReadOnly, every other write keeps its memory current.
    const valueOf = (state: ioBroker.SettableState | ioBroker.StateValue): ioBroker.StateValue =>
      state !== null && typeof state === "object" && "val" in state
        ? (state.val ?? null)
        : (state as ioBroker.StateValue);
    // From onUnload on, a handler writes nothing: an answer that comes in behind the unload callback would write into a
    // database that is closing (fleet suite D4) — the stop's own last words go out from onUnload itself.
    method("setState", (id: string, state: ioBroker.SettableState | ioBroker.StateValue) => {
      if (this.unloading) {
        return Promise.resolve();
      }
      const ts = state !== null && typeof state === "object" ? state.ts : undefined;
      this.stateManager?.noteReadOnlyWrite(id, valueOf(state), ts);
      return this.setState(id, state);
    });
    method("setStateChanged", (id: string, state: ioBroker.SettableState | ioBroker.StateValue) => {
      if (this.unloading) {
        return Promise.resolve();
      }
      return this.stateManager?.isReadOnlyState(id)
        ? this.stateManager.writeReadOnly(id, valueOf(state))
        : this.setStateChangedAsync(id, state);
    });
    method("getStateAsync", (id: string) => this.getStateAsync(id));
    method("getObjectAsync", (id: string) => this.getObjectAsync(id));
    method("getForeignObjectAsync", (id: string) => this.getForeignObjectAsync(id));
    method("getForeignStateAsync", (id: string) => this.getForeignStateAsync(id));
    method("getObjectViewAsync", (design: "system", search: "state", params: { startkey: string; endkey: string }) =>
      this.getObjectViewAsync(design, search, params),
    );
    method("getForeignStatesAsync", (pattern: string) => this.getForeignStatesAsync(pattern));
    method("readFileAsync", (meta: string, name: string) => this.readFileAsync(meta, name));
    method("delFileAsync", (meta: string, name: string) => this.delFileAsync(meta, name));
    method("readDirAsync", (meta: string, path: string) => this.readDirAsync(meta, path));
    // the port the fleet's removal (object-removal.ts) and the old snapshot store delete through; a stop waits for it
    const delObjectAsync = (id: string, options?: { recursive?: boolean }): Promise<void> => {
      return this.objectWrites.run(() => this.delObjectAsync(id, options), undefined);
    };
    method("delObjectAsync", delObjectAsync);
    // what the fleet's removal (object-removal.ts) reads besides: the objects below an id, and the recording instances
    method("getObjectListAsync", (params: { startkey: string; endkey: string }) => this.getObjectListAsync(params));
    method("sendToAsync", (instance: string, command: string, message: unknown, options: { timeout: number }) =>
      this.sendToAsync(instance, command, message as ioBroker.MessagePayload, options),
    );
    method("encrypt", (value: string) => this.encrypt(value));
    method("decrypt", (value: string) => this.decrypt(value));
    method("setTimeout", (cb: () => void, ms: number) => this.setTimeout(cb, ms));
    method("clearTimeout", (h: ioBroker.Timeout | undefined) => this.clearTimeout(h));
    method("lanDiscovered", (lanDevice: LanDevice) => this.onLanDiscovery(lanDevice));
    // Runtime collaborators (read-only for the handlers)
    read("deviceRegistry", () => this.deviceRegistry);
    read("deviceManager", () => this.deviceManager);
    read("stateManager", () => this.stateManager);
    read("lanClient", () => this.lanClient);
    read("mqttClient", () => this.mqttClient);
    read("openapiMqttClient", () => this.openapiMqttClient);
    read("cloudClient", () => this.cloudClient);
    read("rateLimiter", () => this.rateLimiter);
    read("localSnapshots", () => this.localSnapshots);
    read("skuCache", () => this.skuCache);
    read("excludedDevices", () => this.excludedDevices);
    read("snapshotHandler", () => this.snapshotHandler);
    read("groupFanout", () => this.groupFanout);
    read("actionableProblems", () => this.actionableProblems);
    read("stateCreationQueue", () => this.stateCreationQueue);
    read("channelStatus", () => this.channelStatus);
    read("cloudOutage", () => this.cloudOutage);
    // What the diagnostics report says about the installation
    read("hostName", () => this.host);
    read("hostVersions", () => this.hostVersions);
    read("startedAt", () => this.startedAt);
    read("compactMode", () => this.common?.compact === true);
    // Boot flags (read-only for the handlers)
    read("lanScanDone", () => this.lanScanDone);
    read("statesReady", () => this.statesReady);
    read("cloudInitDone", () => this.cloudInitDone);
    read("appApiInitialPollDone", () => this.appApiInitialPollDone);
    read("unloading", () => this.unloading);
    // Values a handler owns and writes back
    readWrite(
      "readyLogged",
      () => this.readyLogged,
      v => (this.readyLogged = v),
    );
    readWrite(
      "lastConnectionState",
      () => this.lastConnectionState,
      v => (this.lastConnectionState = v),
    );
    readWrite(
      "cloudWasConnected",
      () => this.cloudWasConnected,
      v => (this.cloudWasConnected = v),
    );
    readWrite(
      "cloudConnectedShown",
      () => this.cloudConnectedShown,
      v => (this.cloudConnectedShown = v),
    );
    readWrite(
      "cloudInitTimer",
      () => this.cloudInitTimer,
      v => (this.cloudInitTimer = v),
    );
    readWrite(
      "cloudRetry",
      () => this.cloudRetry,
      v => (this.cloudRetry = v),
    );
    readWrite(
      "segmentWizard",
      () => this.segmentWizard,
      v => (this.segmentWizard = v),
    );
    // Adapter-owned operations the handlers call back into
    return host;
  }

  /**
   * Clear a leftover `supportedMessages.stopInstance: true` from THIS instance's object.
   *
   * The entry lives in two places: in the adapter's manifest, and as a copy in the
   * instance object in the database. An update merges the manifest into that copy —
   * it never removes a field (js-controller v7.2.5 `setupUpload.ts` `extendCommon`).
   * Without this correction the host keeps killing the process outright on every
   * installation that jumped here from a version carrying the entry, `onUnload` never
   * runs, and every state written there is dead code.
   *
   * Since 3.3.0 the manifest declares the list itself (`custom`, `deviceManager` — the
   * device cards), and the update merges it into the instance object: the list is what
   * switches message reception on, so only the one entry is set to `false`. Deleting the
   * key (`null`, the correction up to 3.2.1) would delete the list with it and close the
   * message box (package check `messagebox-repair`, an adapter whose manifest declares the
   * list). A `false` entry beside `custom: true` closes nothing.
   *
   * Writing the instance object makes the host restart this instance once — that is
   * the price, and it happens exactly once: the written `false` never triggers again.
   *
   * @returns true when the correction was written and the restart is coming; the
   *   caller has to stop right there, or it arms timers of a process the host is
   *   already shutting down.
   */
  private async clearStopInstanceFlag(): Promise<boolean> {
    const id = `system.adapter.${this.namespace}`;
    try {
      const obj = await this.getForeignObjectAsync(id);
      if (obj?.common?.supportedMessages?.stopInstance !== true) {
        return false;
      }
      this.log.info("Correcting a leftover setting from an earlier version — this instance restarts once");
      await this.extendForeignObjectAsync(id, { common: { supportedMessages: { stopInstance: false } } });
      return true;
    } catch (e) {
      this.log.debug(`Could not check the instance object: ${errText(e)}`);
      return false;
    }
  }

  private async onReady(): Promise<void> {
    try {
      this.startedAt = Date.now();
      // Every line from the first one on, also debug — a report is wanted after the fact (plan G2).
      this.logRing.hook(this.log);
      const start = await this.prepareInstance();
      if (!start) {
        return;
      }
      // One phase after the other, and the stop check between them: a phase ends at a wait, and nothing
      // may start behind onUnload (audit B6) — the id move, the saved account, the login, the Cloud start,
      // the group members, the queued builds and the state read each end one.
      const phases: Array<() => boolean | Promise<boolean>> = [
        () => this.buildRuntime(start),
        () => this.wireRuntime(start),
        () => this.startLan(start),
        () => this.openAccount(start),
        () => this.connectAccount(start),
        () => this.startCloud(start),
        () => this.settleCloudStart(start),
        () => this.drainStateCreation(start),
        () => this.readStartState(start),
        () => this.runStartMigrations(),
        () => this.finishStart(),
      ];
      for (const phase of phases) {
        if (!(await phase()) || this.unloading) {
          return;
        }
      }
    } catch (error) {
      // The fleet's start-failure standard (start-failure.ts): one error line, the cleanup `onUnload` takes, then the
      // end with the exit code the controller acts on — never an empty shell that runs on. The stack stays on debug
      // (Node-internal frames in an error line are noise, not diagnosis).
      if (error instanceof Error && error.stack) {
        this.log.debug(error.stack);
      }
      await failStart(this, error, {
        stopping: this.unloading,
        cleanup: () => new Promise<void>(resolve => this.onUnload(resolve)),
      });
    }
  }

  /**
   * Before anything starts: the corrections that restart the instance, the texts, the one-shot cleanups and
   * the credential gate.
   *
   * @returns the start context, or null when a correction restarts the instance
   */
  private async prepareInstance(): Promise<StartContext | null> {
    // The translations first: every message answer may translate (fleet check i18n-before-messages).
    await I18n.init(path.join(this.adapterDir, "admin"), this);
    // The device cards — dm-utils registers itself for the admin's `dm:*` messages in its constructor.
    new GoveeDeviceManagement(this, this.handlerHost);
    this.on("message", this.onMessage.bind(this));
    // The windows of every limiter as the previous process left them, before any call goes out: a restart within a
    // window must not hand a counterpart a second window's worth (limit-memory.ts).
    this.limitMemory = loadLimitMemory(utils.getAbsoluteInstanceDataDir(this));
    this.callGate.remember(this.limitMemory.gate ?? {});
    // Then, before anything else starts: without this the whole shutdown path stays dead on an updated
    // install, and the correction restarts us — so nothing else may start up here.
    if (await this.clearStopInstanceFlag()) {
      return null;
    }
    // Same class of correction, same consequence: a settings key renamed by an
    // earlier release is carried over once, the write restarts the instance.
    if (await migrateNativeKeys(this, GoveeAdapter.NATIVE_KEY_MIGRATIONS, errText)) {
      return null;
    }
    // Read once — a controller or admin update restarts every instance, so
    // these cannot go stale while this process lives. Failure is silent: a
    // report without them is worse, but not a reason to refuse starting.
    this.hostVersions = await diagnosticsHandlerImpl.readHostVersions(this.handlerHost);
    // Deliver the manifest's texts to an EXISTING tree too — js-controller
    // only creates instanceObjects that are missing.
    await this.ensureManifestObjects();
    const config = this.config;
    // A search mode no setting offers: the adapter cannot know where to look for lights — a settings error of the
    // fleet's start-failure standard, before the first request goes out. Without the key, or with it emptied, it is the
    // default mode.
    if (unknownDiscoveryMode(config.discovery)) {
      throw new SettingsError(
        `The light search mode "${String(config.discovery)}" is unknown — choose one under "Find lights" in the adapter settings`,
      );
    }
    const chosen = chosenAddress(config.bind);
    this.localAddress = chosen !== undefined && carriesAddress(chosen, "IPv4") ? chosen : undefined;

    // Fetch the live Govee-app version early (fire-and-forget) so the first
    // login / requests already use a current version — the undocumented
    // endpoints reject stale ones. GOVEE_APP_VERSION stays the fallback until
    // this resolves; a daily timer keeps it fresh.
    void appVersion
      .refreshLiveAppVersion(this.handlerHost, this.outboundHttps())
      .catch(e => this.log.debug(`App version refresh error: ${errText(e)}`));

    // One-shot cleanups: objects earlier versions left behind that nothing reads any more.
    await legacyCleanup.removeLegacyObjects(this.handlerHost);

    // One-shot migration + cleanup: the <namespace>.credentials meta object
    // (v2.18.0–v2.18.2) is replaced by an encrypted file in the instance data
    // directory — the credentials are a re-derivable cache (the account
    // settings ARE in every backup), and the visible object node disappears.
    await cloudCreds.migrateCredentialsMetaOnce(this.handlerHost, utils.getAbsoluteInstanceDataDir(this));

    // v2.11.0 credential-encryption migration check: if encryptedNative was
    // added retroactively, js-controller still decrypts existing plaintext
    // values via the legacy XOR fallback — the adapter sees garbage that
    // bears no resemblance to the original. Detect: Govee API keys are
    // strict UUIDv4 (8-4-4-4-12 hex). Non-empty + non-UUID = needs re-entry.
    if (config.apiKey && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(config.apiKey)) {
      // The same symptom has two very different causes — lead with the
      // common one (typo/whitespace on a fresh install) instead of
      // frightening every new user with 'encryption migration corrupted'
      // and demanding a password re-entry the key alone doesn't need (M10).
      this.log.error(
        "The Govee API key does not look like a valid key (expected UUID format like 12345678-1234-1234-1234-123456789abc) — check for typos or copied whitespace in the adapter settings. " +
          "If this appeared right after upgrading a very old install (v2.11.0 encryption migration), re-enter the API key, Govee password and verification code once.",
      );
    }

    // Account credentials gate — trimmed so a stray space in a field can't
    // trip the truthy check into a login with junk data (issue #39). Drives
    // the status prefix, the startup log and the MQTT init below alike.
    // The trimmed e-mail is also what the login SENDS: the admin card's
    // "Connect" test trims it too, so a pasted trailing space must not make
    // the test succeed and the real start-up login fail on the same value.
    // The password stays untouched — surrounding spaces can be part of it.
    const accountEmail = accountCredentials.accountEmail(config.goveeEmail);
    const hasAccountCreds = accountCredentials.hasAccountCredentials(config.goveeEmail, config.goveePassword);
    return {
      config,
      accountEmail,
      hasAccountCreds,
      dataDir: utils.getAbsoluteInstanceDataDir(this),
      cachedOk: false,
      cloudStateReadable: false,
    };
  }

  /**
   * The runtime: log prefix, catalog, state manager, the id move, caches.
   *
   * @param start The start context
   * @returns false when the id move could not read the tree
   */
  private async buildRuntime(start: StartContext): Promise<boolean> {
    const { config, hasAccountCreds } = start;
    // Channel-status prefix for every log line — must run BEFORE sub-libraries
    // are constructed so they pick up the wrapped adapter.log automatically.
    // Initial snapshot reflects which credentials the user provided; status
    // flips to "on" / "off" as connections come up or fail.
    this.channelStatus = {
      lan: "off", // LAN listener always exists; flips to "on" after first discovery
      cloud: config.apiKey ? "off" : "n/a",
      mqtt: hasAccountCreds ? "off" : "n/a",
      openapi: config.apiKey ? "off" : "n/a",
    };
    installLogPrefix(this.log, () => this.channelStatus);

    // One registry for problems that need the USER to act (verification,
    // rejected credentials). Surfaces each once — a clear warn + a persistent
    // ioBroker notification — and a positive resolution line when it clears.
    // Transient failures never reach here. Spam-free by construction.
    this.actionableProblems = new ActionableProblems({
      logWarn: m => this.log.warn(m),
      logInfo: m => this.log.info(m),
      notify: m =>
        this.registerNotification("govee-smart", "userActionRequired", m).catch(e =>
          this.log.debug(`Could not raise notification: ${errText(e)}`),
        ),
    });

    // Device catalog from devices.json in the adapter package root — built
    // before anything that applies quirks. Every correction applies to its
    // model, whatever the model's status (GV-25).
    this.deviceRegistry = new DeviceRegistry({ log: this.log });

    this.stateManager = new StateManager(this, this.deviceRegistry, () => this.unloading, this.objectWrites);
    // Every move an earlier start left is finished, every tree of an older id rule moves once to
    // `<sku>-<last 4>` (3.0.0), and every tree is recorded — before anything reads, writes or deletes in the
    // tree: the bulk read below has to find the values under the ids they keep.
    // A move that cannot even read the object tree leaves the id map empty — every
    // device would get an id by arrival order, and two devices ending in the same four
    // characters could swap trees. Nothing starts on a guess: the start stops here.
    try {
      await this.stateManager.migrateDeviceIds();
    } catch (e) {
      throw new Error(`Device id migration failed: ${errText(e)}`);
    }
    // One bulk read of every stored value: read-only states are compared in memory from here on (fleet rule, round 77).
    await this.stateManager.primeReadOnly();
    // info channel + states are declared as instanceObjects in io-package.json, so js-controller materialises them on
    // install / upgrade. Only the runtime values start here — read-only, so written only when the last run left another.
    await this.stateManager.writeReadOnly("info.connection", false);
    await this.stateManager.writeReadOnly("info.cloudConnected", false);
    // the change-only writers of both flags start from what was just written (cloudConnectedShown starts false)
    this.lastConnectionState = false;
    // The account and event flags go through the state manager's read-only
    // writer from their first write on: every later callback writes only a
    // change (a login retry used to rewrite `false` each time). The stale
    // 2FA-pending flag of a previous run is cleared here — the login flow sets
    // it again if Govee still wants a code.
    await this.stateManager.writeReadOnly("info.mqttConnected", false);
    await this.stateManager.writeReadOnly("info.openapiMqttConnected", false);
    await this.stateManager.writeReadOnly("info.verificationPending", false);
    // One-shot orphan cleanup: earlier builds merged a Govee app pseudo-device
    // (SameModeGroup up to v2.21.0, DreamViewScenic up to v2.39.x) into a
    // generic device; intake skips them now, but a tree already created that
    // way never re-enters the device map and so is never reaped. Drop any
    // leftover on upgraded installs — the id move leaves them alone.
    await this.stateManager.cleanupPseudoGroupOrphansOnce().catch(() => undefined);
    // Nothing has been asked yet, so nothing may still claim to be reachable from
    // the previous run — least of all after a crash, where no shutdown code ran at
    // all and the old values would stand until the 20-second sync catches up.
    // Before markAllOffline: its clearDeviceRollup only touches datapoints
    // that already exist, so creating them first makes a restart say
    // "0 online, not all online" right away instead of leaving the last
    // session's numbers standing until the first 20 s round (F8).
    await this.stateManager.ensureDeviceRollupStates().catch(() => undefined);
    await this.stateManager.markAllOffline().catch(() => undefined);
    // General groups online state (reflects Cloud connection)
    await this.stateManager.createGroupsOnlineState(false);
    // The unloading reader: a scene job that finishes after onUnload began
    // must not persist or rebuild into a closing database (2026-09-22).
    this.deviceManager = new DeviceManager(
      this.log,
      this,
      this.deviceRegistry,
      this.stateManager.deviceIds,
      () => this.unloading,
    );
    this.deviceManager.getDiagnostics().setLogRing(this.logRing);
    // A build whose device left the map in between (deleted on its card, gone from the account) writes nothing.
    this.stateManager.setLiveDeviceCheck(device => this.deviceManager?.holds(device) ?? true);
    // every change of a device's shown reachability, for the report (plan G4)
    this.stateManager.onReachabilityChange = (device, change) =>
      this.deviceManager?.getDiagnostics().recordReachability(device.deviceId, change);
    const { dataDir } = start;
    this.excludedDevices = new ExcludedDevices(dataDir, this.log);
    this.excludedDevices.load();
    this.deviceManager.setExcludedDevices(this.excludedDevices);

    this.skuCache = new SkuCache(dataDir, this.log);
    // The store carries the snapshot files of earlier versions (root meta
    // object 2.11.0–2.36.0, instance data dir before 2.11) into the device
    // objects once and removes the root folder — see LocalSnapshotStore.
    this.localSnapshots = new LocalSnapshotStore(this, this.log, this.stateManager.deviceIds);
    await this.localSnapshots.init(dataDir);
    return true;
  }

  /**
   * Handlers, diagnostics providers and device-manager callbacks — nothing starts yet.
   *
   * @param start The start context
   */
  private wireRuntime(start: StartContext): boolean {
    const { config, accountEmail, hasAccountCreds } = start;
    this.snapshotHandler = new SnapshotHandler(snapshotHandlerGlue.buildSnapshotHost(this.handlerHost));
    this.groupFanout = new GroupFanoutHandler(groupFanoutHandler.buildGroupFanoutHost(this.handlerHost));
    this.messageRouter = new MessageRouter(this.buildMessageRouterHost());
    this.deviceManager!.setSkuCache(this.skuCache!);

    diagnosticsHandlerImpl.wireDiagnosticsProviders(this.handlerHost);

    // API client for undocumented scene/music/DIY libraries (always available)
    const apiClient = this.makeApiClient(this.log);
    apiClient.setEmail(accountEmail);
    this.deviceManager!.setApiClient(apiClient);
    start.apiClient = apiClient;

    this.deviceManager!.setCallbacks({
      onUpdate: (device, state, changes) => deviceEvents.onDeviceStateUpdate(this.handlerHost, device, state, changes),
      onLanDeviceReady: (device, allDevices) => deviceEvents.onLanDeviceReady(this.handlerHost, device, allDevices),
      onCloudDataReady: (device, allDevices) => deviceEvents.onCloudDataReady(this.handlerHost, device, allDevices),
      onGroupMembersReady: (group, allDevices) => deviceEvents.onGroupMembersReady(this.handlerHost, group, allDevices),
    });

    // After an account-reconcile eviction, clean up the now-orphan objects +
    // diagnostics buffers. A poll-driven eviction never fires onCloudDataReady,
    // so reapStaleDevices must be triggered explicitly here.
    this.deviceManager!.onDevicesRemoved = () => {
      void deviceReaper
        .reapStaleDevices(this.handlerHost)
        .catch(e => this.log.debug(`Post-eviction cleanup failed: ${errText(e)}`));
    };

    // Update info.ip when LAN IP changes
    this.deviceManager!.onLanIpChanged = (device, ip) => {
      // A gateway-connected sensor has info.gateway, not info.ip — writing here
      // would create an orphan state value. It is never LAN-discovered anyway,
      // but guard defensively.
      if (device.gateway) {
        return;
      }
      const prefix = this.stateManager!.devicePrefix(device);
      // read-only: compared in memory — the device build of the same discovery writes the address too
      this.stateManager!.writeReadOnly(`${prefix}.info.ip`, ip).catch(logRejected(this.log, "best-effort write"));
    };

    // Mirror a segment batch command and an AA A5 push into the segment
    // datapoints — one writer, capped at the physical strip length.
    this.deviceManager!.onSegmentBatchUpdate = (device, batch) =>
      deviceEvents.onSegmentBatchEcho(this.handlerHost, device, batch);
    this.deviceManager!.onMqttSegmentUpdate = (device, segments) =>
      deviceEvents.onMqttSegmentEcho(this.handlerHost, device, segments);
    this.deviceManager!.onProjectorReport = device => deviceEvents.onProjectorReport(this.handlerHost, device);
    this.deviceManager!.onMusicReport = (device, report) =>
      deviceEvents.onMusicReport(this.handlerHost, device, report);
    this.deviceManager!.onTemperatureMissing = (device, willReport) =>
      deviceEvents.onTemperatureMissing(this.handlerHost, device, willReport);

    // When MQTT reveals the device's real segment count differs from what
    // Cloud advertised, rebuild the state tree so the datapoints match
    // (extra indices added, excess ones pruned).
    this.deviceManager!.onSegmentCountChanged = device => {
      if (!this.stateManager || !this.deviceManager) {
        return;
      }
      const deviceManager = this.deviceManager;
      this.stateManager
        .rebuildSegments(device, () => deviceManager.syncSegmentCount(device))
        .catch(e => {
          this.log.warn(`Failed to rebuild segment tree for ${deviceLabel(device)} after count change: ${errText(e)}`);
        });
    };

    // Log startup with configured channels
    const startChannels: string[] = ["LAN"];
    if (config.apiKey) {
      startChannels.push("Cloud");
    }
    if (hasAccountCreds) {
      startChannels.push("MQTT");
    }
    this.log.info(
      `Starting (${startChannels.join(", ")}) — please wait, a "ready" message will follow when all channels are up`,
    );
    return true;
  }

  /**
   * The LAN listener and the first scan window.
   *
   * @param start The start context
   */
  private startLan(start: StartContext): boolean {
    const { config } = start;
    // --- LAN (always active) ---
    this.lanClient = this.makeLanClient(this.log, this);
    this.lanClient.rememberLimits(this.limitMemory?.lan ?? {});
    this.deviceManager!.setLanClient(this.lanClient);

    // A socket error on a PINNED interface is user-fixable config (the
    // selected IP is gone after a DHCP/network change) — surface it once
    // via the actionable-problems registry instead of a debug line that
    // left the LAN channel silently dead (M11).
    this.lanClient.onInterfaceError = message => {
      this.actionableProblems.report({
        key: "lan-interface",
        title: "LAN unavailable on the selected network interface",
        action: message,
      });
    };
    this.lanClient.onListenReady = () => {
      this.actionableProblems.resolve("lan-interface", "LAN listening on the selected network interface");
      this.actionableProblems.resolve("lan-port", `LAN listening on port 4002`);
    };
    // Port 4002 taken by another process: the LAN channel is down as a whole
    // (the listen socket no longer shares the port, audit A5).
    this.lanClient.onListenPortBusy = message => {
      this.actionableProblems.report({
        key: "lan-port",
        title: "LAN port 4002 is taken by another process",
        action: `${message}. Stop the other process (or the second instance) and restart this one.`,
      });
    };

    // v2.9.1 — wire LAN-traffic into the diag-collector. Resolves
    // destination-IP → device on every send/status/scan so the diag
    // JSON carries the verbatim UDP bytes per device. Closes Class E
    // of the v2.9.1 audit (LAN UDP completely silent in diag before).
    this.lanClient.setSendHook((ip, cmd, payload, bytes, error) => {
      const dev = this.deviceManager?.deviceByLanIp(ip);
      if (!dev) {
        return;
      }
      this.deviceManager!.getDiagnostics().addLanSend(dev.deviceId, ip, cmd, payload, bytes, error);
    });
    this.lanClient.setStatusRecordHook((ip, status) => {
      const dev = this.deviceManager?.deviceByLanIp(ip);
      if (!dev) {
        return;
      }
      this.deviceManager!.getDiagnostics().recordApiSuccess(dev.deviceId, "lan://devStatus", status);
    });
    // Counted per address instead of one activity line per reply — the scan answers every 30 s (plan G1, #50).
    // packets the LAN client could not read, for the report (plan G5)
    this.lanClient.onUnreadable = (from, raw, reason) =>
      this.deviceManager?.getDiagnostics().recordUnreadable("lan", from, raw, reason);
    this.lanClient.setScanRecordHook(lanDevice => {
      this.deviceManager?.getDiagnostics().recordLanReply(lanDevice.device, lanDevice.ip, lanDevice.sku);
    });

    // Where the search goes and the addresses the user entered on the device cards — before the first scan.
    this.lanClient.setDiscovery(discoveryModeOf(config.discovery));
    for (const entered of this.stateManager!.enteredAddresses()) {
      this.lanClient.setTypedAddress(entered.deviceId, entered.ip);
    }

    this.lanClient.start(
      lanDevice => this.onLanDiscovery(lanDevice),
      (sourceIp, status) => {
        this.deviceManager!.handleLanStatus(sourceIp, status);
      },
      LAN_SCAN_INTERVAL_MS,
      config.bind || "",
    );

    // Wait for first LAN scan responses (UDP multicast, devices respond within 1-2s)
    this.lanScanTimer = this.setTimeout(() => {
      this.lanScanDone = true;
      // Enable the account-reconcile only now — before this a cache-restored
      // LAN device hasn't had channels.lan set and would count a false miss.
      if (this.deviceManager) {
        this.deviceManager.accountReconcileEnabled = true;
      }
      connectionState.checkAllReady(this.handlerHost);
    }, LAN_SCAN_INITIAL_WAIT_MS);
    return true;
  }

  /**
   * A light answered the LAN search (or the device manager's direct question): bind it, and ask its state when it is
   * due. A light the user deleted on its card is ignored.
   *
   * @param lanDevice The answer
   */
  private onLanDiscovery(lanDevice: LanDevice): void {
    if (!this.deviceManager?.handleLanDiscovery(lanDevice)) {
      return;
    }
    if (this.deviceManager.claimLanStatusRequest(lanDevice.ip, this.mqttClient?.connected === true, Date.now())) {
      this.lanClient?.requestStatus(lanDevice.ip);
    }
  }

  /**
   * The account client and its saved credentials — before the Cloud, so the scene library can load on the
   * first cycle.
   *
   * @param start The start context
   */
  private async openAccount(start: StartContext): Promise<boolean> {
    const { config, accountEmail, hasAccountCreds, dataDir } = start;
    // --- MQTT (if account credentials provided) ---
    // Initialize MQTT before Cloud so scene library can load on first cycle
    if (!hasAccountCreds) {
      return true;
    }
    this.mqttClient = this.makeMqttClient(accountEmail, config.goveePassword, this.log, this);
    this.mqttClient.rememberLimits(this.limitMemory?.broker ?? {});
    this.mqttClient.localAddress = this.localAddress;
    this.mqttClient.onUnreadable = (from, raw, reason) =>
      this.deviceManager?.getDiagnostics().recordUnreadable("account-broker", from, raw, reason);
    this.mqttClient.useLoginWindow(this.loginWindowFor(accountEmail));
    // The status request over the account broker — the DeviceManager
    // decides WHOM to ask, the client only publishes.
    this.deviceManager!.setStatusRequester(brokerStatusRequester(() => this.mqttClient));
    // A 401 from the App API asks the account client for a fresh bearer.
    this.deviceManager!.setBearerRefresher(() => this.mqttClient?.requestBearerRefresh());
    // The account list's calls reach Govee's servers too — an outage shows without waiting for a Cloud REST call (GV-16).
    this.deviceManager!.setGoveeContactHook((reached, reason) =>
      cloudRetryHandler.onGoveeServerContact(this.handlerHost, reached, reason),
    );
    // Light commands of a light without LAN go over the broker before the Cloud (K18).
    this.deviceManager!.setBrokerClient(this.mqttClient);

    // Diagnostics hooks, the verification code and the problems the user has to act on.
    accountHandler.wireAccountClient(
      this.handlerHost,
      this.mqttClient,
      cloudCreds.usableVerificationCode(dataDir, config.mqttVerificationCode ?? ""),
      dataDir,
    );

    // Re-use cached MQTT credentials across restarts. Stored (encrypted) in
    // a FILE in the instance data directory — not a state and not a meta
    // object (so the credentials are neither a visible datapoint nor a
    // visible object-tree node) and not adapter native (a native write
    // would trigger a js-controller restart, looping endlessly on every
    // login). loadPersistedCreds migrates an older info.mqttCredentials
    // state into the file on first run; the v2.18.x meta object is
    // migrated + dropped earlier in onReady (migrateCredentialsMetaOnce).
    // The plaintext native fields of 2.1.0–2.1.2 are dropped by
    // NATIVE_KEY_MIGRATIONS at the very start of onReady.
    start.cachedCreds = await cloudCreds.loadPersistedCreds(this.handlerHost, dataDir, accountEmail);
    return true;
  }

  /**
   * The account login.
   *
   * @param start The start context
   */
  private async connectAccount(start: StartContext): Promise<boolean> {
    const { accountEmail, hasAccountCreds, dataDir } = start;
    const apiClient = start.apiClient!;
    if (!hasAccountCreds) {
      return true;
    }
    const cachedCreds = start.cachedCreds;
    if (cachedCreds) {
      this.mqttClient!.setPersistedCredentials(cachedCreds);
    }
    this.mqttClient!.setOnCredentialsRefresh(creds => {
      cloudCreds.persistCreds(this.handlerHost, dataDir, creds, accountEmail).catch(e => {
        this.log.warn(`Could not persist MQTT credentials: ${errText(e)}`);
      });
    });

    await this.mqttClient!.connect(
      update => this.deviceManager!.handleMqttStatus(update),
      connected => accountHandler.onAccountConnection(this.handlerHost, connected),
      // Forward every fresh bearer token — fires on initial login and on
      // each reconnect-login, so the API client never runs with a stale one.
      token => {
        apiClient.setBearerToken(token);
        this.deviceManager?.onBearerToken();
      },
    );
    return true;
  }

  /**
   * Device data (cache first), the App-API tick, the Cloud client, limiter and event broker, and the Cloud
   * start without a cache.
   *
   * @param start The start context
   */
  private async startCloud(start: StartContext): Promise<boolean> {
    const { config, hasAccountCreds } = start;
    // --- Device data: Cache first, Cloud only on cache miss ---
    start.cachedOk = this.deviceManager!.loadFromCache();

    // Bridge synthetic capabilities (App-API, OpenAPI-MQTT events) into the
    // same setState pipeline as polled Cloud state. Keeps mapCloudStateValue
    // as the single source of truth for value coercion + state-id resolution.
    // Outside the API-key branch: the App-API runs on the ACCOUNT token, so
    // an installation with account credentials and no API key needs this too
    // — without it its poll would fetch values that reach no datapoint
    // (audit 2026-09-12, F5).
    this.deviceManager!.setOnCloudCapabilities((device, caps) => {
      cloudStateLoader
        .applyCloudCapabilities(this.handlerHost, device, caps)
        .catch(e => this.log.warn(`applyCloudCapabilities failed for ${device.sku}: ${errText(e)}`));
    });
    // The read that corrects a value left unconfirmed by a failed command (issue #51).
    this.deviceManager!.setOnCloudStateRead(async (device, caps) => {
      await cloudStateLoader.writeCloudStateValues(this.handlerHost, device, caps, "changed");
    });

    // App-API poll — every 2 minutes, pulls state for sensors like H5179
    // whose OpenAPI /device/state answer carries the capability with an
    // empty value (""). Bearer token comes from the AWS-IoT MQTT login, so
    // a no-op until that succeeds.
    //
    // The same tick also renews reachability proofs that nothing else
    // renews. It runs HERE and not inside pollAppApi on purpose: that
    // method returns immediately without a bearer token, and an
    // installation with only an API key is exactly the case this covers.
    //
    // Both credential tiers, not just the API key: the poll needs the
    // ACCOUNT token and the refresh needs the cloud client, and each of the
    // two returns 0 on its own when its source is missing. Gated on the
    // account as well since 2026-09-12 (F5) — before that, an account-only
    // installation never polled, so `appApiInitialPollDone` stayed false and
    // "ready" came from the 60 s safety timer alone. A LAN-only installation
    // has neither and gets no timer at all.
    if (config.apiKey || hasAccountCreds) {
      const triggerAppApiPoll = (): void => {
        this.deviceManager
          ?.refreshExpiringReachability()
          .catch(e => this.log.debug(`Reachability refresh failed: ${errText(e)}`));
        this.deviceManager
          ?.pollAppApi()
          .then(() => {
            // H2 — mark initial-poll-done and re-check Ready so the adapter
            // can log "ready" as soon as sensor values are in.
            if (!this.appApiInitialPollDone) {
              this.appApiInitialPollDone = true;
              connectionState.checkAllReady(this.handlerHost);
            }
            // The list just handed every device its broker topic — ask the
            // ones whose own voice has gone quiet (issue #47, 2.39.0). After
            // the poll, not before: on the first tick the topics are new.
            this.deviceManager?.requestStaleStatuses();
          })
          .catch(e => this.log.debug(`pollAppApi failed: ${errText(e)}`));
      };
      this.appApiPollTimer = this.setInterval(triggerAppApiPoll, APP_API_POLL_INTERVAL_MS);
      // Initial poll: gives MQTT time for the bearer login. Without this
      // immediate poll, sensors like the H5179 stay offline for the first
      // 2 minutes after start (the online signal only comes via App-API).
      // Kept in a member variable so onUnload can clear the timer.
      this.appApiInitialTimer = this.setTimeout(triggerAppApiPoll, APP_API_INITIAL_DELAY_MS);
    }

    if (!config.apiKey) {
      return true;
    }
    this.cloudClient = this.makeCloudClient(config.apiKey, this.log);
    // Capture the most recent Cloud response per (deviceId, endpoint) for
    // diagnostics — bounded by the DiagnosticsCollector's response slot cap.
    this.cloudClient.setResponseHook((deviceId, endpoint, body, rateLimit) => {
      this.deviceManager?.getDiagnostics().recordApiSuccess(deviceId, endpoint, body, undefined, rateLimit);
    });
    // Every accepted call shows the Cloud reachable, a 401/403 shows it lost, and a
    // call that could not reach Govee feeds the outage tracker (issue #51) — the
    // rules live in cloudRetryHandler.onCloudContact / setCloudConnected.
    this.cloudClient.setContactHook((outcome, reason) =>
      cloudRetryHandler.onCloudContact(this.handlerHost, outcome, reason),
    );
    this.deviceManager!.setCloudClient(this.cloudClient);

    this.rateLimiter = this.makeRateLimiter(this.log, this, CLOUD_LIMITS);
    this.rateLimiter.remember(this.limitMemory?.limiter ?? {});
    this.rateLimiter.start();
    this.deviceManager!.setRateLimiter(this.rateLimiter);

    // OpenAPI-MQTT — push channel for appliance/sensor events
    // (lackWater, iceFull, bodyAppeared etc.). API key is enough; no
    // separate credentials required. Connection runs in parallel to
    // the AWS-IoT MQTT used for status push of regular devices.
    this.openapiMqttClient = this.makeOpenapiMqttClient(config.apiKey, this.log, this);
    this.openapiMqttClient.localAddress = this.localAddress;
    this.openapiMqttClient.rememberLimits(this.limitMemory?.events ?? {});
    this.openapiMqttClient.onUnreadable = (from, raw, reason) =>
      this.deviceManager?.getDiagnostics().recordUnreadable("openapi-events", from, raw, reason);
    this.openapiMqttClient.connect(
      event => this.deviceManager?.handleOpenApiEvent(event),
      connected => {
        this.stateManager
          ?.writeReadOnly("info.openapiMqttConnected", connected)
          .catch(logRejected(this.log, "best-effort write"));
        if (connected) {
          // Cloud-events (Sensor Push) is a Ready precondition — re-check so
          // the adapter logs "ready" as soon as it connects instead of
          // waiting on the 60 s safety timer (L10). Mirrors the AWS-IoT
          // onConnection callback above.
          connectionState.checkAllReady(this.handlerHost);
        }
      },
      // v2.9.1 — raw payload hook. Cloud-events MQTT topic is account-wide
      // (`GA/<apiKey>`), payload carries `sku`/`device`. Parse here so the
      // raw envelope lands per-device in the diag (same model as AWS-IoT).
      // Account-level bucket would have meant a new diag struct; per-device
      // keeps shape consistent with all other capture paths.
      rawJson => {
        try {
          const parsed = JSON.parse(rawJson) as { sku?: unknown; device?: unknown };
          if (typeof parsed?.device === "string" && parsed.device) {
            this.deviceManager?.getDiagnostics().addMqttPacket(parsed.device, "openapi-events", { rawJson });
          }
        } catch {
          /* malformed — already debug-logged in the client */
        }
      },
    );

    if (!start.cachedOk) {
      // No cache — first start, fetch from Cloud with 60s hard-timeout.
      // If Cloud hangs/fails, we don't want to block adapter startup indefinitely.
      start.cloudInit = await cloudRetryHandler.cloudInitWithTimeout(this.handlerHost);
    }
    return true;
  }

  /**
   * What the Cloud start decided, and the group members.
   *
   * @param start The start context
   */
  private async settleCloudStart(start: StartContext): Promise<boolean> {
    if (!start.config.apiKey) {
      return true;
    }
    const result = start.cloudInit;
    if (result) {
      if (result.ok) {
        cloudRetryHandler.markCloudListAccepted(this.handlerHost);
        start.cloudStateReadable = true;
      } else {
        cloudRetryHandler.handleCloudFailure(this.handlerHost, result);
      }
    } else {
      // device-manager already logged "Loaded N device(s) from cache" at
      // info — keep this one on debug so a cache-only start isn't announced
      // twice (C9).
      this.log.debug(`Using cached device data — no Cloud calls needed`);
      cloudRetryHandler.markCachedListAccepted(this.handlerHost);
      start.cloudStateReadable = true;
    }
    // Load group membership from undocumented API (needs bearer token + device map)
    await this.deviceManager!.loadGroupMembers();
    return true;
  }

  /**
   * Every tree build the start queued.
   *
   * @param start The start context
   */
  private async drainStateCreation(start: StartContext): Promise<boolean> {
    if (start.config.apiKey) {
      this.cloudInitDone = true;
    }
    // Wait for all state creation from cache/cloud load to complete.
    // Drain-loop: a callback that fires during the await (e.g. a late LAN
    // discovery) can push fresh promises into the queue — we need to await
    // those too before flipping statesReady, otherwise the initial state
    // tree would be incomplete on very fast startups.
    while (this.stateCreationQueue.length > 0) {
      const pending = this.stateCreationQueue;
      this.stateCreationQueue = [];
      await Promise.all(pending);
    }
    return true;
  }

  /**
   * The device state read of the start.
   *
   * @param start The start context
   */
  private async readStartState(start: StartContext): Promise<boolean> {
    // The device STATE is read here, after the drain, for every cloud device
    // at once. The cache covers the device LIST, never the state, and the two
    // start paths used to differ: the no-light path read nothing at all until
    // 2.34.0, the path with a light read before the drain and relied on the
    // phase callbacks having finished during loadFromCloud's own awaits
    // (measured: they had — the read must not depend on it). Before the
    // drain the channel map would be empty and `resolveStatePath` would fall
    // back to "control" for a sensor id. By now the UDP scan has answered, so
    // a light with a local API carries its address and the loader's LAN guard
    // keeps its power/brightness/colour untouched; a failed cloud init
    // reaches this via the retry loop instead (`onCloudRestored` →
    // loadCloudStates).
    if (start.cloudStateReadable) {
      await cloudStateLoader.loadCloudStates(this.handlerHost);
    }
    return true;
  }

  /**
   * The migrations that need the finished tree.
   */
  private async runStartMigrations(): Promise<boolean> {
    if (this.stateManager && this.deviceManager) {
      // v2.8.0 one-shot migration: pure-LAN devices (no API key, never went
      // through a Cloud-phase) on prior versions had scenes/music/snapshots
      // states briefly created then orphaned. Wipe those leftovers now.
      // Idempotent — second run does nothing, the LAN_STATE_IDS skip in
      // cleanupCloudOwnedStates protects power/brightness/color_rgb/color_temperature.
      //
      // ONLY for the purpose it names: an installation without an API key.
      // With one, "no capabilities yet" means the Cloud data has not arrived
      // (a failed Cloud start, a light from the scan) — deleting then took
      // the light's Cloud datapoints with their values, rooms and history
      // (M8, "deletion needs knowledge, not absence"). And inside the
      // device's build chain, so a build running at the same moment cannot
      // create what this pass deletes, or the other way round (N27).
      if (!this.config.apiKey && !this.cloudClient) {
        const sm = this.stateManager;
        for (const device of this.deviceManager.getDevices()) {
          if (device.lanIp && device.capabilities.length === 0) {
            await sm.runDeviceBuild(device, async () => {
              const deleted = await sm.cleanupCloudOwnedStates(sm.devicePrefix(device), []).catch(e => {
                this.log.debug(`Legacy cloud-state cleanup failed for ${deviceLabel(device)}: ${errText(e)}`);
                return 0;
              });
              // An automatic correction is carried out silently (CLAUDE_CODING
              // "Logging-Philosophie"): one debug line with the count.
              this.log.debug(`Removed ${deleted} legacy cloud-owned state(s) for ${deviceLabel(device)} (pure-LAN)`);
            });
          }
        }
      }

      // B2 one-shot migration: the control colour states were renamed from
      // camelCase (control.colorRgb / control.colorTemperature) to snake_case
      // (control.color_rgb / control.color_temperature). Delete the old
      // objects on upgraded installs so they don't linger as dead duplicates.
      // Idempotent + existence-checked; covers devices AND groups.
      for (const device of this.deviceManager.getDevices()) {
        await this.stateManager.migrateLegacyColorStateIds(device).catch(e => {
          this.log.debug(`B2 colour-state migration failed for ${deviceLabel(device)}: ${errText(e)}`);
        });
      }
    }
    return true;
  }

  /**
   * The tree is ready: held pushes, subscriptions, timers, the ready line.
   */
  private async finishStart(): Promise<boolean> {
    this.statesReady = true;
    // The tree exists and the start-up seed is read: apply the appliance
    // pushes held during the start (the device's own, newer word) and let
    // later ones through immediately.
    this.deviceManager?.releaseHeldPushes();
    // The device reports that came before the tree was ready (a light's first LAN answer) — after the start's cloud
    // state read, so the device's own word lands last.
    await this.stateManager?.releaseHeldDeviceStates();
    // What waited for an account token (group members, libraries) runs from
    // now on with each token — and right away when one came during the start.
    this.deviceManager?.enableBearerFollowUps();

    // Subscribe to all writable device and group states, plus the adapter-level
    // manual-sync button. The button lives under `info`, which the two wildcard
    // patterns do not cover — without its own subscription the state change never
    // reaches onStateChange and the button is dead (v2.17.0–v2.27.1).
    await this.subscribeStatesAsync("devices.*");
    await this.subscribeStatesAsync("groups.*");
    await this.subscribeStatesAsync("info.manualSyncDevices");

    // Cleanup stale devices after initial discovery (30s delay for LAN scan).
    // Reaps devices from every adapter-level map that was keyed on them so the
    // process doesn't leak memory across Cloud-side device turnover.
    // The timer fires no matter what any channel achieved — the reaper itself
    // refuses to act until an account list has answered (hasKnownPopulation),
    // because absence proves nothing while the population is unknown.
    this.cleanupTimer = this.setTimeout(() => {
      deviceReaper
        .reapStaleDevices(this.handlerHost)
        .catch(e => this.log.debug(`Device cleanup failed: ${errText(e)}`));
    }, STALE_DEVICE_CLEANUP_DELAY_MS);

    // info.online sync — re-evaluates per-device online truth every 20 s.
    // For Lights this drives the offline-transition (lastLanReplyAt TTL).
    // For all devices it suppresses ts-rewrite-spam (no setState when
    // value is unchanged). When a Light flips online/offline, also refreshes
    // group-reachability since the original onDeviceUpdate path no longer
    // sees those transitions for Lights.
    this.onlineSyncTimer = this.setInterval(
      () => void onlineSync.runOnlineSyncRound(this.handlerHost),
      ONLINE_SYNC_INTERVAL_MS,
    );

    // Keep the impersonated Govee-app version current — daily refresh (the
    // initial fetch is fired early in onReady, above).
    this.appVersionCheckTimer = this.setInterval(() => {
      appVersion
        .refreshLiveAppVersion(this.handlerHost, this.outboundHttps())
        .catch(e => this.log.debug(`App version refresh error: ${errText(e)}`));
    }, APP_VERSION_CHECK_INTERVAL_MS);

    connectionState.updateConnectionState(this.handlerHost);

    // Check if all channels are ready — may already be true if MQTT connected fast
    connectionState.checkAllReady(this.handlerHost);
    // Safety timeout: log ready anyway even if a channel takes too long.
    // READY_SAFETY_TIMEOUT_MS covers a normal MQTT connect + 1 reconnect.
    this.readyTimer = this.setTimeout(() => {
      if (!this.readyLogged) {
        this.readyLogged = true;
        connectionState.logDeviceSummary(this.handlerHost);
      }
    }, READY_SAFETY_TIMEOUT_MS);
    return true;
  }

  private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
    try {
      await stateChangeRouter.onStateChange(this.handlerHost, id, state);
    } catch (e) {
      this.log.warn(`onStateChange crashed for ${id}: ${errText(e)}`);
    }
  }

  private onMessage(obj: ioBroker.Message): void {
    try {
      // dm-utils answers the device manager's own `dm:*` messages — a second answer from here would race it.
      if (typeof obj?.command === "string" && obj.command.startsWith("dm:")) {
        return;
      }
      // Before onReady built the router a message would go unanswered and the
      // card's sendTo hang until its timeout (audit B8) — answer with an error,
      // never an empty list (DeviceListError rule).
      if (!this.messageRouter) {
        this.sendMessageResponse(obj, { error: "Adapter is starting" });
        return;
      }
      this.messageRouter.onMessage(obj);
    } catch (e) {
      this.log.warn(`onMessage crashed: ${errText(e)}`);
    }
  }

  /**
   * Refresh the manifest's own objects on an EXISTING installation.
   *
   * js-controller materialises `instanceObjects` only where they are MISSING,
   * so a changed name or description in io-package.json reaches fresh installs
   * only — an upgraded tree keeps the old text while the manifest and the name
   * gate both look green. Every manifest object therefore gets an explicit
   * extendObject here, with its text from `admin/i18n` (the same source the
   * release gate writes the manifest from, so the two cannot drift).
   *
   * `preserve` is deliberately NOT used: the point is to deliver the new text.
   */
  private async ensureManifestObjects(): Promise<void> {
    // Written out one call per object on purpose. A loop over a table would be
    // shorter and would hide which objects are actually reached — from a reader
    // and from the consistency gate, which looks for the literal call. Each one
    // writes only when the text differs (round 61: the first write of an
    // instanceObjects entry is js-controller's, a second unchanged one ours). The
    // texts come from `admin/i18n`, the same source the release gate writes the
    // manifest from, so the two cannot drift apart.
    const fail = (id: string) => (e: unknown) => this.log.debug(`Could not refresh ${id}: ${errText(e)}`);
    // The comparison stands before the literal call; the call writes the patch it is handed.
    const refresh = (
      id: string,
      patch: ioBroker.PartialObject,
      write: (p: ioBroker.PartialObject) => Promise<unknown>,
    ): Promise<void> =>
      this.objectWrites.run(async () => {
        if (coveredBy(patch, await this.getObjectAsync(id).catch(() => null))) {
          return;
        }
        await write(patch).catch(fail(id));
      }, undefined);
    await refresh("info", { common: { name: tName("information") } }, p => this.extendObject("info", p));
    await refresh("devices", { common: { name: tName("devicesFolder") } }, p => this.extendObject("devices", p));
    await refresh("groups", { common: { name: tName("groups") } }, p => this.extendObject("groups", p));
    await refresh(
      "info.connection",
      {
        common: { name: tName("infoConnection"), desc: tDesc("infoConnectionDesc") },
      },
      p => this.extendObject("info.connection", p),
    );
    await refresh(
      "info.mqttConnected",
      {
        common: { name: tName("infoMqttConnected"), desc: tDesc("infoMqttConnectedDesc") },
      },
      p => this.extendObject("info.mqttConnected", p),
    );
    await refresh(
      "info.cloudConnected",
      {
        common: { name: tName("infoCloudConnected"), desc: tDesc("infoCloudConnectedDesc") },
      },
      p => this.extendObject("info.cloudConnected", p),
    );
    await refresh(
      "info.openapiMqttConnected",
      {
        common: { name: tName("infoOpenapiMqttConnected"), desc: tDesc("infoOpenapiMqttConnectedDesc") },
      },
      p => this.extendObject("info.openapiMqttConnected", p),
    );
    await refresh(
      "info.verificationPending",
      {
        common: { name: tName("infoVerificationPending"), desc: tDesc("infoVerificationPendingDesc") },
      },
      p => this.extendObject("info.verificationPending", p),
    );
    await refresh(
      "info.manualSyncDevices",
      {
        common: { name: tName("infoManualSyncDevices"), desc: tDesc("infoManualSyncDevicesDesc") },
      },
      p => this.extendObject("info.manualSyncDevices", p),
    );
  }

  /**
   * Adapter stopping — MUST be synchronous.
   *
   * @param callback Completion callback
   */
  private onUnload(callback: () => void): void {
    // Set first — async paths read this between awaits and bail before
    // further setState, sendCommand, etc. against a torn-down adapter.
    this.unloading = true;
    try {
      if (this.lanScanTimer) {
        this.clearTimeout(this.lanScanTimer);
        this.lanScanTimer = undefined;
      }
      if (this.cleanupTimer) {
        this.clearTimeout(this.cleanupTimer);
        this.cleanupTimer = undefined;
      }
      if (this.readyTimer) {
        this.clearTimeout(this.readyTimer);
        this.readyTimer = undefined;
      }
      if (this.appApiPollTimer) {
        this.clearInterval(this.appApiPollTimer);
        this.appApiPollTimer = undefined;
      }
      if (this.onlineSyncTimer) {
        this.clearInterval(this.onlineSyncTimer);
        this.onlineSyncTimer = undefined;
      }
      if (this.appApiInitialTimer) {
        this.clearTimeout(this.appApiInitialTimer);
        this.appApiInitialTimer = undefined;
      }
      if (this.cloudInitTimer) {
        this.clearTimeout(this.cloudInitTimer);
        this.cloudInitTimer = undefined;
      }
      if (this.appVersionCheckTimer) {
        this.clearInterval(this.appVersionCheckTimer);
        this.appVersionCheckTimer = undefined;
      }
      // A report still being made ends after its current step, and no message starts a new one (round 165).
      this.reportJobs.stop();
      this.cloudRetry?.dispose();
      this.segmentWizard?.dispose();
      this.lanClient?.stop();
      this.mqttClient?.disconnect();
      this.openapiMqttClient?.disconnect();
      this.rateLimiter?.stop();
      // No request leaves after its windows went to the next process — the stop above sets off late loads (the
      // broker going down), and one let out now is a call the next process never counts
      this.callGate.close();
      // Every limiter's windows for the next process — a limiter this run never built hands on what it was given
      const limitMemory: LimitMemory | undefined = this.limitMemory && {
        limiter: this.rateLimiter?.memory() ?? this.limitMemory.limiter,
        gate: this.callGate.memory(),
        lan: this.lanClient?.limitMemory() ?? this.limitMemory.lan,
        broker: this.mqttClient?.limitMemory() ?? this.limitMemory.broker,
        events: this.openapiMqttClient?.limitMemory() ?? this.limitMemory.events,
      };
      // The callback is the "we are done" signal to the host, and it comes AFTER
      // these writes: issued fire-and-forget and followed by an immediate callback,
      // not one of them reaches the database — the process is gone first (measured
      // on a live server 2026-08-27). The host allows a second before it ends the
      // process; these writes take about a tenth of that.
      //
      // The per-device markers belong here just as much: `info.online` is what
      // colours a device in the object tree, so writing only the four connection
      // flags leaves every Govee device standing green while the instance is off.
      const done = (): void => callback();
      const writes: Promise<unknown>[] = [
        this.setState("info.connection", { val: false, ack: true }),
        this.setState("info.mqttConnected", { val: false, ack: true }),
        this.setState("info.openapiMqttConnected", { val: false, ack: true }),
        this.setState("info.cloudConnected", { val: false, ack: true }),
        // An object under way ends first, with what js-controller writes behind it (a new datapoint's default value)
        this.objectWrites.settled(),
      ];
      if (this.stateManager) {
        // Covers the per-device markers, the group marker and the rollup.
        writes.push(this.stateManager.markAllOfflineAtStop());
      }
      if (limitMemory) {
        writes.push(saveLimitMemory(utils.getAbsoluteInstanceDataDir(this), limitMemory));
      }
      // Every write ends before the callback, also when one of them fails: the limiter's file must be on disk
      // before the process goes.
      void Promise.allSettled(writes)
        .then(results => {
          for (const r of results) {
            if (r.status === "rejected") {
              // States DB already going down — nothing left to report to.
              this.log.debug(`onUnload: final write rejected: ${errText(r.reason)}`);
            }
          }
        })
        .finally(done);
      return;
    } catch {
      // ignore
    }
    callback();
  }

  // ───────── Segment-Detection-Wizard ─────────

  /** Construct host object for MessageRouter. */
  private buildMessageRouterHost(): MessageRouterHost {
    return {
      log: this.log,
      getConfig: () => {
        const config = this.config;
        return {
          goveeEmail: config.goveeEmail,
          goveePassword: config.goveePassword,
          mqttVerificationCode: config.mqttVerificationCode,
        };
      },
      sendResponse: (obj, data) => this.sendMessageResponse(obj, data),
      usableVerificationCode: code => cloudCreds.usableVerificationCode(utils.getAbsoluteInstanceDataDir(this), code),
      markVerificationCodeUsed: code => {
        cloudCreds.markVerificationCodeUsed(utils.getAbsoluteInstanceDataDir(this), code).catch(e => {
          this.log.warn(`Could not remember the used verification code: ${errText(e)}`);
        });
      },
      createMqttProbeClient: (email: string, password: string) => {
        const probe = this.makeMqttClient(email, password, this.log, this);
        probe.localAddress = this.localAddress;
        // One-shot probe: a failed login must not arm the reconnect backoff —
        // it could fire a second login against Govee inside the probe window.
        probe.enableProbeMode();
        probe.useLoginWindow(this.loginWindowFor(email));
        return probe;
      },
      getDeviceList: () => {
        // Every real device — a report is useful precisely when a device is NOT
        // behaving, so filtering by reachability would hide the interesting
        // ones. Groups are out: they never had diagnostics.
        //
        // `online` and `segments` travel with each entry so the card can filter
        // the wizard's half itself. They are what the segment list used to be
        // filtered by on this side; the keys were already identical
        // (`sessionKey` builds the same `sku:deviceId`), so one list serves both.
        return (this.deviceManager?.getDevices() ?? [])
          .filter(d => !isAppGroup(d))
          .map(d => ({
            value: `${d.sku}:${d.deviceId}`,
            label: deviceLabel(d),
            model: d.sku,
            // The resolver — the same answer `<device>.info.online` shows.
            // Reading `state.online` here made the Expert tab list a device as
            // reachable that the object tree showed as grey (that flag is only
            // written back for lights, and only for a proven answer), and the
            // wizard then happily started on it.
            online: resolveDeviceReachability(d).online,
            // effectiveSegmentCount — the count the state tree is actually
            // built for. `resolveSegmentCount` omits a manual index list that
            // reaches beyond it, so a cut strip advertised fewer segments here
            // than the tree below it had. The wizard measures with frames over
            // the LAN, so a light that ignores those there offers none.
            segments: this.deviceRegistry.getQuirks(d.sku)?.brokenLanFrames
              ? 0
              : effectiveSegmentCount(d, this.deviceRegistry),
          }));
      },
      handleDiagnostics: payload => this.reportJobs.handle(payload),
      runWizardStep: (action, deviceKey, payload) =>
        wizardHandler.runWizardStep(this.handlerHost, action, deviceKey, payload),
      setTimeout: (cb, ms) => this.setTimeout(cb, ms),
      clearTimeout: handle => this.clearTimeout(handle),
    };
  }

  /**
   * Send a sendTo response back to the caller, if the message expects one.
   *
   * @param obj ioBroker message object
   * @param data Response data payload
   */
  private sendMessageResponse(obj: ioBroker.Message, data: unknown): void {
    if (obj.callback && obj.from) {
      this.sendTo(obj.from, obj.command, data as Record<string, unknown>, obj.callback);
    }
  }
}

if (require.main !== module) {
  // Export the constructor in compact mode; the class rides on the factory for the tests (an `export` keyword next to
  // `module.exports` makes esbuild warn commonjs-variable-in-esm)
  module.exports = Object.assign((options: Partial<utils.AdapterOptions> | undefined) => new GoveeAdapter(options), {
    GoveeAdapter,
  });
} else {
  (() => new GoveeAdapter())();
}

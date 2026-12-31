import { CommandRouter, type BrokerCommandClient, type TransportDecision } from "./command-router";
import type { DeviceRegistry } from "./device-registry";
import { DiagnosticsCollector } from "./diagnostics";
import { APP_GROUP_SKU, GOVEE_CAP_TYPE, GOVEE_DEVICE_TYPE, isAppGroup, isPseudoGroupSku } from "./govee-constants";
import { LogOnce } from "./log-once";
import {
  answersStatusRequests,
  behindGateway,
  deviceKey as deviceKeyHelper,
  dropOwnAddresses,
  effectiveSegmentCount,
  isOneSurface,
  findDeviceBySkuAndId as findDeviceBySkuAndIdHelper,
  isLanDriven,
  parseMqttSegmentData,
  plausibleSegmentCount,
  readDevicePushAt,
  readReportedReachability,
  resolveSegmentCount,
  SEGMENT_COUNT_MAX,
  segmentCountFromSnapshotFrames,
  type MqttSegmentData,
} from "./device-manager/lookups";
import {
  buildCapabilitiesFromAppEntry as buildCapabilitiesFromAppEntryHelper,
  filterCloudDevicesWithCapabilities,
  readingFreshUntil,
} from "./device-manager/mapping";
import * as cacheHelpers from "./device-manager/cache";
import * as cloudMergeHelpers from "./device-manager/cloud-merge";
import { linkGateways, noteReading, readGatewaysOfList, type GatewayLinkHost } from "./device-manager/gateway-link";
import * as libraryLoader from "./device-manager/library-loader";
import type { DeviceIdRegistry } from "./device-id";
import type { ExcludedDevices } from "./excluded-devices";
import {
  ABSENT_SOURCE,
  reconcileAccountMembership,
  type ReconcileSource,
  type ReconcileSources,
  type SourceKind,
} from "./device-manager/reconciler";
import type { AppDeviceEntry, GoveeApiClient } from "./govee-api-client";
import { isUnreachable, type GoveeCloudClient } from "./govee-cloud-client";
import type { GoveeLanClient } from "./govee-lan-client";
import { isLightAddress } from "./ipv4";
import {
  decodeApplianceFrames,
  decodePartSwitches,
  decodeTemperatureUnit,
  pushesTemperature,
  pushesTemperatureUnit,
} from "./appliance-frames";
import { decodeMusicReport, musicReportValues, type MusicReport } from "./music-report";
import { projectorBlock, PROJECTOR_IDS } from "./projector";
import {
  ACCOUNT_LIST_LANE,
  APP_API_LANE,
  applianceBudget,
  limiterDeviceKey,
  type CallLane,
  type RateLimiter,
} from "./rate-limiter";
import {
  CLOUD_ONLINE_EVIDENCE_TTL_MS,
  APP_API_POLL_INTERVAL_MS,
  CLOUD_REACHABILITY_REFRESH_MS,
  LAN_STATUS_REFRESH_MS,
  MAX_RATE_LIMIT_RETRY_MS,
  TRANSIENT_RETRY_MS,
  STATUS_REQUEST_INTERVAL_MS,
  clampTimerMs,
} from "./timing-constants";
import type { CachedDeviceData, SkuCache } from "./sku-cache";
import {
  appTemperatureCalibration,
  appTemperatureUnit,
  carriesTemperature,
  declaredTargetUnit,
  isMeasuredTemperature,
  shownTemperatureUnit,
  targetUnitBesideValue,
  withoutMeasuredTemperature,
  type TemperatureUnit,
} from "./temperature";
import {
  coerceFiniteNumber,
  normalizeDeviceId,
  type CloudDevice,
  type CloudLoadResult,
  type CloudStateCapability,
  type DeviceState,
  type DeviceStateChanges,
  type GoveeDevice,
  type LanDevice,
  type LanStatus,
  type MqttStatusUpdate,
  type ReachabilitySource,
  type TimerAdapter,
  deviceLabel,
  errText,
  formatGatewayLabel,
} from "./types";
import { classifyError, formatChannelFail, logCallFailure, type ErrorCategory } from "./error-category";
import { rgbToHex } from "./color";
import { brokerBrightnessPercent, brokerForm, modeKelvin } from "./broker-commands";
import { colorTableRange, sanitizeId } from "./capability-mapper";
import { colorModeOf } from "./color-mode";
import { extractHttpStatus, HttpError } from "./http-client";

/** The status packet a device answered a status request with — the frames show its state as it is now. */
export type StatusAnswer = Pick<MqttStatusUpdate, "cmd" | "state" | "op">;

/** What became of the fetches of one library run — see {@link librariesConfirmed}. */
interface LibraryTrack {
  /** A call never ran (the limiter dropped it). */
  cancelled: boolean;
  /** An account-token endpoint was not asked for want of a token (M3). */
  skipped?: boolean;
  /** A call failed or Govee rejected it in the body. */
  failed?: boolean;
  /** The scene list was never answered (an error, or a rate limit through every retry). */
  scenesFailed?: boolean;
  /** The list of the user's own scenes was never answered. */
  diyFailed?: boolean;
}

/**
 * The libraries were confirmed this run — every endpoint answered (filled or
 * empty), so an empty answer may be remembered for LIBRARY_RECHECK_MS. A call
 * that never ran, was not asked or failed is no answer: until 3.0.1 a failed one
 * was stamped too, and the library was not asked again for a week.
 *
 * @param track The run's record
 */
function librariesConfirmed(track: LibraryTrack): boolean {
  return !track.cancelled && !track.skipped && !track.failed;
}

/**
 * What a failed Cloud device list means for the retry loop: a 429 waits for
 * Govee's Retry-After (60 s when absent, at most an hour — a timer throws above
 * 2^31−1 ms), a rejected key stops (classifyError reads 401/403 from the
 * status field), everything else is retried later.
 *
 * @param err What the list call threw
 */
function cloudListFailure(err: unknown): Exclude<CloudLoadResult, { ok: true }> {
  if (err instanceof HttpError && err.statusCode === 429) {
    const retryAfterRaw = err.headers["retry-after"];
    const retryAfterSec =
      typeof retryAfterRaw === "string" && /^\d+$/.test(retryAfterRaw) ? parseInt(retryAfterRaw, 10) : 60;
    return {
      ok: false,
      reason: "rate-limited",
      retryAfterMs: clampTimerMs(retryAfterSec * 1000, 60_000, MAX_RATE_LIMIT_RETRY_MS),
    };
  }
  if (classifyError(err) === "AUTH") {
    return { ok: false, reason: "auth-failed", message: errText(err) };
  }
  return { ok: false, reason: "transient" };
}

/** The ways the adapter reaches a device — see {@link DeviceManager.waysOf}. */
export interface DeviceWays {
  /** Over the local network. */
  lan: boolean;
  /** Over the Govee account (e-mail and password). */
  account: boolean;
  /** Over the API key. */
  api: boolean;
}

/**
 * The status request over the account broker (GV-09): the device's own topic, the request version the catalog names —
 * the DeviceManager decides WHOM to ask, the account client only publishes.
 *
 * @param client The account client, read at each request (null while there is none)
 * @returns The requester to hand to {@link DeviceManager.setStatusRequester}
 */
export function brokerStatusRequester(
  client: () => { requestStatus(topic: string, now: number, cmdVersion: 1 | 2): boolean } | null,
): (device: GoveeDevice, cmdVersion: 1 | 2) => boolean {
  return (device, cmdVersion) =>
    device.iotTopic ? (client()?.requestStatus(device.iotTopic, Date.now(), cmdVersion) ?? false) : false;
}

/**
 * Device manager — maintains unified device list and routes commands through the fastest available channel: LAN →
 * account broker (K18, the four light commands of a light without LAN) → Cloud.
 */
export class DeviceManager {
  private readonly log: ioBroker.Logger;
  private readonly devices = new Map<string, GoveeDevice>();
  /** This instance's device catalog. */
  private readonly registry: DeviceRegistry;
  /** Where a listed device's tree lives — the adapter's one registry of device ids. */
  private readonly deviceIds: Pick<DeviceIdRegistry, "prefixFor">;
  private readonly commandRouter: CommandRouter;
  private readonly diagnostics: DiagnosticsCollector;
  /** SKUs we already nudged about — log only once per adapter lifetime, per SKU. */
  private readonly nudgedSeedSkus = new Set<string>();
  private cloudClient: GoveeCloudClient | null = null;
  private apiClient: GoveeApiClient | null = null;
  /** The LAN client — the addresses the account reports for a light go to its search. */
  private lanClient: GoveeLanClient | null = null;
  private skuCache: SkuCache | null = null;
  /** The devices the user deleted on their card — set by main before the first list arrives. */
  private excluded: Pick<ExcludedDevices, "has" | "hasKey" | "trees"> | null = null;
  /**
   * What the sub-module helpers (cache, cloud-merge) see — the device map, the
   * catalog, the cache and the update hook, read live. The fields stay private
   * (audit S4: they were public only for these helpers).
   */
  private readonly helperHost = this.buildHelperHost();
  /** Gateways the account list names although the adapter has no device for them (GV-24). */
  private readonly listedGateways = new Map<string, GoveeDevice>();
  public onDeviceUpdate:
    ((device: GoveeDevice, state: Partial<DeviceState>, changes?: DeviceStateChanges) => void) | null = null;
  /** Phase-specific callbacks — one per data source. See setCallbacks. */
  public onLanDeviceReady: ((device: GoveeDevice, allDevices: GoveeDevice[]) => void) | null = null;
  public onCloudDataReady: ((device: GoveeDevice, allDevices: GoveeDevice[]) => void) | null = null;
  public onGroupMembersReady: ((group: GoveeDevice, allDevices: GoveeDevice[]) => void) | null = null;
  private onCloudCapabilities: ((device: GoveeDevice, caps: CloudStateCapability[]) => void) | null = null;
  private onCloudStateRead: ((device: GoveeDevice, caps: CloudStateCapability[]) => Promise<void>) | null = null;
  /** Per-source dedup so a Cloud NETWORK error doesn't shadow an App-API one. */
  private lastErrorCategory: ErrorCategory | null = null;
  /** Shared Cloud budget — owned here for the data loaders since M12. */
  private rateLimiter: RateLimiter | null = null;
  /**
   * The scene/library loads of the current cloud run, one job per light. A job
   * that the rate limiter queues finishes minutes after `loadFromCloud`
   * returned; until 2.39.0 nothing ran after that — the cache kept an empty
   * scene list with `scenesChecked: true` and the dropdown stayed at `---`
   * for every install whose start-up exceeded the minute window (issue #46).
   */
  private readonly pendingSceneLoads = new Set<Promise<void>>();
  /**
   * Lights whose account-token libraries were left unasked for want of a
   * bearer (M3) — loaded once a token is there, see {@link onBearerToken}.
   */
  private readonly librariesAwaitingBearer = new Set<string>();
  /** Set once the state tree exists — the bearer follow-ups wait for it. */
  private bearerFollowUpsEnabled = false;
  /** Reads main's `unloading` flag — one truth, not a second marker. */
  private readonly isUnloading: () => boolean;
  private readonly timers: TimerAdapter;
  /**
   * Sends a status request to one device over the account broker (main wires
   * the MQTT client). Null without an account login — then nothing is asked.
   */
  private statusRequester: ((device: GoveeDevice, cmdVersion: 1 | 2) => boolean) | null = null;
  /** Who waits for a device's next status packet — the report's live read (E1), by device id. */
  private readonly statusWaiters = new Map<string, Array<(update: MqttStatusUpdate) => void>>();
  /** Asks the account client for a fresh bearer — see {@link setBearerRefresher}. */
  private bearerRefresher: (() => void) | null = null;
  /** Lowered segment counts that wait for the app's snapshot masks — see mayLowerSegmentCount. */
  private readonly deferredSegmentShrink = new Map<string, number>();
  /**
   * The fleet's log rule (`log-once.ts`) for failed calls: an unreachable Govee is a state, not a line; any other
   * failure is said once per call kind, a repeat goes to debug (`logCallFailure`).
   */
  private readonly logOnce: LogOnce;
  /** The last failure category of each call kind — for the diagnostics report, not for the log. */
  private lastAppApiErrorCategory: ErrorCategory | null = null;
  /** When the App API's account list last answered — a working cloud path (GV-16). */
  /** What the App API's calls say about Govee's servers — wired to the outage tracker. */
  private goveeContact: ((reached: boolean, reason?: string) => void) | null = null;
  private lastAppApiAnsweredAt: number | undefined;
  private lastGroupMembersErrorCategory: ErrorCategory | null = null;

  // === Account reconcile (auto-remove devices no longer in the Govee account) ===
  /**
   * Latest snapshot of each account-membership source, `null` until that source
   * has been fetched at least once this session. Fed to the reconciler whenever
   * either source refreshes (end of loadFromCloud / pollAppApi).
   */
  private lastCloudList: ReconcileSource | null = null;
  /**
   * An empty Cloud device list was already retried once this session — see
   * {@link loadFromCloud}. Reset by the next non-empty list.
   */
  private emptyCloudListRetried = false;
  /** {@link reloadForAccountGap} ran this session. */
  private accountGapReloadStarted = false;
  private lastAppList: ReconcileSource | null = null;
  private lastGroupList: ReconcileSource | null = null;
  /**
   * Gate for the account-reconcile — main flips this true once the initial LAN
   * scan is done, so a cache-restored LAN device isn't counted as an account
   * miss before `channels.lan` has been set (advisor guard).
   */
  public accountReconcileEnabled = false;
  /**
   * True once main.ts has finished creating the initial state tree (the
   * `stateCreationQueue` drain) and read the start-up seed. A decoded status
   * push is applied only after that: before it, `resolveStatePath` knows no
   * channel for a capability id and would write `filter_life_time` into
   * `control.*`. Until then the newest push per device waits in `heldPushes`
   * — not dropped: the seed read is a cloud call that can fail, and the push
   * may be the only live value this session gets.
   *
   * Invariant for main.ts: releaseHeldPushes() is called exactly once, after
   * `statesReady`, and nothing between the broker connect and that line may
   * throw out of onReady — every step there swallows its own errors (connect,
   * loadFromCache, cloudInitWithTimeout, loadGroupMembers, the drain, the seed
   * read). An unguarded await added in that window would hold every push for
   * the rest of the session; the onReady catch block deliberately does not
   * release — a tree that was never built has no channel to release into.
   */
  private stateTreeReady = false;
  private readonly heldPushes = new Map<string, { sku: string; deviceId: string; caps: CloudStateCapability[] }>();
  /**
   * Segment values that came before the tree existed, the newest per segment — a push can carry one packet alone.
   * Written at once they met datapoints that were not created yet.
   */
  private readonly heldSegments = new Map<
    string,
    { sku: string; deviceId: string; segments: Map<number, MqttSegmentData> }
  >();

  /** The newest music report per device id that came before the tree existed. */
  private readonly heldMusic = new Map<string, MusicReport>();

  /**
   * main.ts calls this once after the initial state tree exists and the
   * start-up state read is done. Applies the pushes held during the start
   * (device's own word, newer than the seed) and opens the gate for good.
   */
  releaseHeldPushes(): void {
    this.stateTreeReady = true;
    for (const held of this.heldPushes.values()) {
      const device = this.findDeviceBySkuAndId(held.sku, held.deviceId);
      if (!device) {
        continue;
      }
      this.diagnostics.addLog(
        device.deviceId,
        "debug",
        `status push for ${device.sku} held during start-up — applied now`,
      );
      this.onCloudCapabilities?.(device, held.caps);
    }
    this.heldPushes.clear();
    for (const held of this.heldSegments.values()) {
      const device = this.findDeviceBySkuAndId(held.sku, held.deviceId);
      if (device) {
        this.onMqttSegmentUpdate?.(device, [...held.segments.values()]);
      }
    }
    this.heldSegments.clear();
    for (const device of this.devices.values()) {
      if (device.projectorBlock) {
        this.onProjectorReport?.(device);
      }
      const music = this.heldMusic.get(device.deviceId);
      if (music) {
        this.onMusicReport?.(device, music);
      }
    }
    this.heldMusic.clear();
  }
  /**
   * Fired after devices were evicted from the account so the adapter runs the
   * object cleanup (reapStaleDevices → cleanupDevices + diagnostics prune). An
   * App-API-poll-driven eviction never fires onCloudDataReady, so the cleanup
   * must be triggered explicitly.
   */
  public onDevicesRemoved: (() => void) | null = null;

  /**
   * The helpers' host: every field read live through a getter, so a cache set
   * later or a replaced hook is what the helper sees.
   */
  private buildHelperHost(): cacheHelpers.DeviceCacheAdapter & cloudMergeHelpers.CloudMergeAdapter {
    const host = {
      maybeNudgeSeedSku: (sku: string, displayName: string | undefined) => this.maybeNudgeSeedSku(sku, displayName),
      isExcluded: (sku: string, deviceId: string) => this.isExcluded(sku, deviceId),
    } as cacheHelpers.DeviceCacheAdapter & cloudMergeHelpers.CloudMergeAdapter;
    Object.defineProperties(host, {
      log: { get: () => this.log, enumerable: true },
      devices: { get: () => this.devices, enumerable: true },
      registry: { get: () => this.registry, enumerable: true },
      skuCache: { get: () => this.skuCache, enumerable: true },
      onDeviceUpdate: { get: () => this.onDeviceUpdate, enumerable: true },
    });
    return host;
  }

  /**
   * @param log    ioBroker logger
   * @param timers Adapter timer wrapper (forwarded to CommandRouter for
   *   onUnload-safe delays).
   * @param registry This instance's device catalog (quirks, trust tiers)
   * @param deviceIds The adapter's one registry of device ids (the state manager's) — names the
   *   trees the cleanup protects
   * @param isUnloading Reads main's `unloading` flag — a scene job that
   *   finishes after onUnload began neither persists nor rebuilds
   */
  constructor(
    log: ioBroker.Logger,
    timers: TimerAdapter,
    registry: DeviceRegistry,
    deviceIds: Pick<DeviceIdRegistry, "prefixFor">,
    isUnloading: () => boolean = () => false,
  ) {
    this.log = log;
    this.logOnce = new LogOnce(log);
    this.timers = timers;
    this.registry = registry;
    this.deviceIds = deviceIds;
    this.isUnloading = isUnloading;
    this.commandRouter = new CommandRouter(log, timers, registry);
    this.commandRouter.isUnloading = isUnloading;
    this.diagnostics = new DiagnosticsCollector(registry);
    // v2.9.1 — funnel command-router routing decisions into the per-device
    // diag ring buffer. Without this, "I clicked but nothing happened" was
    // not triage-able from diag JSON alone — the channel decision lived
    // only in the adapter log.
    // What a user command actually did — the diag report's answer to
    // "switching does not work": the LAN capture ends at the wire.
    this.commandRouter.onCommandResult = (device, entry) => {
      this.diagnostics.recordCommandResult(device.deviceId, entry);
      // A failed command leaves the user's wish unconfirmed in the datapoint —
      // the device is asked for its real state once (issue #51); a later
      // success supersedes it.
      if (entry.ok) {
        delete device.unconfirmedSince;
      } else {
        device.unconfirmedSince = Date.now();
      }
    };
    this.commandRouter.onDiagLog = (deviceId, level, msg) => {
      this.diagnostics.addLog(deviceId, level, msg);
    };
    // A broker command has no receipt, and a light does not report a new music mode by itself — the device is asked
    // once, and its status packet confirms or corrects the datapoint (K18, GV-13).
    this.commandRouter.onBrokerReadBack = device => {
      if (this.isUnloading() || !this.statusRequester) {
        return;
      }
      if (this.statusRequester(device, this.registry.getQuirks(device.sku)?.statusCmdVersion ?? 2)) {
        device.lastStatusRequestAt = Date.now();
        this.diagnostics.addLog(device.deviceId, "debug", "status request after a command");
      }
    };
  }

  // === Live read for the diagnostics report (krobi 2026-10-06, E5) ===

  /**
   * Scenes, DIY scenes and — for a light — the libraries, snapshots and features, fresh from Govee for the
   * diagnostics report: at most two Cloud calls in the device's window and five App API calls in their lane. The
   * answers go into the report only — nothing is assigned, cached or rebuilt (13:40 rule: never through
   * `refreshSceneDataForDevice`).
   *
   * @param device The device the report is for
   * @returns Each answer or its error, by source
   */
  async readLibrariesLive(device: GoveeDevice): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    const read = async (name: string, lane: CallLane, fetch: () => Promise<unknown>): Promise<void> => {
      let answer: unknown;
      const run = async (): Promise<void> => {
        answer = await fetch();
      };
      try {
        if (this.rateLimiter) {
          await this.rateLimiter.executeTracked(run, lane, 1, applianceBudget(device));
        } else {
          await run();
        }
        out[name] = answer;
      } catch (e) {
        out[name] = { error: errText(e) };
      }
    };
    const cloud = this.cloudClient;
    if (cloud && device.channels.cloud && !isAppGroup(device)) {
      const lane: CallLane = { kind: "device-read", deviceKey: limiterDeviceKey(device) };
      await read("cloudScenes", lane, () => cloud.getScenes(device.sku, device.deviceId));
      await read("cloudDiyScenes", lane, () => cloud.getDiyScenes(device.sku, device.deviceId));
    }
    const app = this.apiClient;
    if (app && device.type === GOVEE_DEVICE_TYPE.LIGHT) {
      await read("sceneLibrary", APP_API_LANE, () => app.fetchSceneLibrary(device.sku));
      await read("musicLibrary", APP_API_LANE, () => app.fetchMusicLibrary(device.sku));
      await read("diyLibrary", APP_API_LANE, () => app.fetchDiyLibrary(device.sku));
      await read("skuFeatures", APP_API_LANE, () => app.fetchSkuFeatures(device.sku));
      if (app.hasBearerToken()) {
        await read("snapshotPackets", APP_API_LANE, () => app.fetchSnapshots(device.sku, device.deviceId));
      }
    }
    return out;
  }

  // === Status requests over the account broker (issue #47) ===

  /**
   * Ask one device for its status over the account broker and wait for its answer — the diagnostics report's live
   * read (krobi 2026-10-06, E1). The answer is an ordinary status packet; no answer is no proof of a power cut (a
   * wrong `statusCmdVersion` is answered with silence too).
   *
   * @param device The device
   * @param waitMs How long to wait for the answer
   * @returns Whether it was sent, the protocol version, after how many ms the device answered (undefined: never) and
   *   the packet it answered with — its state and frames, as Govee sent them
   */
  async askStatus(
    device: GoveeDevice,
    waitMs: number,
  ): Promise<{ sent: boolean; cmdVersion: 1 | 2; answeredAfterMs?: number; answer?: StatusAnswer }> {
    const cmdVersion = this.registry.getQuirks(device.sku)?.statusCmdVersion ?? 2;
    const asked = Date.now();
    if (!device.iotTopic || !this.statusRequester?.(device, cmdVersion)) {
      return { sent: false, cmdVersion };
    }
    device.lastStatusRequestAt = asked;
    const answered = await new Promise<{ afterMs: number; packet: StatusAnswer } | undefined>(resolve => {
      const wait: { timer?: ioBroker.Timeout } = {};
      const done = (update: MqttStatusUpdate): void => {
        if (wait.timer !== undefined) {
          this.timers.clearTimeout(wait.timer);
        }
        resolve({ afterMs: Date.now() - asked, packet: { cmd: update.cmd, state: update.state, op: update.op } });
      };
      this.statusWaiters.set(device.deviceId, [...(this.statusWaiters.get(device.deviceId) ?? []), done]);
      wait.timer = this.timers.setTimeout(() => {
        const list = this.statusWaiters.get(device.deviceId)?.filter(w => w !== done);
        if (list && list.length > 0) {
          this.statusWaiters.set(device.deviceId, list);
        } else {
          this.statusWaiters.delete(device.deviceId);
        }
        resolve(undefined);
      }, waitMs);
    });
    return answered === undefined
      ? { sent: true, cmdVersion }
      : { sent: true, cmdVersion, answeredAfterMs: answered.afterMs, answer: answered.packet };
  }

  /**
   * Wire the status-request sender (the MQTT client's `requestStatus`).
   *
   * @param fn Sends one request with the given `cmdVersion`; false when the broker is not connected
   */
  setStatusRequester(fn: ((device: GoveeDevice, cmdVersion: 1 | 2) => boolean) | null): void {
    this.statusRequester = fn;
  }

  /**
   * Wire what the App API's account list says about Govee's servers (GV-16, issue #51): a call that did not reach a
   * working Govee server feeds the outage tracker like a Cloud call, an answer ends an outage.
   *
   * @param fn Receives whether Govee answered, and the error text of a call that did not reach it
   */
  setGoveeContactHook(fn: ((reached: boolean, reason?: string) => void) | null): void {
    this.goveeContact = fn;
  }

  /**
   * Wire the bearer refresher (the MQTT client's `requestBearerRefresh`). The
   * App API answers `401 please login` once the bearer has expired; without a
   * refresh every bearer endpoint stayed dead until the next reconnect or
   * restart (govee2mqtt drops its login cache on a 401 the same way).
   *
   * @param fn Starts one silent re-login (limited by the client's login window)
   */
  setBearerRefresher(fn: (() => void) | null): void {
    this.bearerRefresher = fn;
  }

  /**
   * Ask every device whose own voice has gone quiet for its status — the
   * request the Govee app sends when it opens. Candidates: a device with a
   * broker topic that is not LAN-driven (the LAN decides there), not a group,
   * whose `devicePushAt` is older than STATUS_REQUEST_INTERVAL_MS and that was
   * not asked within that interval. Staggered one per second so a start does
   * not burst the broker. A device that answers stamps `devicePushAt` through
   * the ordinary push path; one that stays silent gets nothing — and goes
   * grey with the evidence TTL, which is the right direction (issue #47).
   *
   * @param now Current time (ms)
   * @returns How many requests were scheduled
   */
  requestStaleStatuses(now: number = Date.now()): number {
    const send = this.statusRequester;
    if (!send) {
      return 0;
    }
    let scheduled = 0;
    for (const device of this.devices.values()) {
      if (!answersStatusRequests(device, now)) {
        continue;
      }
      const askedAt = device.lastStatusRequestAt;
      // A failed command left the user's wish unconfirmed (issue #51): the device
      // is asked once per failure, past both gates — over the broker, free of the
      // REST budget. Its answer is an ordinary status packet and clears the mark.
      const unconfirmed = device.unconfirmedSince !== undefined && (askedAt ?? 0) < device.unconfirmedSince;
      if (!unconfirmed) {
        const pushAt = device.state.devicePushAt;
        if (typeof pushAt === "number" && now - pushAt < STATUS_REQUEST_INTERVAL_MS) {
          continue;
        }
        if (typeof askedAt === "number" && now - askedAt < STATUS_REQUEST_INTERVAL_MS) {
          continue;
        }
      }
      device.lastStatusRequestAt = now;
      // The request's protocol version comes from the catalog: 2 for every
      // measured device, 1 where a `statusCmdVersion` quirk says so (H6121 —
      // the wrong version is answered with silence, so the device would stay
      // grey for no reason).
      const cmdVersion = this.registry.getQuirks(device.sku)?.statusCmdVersion ?? 2;
      const delayMs = scheduled * 1000;
      scheduled++;
      this.timers.setTimeout(() => {
        if (this.isUnloading()) {
          return;
        }
        if (send(device, cmdVersion)) {
          this.diagnostics.addLog(device.deviceId, "debug", "status request sent over the account broker");
        } else if (unconfirmed) {
          // Not sent (broker down): the failure is asked about on the next tick.
          device.lastStatusRequestAt = askedAt;
        }
      }, delayMs);
    }
    return scheduled;
  }

  /**
   * Expose the diagnostics collector so adapter-side hooks (MQTT,
   * Cloud, log wrapper) can write into the per-device ring buffers.
   */
  getDiagnostics(): DiagnosticsCollector {
    return this.diagnostics;
  }

  /**
   * Snapshot of the per-source `lastErrorCategory` trackers — used by the
   * diag runtime-state provider to surface "Cloud-Device-List path keeps
   * failing with TIMEOUT" / "App-API hit RATE_LIMIT last poll" etc.
   *
   * Each entry is a category string or null when the source has never seen
   * a failure (or the last attempt succeeded).
   */
  getErrorCategorySnapshot(): {
    deviceManager: ErrorCategory | null;
    appApi: ErrorCategory | null;
    groupMembers: ErrorCategory | null;
  } {
    return {
      deviceManager: this.lastErrorCategory,
      appApi: this.lastAppApiErrorCategory,
      groupMembers: this.lastGroupMembersErrorCategory,
    };
  }

  /**
   * Register the LAN client
   *
   * @param client LAN UDP client instance
   */
  setLanClient(client: GoveeLanClient): void {
    this.lanClient = client;
    this.commandRouter.setLanClient(client);
  }

  /**
   * Register the undocumented API client for scene/music/DIY libraries
   *
   * @param client API client instance
   */
  setApiClient(client: GoveeApiClient): void {
    this.apiClient = client;
  }

  /**
   * Register the Cloud client
   *
   * @param client Cloud API client instance
   */
  setCloudClient(client: GoveeCloudClient): void {
    this.cloudClient = client;
    this.commandRouter.setCloudClient(client);
  }

  /**
   * Register the account broker for light commands (K18)
   *
   * @param client The account broker client
   */
  setBrokerClient(client: BrokerCommandClient): void {
    this.commandRouter.setBrokerClient(client);
  }

  /**
   * The way the latest successful command to this device went (see {@link CommandRouter.transportUsed}).
   *
   * @param device Target device
   * @param command Command token
   */
  transportUsed(device: GoveeDevice, command: string): TransportDecision["kind"] | undefined {
    return this.commandRouter.transportUsed(device, command);
  }

  /**
   * Register the rate limiter for cloud calls
   *
   * @param limiter Rate limiter instance
   */
  setRateLimiter(limiter: RateLimiter): void {
    // One budget, one instance: DeviceManager owns it for the data loaders,
    // CommandRouter shares the SAME instance for command sends (M12).
    this.rateLimiter = limiter;
    this.commandRouter.setRateLimiter(limiter);
  }

  /**
   * Host for the extracted library loaders (device-manager/library-loader).
   * `runLimited` settles when the call actually RAN — including when it had
   * to queue for the minute window (executeTracked, background priority).
   * Until 2.39.0 it was fire-and-queue: the loaders then returned "no data"
   * before a byte had arrived, and the data that landed minutes later reached
   * neither the cache nor the state tree. A call the limiter cancels (queue
   * full, evicted by a command, limiter stopped) is caught HERE, not in the
   * loaders: their `await host.runLimited(...)` sits outside their own
   * try/catch, and a rejection escaping through `loadFromCloud` would turn a
   * dropped library call into a cloud failure with a 5-minute retry. The
   * keep-cache paths hold either way — the fetch closures assign only on a
   * non-empty answer.
   *
   * @param track Optional outcome tracker for one job
   * @param track.cancelled Set when a call never ran, so the caller can tell
   *   "checked, empty" from "not checked this round"
   * @param track.skipped Set when an account-token endpoint was not asked for
   *   want of a token — the libraries are then not checked either (M3)
   * @param shared The run's memo for SKU-level fetches (one fetch per SKU and
   *   run, shared by every light of that SKU); absent for a manual refresh
   */
  private libraryHost(
    track?: LibraryTrack,
    shared?: Map<string, Promise<libraryLoader.SharedFetchOutcome<unknown>>>,
  ): libraryLoader.LibraryLoaderHost {
    return {
      cloudClient: this.cloudClient!,
      apiClient: this.apiClient,
      log: this.log,
      diagnostics: this.diagnostics,
      sharedFetches: shared,
      noteCancelled: () => {
        if (track) {
          track.cancelled = true;
        }
      },
      noteSkipped: () => {
        if (track) {
          track.skipped = true;
        }
      },
      noteFailed: error => {
        if (track) {
          track.failed = true;
        }
        // A rejected token on a library endpoint asks for a fresh one, like the
        // App API list does (pollAppApi) — until 3.0.1 only the list did.
        if (classifyError(error) === "AUTH") {
          this.bearerRefresher?.();
        }
      },
      noteScenesFailed: () => {
        if (track) {
          track.scenesFailed = true;
        }
      },
      noteDiyFailed: () => {
        if (track) {
          track.diyFailed = true;
        }
      },
      waitOutRateLimit: async (error: unknown): Promise<boolean> => {
        const failure = cloudListFailure(error);
        if (failure.reason !== "rate-limited" || this.isUnloading()) {
          return false;
        }
        await this.timers.delay(failure.retryAfterMs);
        return !this.isUnloading();
      },
      runLimited: async (fn: () => Promise<void>, lane: CallLane): Promise<void> => {
        if (!this.rateLimiter) {
          await fn();
          return;
        }
        try {
          await this.rateLimiter.executeTracked(fn, lane, 2);
        } catch (e) {
          if (track) {
            track.cancelled = true;
          }
          this.log.debug(`Cloud data call did not run this round: ${errText(e)}`);
        }
      },
    };
  }

  /**
   * Scenes + libraries for one light, as a background job of the cloud run:
   * fetch (queued or not), then — once the answers are in — the same
   * follow-up the manual refresh does: scenes from the library, cache, and
   * the cloud-phase rebuild that fills the dropdowns. Nothing of that runs
   * once the adapter is unloading: a job mid-HTTP at that moment would write
   * into a closing database.
   *
   * @param device The light to load for
   * @param cd Its cloud list entry (capabilities feed the snapshot fallback)
   * @param shared The run's memo for SKU-level fetches
   */
  private startSceneLoad(
    device: GoveeDevice,
    cd: CloudDevice,
    shared: Map<string, Promise<libraryLoader.SharedFetchOutcome<unknown>>>,
  ): void {
    const job: Promise<void> = this.loadSceneDataFor(device, cd, shared)
      .catch((e: unknown) => {
        this.log.debug(`Scene load for ${deviceLabel(device)} failed: ${errText(e)}`);
        // The light is saved anyway, unconfirmed — its capability entry has to
        // survive, and the next start asks again (H6: a light missing from the
        // cache is a light the next cache start does not know).
        device.scenesChecked = false;
        this.persistDeviceToCache(device);
      })
      .finally(() => {
        this.pendingSceneLoads.delete(job);
      });
    this.pendingSceneLoads.add(job);
  }

  private async loadSceneDataFor(
    device: GoveeDevice,
    cd: CloudDevice,
    shared: Map<string, Promise<libraryLoader.SharedFetchOutcome<unknown>>>,
  ): Promise<void> {
    const track: LibraryTrack = { cancelled: false, skipped: false, failed: false };
    const host = this.libraryHost(track, shared);
    const scenesChanged = await libraryLoader.loadDeviceScenes(host, device, cd);
    const librariesChanged = await libraryLoader.loadDeviceLibraries(host, device, cd.sku);
    if (this.isUnloading()) {
      // No stamp and no rebuild into a closing database — but the light is
      // saved, unconfirmed: the cache is a file, and a light missing from it
      // is one the next cache start does not know (H6).
      device.scenesChecked = false;
      this.persistDeviceToCache(device);
      return;
    }
    if (track.skipped) {
      this.awaitBearerForLibraries(device);
    }
    this.finishLibraryRun(device, track, scenesChanged || librariesChanged, true);
  }

  /**
   * What every library run of a light ends with — the scene job, the token
   * follow-up and the per-device refresh alike (until 3.1.0 three copies, and
   * the refresh set no `scenesChecked` and never judged a deferred segment
   * shrink, audit DRY-5).
   *
   * @param device The light
   * @param track What became of the run's fetches
   * @param changed Scenes or libraries changed this run
   * @param scenesAsked The run asked the scene endpoint too (not the token follow-up)
   */
  private finishLibraryRun(device: GoveeDevice, track: LibraryTrack, changed: boolean, scenesAsked: boolean): void {
    if (librariesConfirmed(track)) {
      // The libraries were confirmed this round (filled or empty) — an empty
      // answer is remembered until LIBRARY_RECHECK_MS has passed. An endpoint
      // left unasked for want of an account token is no answer (M3).
      device.librariesCheckedAt = Date.now();
    }
    if (scenesAsked) {
      // Checked = the cloud answered this round, even with an empty list (empty
      // is legitimate and must not refetch forever). A cancelled call is NOT
      // checked: the light is persisted anyway — its capability entry has to
      // survive a cloud hiccup — but without the flag, so the next start asks
      // again instead of trusting an answer that never came.
      // A scene list that failed (an error, or a rate limit through every retry) is no answer either — until the
      // upstream sighting of 2026-10-20 it was stamped as checked (homebridge-govee #1362).
      device.scenesChecked = !track.cancelled && !track.scenesFailed;
      if (track.cancelled) {
        this.persistDeviceToCache(device);
        return;
      }
    }
    cacheHelpers.populateScenesFromLibrary(this.helperHost, device);
    this.persistDeviceToCache(device);
    // The snapshot masks may have arrived with the libraries — a lowered
    // segment count that waited for them is judged now.
    this.reviewDeferredSegmentShrink(device);
    if (changed) {
      this.onCloudDataReady?.(device, this.getDevices());
    }
  }

  /**
   * Remember a light whose account-token libraries were not asked. A token
   * that arrived while its job ran is used right away — otherwise the job
   * would wait for a token that is already there.
   *
   * @param device The light
   */
  private awaitBearerForLibraries(device: GoveeDevice): void {
    this.librariesAwaitingBearer.add(this.deviceKey(device.sku, device.deviceId));
    if (this.bearerFollowUpsEnabled && this.apiClient?.hasBearerToken()) {
      this.onBearerToken();
    }
  }

  /**
   * The state tree exists — from now on a bearer token runs its follow-ups,
   * and one that came earlier runs them right away.
   */
  enableBearerFollowUps(): void {
    this.bearerFollowUpsEnabled = true;
    this.onBearerToken();
  }

  /**
   * A bearer token is there (MQTT login, reuse or refresh): run what waited
   * for one (M9, M3) — the group members, when an app group is known and no
   * group list answered yet (never asked, or failed on an older token), and the account-token libraries of every
   * light that was loaded without a token. Before the state tree exists the
   * start-up path does both itself.
   */
  onBearerToken(): void {
    if (!this.bearerFollowUpsEnabled || !this.apiClient?.hasBearerToken() || this.isUnloading()) {
      return;
    }
    if (!this.lastGroupList?.ok && [...this.devices.values()].some(d => isAppGroup(d))) {
      this.loadGroupMembers().catch((e: unknown) => {
        this.log.debug(`Group members after the first token failed: ${errText(e)}`);
      });
    }
    for (const key of [...this.librariesAwaitingBearer]) {
      this.librariesAwaitingBearer.delete(key);
      const device = this.devices.get(key);
      if (!device) {
        continue;
      }
      const job: Promise<void> = this.loadLibrariesWithBearer(device)
        .catch((e: unknown) => {
          this.log.debug(`Library load for ${deviceLabel(device)} failed: ${errText(e)}`);
        })
        .finally(() => {
          this.pendingSceneLoads.delete(job);
        });
      this.pendingSceneLoads.add(job);
    }
  }

  /**
   * The libraries of one light, now with a token — same follow-up as a scene
   * job: stamp, scenes from the library, cache, rebuild on a change.
   *
   * @param device The light
   */
  private async loadLibrariesWithBearer(device: GoveeDevice): Promise<void> {
    const track: LibraryTrack = { cancelled: false, skipped: false, failed: false };
    const changed = await libraryLoader.loadDeviceLibraries(this.libraryHost(track), device, device.sku);
    if (this.isUnloading()) {
      return;
    }
    if (track.skipped) {
      // Only noted — this runs inside onBearerToken, which would call itself.
      this.librariesAwaitingBearer.add(this.deviceKey(device.sku, device.deviceId));
    }
    this.finishLibraryRun(device, track, changed, false);
  }

  /**
   * Settles once every scene job of the current run has finished — for tests
   * and the inventory bench, which must not dump a tree the jobs still fill.
   */
  async whenSceneLoadsSettled(): Promise<void> {
    while (this.pendingSceneLoads.size > 0) {
      await Promise.allSettled([...this.pendingSceneLoads]);
    }
  }

  /**
   * Register the SKU cache for persistent device data
   *
   * @param cache SKU cache instance
   */
  setSkuCache(cache: SkuCache): void {
    this.skuCache = cache;
  }

  /**
   * Set the phase-specific callbacks. Each fires when its data source has
   * delivered its part of the picture — never with stale / half-filled data.
   *
   * @param callbacks Phase callbacks. See per-field JSDoc on DeviceManager.
   * @param callbacks.onUpdate Fired when a single device's state-fields change (LAN/MQTT/Cloud value update)
   * @param callbacks.onLanDeviceReady Fired when LAN-Discovery finds a device — only LAN data is available yet
   * @param callbacks.onCloudDataReady Fired when Cloud capabilities are available (cache merge OR live cloud)
   * @param callbacks.onGroupMembersReady Fired when group membership has been resolved via App-API
   */
  setCallbacks(callbacks: {
    onUpdate: (device: GoveeDevice, state: Partial<DeviceState>, changes?: DeviceStateChanges) => void;
    onLanDeviceReady: (device: GoveeDevice, allDevices: GoveeDevice[]) => void;
    onCloudDataReady: (device: GoveeDevice, allDevices: GoveeDevice[]) => void;
    onGroupMembersReady: (group: GoveeDevice, allDevices: GoveeDevice[]) => void;
  }): void {
    this.onDeviceUpdate = callbacks.onUpdate;
    this.onLanDeviceReady = callbacks.onLanDeviceReady;
    this.onCloudDataReady = callbacks.onCloudDataReady;
    this.onGroupMembersReady = callbacks.onGroupMembersReady;
  }

  /** Get all known devices */
  getDevices(): GoveeDevice[] {
    return Array.from(this.devices.values());
  }

  /**
   * Whether this very device object is the one the adapter runs — false once the device left the map (deleted on its
   * card, removed from the account) or was taken in again as a new object. A job that still holds the old object
   * neither saves it nor builds its tree.
   *
   * @param device The device object a job holds
   */
  holds(device: GoveeDevice): boolean {
    return this.devices.get(this.deviceKey(device.sku, device.deviceId)) === device;
  }

  /**
   * The ways the adapter reaches a device in this session — what its card in the device manager shows. LAN: the light
   * answered the search, commands go to that address. Govee-Account: an account list named it, or it pushed over the
   * account broker. API: the API key's device list named it; before that list answered this session (a cache start),
   * the mark the cache carries, while an API key is set.
   *
   * @param device The device
   */
  waysOf(device: GoveeDevice): DeviceWays {
    const key = this.deviceKey(device.sku, device.deviceId);
    const named = (source: ReconcileSource | null): boolean => source?.ok === true && source.keys.has(key);
    return {
      lan: typeof device.lanIp === "string" && device.lanIp !== "",
      account: device.channels.mqtt || named(this.lastAppList) || named(this.lastGroupList),
      api: this.lastCloudList?.ok ? named(this.lastCloudList) : device.channels.cloud && this.cloudClient !== null,
    };
  }

  /**
   * One account list as a reconcile source: map keys for the reconciler,
   * tree prefixes for the cleanup's protection.
   *
   * @param ok Whether the list answered plausibly (non-empty)
   * @param listed The devices it named
   */
  private listSource(ok: boolean, listed: Array<{ sku: string; deviceId: string }>): ReconcileSource {
    return {
      ok,
      keys: new Set(listed.map(l => this.deviceKey(l.sku, l.deviceId))),
      trees: new Set(listed.map(l => this.deviceIds.prefixFor(l.sku, l.deviceId))),
    };
  }

  /**
   * Tree prefixes an account list answered this session names — the object
   * cleanup keeps them whatever the device map holds (H6: „Löschen braucht
   * Wissen, nicht Abwesenheit“ — a device the list names is known to exist).
   */
  accountListedPrefixes(): Set<string> {
    const listed = new Set<string>();
    // A device the user deleted is listed by the account and still goes: a tree it left behind is no device.
    const deleted = this.excluded?.trees() ?? new Set<string>();
    for (const source of [this.lastCloudList, this.lastAppList, this.lastGroupList]) {
      if (source?.ok) {
        for (const tree of source.trees ?? []) {
          if (!deleted.has(tree)) {
            listed.add(tree);
          }
        }
      }
    }
    return listed;
  }

  /**
   * An account list names a device the map lacks while no Cloud list was read
   * this session (a cache start that lost a light, H6): read the Cloud list
   * once, so the light comes back. Returns true when that reload started —
   * the caller's cleanup pass waits for it. Once per session.
   */
  reloadForAccountGap(): boolean {
    if (this.accountGapReloadStarted || !this.cloudClient || this.lastCloudList !== null) {
      return false;
    }
    // A device the user deleted is missing from the map on purpose — it is no gap.
    const gap = [this.lastAppList, this.lastGroupList].some(
      source => source?.ok && [...source.keys].some(key => !this.devices.has(key) && !this.excluded?.hasKey(key)),
    );
    if (!gap) {
      return false;
    }
    this.accountGapReloadStarted = true;
    this.log.debug("An account list names devices the cache did not hold — reading the Cloud device list once");
    this.loadFromCloud()
      .then(result => {
        if (!result.ok) {
          this.log.debug(`Cloud device list for the account gap failed (${result.reason})`);
        }
      })
      .catch((e: unknown) => this.log.debug(`Cloud device list for the account gap failed: ${errText(e)}`));
    return true;
  }

  /** Anything besides the Cloud list says the account has devices. */
  private hasOtherDeviceEvidence(): boolean {
    return this.devices.size > 0 || (this.lastAppList?.keys.size ?? 0) > 0;
  }

  /**
   * Is the device population KNOWN this session?
   *
   * Only an account list proves it — a plausible, non-empty answer from the
   * Cloud REST list, the App API or the group list. Nothing else does:
   *
   * - LAN discovery finds what is switched on right now. A lamp off at the
   *   socket is "absent", and deleting its tree over that would be absurd.
   * - The SKU cache is a SNAPSHOT of the last session, not a completeness
   *   proof. It is written one file per device, so a partial cache is the
   *   normal state after any growth whose write did not land. Counting it as
   *   knowledge deletes exactly the devices the cache does not hold: measured
   *   2026-09-07 with 5 of 15 devices cached and the cloud answering HTTP 500,
   *   the reaper removed 10 device trees, 132 of 249 objects.
   *
   * With an empty cache and no cloud the same run deleted all 249. The account
   * reconcile below already refuses to act on an implausible source — "a
   * transient empty body must never drive an irreversible removal". This is
   * that same rule for the side that does the deleting.
   *
   * The price is deliberate: an installation with no account credentials never
   * reaps. That removes no working cleanup — without an account list every
   * removal it could make rests on absence it cannot verify.
   */
  hasKnownPopulation(): boolean {
    return Boolean(this.lastCloudList?.ok || this.lastAppList?.ok || this.lastGroupList?.ok);
  }

  /**
   * Hand over the list of devices the user deleted on their card. Every way a device comes in asks it: the Cloud
   * list, the cache and the LAN search.
   *
   * @param store The list, loaded
   */
  setExcludedDevices(store: Pick<ExcludedDevices, "has" | "hasKey" | "trees">): void {
    this.excluded = store;
  }

  /**
   * Whether the user deleted the device on its card.
   *
   * @param sku Govee's model
   * @param deviceId Govee's device id
   */
  isExcluded(sku: string, deviceId: string): boolean {
    return this.excluded?.has(sku, deviceId) ?? false;
  }

  /**
   * Remove a device from internal tracking. Called when a device was removed
   * from the Govee account — the jsonl objects are cleaned up by
   * `cleanupDevices` (state-manager); here only the in-memory maps.
   *
   * Returns the deviceId of the dropped device (for diagnostics cleanup), or
   * null if there was nothing to remove.
   *
   * @param sku Govee SKU
   * @param deviceId Device ID (with/without colons)
   */
  removeDevice(sku: string, deviceId: string): string | null {
    const key = this.deviceKey(sku, deviceId);
    const dev = this.devices.get(key);
    if (!dev) {
      return null;
    }
    this.devices.delete(key);
    // Back in the account it is a new device: the missing temperature is named again (GV-11).
    this.temperatureMissing.delete(key);
    linkGateways(this.gatewayLinkHost());
    // nudgedSeedSkus stays — we don't want to push the seed hint again if the
    // same SKU pops back in later.
    return dev.deviceId;
  }

  /**
   * Forget a device the user deleted on its card in the device manager: out of the map, its cache file and its
   * diagnostics buffers. The exclusion list (written before) keeps every list from bringing it back; the tree goes in
   * `StateManager.deleteDeviceTree`.
   *
   * @param sku Govee SKU
   * @param deviceId Device ID (with/without colons)
   * @returns the device that went, or null when the map did not hold it
   */
  forgetDeletedDevice(sku: string, deviceId: string): GoveeDevice | null {
    const device = this.devices.get(this.deviceKey(sku, deviceId));
    if (!device) {
      return null;
    }
    this.removeDevice(sku, deviceId);
    // The search stops asking its addresses — the one the user entered goes with the tree, the account's with this.
    this.lanClient?.forgetDevice(device.deviceId);
    this.skuCache?.evictDevice(sku, deviceId, deviceLabel(device));
    this.diagnostics.pruneOrphans(new Set([...this.devices.values()].map(d => d.deviceId)));
    return device;
  }

  /**
   * Central account-membership reconcile — runs after either source refreshes
   * (loadFromCloud / pollAppApi). Removes devices that persisted missing from
   * their authoritative account list across the debounce window AND are not
   * LAN-reachable, atomically across all three stores (in-memory map,
   * SKU-cache file, ioBroker objects). Gated until the initial LAN scan is
   * done. Decision logic lives in the pure {@link reconcileAccountMembership}.
   *
   * @param refreshedSource Which source list just refreshed (cloud / app / group) — only devices whose authoritative source matches get their absence advanced this pass
   */
  private runAccountReconcile(refreshedSource: SourceKind): void {
    if (!this.accountReconcileEnabled) {
      return;
    }
    const sources: ReconcileSources = {
      cloud: this.lastCloudList ?? ABSENT_SOURCE,
      app: this.lastAppList ?? ABSENT_SOURCE,
      group: this.lastGroupList ?? ABSENT_SOURCE,
    };
    // Nothing successfully queried yet → nothing to judge.
    if (!sources.cloud.ok && !sources.app.ok && !sources.group.ok) {
      return;
    }
    const toEvict = reconcileAccountMembership({
      sources,
      devices: this.devices.values(),
      keyOf: (sku, id) => this.deviceKey(sku, id),
      refreshedSource,
    });
    if (toEvict.length === 0) {
      return;
    }
    for (const device of toEvict) {
      this.log.info(`Removed device ${deviceLabel(device)} — no longer in your Govee account`);
      this.removeDevice(device.sku, device.deviceId);
      this.skuCache?.evictDevice(device.sku, device.deviceId, deviceLabel(device));
    }
    // Persist the survivors' updated miss counters, then clean up the now-orphan
    // ioBroker objects + diagnostics buffers for the evicted devices.
    this.saveDevicesToCache();
    this.onDevicesRemoved?.();
  }

  /**
   * Load devices from local SKU cache.
   * Returns true if any devices were loaded (= Cloud not needed).
   */
  loadFromCache(): boolean {
    if (!this.skuCache) {
      return false;
    }
    const cached = this.skuCache.loadAll();
    if (cached.length === 0) {
      return false;
    }

    const nowMs = Date.now();
    for (const entry of cached) {
      this.applyCachedEntry(entry, nowMs);
    }
    linkGateways(this.gatewayLinkHost());
    this.log.info(`Loaded ${cached.length} device(s) from cache`);

    const allDevices = this.getDevices();
    this.firePostCachePhaseCallbacks(allDevices);

    // Always refetch cloud data on startup if any light is present —
    // snapshots are user-content (created dynamically in the Govee Home app)
    // and would miss new entries if we relied solely on the cache. The
    // refetch costs one call per light per startup, well within rate limits.
    const hasLight = allDevices.some(d => d.type === GOVEE_DEVICE_TYPE.LIGHT);
    if (hasLight) {
      this.log.debug("Cache loaded — will refresh scenes/snapshots via Cloud");
      return false;
    }

    // No lights — Cloud refetch not needed. Fill scenes from sceneLibrary
    // for devices where Cloud scenes are missing.
    for (const device of this.devices.values()) {
      cacheHelpers.populateScenesFromLibrary(this.helperHost, device);
    }
    // Always true here — the empty-cache case returned false at the top.
    return true;
  }

  /**
   * Apply a single cached entry: merge into LAN-discovered device if present,
   * otherwise create new from cache. Updates segment-specific fields too —
   * LAN discovery runs before cache load on every start, so missing segment
   * fields meant restart threw away wizard/MQTT-learned segment state.
   *
   * @param entry Cached entry from SkuCache
   * @param nowMs Cached `Date.now()` for age calculation across the batch
   */
  private applyCachedEntry(entry: CachedDeviceData, nowMs: number): void {
    // A pseudo-device (SameModeGroup, DreamViewScenic) may sit in a cache written
    // by an older build that merged it before we learned to skip it (see
    // mergeCloudDevices). Never restore it — it has no member-resolution path
    // and only creates an orphaned control tree.
    if (isPseudoGroupSku(entry.sku)) {
      return;
    }
    // Deleted on its card: a cache file that outlived the delete (written by a job that was still running) restores
    // nothing.
    if (this.isExcluded(entry.sku, entry.deviceId)) {
      return;
    }
    const key = this.deviceKey(entry.sku, entry.deviceId);
    const existing = this.devices.get(key);
    const ageDays =
      typeof entry.lastSeenOnNetwork === "number" ? Math.round((nowMs - entry.lastSeenOnNetwork) / 86400000) : null;
    const ageInfo = ageDays === null ? "no age data (legacy entry)" : `${ageDays}d since last seen`;
    if (existing) {
      cacheHelpers.mergeCachedIntoLive(existing, entry);
      this.log.debug(
        `Cache merged into LAN-discovered device ${entry.sku} ${entry.deviceId} (${ageInfo}, caps=${entry.capabilities.length})`,
      );
    } else {
      this.devices.set(key, cacheHelpers.cachedToGoveeDevice(entry));
      this.log.debug(
        `Cache restored (no LAN discovery yet) for ${entry.sku} ${entry.deviceId} (${ageInfo}, caps=${entry.capabilities.length})`,
      );
    }
  }

  /**
   * Fire per-device phase callback right after cache merge. Devices with
   * non-empty caps go into Cloud-phase immediately (cache counts as Cloud-
   * data-ready); devices without caps stay in LAN-phase. Cloud-Load later
   * refreshes dropdowns/scenes/snapshots via onCloudDataReady again
   * (idempotent).
   *
   * @param allDevices Snapshot from `getDevices()`, computed once by the caller
   */
  private firePostCachePhaseCallbacks(allDevices: GoveeDevice[]): void {
    for (const device of allDevices) {
      if (device.capabilities.length > 0) {
        this.onCloudDataReady?.(device, allDevices);
      } else if (device.lanIp) {
        this.onLanDeviceReady?.(device, allDevices);
      }
    }
  }

  /**
   * Load devices from Cloud API and save to cache.
   * Only called when cache is empty (first start) or manual refresh.
   */
  async loadFromCloud(): Promise<CloudLoadResult> {
    if (!this.cloudClient) {
      return { ok: false, reason: "transient" };
    }

    try {
      // Through the limiter like every OpenAPI call: the device list counts in its own window and in the day's.
      const cloud = this.cloudClient;
      let rawCloudDevices: CloudDevice[] = [];
      const fetchList = async (): Promise<void> => {
        rawCloudDevices = await cloud.getDevices();
      };
      if (this.rateLimiter) {
        await this.rateLimiter.executeTracked(fetchList, ACCOUNT_LIST_LANE, 1);
      } else {
        await fetchList();
      }

      // An empty list is a valid account (only Bluetooth devices, only
      // groups) — unless something else says devices exist: a cache entry, a
      // LAN-found light, a non-empty App-API list. Govee answers an empty list
      // on hiccups too, so that case gets ONE retry before it counts.
      if (!Array.isArray(rawCloudDevices) || rawCloudDevices.length === 0) {
        if (!this.emptyCloudListRetried && this.hasOtherDeviceEvidence()) {
          this.emptyCloudListRetried = true;
          this.log.debug("Cloud: device list came back empty although devices are known — retrying once");
          return { ok: false, reason: "transient" };
        }
      } else {
        this.emptyCloudListRetried = false;
      }

      // Hard-filter: Govee's Device-List API returns historical/stale entries
      // (deleted devices that are no longer in the app) without capabilities.
      const cloudDevices = filterCloudDevicesWithCapabilities(rawCloudDevices);

      if (Array.isArray(rawCloudDevices) && rawCloudDevices.length !== cloudDevices.length) {
        this.log.info(
          `Cloud: received ${rawCloudDevices.length} devices raw, ${cloudDevices.length} after filter (skipped stale entries without capabilities)`,
        );
      }

      // Step 1: Merge Cloud devices into local device map
      const changed = this.mergeCloudDevices(cloudDevices);

      // One memo per run: the SKU-level library fetches are shared by every
      // light of a SKU. The jobs of this run hold it; a later run gets a fresh
      // one, so nothing has to be cleared.
      const sharedFetches = new Map<string, Promise<libraryLoader.SharedFetchOutcome<unknown>>>();

      // Step 2: Load scenes, snapshots, and libraries for every light — the
      // same rule the tree builder uses for the scene, snapshot and music
      // datapoints (`buildCloudStateDefs`: the device type). Until 3.1.0 the
      // loader also took any device with a `dynamic_scene` capability: such a
      // device spent its Cloud budget on libraries and never got a dropdown
      // to show them (audit DRY-11).
      for (const cd of cloudDevices) {
        if (cd.type === GOVEE_DEVICE_TYPE.LIGHT) {
          const device = this.devices.get(this.deviceKey(cd.sku, cd.device));
          if (device) {
            // Not awaited: with more lights than the minute window holds, the
            // calls queue for minutes, and cloudInitWithTimeout gives this
            // method 60 s. Each job persists and rebuilds its own light when
            // its answers are in (loadSceneDataFor); `changed` here stays the
            // list merge — a new device gets its tree from the loop below.
            this.startSceneLoad(device, cd, sharedFetches);
          }
        }
      }

      // Capture the Cloud /user/devices list as one account-membership source
      // and run the central reconciler. `ok` requires a plausible non-empty
      // response — a transient empty body (Govee returns HTTP 200 empty on
      // hiccups) must never drive an irreversible removal.
      this.lastCloudList = this.listSource(
        cloudDevices.length > 0,
        cloudDevices.map(cd => ({ sku: cd.sku, deviceId: cd.device })),
      );
      this.runAccountReconcile("cloud");

      // Step 3: Prune stale cache entries (only after successful Cloud-load
      // with a plausible response — never prune on Cloud failure or empty list)
      if (this.skuCache && cloudDevices.length > 0) {
        this.skuCache.pruneStale(14);
      }

      // Step 4: Save to cache and finalize
      this.saveDevicesToCache();

      for (const device of this.devices.values()) {
        cacheHelpers.populateScenesFromLibrary(this.helperHost, device);
      }

      if (changed) {
        const allDevices = this.getDevices();
        for (const device of allDevices) {
          if (isAppGroup(device)) {
            // Groups go through onGroupMembersReady — see loadGroupMembers
            continue;
          }
          this.onCloudDataReady?.(device, allDevices);
        }
      }
      this.lastErrorCategory = null;
      this.logOnce.forget("cloud-list");
      return { ok: true };
    } catch (err) {
      const result = cloudListFailure(err);
      if (result.reason === "auth-failed") {
        // Surfaced once, with what to do, by the actionable-problems registry
        // (cloud-retry-handler) — until 3.0.1 the same 401 made three warnings.
        this.log.debug(`Cloud REST: device list rejected — ${errText(err)}`);
      } else {
        // The hint names the wait that really follows — a 429 waits for
        // Govee's Retry-After, not the transient 5 minutes.
        const retryHint =
          result.reason === "rate-limited"
            ? `retrying in ${Math.round(result.retryAfterMs / 1000)} s`
            : `retrying every ${TRANSIENT_RETRY_MS / 60_000} min`;
        this.lastErrorCategory = logCallFailure(
          this.logOnce,
          this.log,
          "cloud-list",
          err,
          formatChannelFail("Cloud REST", classifyError(err), err, retryHint, "loading device list"),
        );
      }
      return result;
    }
  }

  /**
   * Re-fetch scenes, snapshots and libraries for one specific device. Triggered
   * by the per-device `snapshots.refresh_cloud` button ("a new snapshot/scene
   * was saved in the Govee Home app, show it here for THIS light").
   *
   * Three Cloud calls happen in order:
   *   1. `/user/devices` — refreshes the whole capability set including the
   *      authoritative snapshot-options list (this is what was missing in
   *      v2.6.7's refresh path: stale capabilities meant the snapshot fallback
   *      in `loadDeviceScenes` couldn't see new entries).
   *   2. `/device/scenes` + `/device/diy-scenes` (per loadDeviceScenes)
   *   3. `/appsku/v1/light-effect-libraries` × 3 (scene/music/DIY via
   *      loadDeviceLibraries with force=true)
   *
   * Replaces the global `refreshSceneData()` removed in v2.7.0: refreshing all
   * lights cost N*5 Cloud calls vs 5 for the one device the user actually
   * touched. Rate-limit pressure scales linearly with account size.
   *
   * @param deviceId Target device's deviceId (mac-like identifier)
   * @returns `ran` when every call reached Govee and answered (only then is the button confirmed, GV-13), `changed`
   *   when scene/snapshot/library data changed
   */
  async refreshSceneDataForDevice(deviceId: string): Promise<{ ran: boolean; changed: boolean }> {
    if (!this.cloudClient) {
      return { ran: false, changed: false };
    }
    const target = Array.from(this.devices.values()).find(
      d => normalizeDeviceId(d.deviceId) === normalizeDeviceId(deviceId),
    );
    if (!target) {
      this.log.debug(`refreshSceneDataForDevice: device ${deviceId} not found`);
      return { ran: false, changed: false };
    }
    this.diagnostics.addLog(target.deviceId, "info", `User-triggered refresh-cloud-data for ${target.sku}`);

    // Step 1: refetch the device list so cd.capabilities is current. Skipping
    // this was the v2.6.7 bug — the button re-ran /device/scenes only, which
    // never carries newly-created snapshots for some SKUs; the authoritative
    // list lives in /user/devices.
    let listed = false;
    try {
      // Budgeted + coupled to real execution: this is a user-triggered
      // refresh that NEEDS the fresh list before proceeding — and it must
      // count against the daily accounting like every other Cloud call.
      let rawCloudDevices: CloudDevice[] = [];
      const fetchList = async (): Promise<void> => {
        rawCloudDevices = await this.cloudClient!.getDevices();
      };
      if (this.rateLimiter) {
        await this.rateLimiter.executeTracked(fetchList, ACCOUNT_LIST_LANE, 1);
      } else {
        await fetchList();
      }
      const cloudDevices = filterCloudDevicesWithCapabilities(rawCloudDevices);
      this.mergeCloudDevices(cloudDevices);
      listed = true;
    } catch (e) {
      this.log.debug(`refreshSceneDataForDevice: getDevices failed: ${errText(e)}`);
      // Keep going with stale capabilities — better than aborting the refresh.
    }

    // Step 2: per-device scenes + libraries with fresh capabilities.
    const cd: CloudDevice = {
      sku: target.sku,
      device: target.deviceId,
      deviceName: target.name,
      type: target.type,
      capabilities: Array.isArray(target.capabilities) ? target.capabilities : [],
    };
    let changed = false;
    const track: LibraryTrack = { cancelled: false, skipped: false, failed: false };
    const host = this.libraryHost(track);
    if (await libraryLoader.loadDeviceScenes(host, target, cd)) {
      changed = true;
    }
    if (await libraryLoader.loadDeviceLibraries(host, target, cd.sku, /* force */ true)) {
      changed = true;
    }
    if (track.skipped) {
      this.awaitBearerForLibraries(target);
    }
    // Per-device follow-up — only the targeted device needs a rebuild.
    this.finishLibraryRun(target, track, changed, true);
    const answered = !track.failed && !track.cancelled && !track.scenesFailed && !track.diyFailed;
    return { ran: listed && answered, changed };
  }

  /**
   * Merge Cloud device list into local device map.
   * Updates existing devices, adds new ones.
   *
   * @param cloudDevices Devices from Cloud API
   * @returns true if any new devices were added
   */
  private mergeCloudDevices(cloudDevices: CloudDevice[]): boolean {
    const changed = cloudMergeHelpers.mergeCloudDevices(this.helperHost, cloudDevices);
    linkGateways(this.gatewayLinkHost());
    return changed;
  }

  /**
   * Load group membership from undocumented API and attach to BaseGroup devices.
   * Resolves member device references against the current device map.
   *
   * @returns true if any group memberships were resolved
   */
  async loadGroupMembers(): Promise<boolean> {
    if (!this.apiClient) {
      return false;
    }
    if (!this.apiClient.hasBearerToken()) {
      this.log.debug("Group membership requires Email+Password — skipping member resolution");
      return false;
    }

    const ep = "/bff-app/v1/exec-plat/home";
    try {
      const apiGroups = await this.apiClient.fetchGroupMembers();
      // Snapshot the group list as the third reconcile source. Non-empty guard
      // (like the device sources): an empty response is treated as not-ok, so a
      // transient empty never evicts a still-existing group.
      this.lastGroupList = this.listSource(
        apiGroups.length > 0,
        apiGroups.map(g => ({ sku: APP_GROUP_SKU, deviceId: String(g.groupId) })),
      );
      // v2.9.1 — record per-group response in apiHistory of each BaseGroup
      // device. The fetch is account-wide so we tag every group's deviceId.
      for (const group of this.devices.values()) {
        if (isAppGroup(group)) {
          const apiGroup = apiGroups.find(g => String(g.groupId) === group.deviceId);
          this.diagnostics.recordApiSuccess(
            group.deviceId,
            ep,
            apiGroup ?? { resolved: false, groupId: group.deviceId },
          );
        }
      }
      if (apiGroups.length === 0) {
        this.log.debug("No group membership data from API");
        return false;
      }

      let changed = false;
      for (const group of this.devices.values()) {
        if (!isAppGroup(group)) {
          continue;
        }
        // Match by groupId: BaseGroup deviceId is the numeric group ID as string
        const apiGroup = apiGroups.find(g => String(g.groupId) === group.deviceId);
        if (!apiGroup) {
          continue;
        }

        // Resolve member devices against our device map
        const members: { sku: string; deviceId: string }[] = [];
        for (const m of apiGroup.devices) {
          const resolved = this.findDeviceBySkuAndId(m.sku, m.deviceId);
          if (resolved) {
            members.push({ sku: resolved.sku, deviceId: resolved.deviceId });
          } else {
            this.log.debug(`Group "${group.name}": member ${m.sku}/${m.deviceId} not in device map`);
          }
        }

        group.groupMembers = members;
        if (members.length > 0) {
          changed = true;
        }
        this.log.debug(`Group "${group.name}": ${members.length}/${apiGroup.devices.length} members resolved`);
      }

      if (changed) {
        const allDevices = this.getDevices();
        // Per-group Group-phase fire — only the BaseGroup state-trees need
        // rebuilding (intersection of member caps). Members themselves
        // haven't changed, so their phase callbacks don't fire.
        for (const group of allDevices.filter(d => isAppGroup(d))) {
          this.onGroupMembersReady?.(group, allDevices);
        }
      }
      // Reconcile now that the group list is fresh — a BaseGroup absent from a
      // non-empty group response is a candidate for removal after the debounce.
      this.runAccountReconcile("group");
      // Reset dedup on success so a future failure warns again.
      this.lastGroupMembersErrorCategory = null;
      this.logOnce.forget("group-members");
      return changed;
    } catch (e) {
      // A failed group fetch is not authoritative — never reconcile groups on it.
      this.lastGroupList = { ok: false, keys: new Set() };
      // v2.9.1 — record failure on every BaseGroup so the diag JSON shows
      // why group fan-out doesn't work without needing the adapter log.
      const status = extractHttpStatus(e);
      for (const group of this.devices.values()) {
        if (isAppGroup(group)) {
          this.diagnostics.recordApiFailure(group.deviceId, ep, e, status);
        }
      }
      // Group-membership is best-effort — but a persistent failure (e.g. API
      // permission revoked) should still surface once so the user knows
      // groups won't fan-out; an unreachable Govee is a state, not a line.
      this.lastGroupMembersErrorCategory = logCallFailure(
        this.logOnce,
        this.log,
        "group-members",
        e,
        `Group membership: ${errText(e)}`,
      );
      return false;
    }
  }

  /** Save all devices to SKU cache, skipping only those never confirmed via Cloud yet. */
  public saveDevicesToCache(): void {
    cacheHelpers.saveDevicesToCache(this.helperHost);
  }

  /**
   * Handle LAN device discovery — match against known devices or create new.
   * A light the user deleted on its card answers the search like any other and is ignored — before the same-model
   * match, which would otherwise bind its reply to another light of its model.
   *
   * @param lanDevice Discovered LAN device
   * @returns false for a deleted light and for a device behind a gateway (GV-24) — the caller asks it nothing
   */
  handleLanDiscovery(lanDevice: LanDevice): boolean {
    if (this.isExcluded(lanDevice.sku, lanDevice.device)) {
      return false;
    }
    const matched = this.findDeviceForLanDiscovery(lanDevice);
    if (matched && behindGateway(matched)) {
      return false;
    }
    // The reply names the light that has this address now. Another one still held under it moved away: its commands
    // would switch this light (homebridge-govee #1377). It gets an address again with its own next reply.
    for (const other of this.devices.values()) {
      if (other !== matched && other.lanIp === lanDevice.ip) {
        this.log.debug(`LAN: ${lanDevice.ip} now belongs to another light — ${deviceLabel(other)} has no address`);
        delete other.lanIp;
      }
    }
    if (matched) {
      this.applyLanDiscoveryToExisting(matched, lanDevice);
    } else {
      this.createLanOnlyDevice(lanDevice);
    }
    return true;
  }

  /**
   * Locate the in-memory device that matches an incoming LAN-discovery
   * frame. Primary key is the normalized deviceId; falls back to SKU only
   * when EXACTLY ONE same-SKU device without lanIp exists — otherwise the
   * wrong same-SKU device would get bound (`feedback_doppel_audit_pattern`).
   *
   * @param lanDevice Discovery frame from the LAN client
   */
  private findDeviceForLanDiscovery(lanDevice: LanDevice): GoveeDevice | undefined {
    for (const dev of this.devices.values()) {
      if (normalizeDeviceId(dev.deviceId) === normalizeDeviceId(lanDevice.device)) {
        return dev;
      }
    }
    const skuMatches = Array.from(this.devices.values()).filter(
      dev => dev.sku === lanDevice.sku && !dev.lanIp && !behindGateway(dev),
    );
    return skuMatches.length === 1 ? skuMatches[0] : undefined;
  }

  /**
   * Apply LAN-discovery data (IP, reachability, freshness) to an existing
   * device. Marks it online and fires `onDeviceUpdate` if it was offline —
   * a discovery reply proves the device is on the network; without this path
   * info.online stays forever false for cached lights (MQTT only pushes on
   * state changes, and with MQTT up main.ts asks for devStatus at most once
   * a minute).
   *
   * @param matched The existing device to update
   * @param lanDevice Discovery frame
   */
  private applyLanDiscoveryToExisting(matched: GoveeDevice, lanDevice: LanDevice): void {
    const hadNoLanIp = !matched.lanIp;
    const ipChanged = matched.lanIp !== lanDevice.ip;
    const wasOffline = matched.state.online !== true;
    matched.lanIp = lanDevice.ip;
    matched.channels.lan = true;
    matched.lastSeenOnNetwork = Date.now();
    matched.lastLanReplyAt = Date.now();
    // Persisted twin of lastLanReplyAt — survives the restart so this device
    // stays LAN-decided even before the first scan of the next session.
    matched.lastLanSeenAt = Date.now();
    if (hadNoLanIp) {
      this.onLanDeviceReady?.(matched, this.getDevices());
    }
    if (ipChanged) {
      this.log.debug(`LAN: ${deviceLabel(matched)} at ${lanDevice.ip}`);
      this.onLanIpChanged?.(matched, lanDevice.ip);
    }
    if (wasOffline) {
      matched.state.online = true;
      this.onDeviceUpdate?.(matched, { online: true });
    }
  }

  /**
   * Create a new device record from a LAN discovery frame for a device that
   * has no Cloud data yet. Capabilities stay empty; Cloud-phase fires later
   * from cache-merge or loadFromCloud once caps arrive. Before v2.8.0 this
   * fired a bulk onDeviceListChanged that triggered a wipe-and-recreate bug
   * (Issue #13).
   *
   * @param lanDevice Discovery frame
   */
  private createLanOnlyDevice(lanDevice: LanDevice): void {
    const shortId = normalizeDeviceId(lanDevice.device).slice(-4);
    const device: GoveeDevice = {
      sku: lanDevice.sku,
      deviceId: lanDevice.device,
      name: `${lanDevice.sku}_${shortId}`,
      type: GOVEE_DEVICE_TYPE.LIGHT,
      lanIp: lanDevice.ip,
      capabilities: [],
      scenes: [],
      diyScenes: [],
      snapshots: [],
      sceneLibrary: [],
      musicLibrary: [],
      diyLibrary: [],
      skuFeatures: null,
      lastSeenOnNetwork: Date.now(),
      lastLanSeenAt: Date.now(),
      state: { online: true },
      channels: { lan: true, mqtt: false, cloud: false },
    };
    this.devices.set(this.deviceKey(lanDevice.sku, lanDevice.device), device);
    this.diagnostics.addLog(lanDevice.device, "info", `LAN-discovered at ${lanDevice.ip}`);
    this.log.debug(
      `LAN: new device sku=${lanDevice.sku} deviceId=${lanDevice.device} ip=${lanDevice.ip} reachable=yes`,
    );
    this.maybeNudgeSeedSku(lanDevice.sku, device.name);
    this.onLanDeviceReady?.(device, this.getDevices());
  }

  /**
   * Log the device's trust tier — once per SKU per adapter lifetime, so
   * device reconnects don't spam the log. Behaviour by tier:
   *   - verified / reported: silent (the catalog backs the device, no
   *     action needed). The tier is still surfaced via the
   *     `info.tier` state for any user who wants to check.
   *   - seed: info — the model is untested; the line says so and asks for a
   *     diagnostics report, never claims it runs (GV-25).
   *   - unknown: warn — asks for a diagnostics export so we can add the
   *     SKU to the catalogue.
   *
   * @param sku Govee SKU
   * @param displayName Device name as shown in Govee Home
   */
  public maybeNudgeSeedSku(sku: string, displayName: string | undefined): void {
    const upper = (typeof sku === "string" ? sku : "").toUpperCase();
    // The app's own group stands in the device list, but it is no model.
    if (!upper || sku === APP_GROUP_SKU || this.nudgedSeedSkus.has(upper)) {
      return;
    }
    this.nudgedSeedSkus.add(upper);
    const tier = this.registry.getTier(upper);
    const label = displayName ? `${displayName} (${upper})` : upper;
    switch (tier) {
      case "verified":
      case "reported":
        return;
      case "seed":
        // An untested model says so and asks for a diagnostics report; it never claims it runs (GV-25).
        this.log.info(
          `Device ${label} is untested — please create a diagnostics report in the Expert tab and attach it to a GitHub issue so the model can be confirmed.`,
        );
        return;
      case "unknown":
        this.log.warn(
          `Device ${label} is not in the supported device list. Please open the adapter's Expert tab, create a diagnostics report for it and attach the file to a GitHub issue so the SKU can be added.`,
        );
        return;
    }
  }

  /**
   * Handle MQTT status update — update device state.
   *
   * @param update MQTT status message
   */
  handleMqttStatus(update: MqttStatusUpdate): void {
    const device = this.findDeviceBySkuAndId(update.sku, update.device);
    if (!device) {
      this.log.debug(`MQTT: Unknown device ${update.sku} ${update.device}`);
      return;
    }
    device.channels.mqtt = true;
    device.lastSeenOnNetwork = Date.now();
    // The account knows the light's address in the user's network: the LAN search asks it directly, so a light whose
    // network drops multicast and broadcast is found all the same. Only a light speaks the LAN protocol (GV-00).
    if (device.type === GOVEE_DEVICE_TYPE.LIGHT && isLightAddress(update.lanAddress)) {
      this.lanClient?.rememberAccountAddress(device.deviceId, update.lanAddress);
    }
    const waiting = this.statusWaiters.get(device.deviceId);
    if (waiting) {
      this.statusWaiters.delete(device.deviceId);
      waiting.forEach(answered => answered(update));
    }
    const state = this.parseMqttStateUpdate(device, update);
    Object.assign(device.state, state);
    this.onDeviceUpdate?.(device, state);
    this.learnPushReports(
      device,
      (
        [
          ["control.power", state.power],
          ["control.brightness", state.brightness],
          ["control.color_rgb", state.colorRgb],
          ["control.color_temperature", state.colorTemperature],
        ] as const
      )
        // A field the report leaves without a value (the other colour mode) is not one the device reports (GV-13).
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([key]) => key),
    );
    // The device's own state is in the tree again — nothing left unconfirmed (issue #51).
    if (update.state) {
      delete device.unconfirmedSince;
    }
    if (update.op?.command) {
      this.processMqttSegmentPacket(device, update.op.command);
      // An appliance's own status push carries its state — mode, level,
      // filter life (spec §11, measured on the H7127). Decoded per
      // device family and routed through the same pipe as the App-API and
      // cloud-event values. Local first: the cloud state read is only the seed
      // at start, the push keeps the datapoints live without a cloud call.
      const quirks = this.registry.getQuirks(device.sku);
      const parts = decodePartSwitches(device, update.op.command, quirks?.partSwitches, quirks?.partSwitchEncoding);
      const pushed = [...decodeApplianceFrames(device, update.op.command, quirks?.pushDecoder), ...parts];
      this.noteTemperatureReading(device, pushed);
      this.setTemperatureUnit(device, decodeTemperatureUnit(update.op.command, quirks?.pushDecoder));
      const block = quirks?.projector ? projectorBlock(update.op.command) : null;
      if (block) {
        device.projectorBlock = block;
        this.learnPushReports(device, PROJECTOR_IDS);
        if (this.stateTreeReady) {
          this.onProjectorReport?.(device);
        }
      }
      const music = decodeMusicReport(device, update.op.command, coerceFiniteNumber(update.state?.onOff) === 1);
      if (music) {
        this.learnPushReports(device, Object.keys(musicReportValues(music)));
        if (this.stateTreeReady) {
          this.onMusicReport?.(device, music);
        } else {
          this.heldMusic.set(device.deviceId, music);
        }
      }
      const workMode = pushed.find(c => c.instance === "workMode")?.state?.value as { modeValue?: number } | undefined;
      if (workMode) {
        // Without a level in it (0 stands for a mode that has none) the report confirms the mode alone.
        this.learnPushReports(device, ["control.work_mode", ...(workMode.modeValue ? ["control.mode_value"] : [])]);
      }
      this.learnPushReports(
        device,
        parts.map(c => `control.${sanitizeId(c.instance)}`),
      );
      if (pushed.length > 0) {
        if (!this.stateTreeReady) {
          // Held, newest wins — released by main.ts after the tree and the seed.
          this.heldPushes.set(`${device.sku}:${device.deviceId}`, {
            sku: device.sku,
            deviceId: device.deviceId,
            caps: pushed,
          });
        } else {
          this.diagnostics.addLog(
            device.deviceId,
            "debug",
            `status push decoded for ${device.sku}: ${pushed.map(c => `${c.instance}=${JSON.stringify(c.state?.value)}`).join(", ")}`,
          );
          this.onCloudCapabilities?.(device, pushed);
        }
      }
    }
  }

  /**
   * Remember that the Govee account delivered a measured temperature of a device, over its list or the device's own
   * push — its datapoint is proven and stays (GV-11).
   *
   * @param device The device
   * @param caps The readings that arrived
   */
  private noteTemperatureReading(device: GoveeDevice, caps: CloudStateCapability[]): void {
    if (!device.temperatureReported && caps.some(isMeasuredTemperature)) {
      device.temperatureReported = true;
      this.saveDevicesToCache();
    }
  }

  /**
   * Take over the unit a device is set to in the Govee app (GV-11). When the shown unit changes, the device is built
   * again: its datapoints and their values change to it.
   *
   * @param device The device
   * @param unit The unit reported, undefined when the report names none
   */
  private setTemperatureUnit(device: GoveeDevice, unit: TemperatureUnit | undefined): void {
    if (!unit || device.temperatureUnit === unit) {
      return;
    }
    const before = shownTemperatureUnit(device);
    device.temperatureUnit = unit;
    this.saveDevicesToCache();
    if (before !== unit && carriesTemperature(device)) {
      this.onCloudDataReady?.(device, this.getDevices());
    }
  }

  /**
   * Remember the unit an answer names beside a target temperature whose capability names none (GV-11). The device is
   * built again with it: only now has it a target temperature.
   *
   * @param device The device
   * @param caps The answer
   * @returns whether the device's target temperature stands on such a unit — every answer then waits for the builds
   *   queued before it, so that the first finds its datapoint and no later one overtakes it
   */
  noteTargetUnit(device: GoveeDevice, caps: CloudStateCapability[]): boolean {
    const cap = device.capabilities.find(c => c?.type === GOVEE_CAP_TYPE.TEMPERATURE_SETTING);
    if (!cap || declaredTargetUnit(cap)) {
      return false;
    }
    const unit = targetUnitBesideValue(caps);
    if (unit && device.targetTemperatureUnit !== unit) {
      device.targetTemperatureUnit = unit;
      this.saveDevicesToCache();
      this.onCloudDataReady?.(device, this.getDevices());
    }
    return device.targetTemperatureUnit !== undefined;
  }

  /**
   * Remember which writable datapoints this device's own status push carries —
   * per device and field, kept in the device cache so the first command after
   * a restart is not confirmed by Govee's "success" where the push confirms it
   * (GV-13). Only ever grows: a field the push carried once is one it carries.
   *
   * @param device The pushing device
   * @param keys Datapoints (or `segments`) this push carried
   */
  private learnPushReports(device: GoveeDevice, keys: readonly string[]): void {
    const known = new Set(device.pushReports ?? []);
    const fresh = keys.filter(k => !known.has(k));
    if (fresh.length === 0) {
      return;
    }
    device.pushReports = [...known, ...fresh].sort();
    this.persistDeviceToCache(device);
  }

  /**
   * Translate an MQTT status payload into a `DeviceState` patch. API-Boundary
   * defense: Govee occasionally sends brightness/onOff/color as a string —
   * `coerceFiniteNumber` returns null on drift, leaving the field unchanged
   * instead of writing it with a broken value.
   *
   * MQTT-push proves the device talked to the Govee broker — but the broker
   * can replay last-will/retained messages. For Lights, info.online comes
   * ONLY from LAN-direct replies (`StateManager.syncInfoOnline`). MQTT-push
   * still updates power/brightness/color but does NOT flip online for Lights.
   *
   * @param device Target device (for type-check on online-flip)
   * @param update MQTT status update from the AWS-IoT subscription
   */
  private parseMqttStateUpdate(device: GoveeDevice, update: MqttStatusUpdate): Partial<DeviceState> {
    const state: Partial<DeviceState> = {};
    // The local interface decides alone for a LAN-driven light — no cloud claim
    // touches its reachability, not even an explicit one. Govee's cache lags
    // reality (measured 2026-05-13: `true` twice during a real 8-minute outage),
    // and that path is deliberately left untouched.
    if (!isLanDriven(device)) {
      const now = Date.now();
      const pushAt = readDevicePushAt(update, now);
      const reported = readReportedReachability(update);
      // ORDER IS LOAD-BEARING: an explicit report beats mere arrival, in both
      // directions. Counting arrival first would turn Govee's own "this device
      // is gone" packet into a liveness sign — which is what the adapter did
      // for appliances until 2.30.0.
      const heard = reported !== undefined ? reported : true;
      // The device's own voice arms the shield against a polled offline — but
      // only a packet that does not itself say "offline" (advisor 2026-09-08).
      if (pushAt !== undefined && heard) {
        state.devicePushAt = pushAt;
        noteReading(device, pushAt, pushAt + CLOUD_ONLINE_EVIDENCE_TTL_MS);
      }
      if (pushAt !== undefined && now - pushAt >= CLOUD_ONLINE_EVIDENCE_TTL_MS) {
        this.log.debug(
          `${deviceLabel(device)}: status push is stamped ${Math.round((now - pushAt) / 60_000)} min old — a replayed message or a device clock running behind; it proves nothing`,
        );
      }
      state.online = heard;
      state.cloudReportedOnline = heard;
      // An explicit statement and a packet that only proves the device spoke both land in this slot — the report
      // tells them apart.
      state.cloudReportedBy = reported !== undefined ? "accountOnline" : "devicePush";
      // Stamped so the proof can expire — an unstamped one would read as
      // reachable forever (the Weihnachtslichter case). A status packet from
      // the device carries the PACKET's stamp: a retained replay dates itself
      // old and proves nothing, instead of a fresh half hour.
      state.cloudReportedOnlineAt = pushAt ?? now;
    }
    if (!update.state) {
      return state;
    }
    const onOff = coerceFiniteNumber(update.state.onOff);
    if (onOff !== null) {
      state.power = onOff === 1;
    }
    const brightness = coerceFiniteNumber(update.state.brightness);
    if (brightness !== null) {
      state.brightness = brokerBrightnessPercent(brightness, brokerForm(device, this.registry.getQuirks(device.sku)));
    }
    let rgb: { r: number; g: number; b: number } | null = null;
    if (update.state.color && typeof update.state.color === "object") {
      const r = coerceFiniteNumber((update.state.color as { r?: unknown }).r);
      const g = coerceFiniteNumber((update.state.color as { g?: unknown }).g);
      const b = coerceFiniteNumber((update.state.color as { b?: unknown }).b);
      if (r !== null && g !== null && b !== null) {
        rgb = { r, g, b };
      }
    }
    const ctk = coerceFiniteNumber(update.state.colorTemInKelvin);
    if (rgb && ctk !== null) {
      // The report names the colour mode (GV-32): the other datapoint has no value in it.
      const kelvin = modeKelvin(device, this.registry.getQuirks(device.sku), rgb, ctk);
      Object.assign(state, colorModeOf(rgb, kelvin, colorTableRange(device, this.registry)));
    } else if (rgb) {
      // A colour without the Kelvin field decides no mode.
      state.colorRgb = rgbToHex(rgb.r, rgb.g, rgb.b);
    } else if (ctk !== null && ctk > 0) {
      state.colorTemperature = ctk;
    }
    return state;
  }

  /**
   * Parse per-segment data from a BLE notification packet (AA A5) and either
   * adopt a different segment count or forward filtered per-segment updates to
   * the state tree. MQTT is authoritative for the count — the device tells us
   * what it has; Cloud only gives an initial best-guess from capabilities —
   * but a LOWER count deletes segment datapoints (values and room/function
   * assignments), and deleting needs knowledge, not absence: see
   * {@link mayLowerSegmentCount}.
   *
   * @param device Target device (segmentCount + manualSegments owner)
   * @param opCommand Raw `op.command` payload from the MQTT update (string[] when AA A5)
   */
  private processMqttSegmentPacket(device: GoveeDevice, opCommand: string[]): void {
    if (isOneSurface(device, this.registry)) {
      return;
    }
    const { segments: segData, complete, trailGuess } = parseMqttSegmentData(opCommand);
    if (segData.length === 0) {
      return;
    }
    this.learnPushReports(device, ["segments"]);
    // reduce() rather than Math.max(...spread) so a large segData can never blow
    // the call stack with a huge argument spread (SEC-GC1 defence-in-depth).
    const maxSeen = segData.reduce((m, s) => Math.max(m, s.index), -1) + 1;
    // L6 — plausibility cap: the Govee bitmask addresses SEGMENT_COUNT_MAX slots.
    // Reachable since the parser reads up to 19 packets (76 slots in the
    // four-slot layout). Same gate as every other count source (plausibleSegmentCount).
    if (maxSeen > SEGMENT_COUNT_MAX) {
      this.log.debug(
        `${deviceLabel(device)}: ignoring segmentCount=${maxSeen} (above protocol limit ${SEGMENT_COUNT_MAX})`,
      );
      return;
    }
    // A segmentCount quirk is a hard override (a cloud-only SKU whose capability
    // count lies and which never pushes AA-A5 to self-correct) — a live packet
    // must never fight it.
    // The same validity rule resolveSegmentCount applies (1..56, integer) — a quirk it ignores locks nothing.
    const quirkLocked = plausibleSegmentCount(this.registry.getQuirks(device.sku)?.segmentCount) !== undefined;
    // Compared with the count the tree is built from (quirk, learned value or
    // the cloud capability) — not with the learned value alone: a first push
    // on a fresh installation (learned 0) used to "grow" a 30-segment H7020 to
    // the 19 its four-slot misreading produced, deleting segments 19-29.
    const current = resolveSegmentCount(device, this.registry);
    const grow = maxSeen > current;
    const lower = maxSeen < current && this.mayLowerSegmentCount(device, maxSeen, complete, trailGuess);
    if (!quirkLocked && (grow || lower)) {
      this.adoptSegmentCount(device, maxSeen, grow ? "detected" : "corrected to", current);
      return;
    }
    // The push confirms the count the tree already has — learn it, so
    // everything that needs the physical length has it without a rebuild.
    if (!quirkLocked && maxSeen === current && device.segmentCount !== maxSeen) {
      device.segmentCount = maxSeen;
      device.segmentCountOrigin = "push";
      this.persistDeviceToCache(device);
    }
    // Filter by manual-segments override if active — ignore indices the user
    // has declared as "not physically present" (cut strip).
    const filtered =
      device.manualMode && Array.isArray(device.manualSegments) && device.manualSegments.length > 0
        ? segData.filter(s => device.manualSegments!.includes(s.index))
        : segData;
    if (filtered.length === 0) {
      return;
    }
    if (this.stateTreeReady) {
      this.onMqttSegmentUpdate?.(device, filtered);
      return;
    }
    // Held, newest per segment wins — released by main.ts after the tree and the seed.
    const key = deviceKeyHelper(device.sku, device.deviceId);
    const held = this.heldSegments.get(key) ?? { sku: device.sku, deviceId: device.deviceId, segments: new Map() };
    for (const segment of filtered) {
      held.segments.set(segment.index, segment);
    }
    this.heldSegments.set(key, held);
  }

  /**
   * Whether a push may LOWER the segment count to `seen`. Only a complete push
   * can say where the strip ends; a count that rests on the trailing-slot rule
   * (an observed pattern, not a documented one) additionally needs the app's
   * snapshot masks to agree. Masks that have not loaded yet park the decision
   * until they arrive ({@link reviewDeferredSegmentShrink}).
   *
   * @param device Target device
   * @param seen Count read from the push
   * @param complete The push carries the whole list
   * @param trailGuess The count depends on the trailing-slot rule
   */
  private mayLowerSegmentCount(device: GoveeDevice, seen: number, complete: boolean, trailGuess: boolean): boolean {
    if (!complete) {
      return false;
    }
    if (!trailGuess) {
      return true;
    }
    const reference = this.snapshotSegmentCount(device);
    if (reference === seen) {
      return true;
    }
    if (reference === null) {
      this.deferredSegmentShrink.set(deviceKeyHelper(device.sku, device.deviceId), seen);
    }
    return false;
  }

  /**
   * The segment count the device's own app snapshots address, in the model's segment form.
   *
   * @param device The light
   */
  private snapshotSegmentCount(device: GoveeDevice): number | null {
    return segmentCountFromSnapshotFrames(device.snapshotBleCmds, this.registry.getQuirks(device.sku)?.segmentEncoding);
  }

  /**
   * Re-judge a lowered count that waited for the snapshot masks — called once
   * the scene/library job of a light has loaded them.
   *
   * @param device The light whose masks just arrived
   */
  private reviewDeferredSegmentShrink(device: GoveeDevice): void {
    const key = deviceKeyHelper(device.sku, device.deviceId);
    const seen = this.deferredSegmentShrink.get(key);
    if (seen === undefined) {
      return;
    }
    this.deferredSegmentShrink.delete(key);
    const current = resolveSegmentCount(device, this.registry);
    if (seen < current && this.snapshotSegmentCount(device) === seen) {
      this.adoptSegmentCount(device, seen, "corrected to", current);
    }
  }

  /**
   * Take a new segment count: remember it, persist it and rebuild the tree.
   *
   * @param device Target device
   * @param count New count
   * @param verb Log wording ("detected" / "corrected to")
   * @param was Count before
   */
  private adoptSegmentCount(device: GoveeDevice, count: number, verb: string, was: number): void {
    this.log.info(`${deviceLabel(device)}: ${verb} ${count} segments via MQTT (was ${was}) — rebuilding state tree`);
    device.segmentCount = count;
    device.segmentCountOrigin = "push";
    // Persist now so a restart starts from the real value instead of
    // falling back to Cloud capabilities.
    this.persistDeviceToCache(device);
    // Skip per-segment sync for this push — the datapoints are being rebuilt.
    // The next AA A5 push hits the fully-built tree.
    this.onSegmentCountChanged?.(device);
  }

  /**
   * The device that answers on this LAN address — the one lookup every LAN
   * path uses (scan, status reply, diagnostics hooks).
   *
   * @param ip The LAN address
   */
  deviceByLanIp(ip: string): GoveeDevice | undefined {
    for (const dev of this.devices.values()) {
      if (dev.lanIp === ip) {
        return dev;
      }
    }
    return undefined;
  }

  /**
   * Whether the light behind a scan reply is asked for its status now, and the
   * request stamped. Without the account broker every scan asks. With it, a light
   * is still asked once its last LAN answer is older than a minute (audit B5): the
   * account push comes only on a change or every 1–11 min, and only a read
   * corrects a datapoint after a lost UDP command — at most one request per light
   * and minute. The discovery reply stamps lastLanReplyAt itself, so the age of
   * the VALUES is the last devStatus answer — or the last request, so a light that
   * never answers is not asked on every scan.
   *
   * @param ip The address that answered the scan
   * @param brokerConnected The account broker is connected
   * @param now Current time (ms)
   */
  claimLanStatusRequest(ip: string, brokerConnected: boolean, now: number): boolean {
    const light = this.deviceByLanIp(ip);
    const lastRead = Math.max(light?.lastLanStatusAt ?? 0, light?.lastLanStatusAskedAt ?? 0);
    if (!brokerConnected || now - lastRead >= LAN_STATUS_REFRESH_MS) {
      if (light) {
        light.lastLanStatusAskedAt = now;
      }
      return true;
    }
    return false;
  }

  /**
   * Handle LAN status response. Only what the report carries is written — a field it lacks keeps its datapoint.
   *
   * @param ip Source IP address
   * @param status LAN status data
   */
  handleLanStatus(ip: string, status: LanStatus): void {
    const device = this.deviceByLanIp(ip);
    if (!device) {
      return;
    }

    device.lastSeenOnNetwork = Date.now();
    device.lastLanReplyAt = Date.now();
    device.lastLanSeenAt = Date.now();
    device.lastLanStatusAt = Date.now();
    // The light's own state is in the tree again — nothing left unconfirmed (GV-13).
    delete device.unconfirmedSince;
    const state: Partial<DeviceState> = {};
    if (status.brightness !== null) {
      state.brightness = status.brightness;
    }
    if (status.color && status.colorTemInKelvin !== null) {
      // Colour and Kelvin together name the colour mode — one alone decides nothing (GV-32).
      const kelvin = modeKelvin(device, this.registry.getQuirks(device.sku), status.color, status.colorTemInKelvin);
      Object.assign(state, {
        ...colorModeOf(status.color, kelvin, colorTableRange(device, this.registry)),
      });
    }
    // `power` is in EVERY patch of a report that carries it, unlike `online` below: control.power has a
    // user-writable twin in the database, and the poll is what corrects it
    // after a command the device never took (a lost UDP packet leaves the
    // datapoint acked `true` while the device stays off). setStateChangedAsync
    // absorbs the repeat. What must NOT repeat is the dropdown reset in
    // onDeviceStateUpdate — it used to key on the reported value and read five
    // dropdown states twice a minute per switched-off light (audit 2026-09-12,
    // F7) — so the TRANSITION travels alongside as a flag. Right after a start
    // device.state.power is undefined (the cache persists only `online`), so
    // the first reply counts as a transition, as it always did.
    let powerFlipped = false;
    if (status.onOff !== null) {
      const power = status.onOff === 1;
      powerFlipped = device.state.power !== power;
      state.power = power;
    }
    // `online` only on a real offline→online flip (mirrors
    // applyLanDiscoveryToExisting): with online:true in EVERY devStatus
    // patch, each poll reply triggered the group-reachability pass and a
    // per-group state write — pure churn on a steady LAN (M6). A flip
    // still carries `online`, so the <1s recovery path is unchanged.
    if (device.state.online !== true) {
      state.online = true;
    }

    Object.assign(device.state, state);
    this.onDeviceUpdate?.(device, state, { powerFlipped });
  }

  /**
   * Set the callback for batch segment state sync.
   * Forwards to the internal CommandRouter.
   *
   * @param callback Called when a segment batch command updates segment states
   */
  set onSegmentBatchUpdate(
    callback:
      ((device: GoveeDevice, batch: { segments: number[]; color?: number; brightness?: number }) => void) | undefined,
  ) {
    this.commandRouter.onSegmentBatchUpdate = callback;
  }

  /**
   * Send a command to a device — routes through LAN → Cloud.
   *
   * @param device Target device
   * @param command Command type
   * @param value Command value
   */
  async sendCommand(device: GoveeDevice, command: string, value: unknown): Promise<unknown> {
    return this.commandRouter.sendCommand(device, command, value);
  }

  /**
   * Send a generic capability command via Cloud API.
   * Used for capability types not explicitly handled (toggle, dynamic_scene, etc.)
   *
   * @param device Target device
   * @param capabilityType Full capability type (e.g. "devices.capabilities.toggle")
   * @param capabilityInstance Capability instance name (e.g. "gradientToggle")
   * @param value Command value
   */
  async sendCapabilityCommand(
    device: GoveeDevice,
    capabilityType: string,
    capabilityInstance: string,
    value: unknown,
  ): Promise<void> {
    return this.commandRouter.sendCapabilityCommand(device, capabilityType, capabilityInstance, value);
  }

  /**
   * Ask a light for its status after a music command — it reports the new mode only when asked. Only a light with an
   * account topic can be asked; for any other the clean send confirms (GV-13).
   *
   * @param device The light
   * @param after How long after the command, the default as after any other
   */
  askAfterMusic(device: GoveeDevice, after?: number): void {
    this.commandRouter.scheduleBrokerReadBack(device, after);
  }

  /**
   * Ask a light over LAN once after a command that did not go out past the router (the music frame, GV-13).
   *
   * @param device The light
   */
  askAfterFailure(device: GoveeDevice): void {
    this.commandRouter.askAfterFailure(device);
  }

  /** Callback when device LAN IP changes */
  onLanIpChanged?: (device: GoveeDevice, ip: string) => void;

  /** Callback when MQTT delivers per-segment state data (AA A5 BLE packets) */
  onMqttSegmentUpdate?: (device: GoveeDevice, segments: MqttSegmentData[]) => void;

  /** Callback when a projector reported its settings (`device.projectorBlock`) — after the start the held ones too */
  onProjectorReport?: (device: GoveeDevice) => void;

  /** Callback when a light named its music mode in a status packet — after the start the held ones too */
  onMusicReport?: (device: GoveeDevice, report: MusicReport) => void;

  /** The account list answered without a measured temperature of a device that declares one — once per run (GV-11). */
  onTemperatureMissing?: (device: GoveeDevice, willReport: boolean) => void;

  /** The devices {@link onTemperatureMissing} was told about. */
  private readonly temperatureMissing = new Set<string>();

  /**
   * Callback when the device's physical segment count changes from the stored
   * value (observed via the MQTT AA A5 stream) — up when the real strip is
   * bigger than Cloud advertised, or down when a complete push proves Cloud
   * over-reported. The adapter rebuilds the state tree in response so the
   * datapoints match: missing indices are added, excess ones pruned.
   */
  onSegmentCountChanged?: (device: GoveeDevice) => void;

  /**
   * Find device by SKU and device ID (handles format differences)
   *
   * @param sku Product model
   * @param deviceId Device identifier
   */
  private findDeviceBySkuAndId(sku: string, deviceId: string): GoveeDevice | undefined {
    return findDeviceBySkuAndIdHelper(this.devices, sku, deviceId);
  }

  /**
   * Generate unique key for a device
   *
   * @param sku Product model
   * @param deviceId Device identifier
   */
  private deviceKey(sku: string, deviceId: string): string {
    return deviceKeyHelper(sku, deviceId);
  }

  /**
   * Persist a device's current runtime state to the SKU cache. Safe no-op
   * when no cache is configured.
   *
   * @param device Target device
   */
  public persistDeviceToCache(device: GoveeDevice): void {
    // A job that outlived its device (deleted on its card, gone from the account) writes no cache file back.
    if (!this.holds(device)) {
      return;
    }
    cacheHelpers.persistDeviceToCache(this.helperHost, device);
  }

  /**
   * Settle how many segment channels the state tree needs: the physical length
   * (catalog quirk → learned count → Cloud capabilities) widened by a manual
   * index list that reaches beyond it.
   *
   * It DERIVES, it does not store. `device.segmentCount` is the LEARNED
   * physical length — written by the cache restore, an MQTT AA-A5 push and the
   * wizard, which is what `physicalSegmentCap` and the diagnostics report have
   * always said it is. Writing the settled number back into it fed a user's
   * manual claim into the next settlement, and since the stored count is an
   * input to that settlement the tree could only ever GROW: on a strip nothing
   * had measured yet, the first manual list became the device's length for
   * good. Correcting the list downward, or switching manual mode off, left the
   * extra segment channels standing — persisted to the cache, surviving every
   * restart — and inflated the BLE echo filter with it.
   *
   * @param device Target device
   * @returns The count the segment tree is to be built for
   */
  public syncSegmentCount(device: GoveeDevice): number {
    return effectiveSegmentCount(device, this.registry);
  }

  /**
   * The PHYSICAL segment length (quirk, learned value or cloud capability) —
   * the bound a user-supplied index list is validated against.
   *
   * @param device Target device
   */
  public physicalSegmentCount(device: GoveeDevice): number {
    return resolveSegmentCount(device, this.registry);
  }

  /**
   * Poll the undocumented app-API for sensor-like devices (H5179 et al.)
   * where OpenAPI v2 `/device/state` returns empty. Each entry is converted
   * to synthetic capabilities and routed back through the same callback as
   * regular Cloud state, so the existing setState pipeline picks it up
   * without a special-case branch.
   *
   * Bearer token comes from the MQTT login flow — without MQTT credentials
   * (Email + Password) this is a no-op.
   *
   * @returns Number of devices that received an update
   */
  async pollAppApi(): Promise<number> {
    if (!this.apiClient || !this.apiClient.hasBearerToken()) {
      return 0;
    }
    // Skip the entire round-trip when no device in the registry would
    // actually consume App-API readings. The App API is only used for
    // sensor and appliance state (thermometers, heaters, kettles, …);
    // a Lights-only setup would otherwise burn one Govee call every 2
    // minutes for nothing.
    if (!this.hasDeviceNeedingAppApi()) {
      return 0;
    }
    let entries: AppDeviceEntry[];
    try {
      entries = await this.apiClient.fetchDeviceList();
    } catch (err) {
      if (classifyError(err) === "AUTH") {
        this.bearerRefresher?.();
      }
      // A dropped keep-alive socket (ECONNRESET, "socket hang up") or an unreachable Govee is a state, not a line.
      this.lastAppApiErrorCategory = logCallFailure(
        this.logOnce,
        this.log,
        "app-api",
        err,
        `App API fetch failed: ${errText(err)}`,
      );
      // A Govee server that does not answer is an outage the Cloud REST would only notice on its next call.
      if (isUnreachable(err, classifyError(err))) {
        this.goveeContact?.(false, errText(err));
      }
      // The report has to show a failed account-list fetch too. Sensors and
      // appliances get their reachability and their readings from exactly this
      // call — when it fails, the report used to look as if it had never been
      // attempted, which is indistinguishable from "this account has no such
      // devices" (feedback_diag_system_self_service: every swallowed API call
      // must reach the report). Recorded once per device so it shows up in the
      // report of whichever device the user exports.
      for (const dev of this.devices.values()) {
        this.diagnostics.recordApiFailure(dev.deviceId, "/device/rest/devices/v1/list", err, extractHttpStatus(err));
      }
      return 0;
    }
    // Reset on success so the next failure is said again.
    this.lastAppApiErrorCategory = null;
    this.lastAppApiAnsweredAt = Date.now();
    this.goveeContact?.(true);
    this.logOnce.forget("app-api");
    // Snapshot the App-API list as the second account-membership source. This
    // endpoint (empty-body POST) returns the COMPLETE Govee-Home account list,
    // so it is authoritative for sensors (which never appear in /user/devices).
    this.lastAppList = this.listSource(
      entries.length > 0,
      entries.map(e => ({ sku: e.sku, deviceId: e.device })),
    );
    // Apply each entry in a plain loop — the per-entry work only touches its own
    // device and the downstream onCloudCapabilities callback is fire-and-forget
    // (it enqueues its own setState work), so there is nothing to parallelise.
    let updated = 0;
    const gatewayDiscovered: GoveeDevice[] = [];
    for (const entry of entries) {
      const device = this.devices.get(this.deviceKey(entry.sku, entry.device));
      if (!device) {
        continue;
      }
      if (entry.versionHard) {
        device.accountHardware = entry.versionHard;
      }
      // Gateway-connected sensor (e.g. H5109 behind an H5042): capture which
      // gateway it hangs off. Set-only-when-present — NEVER cleared on a poll
      // that omits gatewayInfo, so a flaky/partial response can't churn the
      // object tree. Independent of the reading caps below, so it happens even
      // on a poll that carried no fresh temperature.
      const gw = formatGatewayLabel(entry.settings?.gatewayInfo);
      if (gw && device.gateway !== gw) {
        device.gateway = gw;
        gatewayDiscovered.push(device);
      }
      // The gateway's own device id — the link that makes krobi's rule possible
      // ("the gateway is the online/offline device", 2026-09-03). Set-only-when-
      // present, same as the label above: a partial response must not unlink it.
      const gwId = entry.settings?.gatewayInfo?.device;
      if (typeof gwId === "string" && gwId && device.gatewayDeviceId !== gwId) {
        device.gatewayDeviceId = gwId;
      }
      // The broker topic — the address of a status request (2.39.0). Set only
      // when present; a partial answer never clears it. A device behind a
      // gateway gets none, although some lists name one, and loses a LAN
      // address learned before its gateway was known (GV-24).
      const topic = entry.settings?.topic;
      const hadTopic = device.iotTopic !== undefined;
      if (behindGateway(device)) {
        dropOwnAddresses(device);
      } else if (typeof topic === "string" && topic) {
        device.iotTopic = topic;
      }
      const hasHumidityCap = device.capabilities.some(c => c.instance === "sensorHumidity");
      const caps = buildCapabilitiesFromAppEntryHelper(entry, Date.now(), hasHumidityCap);
      this.noteTemperatureReading(device, caps);
      const calibration = appTemperatureCalibration(entry.settings);
      if (calibration !== undefined && device.temperatureCalibration !== calibration) {
        device.temperatureCalibration = calibration;
        this.saveDevicesToCache();
      }
      const decoder = this.registry.getQuirks(device.sku)?.pushDecoder;
      if (!pushesTemperatureUnit(decoder)) {
        this.setTemperatureUnit(device, appTemperatureUnit(entry.settings));
      }
      if (caps.length === 0) {
        continue;
      }
      this.onCloudCapabilities?.(device, caps);
      // mapSingleCapability returns null for the synthetic `online` cap (online
      // is a device-level property, not a regular state), so onCloudCapabilities
      // never reaches info.online via the capability pipeline. Pluck it out and
      // apply it directly — otherwise sensor SKUs like H5179 stay at
      // info.online=false forever even while their readings keep updating.
      this.applyAccountListOnline(device, entry, caps, !hadTopic);
      // Govee's entry as it came, not the parsed projection: `lastDeviceData`
      // is cut down to five known fields by the parser, and a value Govee sends
      // under any other name (a battery level, say) was invisible in the report.
      this.diagnostics.recordApiSuccess(device.deviceId, "/device/rest/devices/v1/list", entry.raw ?? entry);
      updated++;
    }
    // Only a list that names devices says what the account does not deliver — also of a device it does not name.
    if (entries.length > 0) {
      this.nameMissingTemperatures();
    }
    // A newly-discovered gateway is static device metadata — persist it (so the
    // info.gateway state is available straight from cache on the next restart,
    // in phase 1) and re-run the info-state pass once so info.gateway appears
    // now instead of only after the next cloud refresh. Guarded to fire only on
    // a genuine change, so the steady state does no extra work.
    if (gatewayDiscovered.length > 0) {
      this.saveDevicesToCache();
      const all = this.getDevices();
      for (const device of gatewayDiscovered) {
        this.onCloudDataReady?.(device, all);
      }
    }
    // What this list says about the gateways (GV-24), once every device knows its own.
    readGatewaysOfList(this.gatewayLinkHost(), entries, Date.now());
    // Reconcile now that the (complete) App-API account list is fresh — this is
    // what surfaces a sold sensor (absent here) for removal after the debounce.
    this.runAccountReconcile("app");
    return updated;
  }

  /** Name every device that declares a measured temperature the account has never delivered, once per run (GV-11). */
  private nameMissingTemperatures(): void {
    for (const [key, device] of this.devices) {
      if (
        !device.temperatureReported &&
        !this.temperatureMissing.has(key) &&
        device.capabilities.some(isMeasuredTemperature)
      ) {
        this.temperatureMissing.add(key);
        this.onTemperatureMissing?.(device, pushesTemperature(this.registry.getQuirks(device.sku)?.pushDecoder));
      }
    }
  }

  /**
   * Renew the cloud reachability proof of devices that nothing else renews.
   *
   * A cloud proof expires after {@link CLOUD_ONLINE_EVIDENCE_TTL_MS}, and until
   * now every renewer needed the Govee ACCOUNT: the push is an account channel,
   * and {@link pollAppApi} returns immediately without a bearer token. On the
   * API-key-only tier nothing renewed anything, so half an hour after start a
   * light with no local interface went grey in the object tree and stayed grey
   * — while it kept taking commands the whole time (user reports #18–#26).
   *
   * This is the renewer for that tier: one targeted `/device/state` read for
   * exactly the devices whose evidence has aged past
   * {@link CLOUD_REACHABILITY_REFRESH_MS}, and nothing for the rest. In a
   * healthy installation, where push and account list keep evidence fresh, it
   * issues no call at all. Deliberately NOT another full poll.
   *
   * Runs on the same 2-minute tick as the App-API poll but is wired ABOVE it,
   * in the caller — inside `pollAppApi` it would sit behind the very
   * bearer-token bail it exists to route around.
   *
   * Cost ceiling: one call per light per {@link CLOUD_REACHABILITY_REFRESH_MS}
   * / 4 against the account's 9,000 a day, at background priority. Devices
   * with an allowance of their own (`applianceBudget`) are not polled for their
   * reachability; like every device they are asked once after a failed command.
   *
   * @returns Number of devices a refresh was dispatched for
   */
  async refreshExpiringReachability(): Promise<number> {
    const cloudClient = this.cloudClient;
    if (!cloudClient) {
      return 0;
    }
    const now = Date.now();
    // One attempt per device per quarter-window: enough tries to survive a few
    // failures before the proof expires, few enough that a device which can
    // never answer does not turn into a permanent poll.
    const attemptFloorMs = CLOUD_REACHABILITY_REFRESH_MS / 4;
    let dispatched = 0;
    for (const device of this.devices.values()) {
      if (isAppGroup(device) || !device.channels.cloud) {
        continue;
      }
      // A LAN-driven light ignores every cloud claim (maybeApplyCloudOnline
      // bails on it), so the answer would be discarded on arrival.
      if (isLanDriven(device, now)) {
        continue;
      }
      // A failed command left the user's wish unconfirmed (issue #51). Where no
      // status request can ask the device (no account broker, or no topic),
      // this read is the only correction: it runs past the evidence gate and
      // its values are written. The attempt floor below still applies.
      const failedAt = device.unconfirmedSince;
      const unconfirmed = failedAt !== undefined && (!this.statusRequester || !device.iotTopic);
      // A device that pays for its cloud calls from its own daily allowance —
      // appliances, and sensors under the same rule — is never polled for
      // reachability: every 20 minutes would be 72 of the 90 calls a day, and
      // once they are spent it is the user's own commands that get refused
      // (issue #47). Its proofs are the state read at start, its status push —
      // the status request brings one — and a command. The one question after
      // a failed command is no poll (GV-13).
      if (!unconfirmed && applianceBudget(device) !== undefined) {
        continue;
      }
      const evidenceAt = Math.max(device.state.cloudReportedOnlineAt ?? 0, device.state.cloudLivenessAt ?? 0);
      if (!unconfirmed && now - evidenceAt < CLOUD_REACHABILITY_REFRESH_MS) {
        continue;
      }
      if (
        typeof device.lastReachabilityRefreshAt === "number" &&
        now - device.lastReachabilityRefreshAt < attemptFloorMs
      ) {
        continue;
      }
      device.lastReachabilityRefreshAt = now;
      dispatched++;
      // One question per failed command: it is spent once it reached Govee, also when the answer is an error. A command
      // that failed meanwhile is asked about on its own.
      const asked = (): void => {
        if (unconfirmed && device.unconfirmedSince === failedAt) {
          delete device.unconfirmedSince;
        }
      };
      const refreshOne = async (): Promise<void> => {
        try {
          // The cloud client's response hook already records Govee's whole
          // answer for this endpoint; recording the parsed capabilities as well
          // put a second entry of a different shape into the same slots.
          const caps = await cloudClient.getDeviceState(device.sku, device.deviceId);
          // The user deleted the device while its read waited for its turn: its tree is gone, nothing is written.
          if (!this.holds(device)) {
            return;
          }
          this.applyCloudStateOnline(device, caps);
          asked();
          if (unconfirmed) {
            await this.onCloudStateRead?.(device, caps).catch(e =>
              this.log.debug(`Correcting ${deviceLabel(device)} from its state failed: ${errText(e)}`),
            );
          }
        } catch (e) {
          // Never sent (no connection, or held back here after a 429): the question stays open for a later tick. A held
          // host is not tried before its pause is over — each try would book a call of the device's allowance.
          const { neverSent, heldMs } = (e ?? {}) as { neverSent?: unknown; heldMs?: unknown };
          if (typeof heldMs === "number") {
            device.lastReachabilityRefreshAt = Date.now() + heldMs - attemptFloorMs;
          } else if (neverSent !== true) {
            asked();
          }
          const status =
            e && typeof e === "object" && "statusCode" in e ? (e as { statusCode?: number }).statusCode : undefined;
          this.diagnostics.recordApiFailure(device.deviceId, "/router/api/v1/device/state", e, status);
          this.log.debug(`Reachability refresh failed for ${deviceLabel(device)}: ${errText(e)}`);
        }
      };
      // Priority 3 — below control (0), the regular state load (1) and the
      // scene-library loads (2): this is
      // a safety net, it must never crowd out a command the user just issued.
      if (this.rateLimiter) {
        await this.rateLimiter.tryExecute(
          refreshOne,
          { kind: "device-read", deviceKey: limiterDeviceKey(device) },
          3,
          applianceBudget(device),
        );
      } else {
        await refreshOne();
      }
    }
    if (dispatched > 0) {
      this.log.debug(
        `Reachability refresh dispatched for ${dispatched} device(s) whose evidence is older than ` +
          `${Math.round(CLOUD_REACHABILITY_REFRESH_MS / 60000)} min (it expires at ` +
          `${Math.round(CLOUD_ONLINE_EVIDENCE_TTL_MS / 60000)} min)`,
      );
    }
    return dispatched;
  }

  /**
   * Pull the reachability signal out of a capability list and apply it — an
   * explicit `online` capability as Govee's own statement, a non-empty list
   * without one as proof that the device spoke at all. Surfaces via
   * onDeviceUpdate so the adapter's `info.online` matches the App-API /
   * OpenAPI-MQTT / cloud-state signal. The two land in different slots on the
   * device, because a statement outranks an arrival — see
   * {@link cloudMergeHelpers.applyOnlineCap}.
   *
   * @param device Target device
   * @param caps Capability list from the source pipeline
   * @param source Where the list came from
   */
  private applyOnlineCap(device: GoveeDevice, caps: CloudStateCapability[], source: ReachabilitySource): void {
    cloudMergeHelpers.applyOnlineCap(this.helperHost, device, caps, source);
  }

  /**
   * Which channel a write to this command would take, and why — the same
   * decision a real write makes. Read-only, no I/O; the diagnostics report uses
   * it to show HOW a device is driven, which is what a stranger's model needs
   * before it can be added to the catalogue.
   *
   * @param device Target device
   * @param command Command token, e.g. "power" or "segmentColor:3"
   */
  resolveTransport(device: GoveeDevice, command: string): TransportDecision {
    return this.commandRouter.resolveTransport(device, command);
  }

  /**
   * Public entry for the Cloud state read (`/device/state`). That response
   * carries Govee's own reachability for the device, and until 2.29.1 the
   * adapter threw it away: the value translator has no `online` branch, so the
   * capability fell into its default and nothing else looked at it.
   *
   * That gap is why a device with no local API had no evidence at all — which
   * 2.29.0 then papered over by inferring reachability from the cloud CHANNEL,
   * reporting unplugged devices as reachable. This is the honest source.
   *
   * @param device The device the state read was for
   * @param caps The capabilities Govee returned
   */
  applyCloudStateOnline(device: GoveeDevice, caps: CloudStateCapability[]): void {
    this.maybeApplyCloudOnline(device, caps, "stateRead");
  }

  /**
   * Apply the cloud / App-API online cap, but ONLY where it is the authoritative
   * reachability signal: sensors, appliances, and lights with no local
   * interface. A LAN-driven light keeps its LAN-decided info.online — Govee's
   * cloud cache lags real LAN reachability (2× false-positive `true` on
   * 2026-05-13). Since 2.30.0 the test is `isLanDriven`, not `lanIp`: the
   * address is re-discovered by scan on every restart, so judging by it would
   * hand every light to the stale cloud cache for one cycle after each start.
   *
   * @param device Target device
   * @param caps Capability list carrying the online flag
   * @param source Where the list came from
   */
  private maybeApplyCloudOnline(device: GoveeDevice, caps: CloudStateCapability[], source: ReachabilitySource): void {
    if (!isLanDriven(device)) {
      this.applyOnlineCap(device, caps, source);
    }
  }

  /**
   * Apply what the account list says about a device's reachability.
   *
   * A device the adapter can ask over the account broker speaks for itself (GV-09): the list saying "online", or naming
   * the device at all, proves nothing there — renewed every two minutes, it would keep an unplugged device reachable
   * for good. Only a fresh reading in the list still counts, it came from the device. Without a way to ask, the list
   * decides as before.
   *
   * The list's "offline" does not count in the answer that brings the device's address: nobody can have asked the
   * device yet, and Govee's list says "offline" of every Wi-Fi device. Right after a start it turned reachable devices
   * unreachable until their first answer came (#56, #57, #91, #94, #135). From the next list on it counts.
   *
   * @param device Target device
   * @param entry The device's entry in the account list
   * @param caps The capabilities built from that entry
   * @param addressIsNew Whether this list brought the device's broker topic
   */
  private applyAccountListOnline(
    device: GoveeDevice,
    entry: AppDeviceEntry,
    caps: CloudStateCapability[],
    addressIsNew: boolean,
  ): void {
    const now = Date.now();
    const canAsk = this.statusRequester !== null && this.commandRouter.brokerConnected;
    const proofless = entry.lastData?.online === false ? addressIsNew : canAsk;
    if (
      proofless &&
      answersStatusRequests(device, now) &&
      readingFreshUntil(entry.lastData?.lastTime, entry.settings?.uploadRate, now) === undefined
    ) {
      return;
    }
    this.maybeApplyCloudOnline(device, caps, "appList");
  }

  /**
   * Hook callback for sources that emit `CloudStateCapability[]` updates
   * outside the normal Cloud-poll path (App-API, OpenAPI-MQTT). Caller is
   * responsible for wiring it to the adapter-side state-write path.
   *
   * @param cb Callback receiving (device, caps)
   */
  setOnCloudCapabilities(cb: ((device: GoveeDevice, caps: CloudStateCapability[]) => void) | null): void {
    this.onCloudCapabilities = cb;
  }

  /**
   * Hook for a state read that corrects an unconfirmed value (issue #51): the
   * reachability refresh of a device whose last command failed writes the
   * values it read. Wired to the cloud-state writer.
   *
   * @param cb Writes the values of (device, caps)
   */
  setOnCloudStateRead(cb: ((device: GoveeDevice, caps: CloudStateCapability[]) => Promise<void>) | null): void {
    this.onCloudStateRead = cb;
  }

  /** What {@link linkGateways} and its siblings work on. */
  private gatewayLinkHost(): GatewayLinkHost {
    return { log: this.log, devices: this.devices, listedGateways: this.listedGateways };
  }

  /**
   * Whether the App API's account list answered within the last two polls and its last call did not fail — Govee's
   * cloud reached over the account,
   * a cloud path for a device without a local interface (GV-16, `markCloudPaths`).
   *
   * @param now Current time (ms epoch)
   */
  public appApiAnswered(now: number = Date.now()): boolean {
    return (
      this.lastAppApiErrorCategory === null &&
      this.lastAppApiAnsweredAt !== undefined &&
      now - this.lastAppApiAnsweredAt < 2 * APP_API_POLL_INTERVAL_MS
    );
  }

  /**
   * Whether at least one device in the registry needs the App-API call —
   * sensors and appliances for their readings, and (since 2.30.0) any light
   * without a local interface, for which this call is the guaranteed renewer of
   * its reachability proof. Used to skip the poll where nothing would consume
   * it, and as a checkAllReady gate so "ready" is only logged once those values
   * can actually arrive.
   */
  public hasDeviceNeedingAppApi(): boolean {
    for (const dev of this.devices.values()) {
      if (isAppGroup(dev)) {
        continue;
      }
      if (dev.type !== GOVEE_DEVICE_TYPE.LIGHT) {
        return true;
      }
      // A light with no local interface needs this call too: the list brings the
      // address its status request goes to, and the request is what renews its
      // proof (GV-09) — a device that simply sits there sends nothing by itself.
      // One account-wide call every 2 minutes, exactly the cost an installation
      // with any sensor already pays.
      if (!isLanDriven(dev)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Process a parsed OpenAPI-MQTT event by forwarding its capabilities
   * through the same hook used by App-API polls. Called from the
   * adapter-side OpenAPI-MQTT message handler.
   *
   * @param event Parsed event from the OpenAPI-MQTT broker
   * @param event.sku Govee SKU (e.g. "H5179")
   * @param event.device MAC-style device identifier
   * @param event.capabilities Capability list synthesised from the broker payload
   */
  handleOpenApiEvent(event: { sku: string; device: string; capabilities: CloudStateCapability[] }): void {
    if (!event || typeof event.sku !== "string" || typeof event.device !== "string") {
      return;
    }
    if (!Array.isArray(event.capabilities) || event.capabilities.length === 0) {
      return;
    }
    const device = this.devices.get(this.deviceKey(event.sku, event.device));
    if (!device) {
      return;
    }
    // v2.9.1 — surface each Cloud-events arrival per-device. Without this,
    // "appliance state never updates" reports couldn't be triaged from the
    // diag alone because the appliance push-channel was entirely silent.
    const capSummary = event.capabilities
      .map(c => `${c.type?.replace("devices.capabilities.", "") ?? "?"}/${c.instance ?? "?"}`)
      .join(", ");
    this.diagnostics.addLog(
      device.deviceId,
      "debug",
      `OpenAPI-MQTT event for ${device.sku}: ${event.capabilities.length} cap(s) [${capSummary}]`,
    );
    // An event names no unit for a measured temperature either (GV-11).
    this.onCloudCapabilities?.(device, withoutMeasuredTemperature(event.capabilities));
    // Same online-cap unwrap as the App-API path. OpenAPI-MQTT events
    // are the only signal we get for appliance state (heater on/off,
    // ice-bucket-full, …) — without this, info.online for those SKUs
    // never flips to true even while events stream in.
    // Cloud-only lights need the cloud online signal too; LAN-capable lights
    // stay LAN-driven (same rule as the App-API path — see maybeApplyCloudOnline).
    this.maybeApplyCloudOnline(device, event.capabilities, "cloudEvent");
    // An event that carries a value exists because the device just spoke, through its gateway if it has one (GV-24).
    if (event.capabilities.some(c => c.type !== GOVEE_CAP_TYPE.ONLINE && c.type !== "online")) {
      const now = Date.now();
      noteReading(device, now, now + CLOUD_ONLINE_EVIDENCE_TTL_MS);
    }
  }
}

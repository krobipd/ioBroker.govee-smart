// The error-text helper lives in its own import-free module so the admin
// component (`src-admin/`) can share it; re-exported here for the 20+ callers.
import { errText } from "./err-text";
import type { TemperatureUnit } from "./temperature";

export { errText };

/**
 * Result of a cloud-load attempt. The retry loop inspects `reason` to handle
 * rate limits and permanent failures correctly.
 */
export type CloudLoadResult =
  /** Success */
  | { ok: true }
  /** Network/timeout — just retry later */
  | { ok: false; reason: "transient" }
  /** Govee 429 — respect retry-after */
  | { ok: false; reason: "rate-limited"; retryAfterMs: number }
  /** Auth error (invalid API key) — NO retry, user must fix the config */
  | { ok: false; reason: "auth-failed"; message: string };

// --- Cloud API v2 Types ---

/** Device from Cloud API GET /router/api/v1/user/devices */
export interface CloudDevice {
  /** Product model (e.g. H6160) */
  sku: string;
  /** Unique device identifier */
  device: string;
  /** User-assigned device name */
  deviceName: string;
  /** Device category (e.g. "devices.types.light") */
  type: string;
  /** Device capabilities from Cloud API */
  capabilities: CloudCapability[];
}

/** A single capability from the Cloud API */
export interface CloudCapability {
  /** Capability type (e.g. "devices.capabilities.on_off") */
  type: string;
  /** Capability instance (e.g. "powerSwitch", "brightness") */
  instance: string;
  /** Parameter definition for this capability (optional — API can omit it) */
  parameters?: CapabilityParameters;
}

/** Parameter definition for a capability */
export interface CapabilityParameters {
  /** Value data type */
  dataType: "ENUM" | "INTEGER" | "STRUCT";
  /** Available options for ENUM type */
  options?: CapabilityOption[];
  /** Value range for INTEGER type */
  range?: { min: number; max: number; precision: number };
  /** Unit of measurement */
  unit?: string;
  /** Field definitions for STRUCT type */
  fields?: CapabilityField[];
}

/** ENUM option */
export interface CapabilityOption {
  /** Display name of the option. Absent on an unnamed level (see `options`). */
  name?: string;
  /** Option value. Optional and sometimes explicitly `null` (grouping entry). */
  value?: number | string | Record<string, unknown> | null;
  /** Nested per-mode sub-list. Its entries often have a value and NO name. */
  options?: CapabilityOption[];
  /** A mode whose level is a range instead of a list (H7143 Auto: 40-80). */
  range?: { min: number; max: number; precision?: number };
  /** Fixed value for a mode that has no levels at all (Govee sends 0). */
  defaultValue?: number;
}

/** An ENUM option that carries a usable display name. */
export type NamedCapabilityOption = CapabilityOption & { name: string };

/** STRUCT field definition */
export interface CapabilityField {
  /** Field name identifier */
  fieldName: string;
  /** Value data type */
  dataType?: "ENUM" | "INTEGER" | "STRUCT" | "Array";
  /** Available options for ENUM fields */
  options?: CapabilityOption[];
  /** Value range for INTEGER fields */
  range?: { min: number; max: number; precision: number };
  /** Element range for Array fields (0-based, segment count = max + 1) */
  elementRange?: { min: number; max: number };
  /** Default the device declares for this field (`"Celsius"`, `0`, `null`). */
  defaultValue?: unknown;
  /**
   * Unit carried on the field itself (`"unit.celsius"`) — some payloads label
   * the temperature field instead of declaring a separate `unit` field.
   */
  unit?: string;
  /** Whether this field is required */
  required?: boolean;
}

/** Cloud API device list response */
export interface CloudDeviceListResponse {
  /** Response status code */
  code: number;
  /** Response message */
  message: string;
  /** List of devices */
  data: CloudDevice[];
}

/**
 * Answer of POST /router/api/v1/device/state. Note the envelope: `payload`
 * with `msg`, as on the scene endpoints — NOT `data`/`message`, which is the
 * envelope of the device list (measured on three captures, issue #47).
 */
export interface CloudDeviceStateResponse {
  /** Echo of the request id */
  requestId?: string;
  /** Response message — `msg` on this endpoint */
  msg?: string;
  /** Response status code */
  code: number;
  /** Device state data */
  payload?: {
    /** Product model */
    sku: string;
    /** Device identifier */
    device: string;
    /** Current capability states */
    capabilities: CloudStateCapability[];
  };
}

/** A capability value from state response */
export interface CloudStateCapability {
  /** Capability type */
  type: string;
  /** Capability instance */
  instance: string;
  /** Current state value */
  state: { value: unknown };
  /**
   * When the device measured the value (ms epoch) — the account list's
   * `lastData.lastTime` (audit D9, #18: a reading four months old looked
   * current). Absent = the moment of the answer.
   */
  ts?: number;
}

/**
 * Cloud API scenes response — payload contains capabilities with options.
 * The envelope of every device endpoint (recorded: `{requestId, msg, code,
 * payload}`); the reason of a rejection is `msg`, not `message`.
 */
export interface CloudScenesResponse {
  /** Echo of the request id */
  requestId?: string;
  /** Response status code — anything but 200 (or 0) is a rejection */
  code?: number;
  /** Govee's message ("success", or the reason of a rejection) */
  msg?: string;
  /** Payload with capabilities (scenes endpoint format) */
  payload?: {
    /** Scene capabilities with options */
    capabilities: CloudCapability[];
  };
}

/** A scene/snapshot option from the Cloud API */
export interface CloudScene {
  /** Display name */
  name: string;
  /** Activation value (passed directly to control endpoint) — object for scenes, integer for snapshots */
  value: Record<string, unknown> | number;
}

// --- AWS IoT MQTT Types ---

/** Login response from app2.govee.com */
export interface GoveeLoginResponse {
  /** API status code (200 = success) */
  status?: number;
  /** API status message */
  message?: string;
  /** Client authentication data (missing on auth failure) */
  client?: {
    /** Bearer token for API calls */
    token: string;
    /** Account identifier (numeric) */
    accountId: number | string;
    /** MQTT topic for status updates */
    topic: string;
    /** Token TTL in seconds. Govee uses this name; some responses also send `tokenExpireCycle`. */
    token_expire_cycle?: number;
    tokenExpireCycle?: number;
  };
}

/**
 * Bundle of credentials persisted across adapter restarts so we don't have
 * to log in every time (which would spam the Govee 2FA email each restart).
 * Populated from `native` after a successful login, fed back into the next
 * MQTT connect.
 */
export interface PersistedMqttCredentials {
  /** Govee bearer token from /v1/login. */
  bearerToken: string;
  /** AWS IoT endpoint hostname (xxx-ats.iot.<region>.amazonaws.com). */
  iotEndpoint: string;
  /** Base64-encoded PKCS#12 cert bundle from /iot/key. */
  p12Cert: string;
  /** Password for the P12 cert (also from /iot/key). */
  p12Pass: string;
  /** Govee account-id, used to build the MQTT clientId. */
  accountId: string;
  /** MQTT topic the account subscribes to for status push. */
  accountTopic: string;
  /** ms-timestamp at which the bearer token expires (Date.now() + ttlMs). */
  tokenExpiresAt: number;
}

/** IoT key response from app2.govee.com */
export interface GoveeIotKeyResponse {
  /** IoT credential data */
  data?: {
    /** AWS IoT endpoint hostname */
    endpoint: string;
    /** Base64-encoded PKCS12 certificate */
    p12: string;
    /** Password for the PKCS12 certificate */
    p12Pass: string;
  };
}

/** MQTT status update received on account topic */
export interface MqttStatusUpdate {
  /** Product model */
  sku: string;
  /** Device identifier */
  device: string;
  /**
   * Packet kind Govee sent. `"online"` is a dedicated reachability packet —
   * measured on four real user reports (issues #22/#25/#26): H66A1 sends
   * `{cmd:"online", state:{result:1}}`, H6199 `{cmd:"online",
   * state:{connected:"true"}}`. Until 2.30.0 the client dropped this field and
   * nothing downstream could tell a reachability packet from a state push.
   */
  cmd?: string;
  /**
   * Govee's transaction id, e.g. `x_1788603714892008`: its first 13 digits are
   * the millisecond timestamp of the request the device is answering. Kept
   * because it dates the packet ITSELF — a retained message the broker replays
   * on (re)subscribe carries the stamp of when it was originally sent, not of
   * its arrival, and `readDevicePushAt` uses exactly that to tell a fresh sign
   * of life from an old echo.
   */
  transaction?: string;
  /** Device state values */
  state?: {
    /** Power state (1 = on, 0 = off) */
    onOff?: number;
    /** Brightness percentage 0-100 */
    brightness?: number;
    /** RGB color values */
    color?: { r: number; g: number; b: number };
    /** Color temperature in Kelvin */
    colorTemInKelvin?: number;
    /**
     * Reachability as text ("true"/"false"). Carried in every packet kind for
     * the devices that send it (status, pt, online), so it is always usable.
     *
     * Which of these two fields a device uses correlates with the protocol
     * generation Govee also puts in the envelope (`pactType` 1 → this one,
     * 2 → `result`, measured across all 75 captured packets). The adapter does
     * NOT key off it: the account list carries devices with no `pactType` at
     * all, so `readReportedReachability` decides on the FIELD SHAPE that is
     * actually present. The envelope field was parsed and handed on for a
     * version without a single reader — dropped, with the observation kept
     * here where it explains something.
     */
    connected?: string;
    /**
     * Reachability as number (1/0), but ONLY inside a `cmd:"online"` packet.
     * In `cmd:"status"` / `cmd:"ptReal"` the same field is an operation result
     * code and says nothing about reachability.
     */
    result?: number;
  };
  /** Operation data */
  op?: {
    /** Command strings */
    command?: string[];
  };
  /**
   * The device's address in the user's network as Govee's account knows it — `lanInfo.addr` beside `op`, a
   * little-endian IPv4 number (#13, #42, #49, #50), already dotted. The LAN search asks it directly.
   */
  lanAddress?: string;
}

// --- LAN API Types ---

/** LAN discovery response */
export interface LanDevice {
  /** Device IP address */
  ip: string;
  /** Device identifier */
  device: string;
  /** Product model */
  sku: string;
}

/** LAN status response */
export interface LanStatus {
  /** Power state (1 = on, 0 = off); null = the report does not carry it */
  onOff: number | null;
  /** Brightness percentage 0-100; null = the report does not carry it */
  brightness: number | null;
  /** RGB color values; null = the report does not carry all three */
  color: { r: number; g: number; b: number } | null;
  /** Color temperature in Kelvin; null = the report does not carry it */
  colorTemInKelvin: number | null;
}

/** LAN command message wrapper */
export interface LanMessage {
  /** Message payload */
  msg: {
    /** Command name */
    cmd: string;
    /** Command data */
    data: Record<string, unknown>;
  };
}

// --- Internal Device Model ---

/** The local activation packets of one cloud snapshot, by name (M10). */
export interface SnapshotPackets {
  /** The snapshot's name, as `GoveeDevice.snapshots` carries it */
  name: string;
  /** Command groups of Base64 BLE packets */
  cmds: string[][];
}

/** Unified device representation used by device-manager */
export interface GoveeDevice {
  /** Product model (e.g. H6160) */
  sku: string;
  /** Unique device ID (8-byte hex) */
  deviceId: string;
  /** Display name (from Cloud or SKU fallback) */
  name: string;
  /** Device type from Cloud (e.g. "devices.types.light") */
  type: string;
  /** LAN IP address if discovered */
  lanIp?: string;
  /** Capabilities from Cloud API */
  capabilities: CloudCapability[];
  /** Available light scenes (from Cloud scenes endpoint) */
  scenes: CloudScene[];
  /** Available DIY scenes (from Cloud scenes endpoint) */
  diyScenes: CloudScene[];
  /** Available snapshots (from Cloud scenes endpoint) */
  snapshots: CloudScene[];
  /** Scene library entries with scene codes for ptReal (from undocumented API) */
  sceneLibrary: Array<{
    name: string;
    /** BLE scene code (> 0 = usable via ptReal) */
    sceneCode: number;
    /** Base64-encoded BLE scene parameter data */
    scenceParam?: string;
    /**
     * Govee's `sceneType` of the effect — picks the command byte of the data
     * frames; `null` = Govee named none. An entry with data but without the
     * key comes from a cache before 3.3.0 and makes the library load again.
     */
    sceneType?: number | null;
    /** Speed control info (from scene library API) */
    speedInfo?: {
      /** Whether this scene supports speed adjustment */
      supSpeed: boolean;
      /** Default speed level index */
      speedIndex: number;
      /** JSON config with per-level moveIn/color/bright overrides */
      config: string;
    };
  }>;
  /** Music effect library entries for ptReal local music mode (authenticated API) */
  musicLibrary: Array<{
    name: string;
    /** BLE music effect code */
    musicCode: number;
    /** Base64-encoded BLE parameter data */
    scenceParam?: string;
    /** Music sub-mode index */
    mode?: number;
  }>;
  /** DIY light effect library entries for ptReal local DIY activation (authenticated API) */
  diyLibrary: Array<{
    name: string;
    /** BLE DIY effect code */
    diyCode: number;
    /** Base64-encoded BLE parameter data */
    scenceParam?: string;
  }>;
  /** Supported feature flags per SKU (from authenticated API) */
  skuFeatures: Record<string, unknown> | null;
  /**
   * The members of an app group. Only `loadGroupMembers` sets it, only on an app group, and it never reaches the
   * cache: a device that carries it IS a group whose members are known.
   */
  groupMembers?: { sku: string; deviceId: string }[];
  /** Last known state */
  state: DeviceState;
  /**
   * Number of LED segments on this device. Resolved by
   * {@link resolveSegmentCount} from Cache → MQTT-discovered → Cloud min.
   * Persisted via SKU cache so learned values survive restarts.
   */
  segmentCount?: number;
  /**
   * Who taught {@link segmentCount}: the device's own segment push or the wizard. The diagnostics report names it — a
   * segment report is usually about exactly this, and "cache, MQTT push or wizard" answered nothing. Absent on a count
   * learned before the origin was recorded. Persisted with the count.
   */
  segmentCountOrigin?: "push" | "wizard";
  /**
   * BLE packets per cloud snapshot for ptReal activation, keyed by the
   * snapshot's NAME (`cmds`: [cmdIdx][packetBase64]). Until 2.40.0 they were
   * index-aligned with `snapshots` at fetch time — a snapshot added or moved in
   * the app made "B" send A's packets (audit M10).
   */
  snapshotBleCmds?: SnapshotPackets[];
  /** Current speed level for scene playback (0-based, applied on next scene activation) */
  sceneSpeed?: number;
  /**
   * Set to true after a Cloud scene-fetch attempt completed (success or confirmed empty).
   * Used to distinguish "not yet tried" from "legitimately empty" — prevents endless refetch.
   */
  scenesChecked?: boolean;
  /**
   * The device's publish topic on the account broker (`settings.topic` of the
   * account list, `GD/…`) — the address of a status request. Memory only:
   * never cached, never in the report. A device behind a gateway has none (GV-24).
   */
  iotTopic?: string;
  /**
   * The hardware version of the account list (`versionHard`, `1.00.02`) — it names the generation an older light
   * speaks over the account broker (`brokerForm`). Memory only, it comes with the topic.
   */
  accountHardware?: string;
  /**
   * The settings of a laser and aurora projector as it last reported them, plus what was sent since (`projector.ts`) —
   * a write changes one byte of this block, so without a report there is nothing to write. Runtime-only: a saved block
   * could be older than what the owner set in the app.
   */
  projectorBlock?: readonly number[];
  /** When the last status request went to this device (ms). Runtime-only. */
  lastStatusRequestAt?: number;
  /**
   * When the SKU-level libraries (scene/music/DIY, SKU features) were last
   * confirmed — an EMPTY answer is remembered for {@link LIBRARY_RECHECK_MS}
   * and asked again after that; persisted. Never stamped by a call that the
   * rate limiter dropped.
   */
  librariesCheckedAt?: number;
  /**
   * Manual-mode flag for cut strips (physical segments with gaps). When true,
   * `manualSegments` lists the indices that actually light up; all others
   * (within `0..segmentCount-1`) are skipped. Orthogonal to `segmentCount`:
   * the total is still the strip's real length, manualMode just masks gaps.
   */
  manualMode?: boolean;
  /**
   * Explicit physical segment indices (parsed from `segments.manual_list` state).
   * Only used when `manualMode=true`. Indices must be within `0..segmentCount-1`.
   */
  manualSegments?: number[];
  /**
   * Timestamp (ms) when device was last seen via LAN discovery or MQTT status push.
   * Used for cache pruning — stale entries without recent network sighting get removed.
   */
  lastSeenOnNetwork?: number;
  /**
   * When the reachability refresh last ISSUED a cloud state read for this
   * device — the attempt, not its outcome.
   *
   * Needed because a call that answers nothing usable leaves the evidence
   * untouched, so the age test that triggered it would trigger again on the
   * very next tick, forever. Runtime-only: it is not persisted, and a restart
   * simply allows one immediate attempt.
   */
  lastReachabilityRefreshAt?: number;
  /**
   * When a command for this device last failed — its datapoint then holds the
   * user's unconfirmed wish (issue #51). Set by every failed command, cleared by
   * every successful one. While set, the device is asked for its real state once
   * (status request over the account broker, otherwise one cloud state read),
   * instead of waiting for the regular 10/20-minute gates. Runtime-only.
   */
  unconfirmedSince?: number;
  /**
   * Consecutive account-reconcile passes this device was missing from its
   * authoritative account list (Cloud `/user/devices` for lights/appliances,
   * App-API list for sensors, group list for BaseGroups) while not
   * LAN-reachable. Persisted via the SKU cache so the debounce survives
   * restarts; reset to 0 the instant the device reappears in any source or is
   * seen on LAN. Reaching the evict threshold removes the device (irreversible).
   */
  accountMissCount?: number;
  /**
   * Human-readable identifier of the Govee gateway this device reaches the
   * cloud through, when it has no own WiFi (BLE→gateway sensors like the H5109
   * pool thermometer behind an H5042). Format `<gateway SKU> (<gateway BLE
   * name>)`, e.g. `H5042 (ihoment_H5042_C0DE)`. Set from the App-API
   * `settings.gatewayInfo`; **set-only, never cleared** once seen (sticky), so
   * a flaky poll that omits it can't churn the object tree. When present the
   * device shows `info.gateway` instead of an always-empty `info.ip`.
   */
  gateway?: string;
  /**
   * The gateway's own device id, straight from `gatewayInfo.device`. Until
   * 2.30.0 only `sku` + `bleName` were used (for the display label) and this was
   * dropped — but it is the only thing that links a battery sensor to the
   * gateway it hangs off, and krobi's rule is that the GATEWAY is the
   * reachability device for anything behind it (2026-09-03).
   */
  gatewayDeviceId?: string;
  /**
   * That gateway itself, where one of Govee's lists names it: `resolveDeviceReachability` reads the device's
   * reachability from it (GV-24). Runtime-only, set by `linkGateways`, never cached.
   */
  gatewayDevice?: GoveeDevice;
  /**
   * The unit this device is set to in the Govee app (account list settings, or a kettle's own report) — the unit of its
   * temperature datapoints (GV-11). Absent while nobody reported it: °C.
   */
  temperatureUnit?: TemperatureUnit;
  /**
   * The unit Govee names beside the value of a target temperature whose capability names none (GV-11). Absent until an
   * answer brought it.
   */
  targetTemperatureUnit?: TemperatureUnit;
  /** What the user added to the measured temperature in the Govee app, in °C (account list settings). */
  temperatureCalibration?: number;
  /** The Govee account has delivered a measured temperature of this device — its datapoint is proven (GV-11). */
  temperatureReported?: boolean;
  /**
   * Timestamp (ms) when device last replied to a LAN-direct probe (multicast
   * discovery or unicast devStatus). Only set by the LAN-Discovery / LAN-Status
   * paths — NOT by MQTT-push (broker buffering risk) and NOT by Cloud caps.
   * Used as the sole truth-source for `info.online` of Lights via the
   * StateManager.syncInfoOnline resolver (90s freshness window).
   */
  lastLanReplyAt?: number;
  /**
   * When this light last answered a devStatus request (in memory only). A
   * discovery reply stamps `lastLanReplyAt` too, so only this one tells how
   * old the light's VALUES are (audit B5).
   */
  lastLanStatusAt?: number;
  /** When the scan path last asked this light for its status (in memory only, audit B5). */
  lastLanStatusAskedAt?: number;
  /**
   * When this device last answered on the LOCAL interface — PERSISTED, unlike
   * `lastLanReplyAt` (which is a live freshness stamp and deliberately dropped
   * on save, see device-manager/cache.ts).
   *
   * Why a second stamp is needed: `lanIp` is re-discovered on every restart, so
   * right after a start every light looks like a cloud-only device for one scan
   * cycle. Deciding "is this LAN-driven?" on `lanIp` would hand those lights to
   * Govee's stale cloud cache in that window — that was exactly the 2.29.0
   * false-green. This stamp survives the restart and answers the question
   * honestly.
   *
   * It expires (LAN_CAPABLE_MEMORY_MS) so a device whose local API the user
   * switches OFF eventually moves to the cloud path instead of staying grey
   * forever.
   */
  lastLanSeenAt?: number;
  /**
   * The writable datapoints this device's own status push has carried
   * (`control.power`, …, `segments` for the AA A5 segment echo) — learned per
   * device and field, kept across restarts. A command to one of them is
   * confirmed only by the push (GV-13); an unlearned one by the clean send.
   */
  pushReports?: string[];
  /** Which channels are available */
  channels: {
    /** LAN UDP reachable */
    lan: boolean;
    /** MQTT connected */
    mqtt: boolean;
    /** Cloud API available */
    cloud: boolean;
  };
}

/**
 * Where a piece of Govee's reachability evidence came from: the device's own status push and an explicit `online`
 * packet over the account broker, the 2-minute account list of the App-API, the cloud state read (`/device/state`) and
 * the OpenAPI event push.
 */
export type ReachabilitySource = "devicePush" | "accountOnline" | "appList" | "stateRead" | "cloudEvent";

/** A reading as evidence: when it was measured and until when it counts as fresh (both ms epoch). */
export interface FreshReading {
  /** When it was measured */
  at: number;
  /** Until when it counts */
  until: number;
}

/** Current device state */
export interface DeviceState {
  /** Whether device is reachable */
  online: boolean;
  /**
   * What Govee itself last SAID about reachability — an explicit `online`
   * capability and nothing else (`applyOnlineCap`: cloud state read, App-API
   * poll, OpenAPI-MQTT event). `undefined` means Govee has never made that
   * statement for this device.
   *
   * The distinction matters because "Govee says offline" and "nobody ever said
   * anything" must not resolve to the same marker. Lives in `state` (not on the
   * device) so it is runtime-only and never reaches the cache.
   *
   * Strictly separate from {@link cloudLivenessAt}: a statement and the mere
   * arrival of a packet used to share this one slot, so whichever came LAST
   * won. An event arriving seconds after Govee reported `online:false`
   * overwrote that `false` with `true` for the next 30 minutes — exactly the
   * precedence the architecture doc has always claimed to enforce ("an explicit
   * report beats the mere arrival of a packet") and did not.
   */
  cloudReportedOnline?: boolean;
  /**
   * Who wrote {@link cloudReportedOnline} last. The slot has more writers than its name says: besides an explicit
   * `online` capability (`applyOnlineCap`) every packet of the account push lands here, also a status packet that says
   * nothing about reachability (`parseMqttStateUpdate`). The diagnostics report used to name the slot, not the writer,
   * and called a device's own status push "Govee reported it explicitly" (#56/#57, 2026-10-18). Runtime-only.
   */
  cloudReportedBy?: ReachabilitySource;
  /**
   * When that report was heard. Evidence has to be able to grow old: without a
   * timestamp a device that said "online" once would read as reachable forever,
   * sitting unplugged in a drawer. Renewed by the account push, by the 2-minute
   * account list where the device cannot be asked itself (GV-09), and by the reachability refresh
   * ({@link DeviceManager.refreshExpiringReachability}) — which is the only
   * renewer that needs no account credentials.
   */
  cloudReportedOnlineAt?: number;
  /**
   * When Govee last delivered anything at all FOR this device — a reading, an
   * event, a capability list — without saying whether it is reachable.
   *
   * That arrival is real evidence: the payload exists because the device spoke.
   * It is weaker than a report, though, and only ever positive — there is no
   * "silence means offline" here, silence is simply the stamp growing old. Kept
   * apart from {@link cloudReportedOnline} so an explicit `offline` can no
   * longer be undone by the next packet that happens to arrive.
   *
   * Runtime-only, like the two above.
   */
  cloudLivenessAt?: number;
  /** Who delivered the payload behind {@link cloudLivenessAt}. Runtime-only. */
  cloudLivenessBy?: ReachabilitySource;
  /**
   * When the device ITSELF last pushed a status packet over the account broker
   * — its own voice, as opposed to what Govee's lists say about it. Dated by
   * the packet's transaction stamp where it carries one (so a retained replay
   * dates itself old), else by arrival. For the evidence window
   * (`CLOUD_ONLINE_EVIDENCE_TTL_MS`) this holds against a POLLED "offline":
   * Govee's device-list flag is measured to stick (gateway sensors, #18/#31)
   * and to lag (2026-05-13 capture), while a packet from the device cannot lie
   * about the device having spoken. An explicit `cmd:"online"` packet is an
   * event, not a poll, and still wins. Runtime-only, never cached.
   */
  devicePushAt?: number;
  /**
   * At a gateway: the last reading that came through it from a device behind it. It proves the gateway until the
   * reading itself is no longer fresh, whatever the account list says (GV-24). Runtime-only.
   */
  relayedReading?: FreshReading;
  /**
   * At a gateway: what the account list says about it at a device behind it (`gwonline`), and when that was heard (ms
   * epoch). It counts only while nothing is known about the gateway itself. Runtime-only.
   */
  relayedReport?: { online: boolean; at: number };
  /** At a gateway: whether the last account list carried it. Runtime-only. */
  inAccountList?: boolean;
  /**
   * At a device whose gateway the adapter does not know: what the account list says there about the gateway
   * (`gwonline`). `undefined` where Govee never said it. Runtime-only.
   */
  gatewayReportedOnline?: boolean;
  /** When that was heard. It grows old like every other evidence. */
  gatewayReportedAt?: number;
  /** At such a device: its own last reading, which outranks a `gwonline` of false. Runtime-only. */
  ownReading?: FreshReading;
  /**
   * No cloud path right now: the Cloud REST is not reachable and the account broker is not connected (GV-16). Set by
   * the connection rollup (`markCloudPaths`); a device that is not LAN-driven can then be no more than offline.
   */
  noCloudPath?: boolean;
  /** Power on/off */
  power?: boolean;
  /** Brightness 0-100 */
  brightness?: number;
  /** Color as "#RRGGBB" hex string; null while the light is in colour-temperature mode (GV-32) */
  colorRgb?: string | null;
  /** Color temperature in Kelvin; null while the light is in RGB mode (GV-32) */
  colorTemperature?: number | null;
  /** Additional dynamic state values */
  [key: string]: unknown;
}

/**
 * What a state patch CHANGED, for consumers that must act on a transition
 * rather than on the reported value. Carried next to the patch, never inside
 * it: the patch is merged into `device.state` and shows up in diagnostics.
 * Sources that only report changes (account push, cloud merge) pass nothing.
 */
export interface DeviceStateChanges {
  /** `power` differs from what the device reported before (a switch-on or -off). */
  powerFlipped: boolean;
}

/**
 * Normalize device ID — remove colons, lowercase.
 * Returns empty string if input is not a string (defensive against malformed API data).
 *
 * @param id Raw device identifier
 */
export function normalizeDeviceId(id: string): string {
  if (typeof id !== "string") {
    return "";
  }
  return id.replace(/:/g, "").toLowerCase();
}

/**
 * Consistent device label for log lines: always name plus model, e.g.
 * `Wifi Thermometer (H5179)`. Falls back to the bare SKU when no display
 * name is known (or the name IS the SKU) — never produces `H5179 (H5179)`.
 *
 * @param device Anything carrying a display name and a SKU (GoveeDevice, cached entry, …)
 * @param device.name Optional display name (user-assigned or Cloud-provided)
 * @param device.sku Product model
 */
export function deviceLabel(device: { name?: string; sku: string }): string {
  const name = typeof device.name === "string" ? device.name.trim() : "";
  return name && name !== device.sku ? `${name} (${device.sku})` : device.sku;
}

/**
 * Human-readable label for the Govee gateway a device reaches the cloud
 * through, derived from the App-API `settings.gatewayInfo`. Returns
 * `<SKU> (<BLE name>)`, or just the SKU when no BLE name is present, or
 * `undefined` when there is no usable gateway SKU — the caller then leaves the
 * device on the normal `info.ip` path and never creates an `info.gateway` with
 * a garbage value. Auth secrets (`secretCode`, `topic`) are deliberately ignored.
 *
 * @param gatewayInfo The `gatewayInfo` object from the App-API device settings
 */
export function formatGatewayLabel(gatewayInfo: { sku?: unknown; bleName?: unknown } | undefined): string | undefined {
  if (!gatewayInfo || typeof gatewayInfo !== "object") {
    return undefined;
  }
  const sku = typeof gatewayInfo.sku === "string" ? gatewayInfo.sku.trim() : "";
  if (!sku) {
    return undefined;
  }
  const bleName = typeof gatewayInfo.bleName === "string" ? gatewayInfo.bleName.trim() : "";
  return bleName ? `${sku} (${bleName})` : sku;
}

/**
 * `.catch` handler for a best-effort write on an event path (a state write, a
 * dropdown reset, a marker refresh). The write is allowed to fail — the state
 * may have been deleted out-of-band, the database may be going down — but the
 * failure stays visible on the debug log instead of vanishing in an empty
 * catch, so a "the adapter ignored my value" report can be traced.
 *
 * @param log Adapter logger
 * @param context What was being written, for the debug line
 */
export function logRejected(log: ioBroker.Logger, context: string): (e: unknown) => void {
  return e => log.debug(`${context}: ${errText(e)}`);
}

/**
 * Mask a secret for safe logging. Reveals only a short leading fragment so a
 * log line stays recognizable without exposing the value. Credential-bearing
 * strings (API key topic, tokens) must pass through this before they ever
 * reach a log line — a raw secret in a log the user later pastes publicly is a
 * real exposure (H1).
 *
 * @param secret The sensitive string to mask
 */
export function maskSecret(secret: string): string {
  if (typeof secret !== "string" || secret.length <= 4) {
    return "***";
  }
  return `${secret.slice(0, 4)}***`;
}

/**
 * Coerce an unknown value to a finite number. Returns null for NaN, Infinity,
 * non-numeric strings, objects, etc. Use at API boundaries where external
 * payloads might send numbers as strings, or send malformed values.
 *
 * Strings that contain a finite number are accepted (Govee occasionally sends
 * `brightness: "50"` instead of `brightness: 50`).
 *
 * @param raw Unknown input
 */
export function coerceFiniteNumber(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * On, off, or null for anything that says neither — Govee delivers a switch as
 * a boolean, as 0/1 and as text, a user's script writes the same forms.
 *
 * @param raw Unknown input
 */
export function coerceSwitch(raw: unknown): boolean | null {
  if (raw === true || raw === 1 || raw === "1" || raw === "true") {
    return true;
  }
  return raw === false || raw === 0 || raw === "0" || raw === "false" ? false : null;
}

/**
 * A written switch value. ioBroker does not convert a value to the datapoint's
 * type: a script or a visualisation may write "false" or 0, and as a plain
 * truth test the text "false" would switch ON. Anything that is neither on nor
 * off is refused, never guessed.
 *
 * @param raw The written value
 * @throws {Error} When it is neither
 */
export function readSwitch(raw: unknown): boolean {
  const on = coerceSwitch(raw);
  if (on === null) {
    throw new Error(`${JSON.stringify(raw)} is neither on nor off`);
  }
  return on;
}

/**
 * A colour as a device report carries it (`{ r, g, b }`, over the LAN and over
 * the account alike). Null unless all three channels are numbers — a colour
 * with a gap is no colour.
 *
 * @param raw Unknown input
 */
export function coerceRgb(raw: unknown): { r: number; g: number; b: number } | null {
  const color = raw as { r?: unknown; g?: unknown; b?: unknown } | null | undefined;
  const r = coerceFiniteNumber(color?.r);
  const g = coerceFiniteNumber(color?.g);
  const b = coerceFiniteNumber(color?.b);
  return r === null || g === null || b === null ? null : { r, g, b };
}

/**
 * Event message from the OpenAPI-MQTT broker (mqtt.openapi.govee.com:8883).
 * Govee pushes one of these per device-capability state change — primarily
 * appliance events like lackWater, iceFull, bodyAppeared.
 */
export interface OpenApiMqttEvent {
  /** Product model */
  sku: string;
  /** Device identifier */
  device: string;
  /** Event capabilities (typically a single event entry) */
  capabilities: CloudStateCapability[];
}

/**
 * Timer/callback interface for helper classes. Declared with function-property
 * syntax (`setTimeout: (...) => ...`) rather than method syntax: stricter
 * parameter variance for a dependency-injection surface, and it keeps the
 * repo-checker's plain-timer regex off the interface method names. The real
 * scheduling still goes through the injected `this.setTimeout` etc., which the
 * regex correctly ignores (preceded by a dot).
 */
export interface TimerAdapter {
  /** Create a repeating interval timer */
  setInterval: (callback: () => void, ms: number) => ioBroker.Interval | undefined;
  /** Clear a repeating interval timer */
  clearInterval: (timer: ioBroker.Interval) => void;
  /** Create a one-shot timeout timer */
  setTimeout: (callback: () => void, ms: number) => ioBroker.Timeout | undefined;
  /** Clear a one-shot timeout timer (ioBroker's own signature: undefined clears nothing) */
  clearTimeout: (timer: ioBroker.Timeout | undefined) => void;
  /** Async delay that gets cancelled on adapter unload */
  delay: (ms: number) => Promise<void>;
}

/** The four basic control kinds, spelled as their camelCase cloud instance. */
export type ControlKind = "power" | "brightness" | "colorRgb" | "colorTemperature";

/**
 * Canonical predicate: does a raw Govee capability match a basic control kind?
 * Single source of truth for the group-intersection check (capability-mapper
 * `memberHasControlState`, keyed on snake_case state-ids) and command routing
 * (`CommandRouter.findCapabilityForCommand`, keyed on camelCase command tokens).
 * A duplicated copy of this shape-match drifted at the B2 rename and broke
 * cloud-only group colour control — lives here (types.ts has no adapter-core/i18n
 * imports) so both callers share one copy. Exact `shortType` match (not
 * `endsWith`) → `segment_color_setting` never counts as a colour cap.
 *
 * @param cap Raw capability (type/instance may be non-string / missing)
 * @param kind Control kind to test for
 */
export function capMatchesControl(
  cap: { type?: unknown; instance?: unknown } | null | undefined,
  kind: ControlKind,
): boolean {
  if (!cap || typeof cap.type !== "string" || typeof cap.instance !== "string") {
    return false;
  }
  const shortType = cap.type.replace("devices.capabilities.", "");
  const inst = cap.instance;
  switch (kind) {
    case "power":
      return shortType === "on_off";
    case "brightness":
      return shortType === "range" && inst.toLowerCase().includes("brightness");
    case "colorRgb":
      return shortType === "color_setting" && inst === "colorRgb";
    case "colorTemperature":
      return shortType === "color_setting" && inst.includes("colorTem");
  }
}

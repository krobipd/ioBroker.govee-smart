import * as crypto from "node:crypto";
import * as mqtt from "mqtt";
import { httpsRequest, type HttpsRequestFn } from "./http-client";
import { GOVEE_APP_BASE_URL, buildGoveeAppHeaders, deriveGoveeClientId } from "./govee-constants";
import {
  MQTT_LOGIN_WINDOW_MS,
  MQTT_MAX_AUTH_FAILURES,
  MQTT_MAX_LOGINS_PER_WINDOW,
  MQTT_REFRESH_RETRY_MS,
  VERIFICATION_REQUEST_THROTTLE_MS,
  clampTimerMs,
  tokenTtlSeconds,
} from "./timing-constants";
import { readPkcs12 } from "./pkcs12";
import { littleEndianIpv4 } from "./ipv4";
import {
  BROKER_PORT,
  brokerLimitsOf,
  MQTT_MAX_MESSAGE_BYTES,
  ReconnectingMqttClient,
  type BrokerLimits,
  type MqttConnectFn,
} from "./reconnecting-mqtt-client";
import {
  type GoveeIotKeyResponse,
  type GoveeLoginResponse,
  type MqttStatusUpdate,
  type PersistedMqttCredentials,
  type TimerAdapter,
  errText,
  maskSecret,
} from "./types";
import { classifyError, logCallFailure, type ErrorCategory } from "./error-category";
import { LogOnce } from "./log-once";

const LOGIN_URL = `${GOVEE_APP_BASE_URL}/account/rest/account/v2/login`;
const IOT_KEY_URL = `${GOVEE_APP_BASE_URL}/app/v1/account/iot/key`;
const VERIFICATION_URL = `${GOVEE_APP_BASE_URL}/account/rest/account/v1/verification`;

/** Amazon Root CA 1 — required for AWS IoT Core TLS */
const AMAZON_ROOT_CA1 = `-----BEGIN CERTIFICATE-----
MIIDQTCCAimgAwIBAgITBmyfz5m/jAo54vB4ikPmljZbyjANBgkqhkiG9w0BAQsF
ADA5MQswCQYDVQQGEwJVUzEPMA0GA1UEChMGQW1hem9uMRkwFwYDVQQDExBBbWF6
b24gUm9vdCBDQSAxMB4XDTE1MDUyNjAwMDAwMFoXDTM4MDExNzAwMDAwMFowOTEL
MAkGA1UEBhMCVVMxDzANBgNVBAoTBkFtYXpvbjEZMBcGA1UEAxMQQW1hem9uIFJv
b3QgQ0EgMTCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBALJ4gHHKeNXj
ca9HgFB0fW7Y14h29Jlo91ghYPl0hAEvrAIthtOgQ3pOsqTQNroBvo3bSMgHFzZM
9O6II8c+6zf1tRn4SWiw3te5djgdYZ6k/oI2peVKVuRF4fn9tBb6dNqcmzU5L/qw
IFAGbHrQgLKm+a/sRxmPUDgH3KKHOVj4utWp+UhnMJbulHheb4mjUcAwhmahRWa6
VOujw5H5SNz/0egwLX0tdHA114gk957EWW67c4cX8jJGKLhD+rcdqsq08p8kDi1L
93FcXmn/6pUCyziKrlA4b9v7LWIbxcceVOF34GfID5yHI9Y/QCB/IIDEgEw+OyQm
jgSubJrIqg0CAwEAAaNCMEAwDwYDVR0TAQH/BAUwAwEB/zAOBgNVHQ8BAf8EBAMC
AYYwHQYDVR0OBBYEFIQYzIU07LwMlJQuCFmcx7IQTgoIMA0GCSqGSIb3DQEBCwUA
A4IBAQCY8jdaQZChGsV2USggNiMOruYou6r4lK5IpDB/G/wkjUu0yKGX9rbxenDI
U5PMCCjjmCXPI6T53iHTfIUJrU6adTrCC2qJeHZERxhlbI1Bjjt/msv0tadQ1wUs
N+gDS63pYaACbvXy8MWy7Vu33PqUXHeeE6V/Uq2V8viTO96LXFvKWlJbYK8U90vv
o/ufQJVtMVT8QtPHRh8jrdkPSHCa2XV4cdFyQzR1bldZwgJcJmApzyMZFo6IQ6XU
5MsI+yMRQ+hDKXJioaldXgjUkK642M4UwtBV8ob2xJNDd2ZhwLnoQdeXeGADbkpy
rqXRfboQnoZsG4q5WTP468SQvvG5
-----END CERTIFICATE-----`;

/** Why Govee turned a login down — the verdict of {@link classifyLoginResponse}. */
export interface LoginVerdict {
  /** Category the reconnect loop, the cap and the log dedup act on. */
  category: ErrorCategory;
  /**
   * A sub-case the connection card names on its own; `loginWindowFull` is the
   * adapter's own pause (the window was full, nothing was sent).
   */
  reason?: "emailNotRegistered" | "accountLocked" | "loginWindowFull";
  /** Sentence for the log and the card. */
  message: string;
}

/**
 * Read a login answer that carries no client (Govee answers HTTP 200 and puts
 * the verdict into `status`/`message`). The ONE place that turns Govee's
 * numeric answer into a category — the connect path and the silent bearer
 * refresh both ask here, and the category travels as a field
 * ({@link LoginRejectedError}), never re-read from the sentence.
 *
 * 454/455 come before everything else: 454 is Govee's "new client, verify
 * once", not a credential error, and must not trip the reject cap.
 *
 * @param resp The login answer without `client`
 * @param codeWasSent A verification code went along with this login
 */
export function classifyLoginResponse(resp: GoveeLoginResponse, codeWasSent: boolean): LoginVerdict {
  const status = typeof resp.status === "number" ? resp.status : 0;
  const apiMsg = typeof resp.message === "string" && resp.message ? resp.message : "unknown error";
  const tag = `(status ${status || "?"})`;
  if (status === 455 || (status === 454 && codeWasSent)) {
    return { category: "VERIFICATION_FAILED", message: `Verification code invalid or expired ${tag}` };
  }
  if (status === 454) {
    return {
      category: "VERIFICATION_PENDING",
      message: `Verification required by Govee — request a code via Adapter settings ${tag}`,
    };
  }
  if (status === 429 || /too many|rate.?limit|frequent|throttl/i.test(apiMsg)) {
    return { category: "RATE_LIMIT", message: `Rate limited by Govee: ${apiMsg} ${tag}` };
  }
  if (status === 451 || /not.*registered/i.test(apiMsg)) {
    return { category: "AUTH", reason: "emailNotRegistered", message: `Login failed: email not registered ${tag}` };
  }
  if (status === 401 || /password|credential|unauthorized/i.test(apiMsg)) {
    return { category: "AUTH", message: `Login failed: ${apiMsg} ${tag}` };
  }
  // Temporarily locked — not a credential error; it counts on the cap like any
  // other rejection, and the card names it.
  if (/abnormal|blocked|suspended|disabled/i.test(apiMsg)) {
    return {
      category: "UNKNOWN",
      reason: "accountLocked",
      message: `Account temporarily locked by Govee: ${apiMsg} ${tag}`,
    };
  }
  return { category: "UNKNOWN", message: `Govee login rejected: ${apiMsg} ${tag}` };
}

/** A login Govee answered and turned down — its verdict travels as fields. */
export class LoginRejectedError extends Error {
  /** Read first by classifyError. */
  readonly category: ErrorCategory;
  /** Sub-case for the connection card. */
  readonly reason: LoginVerdict["reason"];

  /** @param verdict The verdict of {@link classifyLoginResponse} */
  constructor(verdict: LoginVerdict) {
    super(verdict.message);
    this.name = "LoginRejectedError";
    this.category = verdict.category;
    this.reason = verdict.reason;
  }
}

/**
 * The account's login window — every login that reached Govee inside the last
 * {@link MQTT_LOGIN_WINDOW_MS}, successful or not (govee2mqtt #702: ~6
 * successful logins an hour led to a 24 h lock). ONE per account: the live
 * client and the admin "Test login" probe count into the same window, so a
 * user testing repeatedly cannot log in more often than the adapter itself.
 */
export class LoginWindow {
  private times: number[] = [];

  /**
   * Milliseconds until the next login is allowed — 0 while the window has room.
   *
   * @param now Current time in ms
   */
  waitMs(now: number): number {
    this.times = this.times.filter(t => now - t < MQTT_LOGIN_WINDOW_MS);
    if (this.times.length < MQTT_MAX_LOGINS_PER_WINDOW) {
      return 0;
    }
    return this.times[0] + MQTT_LOGIN_WINDOW_MS - now;
  }

  /**
   * Count a login Govee answered.
   *
   * @param now Current time in ms
   */
  note(now: number): void {
    this.times.push(now);
  }
}

/** Callback for MQTT status updates */
export type MqttStatusCallback = (update: MqttStatusUpdate) => void;

/** Callback for MQTT connection state changes */
export type MqttConnectionCallback = (connected: boolean) => void;

/** Callback fired each time the login hands us a fresh bearer token */
export type MqttTokenCallback = (token: string) => void;

/**
 * Govee AWS IoT MQTT client for real-time status and control.
 * Authenticates via Govee account, connects to AWS IoT Core with mutual TLS.
 */
export class GoveeMqttClient extends ReconnectingMqttClient {
  private readonly email: string;
  private readonly password: string;
  private readonly httpsRequestImpl: HttpsRequestFn;
  private readonly mqttConnectImpl: MqttConnectFn;
  private accountTopic = "";
  /**
   * The running number of every message this client sends — status requests and commands share it, like the Govee
   * app's `IotTransactions` (`u_` + ms × 1000 + 1…900, app 7.7.10): two messages of the same millisecond no longer
   * carry the same transaction, so a device's answer names the one message it answers (plan 2026-12-16, phase 1).
   */
  private transactionCount = 0;
  /** The fleet's log rule (`log-once.ts`): a failure is said once per kind; an unreachable broker is a state, not a line. */
  private readonly logOnce: LogOnce;
  /**
   * Told every packet the client could not read — the diagnostics report keeps them (plan G5).
   */
  onUnreadable?: (from: string, raw: string, reason: string) => void;
  private _bearerToken = "";
  private accountId = "";
  /**
   * Stable session UUID, generated once per adapter process.
   * AWS IoT uses the clientId to track connection ownership — reusing the
   * same id on reconnect lets the broker cleanly take over from a stale
   * socket instead of refusing a new connection while the old one lingers.
   */
  private readonly sessionUuid: string = crypto.randomUUID();
  /**
   * Consecutive login attempts that REACHED Govee and were rejected — bad
   * credentials, rate-limit, account-locked, or any other non-success
   * response. Network/timeout failures, where the login POST never reached
   * Govee and so cannot count against the account, deliberately do NOT
   * increment it. Reset to 0 only on a fully successful subscribe. Caps the
   * reconnect loop via {@link reconnectExhausted} so the adapter can't hammer
   * Govee's login endpoint into locking the account (issue #39).
   */
  private authFailCount = 0;
  /** One-shot probe (admin "test login"): never schedule reconnects. */
  private probeMode = false;
  private onStatus: MqttStatusCallback | null = null;
  private onConnection: MqttConnectionCallback | null = null;
  private onToken: MqttTokenCallback | null = null;
  /** Diagnostics hook for the two account calls — see {@link setOnAccountCall}. */
  private onAccountCall: ((endpoint: string, ok: boolean, statusCode?: number, message?: string) => void) | null = null;

  /** Channel label used in reconnect log lines. */
  protected readonly channelLabel = "MQTT";
  /**
   * Diagnostics hook — called for each parsed message with the device id,
   * source topic and either an op.command hex string (BLE bytes) or the
   * raw JSON envelope. The hook is responsible for forwarding to a
   * DiagnosticsCollector if one is set up. v2.9.1: rawJson is always
   * forwarded so state-only pushes (no op.command) are captured too —
   * old shape only fired on op.command BLE strings.
   */
  private onPacket: ((deviceId: string, topic: string, payload: { hex?: string; rawJson?: string }) => void) | null =
    null;

  /** Account-derived client ID (UUIDv5(email)) — stable per account, distinct per user. */
  private readonly clientId: string;

  /** Optional 2FA code — set once after a 454, sent in the next login body, then cleared. */
  private verificationCode: string = "";

  /** Fired after a successful login that consumed a verification code, so the adapter can blank the settings field. */
  private onVerificationConsumed: (() => void) | null = null;

  /** Fired on 454 (pending) or 455 (failed) so the adapter can surface the actionable warning + auto-clear the code on failed. */
  private onVerificationFailed: ((reason: "pending" | "failed") => void) | null = null;

  /** Fired when repeated logins are rejected for bad credentials (not 2FA) so the adapter can surface "check email/password". */
  private onAuthFailed: (() => void) | null = null;

  /**
   * Fired once repeated logins are stopped for a NON-credential reason
   * (rate-limit, account temporarily locked, repeated unexpected rejections)
   * so the adapter can tell the user auto-retries were halted and the account
   * needs checking — distinct from onAuthFailed's "check email/password".
   */
  private onLoginBlocked: (() => void) | null = null;

  /** Persisted credentials from a previous run; null until setPersistedCredentials() is called. */
  private persisted: PersistedMqttCredentials | null = null;
  /** Hook fired after a successful login so the adapter can persist the new credentials. */
  private onCredentialsRefresh: ((creds: PersistedMqttCredentials) => void) | null = null;
  /** Pre-scheduled timer for proactive token refresh (5 min before expiry). */
  private refreshTimer: ioBroker.Timeout | undefined = undefined;
  /**
   * True between calling mqtt.connect() with persisted creds and the first
   * `connect` event. If `close` fires while this is still true, the cached
   * cert/token are invalid — wipe them so the next attempt does a fresh login.
   */
  private persistedAttemptInFlight = false;
  /**
   * Last time `requestVerificationCode` actually issued a request — guards
   * against Govee marking the account as suspicious from rapid-fire user clicks.
   */
  private lastVerificationRequestMs = 0;
  /** The account's login window — shared with the admin probe via {@link useLoginWindow}. */
  private loginWindow = new LoginWindow();
  /** Sub-case of the last rejected login, for the connection card. */
  private lastErrorReason: LoginVerdict["reason"] = undefined;
  /** When the login window has room again (ms) — set with `loginWindowFull`, for the connection card. */
  private lastErrorRetryAt: number | undefined = undefined;
  /** Logins are paused until this time (ms) once the window is full; 0 = not paused. */
  private loginPausedUntil = 0;
  /** Broker host of the current bundle — for the log line, fresh login and reuse alike. */
  private brokerEndpoint = "";
  /** The counterparts of {@link brokerEndpoint}, looked up once per host. */
  private limits: BrokerLimits | undefined = undefined;
  /** Last bearer handed to {@link onToken} — a reuse or refresh with the same token stays quiet. */
  private lastEmittedToken = "";
  /** Consecutive reuse attempts that closed before the broker's CONNACK. */
  private reuseFailures = 0;
  /** The broker rejected the current client's certificate (CONNACK not authorized). */
  private clientAuthRejected = false;
  /** A silent bearer refresh is running — a second trigger waits for it. */
  private refreshInFlight = false;

  /**
   * @param email Govee account email
   * @param password Govee account password
   * @param log ioBroker logger
   * @param timers Timer adapter
   * @param httpsRequestImpl optional DI for tests — default is the real httpsRequest
   * @param mqttConnectImpl optional DI for tests — default is the real mqtt.connect
   */
  constructor(
    email: string,
    password: string,
    log: ioBroker.Logger,
    timers: TimerAdapter,
    httpsRequestImpl: HttpsRequestFn = httpsRequest,
    mqttConnectImpl: MqttConnectFn = mqtt.connect,
  ) {
    super(log, timers);
    this.logOnce = new LogOnce(log);
    this.email = email;
    this.password = password;
    this.httpsRequestImpl = httpsRequestImpl;
    this.mqttConnectImpl = mqttConnectImpl;
    this.clientId = deriveGoveeClientId(email);
  }

  /**
   * Set the optional 2FA verification code. Empty string clears it.
   *
   * @param code Code from the Govee verification email
   */
  setVerificationCode(code: string): void {
    this.verificationCode = (code ?? "").trim();
  }

  /**
   * Hook called when a login successfully consumed a verification code.
   * Adapter wires this to clear the settings field.
   *
   * @param cb Callback
   */
  setOnVerificationConsumed(cb: (() => void) | null): void {
    this.onVerificationConsumed = cb;
  }

  /**
   * Hook called when Govee returned 454 (pending) or 455 (failed). Reason
   * lets the adapter clear the settings field on `failed` and prompt the
   * user to request a code on `pending`.
   *
   * @param cb Callback
   */
  setOnVerificationFailed(cb: ((reason: "pending" | "failed") => void) | null): void {
    this.onVerificationFailed = cb;
  }

  /**
   * Hook called once repeated logins are rejected for bad credentials (not
   * 2FA) — lets the adapter surface a "check email/password" actionable problem.
   *
   * @param cb Callback
   */
  setOnAuthFailed(cb: (() => void) | null): void {
    this.onAuthFailed = cb;
  }

  /**
   * Hook called once the login is stopped after repeated Govee-reaching
   * rejections that are NOT plain bad credentials (rate-limit / account
   * locked / repeated unexpected errors). Lets the adapter surface a
   * "retries stopped, check the account, restart" actionable problem.
   *
   * @param cb Callback
   */
  setOnLoginBlocked(cb: (() => void) | null): void {
    this.onLoginBlocked = cb;
  }

  /**
   * Hook that reports the outcome of the two account calls (login, IoT key) to
   * the diagnostics report.
   *
   * Both were invisible in the report until 2.30.0, although two of the issues
   * filed so far are exactly about them ("email not registered with Govee",
   * "too many logins — account blocked"): the report showed a missing MQTT
   * channel and no reason at all. NEVER carries credentials — endpoint, status
   * code and Govee's own message are enough to tell the cases apart.
   *
   * @param cb Callback receiving (endpoint, ok, statusCode, message)
   */
  setOnAccountCall(cb: ((endpoint: string, ok: boolean, statusCode?: number, message?: string) => void) | null): void {
    this.onAccountCall = cb;
  }

  /** Bearer token from login — available after connect, used for undocumented API */
  get token(): string {
    return this._bearerToken;
  }

  /**
   * The transaction of the next message: `v_` + the send time in ms + a three-digit running number 001…999 that
   * wraps — the form `readDevicePushAt` dates (`<x>_<13 digits ms><more digits>`).
   *
   * @param now Send time in ms
   */
  private nextTransaction(now: number): string {
    this.transactionCount = (this.transactionCount % 999) + 1;
    return `v_${now}${String(this.transactionCount).padStart(3, "0")}`;
  }

  /**
   * Ask a device for its status over the account broker — what the Govee app
   * does when it opens, and what govee2mqtt sends: a publish on the device's
   * own topic (`settings.topic` of the account list, already `GD/…`). The
   * device answers on the account topic with an ordinary `status` packet
   * carrying THIS request's `v_` transaction (measured 2026-09-22: 903 ms on
   * an H61D5; an unplugged H70C5 stayed silent for 25 s) — the same packet the
   * push path already reads, so the answer stamps `devicePushAt` and holds
   * against the account list's stuck `online:false` (issue #47). Payload as
   * govee2mqtt: `cmdVersion 2`, `type 0`, QoS 0 — the transaction with its own running number (`nextTransaction`).
   *
   * @param deviceTopic The device's publish topic from the account list
   * @param now Request time in ms — becomes the transaction stamp
   * @param cmdVersion Protocol version of the request — 2 for every measured
   *   device, 1 where the catalog's `statusCmdVersion` quirk says so (H6121)
   * @returns false when the broker is not connected or its write window is full (nothing sent)
   */
  requestStatus(deviceTopic: string, now: number = Date.now(), cmdVersion: 1 | 2 = 2): boolean {
    const client = this.client;
    if (!client || !this.connected || !this.writeFits()) {
      return false;
    }
    // homebridge-govee (lib/connection/aws.js) adds the account topic to every
    // status request, and so does the AWS IoT protocol reference;
    // govee2mqtt sends it without. With it, a model that expects the field is
    // not left silent — without it, the measured H61D5 answered as well.
    const msg: Record<string, unknown> = { cmd: "status", cmdVersion, transaction: this.nextTransaction(now), type: 0 };
    if (this.accountTopic) {
      msg.accountTopic = this.accountTopic;
    }
    const payload = JSON.stringify({ msg });
    client.publish(deviceTopic, payload, { qos: 0 }, (err?: Error) => {
      if (err) {
        this.log.debug(`MQTT status request to ${deviceTopic.slice(0, 6)}… failed: ${errText(err)}`);
      }
    });
    // the publish counts from its send — the stamp comes right after it (call-gate.ts)
    this.countWrite();
    return true;
  }

  /**
   * Send a light command over the account broker (K18) — the way the Govee app
   * controls a device: a publish on the device's own topic with `cmdVersion 0`,
   * `type 1`, its own transaction (`nextTransaction`) and the account topic, QoS 0. The app puts the account
   * topic into every command (govee2mqtt #105, an Android capture), so does
   * homebridge-govee (`lib/connection/aws.js`); an older device ignores a command
   * without it (#64). The broker gives no receipt; only the device's status
   * packet on the account topic says it took the command (GV-13).
   *
   * @param deviceTopic The device's publish topic from the account list
   * @param cmd Govee's command word (`turn`, `brightness`, `colorwc`)
   * @param data The command's data object
   * @param now Send time in ms — becomes the transaction stamp
   * @returns the message's transaction — the device's answer names it; false when the broker is not connected or its
   *   write window is full (nothing sent)
   */
  publishCommand(
    deviceTopic: string,
    cmd: string,
    data: Record<string, unknown>,
    now: number = Date.now(),
  ): string | false {
    const client = this.client;
    if (!client || !this.connected || !this.writeFits()) {
      return false;
    }
    const transaction = this.nextTransaction(now);
    const msg: Record<string, unknown> = { cmd, data, cmdVersion: 0, transaction, type: 1 };
    if (this.accountTopic) {
      msg.accountTopic = this.accountTopic;
    }
    const payload = JSON.stringify({ msg });
    client.publish(deviceTopic, payload, { qos: 0 }, (err?: Error) => {
      if (err) {
        this.log.debug(`MQTT command ${cmd} to ${deviceTopic.slice(0, 6)}… failed: ${errText(err)}`);
      }
    });
    // the publish counts from its send — the stamp comes right after it (call-gate.ts)
    this.countWrite();
    return transaction;
  }

  /**
   * Why the broker is not connected, as a key for the diagnostics report (no fixed text there): `loginsStopped` once the
   * reject cap stopped the reconnect loop, `loginPaused` while the login window is full, else the category of the last
   * error; null while connected or before any error. The same cases {@link getFailureReason} words for the log.
   */
  getFailureKey(): string | null {
    if (this.connected) {
      return null;
    }
    if (this.authFailCount >= MQTT_MAX_AUTH_FAILURES) {
      return "loginsStopped";
    }
    if (this.loginPausedUntil > Date.now()) {
      return "loginPaused";
    }
    return this.lastErrorCategory ?? null;
  }

  /**
   * Short user-facing reason for "MQTT not connected", or null if the
   * client has never seen an error. Used by the adapter ready-summary
   * to give a concrete message instead of "still pending".
   */
  getFailureReason(): string | null {
    if (this.connected) {
      return null;
    }
    // Once the reject-cap is hit the reconnect loop is stopped for good — the
    // "…will retry" wordings below would be a lie. Report the stopped state
    // (the ready-summary reads this string).
    if (this.authFailCount >= MQTT_MAX_AUTH_FAILURES) {
      return this.lastErrorCategory === "AUTH"
        ? "login rejected — check email/password"
        : "login retries stopped — Govee rejected repeatedly (account may be locked); check the account, then restart";
    }
    if (this.loginPausedUntil > Date.now()) {
      return "too many logins within an hour — paused to protect the Govee account, resumes by itself";
    }
    switch (this.lastErrorCategory) {
      case "VERIFICATION_PENDING":
        return "Govee asked for verification — request a code in adapter settings";
      case "VERIFICATION_FAILED":
        return "verification code rejected — request a fresh code";
      case "AUTH":
        return "login failed (will retry)";
      case "RATE_LIMIT":
        return "rate-limited by Govee — will retry";
      case "NETWORK":
        return "cannot reach Govee servers — will retry";
      case "TIMEOUT":
        return "connection timeout — will retry";
      case "UNKNOWN":
        return "login rejected — see earlier log";
      case null:
      default:
        return null;
    }
  }

  /**
   * Category + raw message of the last connect()/login failure — null while
   * connected or before any failure. connect() itself never rejects (every
   * failure path ends in a classified return/reconnect), so probes like the
   * admin "test login" button MUST read the outcome from here instead of a
   * try/catch around connect().
   */
  getLastError(): {
    category: ErrorCategory;
    message: string;
    reason?: LoginVerdict["reason"];
    retryAt?: number;
  } | null {
    if (this.connected || !this.lastErrorCategory) {
      return null;
    }
    return {
      category: this.lastErrorCategory,
      message: this.lastErrorMessage ?? "",
      reason: this.lastErrorReason,
      retryAt: this.lastErrorRetryAt,
    };
  }

  /**
   * Probe mode: never schedule a reconnect. The admin "test login" probe is a
   * one-shot — without this, a transient/auth failure arms the backoff timer
   * and the probe can fire a SECOND login against Govee before its finally
   * block disconnects.
   */
  enableProbeMode(): void {
    this.probeMode = true;
  }

  /**
   * Count logins into the account's shared window instead of a private one —
   * the live client and every admin probe of the same account use one.
   *
   * @param window The account's login window
   */
  useLoginWindow(window: LoginWindow): void {
    this.loginWindow = window;
  }

  /**
   * Hand the client persisted credentials from a previous successful login.
   * If the bearer token is not yet expired, the next connect() will skip the
   * full login flow and try MQTT with the stored cert directly.
   *
   * @param creds Persisted credentials, or null to clear
   */
  setPersistedCredentials(creds: PersistedMqttCredentials | null): void {
    this.persisted = creds;
  }

  /**
   * Fired after a successful login so the adapter can write the bundle to
   * `encryptedNative`/`native`. Includes the (potentially refreshed) TTL.
   *
   * @param cb Callback
   */
  setOnCredentialsRefresh(cb: ((creds: PersistedMqttCredentials) => void) | null): void {
    this.onCredentialsRefresh = cb;
  }

  /**
   * Connect to Govee MQTT.
   * Flow: Login → Get IoT Key → Extract certs from P12 → Connect MQTT
   *
   * @param onStatus Called on device status updates
   * @param onConnection Called on connection state changes
   * @param onToken Called with every fresh bearer token (initial + each reconnect-login)
   */
  async connect(
    onStatus: MqttStatusCallback,
    onConnection: MqttConnectionCallback,
    onToken?: MqttTokenCallback,
  ): Promise<void> {
    this.onStatus = onStatus;
    this.onConnection = onConnection;
    if (onToken) {
      this.onToken = onToken;
    }

    try {
      // Step 0: Try the persisted credentials first. If the cached bearer
      // token is still inside its TTL and the stored P12 cert lets us connect,
      // skip the full login flow — that avoids spamming the user's email
      // with a 2FA verification request on every adapter restart.
      if (this.tryPersistedReuse()) {
        return;
      }

      // Step 1: Login — at most MQTT_MAX_LOGINS_PER_WINDOW per window, a
      // successful one counts as much as a rejected one (issue #39 class).
      const waitMs = this.loginWaitMs(Date.now());
      if (waitMs > 0) {
        this.pauseLogins(waitMs);
        return;
      }
      const codeWasSent = (this.verificationCode ?? "").trim().length > 0;
      const loginResp = await this.login();
      // Counted once Govee ANSWERED — a POST that failed on the network never
      // reached the account and must not use up the window.
      this.noteLogin(Date.now());
      if (!loginResp.client) {
        // Dump the full response body (capped) so a bug report with
        // debug log shows exactly what Govee returned — useful when
        // they change error semantics or add new status codes.
        this.log.debug(`MQTT login error response body: ${JSON.stringify(loginResp).slice(0, 300)}`);
        throw new LoginRejectedError(classifyLoginResponse(loginResp, codeWasSent));
      }
      // Login OK — if a verification code was used, signal the adapter to
      // clear the settings field AND clear the in-memory copy so a
      // subsequent reconnect-login doesn't replay a now-consumed code (Govee
      // would reject it as `Verification code invalid` and trip the
      // VERIFICATION_FAILED branch unnecessarily).
      if (codeWasSent) {
        this.verificationCode = "";
        this.onVerificationConsumed?.();
      }
      // H11 — login-response validation. Govee sends accountId + topic on a
      // successful login. If either is missing the clientId would be
      // `AP/undefined/<uuid>` and the Govee broker rejects with an unclear
      // disconnect. Validate early with a clear error.
      const accIdRaw = loginResp.client.accountId;
      if (typeof accIdRaw !== "string" && typeof accIdRaw !== "number") {
        throw new Error(`Login response missing accountId (got ${typeof accIdRaw})`);
      }
      const topicRaw = loginResp.client.topic;
      if (typeof topicRaw !== "string" || topicRaw.length === 0) {
        throw new Error(`Login response missing account topic (got ${typeof topicRaw})`);
      }
      this._bearerToken = loginResp.client.token;
      this.accountId = String(accIdRaw);
      this.accountTopic = topicRaw;
      // Notify dependents (e.g. api-client for authenticated library endpoints)
      // so they don't keep a stale token after a long-delay reconnect.
      this.emitToken(this._bearerToken);

      // Bail if the adapter unloaded while login was in flight — otherwise we'd
      // keep going and open a live TLS socket after onUnload (L12).
      if (this.disposed) {
        return;
      }

      // Step 2: Get IoT credentials
      const iotResp = await this.getIotKey();
      if (!iotResp.data?.endpoint) {
        throw new Error("IoT key response missing endpoint/certificate data");
      }
      const { endpoint, p12, p12Pass } = iotResp.data;

      // Same guard before the socket actually opens — getIotKey is another await
      // during which onUnload can fire (L12).
      if (this.disposed) {
        return;
      }

      // Step 3: Extract key + cert from P12
      const { key, cert, ca } = this.extractCertsFromP12(p12, p12Pass);

      // Persist the fresh credentials so the next adapter restart skips this
      // whole login dance (and avoids the 2FA email storm). TTL comes from
      // Govee — `token_expire_cycle` (snake) or `tokenExpireCycle` (camel),
      // depending on the response variant. 1h fallback if Govee sends nothing.
      const ttlSec = tokenTtlSeconds(loginResp.client.token_expire_cycle ?? loginResp.client.tokenExpireCycle);
      const expiresAt = Date.now() + ttlSec * 1000;
      this.rememberCredentials({
        bearerToken: this._bearerToken,
        iotEndpoint: endpoint,
        p12Cert: p12,
        p12Pass,
        accountId: this.accountId,
        accountTopic: this.accountTopic,
        tokenExpiresAt: expiresAt,
      });
      this.scheduleProactiveRefresh(expiresAt);

      // Step 4: Connect MQTT with mutual TLS
      this.brokerEndpoint = endpoint;
      this.openAccountBroker(endpoint, this.accountId, { key, cert, ca });
    } catch (err) {
      // State sync: a connect() throw = not connected, regardless of error type
      this.onConnection?.(false);
      if (!this.recordFailure(err, "MQTT connection failed")) {
        this.scheduleReconnect();
      }
    }
  }

  /**
   * The one bookkeeping for a failed login or connect — the connect path and
   * the silent bearer refresh both end here, so a rejection counts the same
   * whichever of them met it (until 3.0.1 the refresh counted nothing: after a
   * password change it logged in and was turned down three times an hour for
   * as long as the certificate lasted, and nobody was told).
   *
   * Verification (454/455) pauses the retries until the user enters a code
   * (the settings save restarts the adapter) and never counts — 454 is Govee's
   * "new client, verify once". Every other rejection that REACHED Govee counts
   * on the #39 cap; only NETWORK/TIMEOUT, where the request never reached the
   * account, retry freely. The counter is reset EXCLUSIVELY on a successful
   * subscribe (attachClientHandlers), so an alternating reject / network-blip
   * pattern still climbs to the cap. Verification and a reached cap are
   * surfaced once through the actionable-problems registry (main.ts) — only a
   * debug trail here, so the user does not see the same problem twice (C8).
   *
   * @param err The failure
   * @param context Log prefix naming the path that met it
   * @returns true when retrying must stop (verification pending or cap reached)
   */
  private recordFailure(err: unknown, context: string): boolean {
    const category = classifyError(err);
    this.lastErrorMessage = errText(err);
    this.lastErrorReason = err instanceof LoginRejectedError ? err.reason : undefined;
    this.lastErrorRetryAt = undefined;
    if (category === "VERIFICATION_PENDING" || category === "VERIFICATION_FAILED") {
      this.lastErrorCategory = category;
      this.log.debug(`${context}: ${this.lastErrorMessage}`);
      this.onVerificationFailed?.(category === "VERIFICATION_PENDING" ? "pending" : "failed");
      return true;
    }
    if (category !== "NETWORK" && category !== "TIMEOUT") {
      this.authFailCount++;
      if (this.authFailCount >= MQTT_MAX_AUTH_FAILURES) {
        this.lastErrorCategory = category;
        if (category === "AUTH") {
          this.log.debug(`MQTT login rejected after ${this.authFailCount} attempts — check email/password`);
          this.onAuthFailed?.();
        } else {
          this.log.debug(
            `MQTT login stopped after ${this.authFailCount} Govee-reaching rejections (${category}) — account may be locked`,
          );
          this.onLoginBlocked?.();
        }
        return true;
      }
    }
    // Said once per kind, repeats on debug; an unreachable Govee (NETWORK/TIMEOUT) is a state, never a line.
    this.lastErrorCategory = category;
    logCallFailure(this.logOnce, this.log, "mqtt", err, `${context}: ${this.lastErrorMessage}`);
    return false;
  }

  /**
   * Open the account broker with a client certificate — fresh login and cached
   * bundle alike.
   *
   * @param endpoint Broker host from the IoT key
   * @param accountId Account id (part of the client id)
   * @param certs Key, certificate and CA from the P12
   * @param certs.key Private key (PEM)
   * @param certs.cert Client certificate (PEM)
   * @param certs.ca CA certificate (PEM)
   */
  private openAccountBroker(
    endpoint: string,
    accountId: string,
    certs: { key: string; cert: string; ca: string },
  ): void {
    this.clientAuthRejected = false;
    const opened = this.openBroker(this.mqttConnectImpl, `mqtts://${endpoint}:${BROKER_PORT}`, {
      clientId: `AP/${accountId}/${this.sessionUuid}`,
      ...certs,
      protocolVersion: 4,
      keepalive: 60,
      rejectUnauthorized: true,
    });
    if (!opened) {
      // the broker's windows are full (a restart right after a connect) — the backoff waits for room
      this.persistedAttemptInFlight = false;
      this.scheduleReconnect();
      return;
    }
    this.attachClientHandlers();
  }

  /** The declared counterparts of the broker host the IoT key named — undefined before the first one (K18, GV-08). */
  protected brokerLimits(): BrokerLimits | undefined {
    if (!this.brokerEndpoint) {
      return undefined;
    }
    if (this.limits?.host !== this.brokerEndpoint) {
      this.limits = brokerLimitsOf(this.brokerEndpoint);
    }
    return this.limits;
  }

  /** Stop reconnecting after repeated auth failures (check email/password) — or always in probe mode. */
  protected reconnectExhausted(): boolean {
    return this.probeMode || this.authFailCount >= MQTT_MAX_AUTH_FAILURES;
  }

  /** Re-enter the full connect()/login flow when a backoff timer fires. */
  protected reconnect(): void {
    if (this.onStatus && this.onConnection) {
      void this.connect(this.onStatus, this.onConnection);
    }
  }

  /**
   * Clear the proactive-refresh timer on disconnect — the base disconnect()
   * calls this hook. Otherwise the adapter stop would leave it armed and
   * refreshBearerSilently() would fire login calls against a torn-down adapter.
   */
  protected disposeExtras(): void {
    if (this.refreshTimer) {
      this.timers.clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
  }

  /**
   * Parse MQTT status message
   *
   * @param payload Raw MQTT message buffer
   * @param topic   AWS-IoT topic the message arrived on
   */
  private handleMessage(payload: Buffer, topic: string): void {
    // SEC-I2: bound the message size before parsing. TLS is CA-pinned, so this
    // needs a compromised/rogue broker, but dropping a multi-MB payload before
    // JSON.parse + downstream expansion is cheap defence-in-depth (real
    // status/op messages are a few KB; complements the SEC-GC1 segment cap).
    if (payload.length > MQTT_MAX_MESSAGE_BYTES) {
      this.log.debug(`Dropping oversized MQTT message (${payload.length} bytes) from topic ${topic}`);
      return;
    }
    const rawText = payload.toString();
    let update: MqttStatusUpdate;
    try {
      const raw = JSON.parse(rawText) as Record<string, unknown>;

      // Defensive — blind casts would crash downstream if Govee pushes
      // unexpected types. Validate each field before constructing the update.
      const state = raw.state && typeof raw.state === "object" ? (raw.state as MqttStatusUpdate["state"]) : undefined;
      // The sku/device pair usually sits on the envelope, but govee2mqtt
      // (src/service/iot.rs, "The sku can be in a couple of different
      // places(!)") also reads it from `state` — a packet in that shape was
      // dropped here without a trace.
      const inState = (state ?? {}) as Record<string, unknown>;
      const sku = typeof raw.sku === "string" ? raw.sku : typeof inState.sku === "string" ? inState.sku : "";
      const device =
        typeof raw.device === "string" ? raw.device : typeof inState.device === "string" ? inState.device : "";
      const op = raw.op && typeof raw.op === "object" ? (raw.op as MqttStatusUpdate["op"]) : undefined;
      // v2.30.0 — Govee announces reachability in its own packet kind
      // (`cmd:"online"`), which was dropped here until then, so a device with
      // no local API had no reachability evidence at all even though Govee kept
      // telling us (issues #22/#25/#26, #31, #18). The envelope's `pactType`
      // was forwarded alongside it and never read by anything —
      // `readReportedReachability` decides on the field shape, because the
      // account list carries devices without a `pactType`. Not parsed any more;
      // the raw envelope is in the diagnostics buffer either way.
      const cmd = typeof raw.cmd === "string" ? raw.cmd : undefined;
      // The transaction id dates the packet itself (see MqttStatusUpdate.transaction).
      const transaction = typeof raw.transaction === "string" ? raw.transaction : undefined;
      if (!sku && !device) {
        this.log.debug(`MQTT: message without sku/device ignored: ${rawText.slice(0, 200)}`);
        this.onUnreadable?.(topic, rawText, "no sku or device");
        return;
      }
      // The device's address as the account knows it (`lanInfo.addr`, little-endian) — the LAN search asks it directly.
      const lanInfo = raw.lanInfo && typeof raw.lanInfo === "object" ? (raw.lanInfo as Record<string, unknown>) : {};
      const lanAddress = littleEndianIpv4(lanInfo.addr);
      update = { sku, device, cmd, state, op, transaction, ...(lanAddress ? { lanAddress } : {}) };
    } catch {
      this.log.debug(`MQTT: Failed to parse message: ${rawText.slice(0, 200)}`);
      this.onUnreadable?.(topic, rawText, "not JSON");
      return;
    }

    // Hand-over, outside the parse `try`: an exception downstream is not a
    // parse error, and the packet reaches the diagnostics buffer FIRST — a
    // handler that throws would otherwise also erase the one packet that
    // shows why.
    try {
      if (this.onPacket && update.device) {
        // One packet, one entry: the envelope carries its BLE frames in `op.command`. Until 3.2.1 the hook fired once
        // per frame with the whole envelope each time — a status packet with 13 frames stood 13 times in the report,
        // and since every copy differed in its frame, the ring never counted the packet as a repeat (plan G3/R1).
        // The frames go along so they survive an envelope over the size limit.
        const frames = Array.isArray(update.op?.command)
          ? update.op.command.filter((frame): frame is string => typeof frame === "string" && frame.length > 0)
          : [];
        this.onPacket(update.device, topic, {
          ...(frames.length > 0 ? { hex: frames.join(" ") } : {}),
          rawJson: rawText,
        });
      }
      this.onStatus?.(update);
    } catch (e) {
      this.log.debug(`MQTT: status handler failed: ${errText(e)}`);
    }
  }

  /**
   * Register a hook called for every parsed MQTT packet. Used by the
   * adapter to forward op.command hex strings + the raw JSON envelope into
   * the DiagnosticsCollector for the diagnostics report.
   *
   * @param cb Callback receiving (deviceId, topic, {hex?, rawJson?})
   */
  setPacketHook(
    cb: ((deviceId: string, topic: string, payload: { hex?: string; rawJson?: string }) => void) | null,
  ): void {
    this.onPacket = cb;
  }

  /**
   * Reuse path: if a persisted bundle exists and is not expired yet, try
   * MQTT directly with the stored cert. Returns true if a connection was
   * initiated (caller should NOT continue to login).
   *
   * Uses the same ON-event handlers as the full login path — a successful
   * connect publishes `mqttConnected: true` exactly like a fresh login.
   * On failure (cert rejected, token revoked, network) we just return false
   * and the caller falls through to the full login.
   */
  private tryPersistedReuse(): boolean {
    const creds = this.persisted;
    if (!creds || !creds.bearerToken || !creds.iotEndpoint || !creds.p12Cert) {
      return false;
    }
    if (creds.tokenExpiresAt <= Date.now()) {
      return false;
    }
    let extracted;
    try {
      extracted = this.extractCertsFromP12(creds.p12Cert, creds.p12Pass);
    } catch (e) {
      this.log.debug(`Persisted P12 cert unusable: ${errText(e)} — falling back to fresh login`);
      return false;
    }
    this._bearerToken = creds.bearerToken;
    this.accountId = creds.accountId;
    this.accountTopic = creds.accountTopic;
    this.emitToken(this._bearerToken);
    this.log.debug("MQTT: trying cached credentials (no fresh login)");
    this.persistedAttemptInFlight = true;
    this.brokerEndpoint = creds.iotEndpoint;
    this.openAccountBroker(creds.iotEndpoint, creds.accountId, extracted);
    this.scheduleProactiveRefresh(creds.tokenExpiresAt);
    return true;
  }

  /**
   * Attach the standard `connect` / `message` / `error` / `close` handlers
   * to the current `this.client`. Extracted so both paths (fresh login and
   * persisted reuse) share exactly the same event wiring.
   */
  private attachClientHandlers(): void {
    if (!this.client) {
      return;
    }
    this.client.on("connect", () => {
      const wasCached = this.persistedAttemptInFlight;
      this.persistedAttemptInFlight = false;
      this.reuseFailures = 0;
      const broker = this.brokerEndpoint || "?";
      // Account id and topic stay out of the log: users paste debug logs into
      // issues, and the topic is the address of the account's push channel.
      const clientId = this.clientIdLabel();
      const authMode = wasCached ? "cached" : "fresh";
      // CONNACK only — do NOT reset the backoff/fail counters or clear the
      // error category yet. A persistent post-CONNACK subscribe failure must
      // let the backoff climb toward its cap instead of a tight ~5-10s relogin
      // loop (M3). Success handling lives in the onSubscribed callback below.
      this.log.debug(`MQTT connected (CONNACK): broker=${broker} clientId=${clientId} authMode=${authMode}`);
      this.subscribeOrForceClose(
        this.accountTopic,
        () => {
          this.reconnectAttempts = 0;
          this.authFailCount = 0;
          if (this.lastErrorCategory) {
            // One info line only where a loud line came before; a return from an outage is a state.
            const restored = `MQTT connection restored: broker=${broker} clientId=${clientId} authMode=${authMode}`;
            this.logOnce.recovered("mqtt", restored);
            this.lastErrorCategory = null;
          }
          this.lastErrorMessage = null;
          this.log.debug(`MQTT subscribed to account topic: topic=${this.topicLabel()} qos=0`);
          this.onConnection?.(true);
        },
        // Subscribe-fail is rare (AWS-IoT policy mismatch, account flagged) but
        // leaves the TCP connection alive — the base forces a close so the
        // close-handler → scheduleReconnect path runs instead of a silent death.
        msg => this.logOnce.report("mqtt-subscribe", `MQTT subscribe failed: ${msg} — forcing reconnect`),
      );
    });
    this.client.on("message", (topic, payload) => {
      this.handleMessage(payload, topic);
    });
    this.client.on("error", err => {
      // H10 — classify error events, otherwise the user only sees debug. The
      // close-event fallback catches a lot, but not spurious network errors
      // that don't lead to a disconnect.
      if (classifyError(err) === "AUTH") {
        this.clientAuthRejected = true;
      }
      this.lastErrorCategory = logCallFailure(this.logOnce, this.log, "mqtt", err, `MQTT: ${errText(err)}`);
    });
    this.client.on("close", () => {
      this.onConnection?.(false);
      // Cached cert/token failed before producing a single successful
      // connect — assume the bundle is stale (cert revoked, token
      // expired before our TTL guess, account topic changed). Wipe it
      // so scheduleReconnect → connect() falls through to a fresh login.
      // Only a REJECTION retires the bundle: the broker refused the
      // certificate (CONNACK not authorized), or three reuse attempts in a row
      // closed before any CONNACK. A plain network failure keeps it — wiping
      // it there turned every blocked port 8883 into a fresh login per retry.
      if (this.persistedAttemptInFlight) {
        this.persistedAttemptInFlight = false;
        this.reuseFailures++;
        if (this.clientAuthRejected || this.reuseFailures >= 3) {
          this.persisted = null;
          this.reuseFailures = 0;
          this.log.debug("MQTT: cached credentials rejected — falling back to fresh login");
        }
      }
      if (!this.lastErrorCategory) {
        this.lastErrorCategory = "NETWORK";
        this.log.debug("MQTT disconnected — will reconnect");
      }
      this.scheduleReconnect();
    });
  }

  /**
   * Schedule a proactive token refresh 5 minutes before bearer expiry.
   *
   * v2.1.0 disconnect+reconnect was disruptive: it killed the live MQTT
   * session, then triggered a fresh login. If Govee responded with 454
   * (e.g. account flagged for re-verification), the user saw the 2FA
   * warning even though MQTT was previously working — and the
   * disconnect dropped status push for the duration of the re-auth.
   *
   * v2.1.1: silent re-login. We just call /v1/login, save the new
   * bearer + cert (so the next adapter restart skips full login), and
   * let the existing MQTT session keep running. The current cert may
   * stay valid past the bearer's expiry — losing the bearer only
   * affects API-key-less REST calls, not the live MQTT push channel.
   *
   * @param expiresAt ms-timestamp at which the bearer token will be rejected
   */
  private scheduleProactiveRefresh(expiresAt: number): void {
    const refreshAt = expiresAt - 5 * 60 * 1000;
    const delay = refreshAt - Date.now();
    // A bundle reused inside its last five minutes (or one whose lifetime is
    // shorter than that) used to schedule nothing — the bearer then simply
    // expired and every bearer endpoint answered 401 until a reconnect.
    this.armRefresh(delay > 0 ? delay : 60_000 + Math.round(Math.random() * 30_000));
  }

  /**
   * (Re)arm the silent-refresh timer.
   *
   * @param delay Delay in ms (clamped to what a timer accepts)
   */
  private armRefresh(delay: number): void {
    if (this.refreshTimer) {
      this.timers.clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    if (this.disposed) {
      return;
    }
    this.refreshTimer = this.timers.setTimeout(
      () => {
        this.refreshTimer = undefined;
        void this.refreshBearerSilently();
      },
      clampTimerMs(delay, MQTT_REFRESH_RETRY_MS),
    );
  }

  /**
   * Ask for a fresh bearer now — the App API answered 401. Runs the same
   * silent login as the timer (inside the login window), also while the
   * broker is down: the bearer serves the REST calls, not the push channel.
   */
  requestBearerRefresh(): void {
    void this.refreshBearerSilently(true);
  }

  /**
   * Refresh the bearer token without disconnecting MQTT. Called by the
   * proactive-refresh timer and by {@link requestBearerRefresh}. Failures don't
   * disrupt the live session; every failed or skipped attempt is scheduled
   * again (a single declined refresh used to leave the bearer to expire — and
   * with it the App-API list, group members, libraries and snapshot data).
   *
   * @param force Also run while the broker is disconnected (a 401 from the App API)
   */
  private async refreshBearerSilently(force = false): Promise<void> {
    // Bail if the adapter stopped or the reject-cap is already hit: this is a
    // full /login POST, and running it after the storm-cap (issue #39) would
    // bypass the guard.
    if (this.disposed || this.reconnectExhausted()) {
      return;
    }
    if (this.refreshInFlight) {
      return;
    }
    // While the broker is down the reconnect path logs in anyway once the
    // token has expired; keep the timer alive rather than dropping it.
    if (!force && !this.connected) {
      this.armRefresh(MQTT_REFRESH_RETRY_MS);
      return;
    }
    const waitMs = this.loginWaitMs(Date.now());
    if (waitMs > 0) {
      this.armRefresh(waitMs);
      return;
    }
    this.refreshInFlight = true;
    this.log.debug("Proactive MQTT bearer refresh triggered");
    try {
      const codeWasSent = (this.verificationCode ?? "").trim().length > 0;
      const loginResp = await this.login();
      this.noteLogin(Date.now());
      if (!loginResp.client) {
        // Rejected — counted exactly like a rejected connect-login (the live
        // session itself keeps running on its certificate). Verification or a
        // reached cap stop the refresh; anything else is tried again later.
        if (
          !this.recordFailure(
            new LoginRejectedError(classifyLoginResponse(loginResp, codeWasSent)),
            "MQTT bearer refresh rejected",
          )
        ) {
          this.armRefresh(MQTT_REFRESH_RETRY_MS);
        }
        return;
      }
      this._bearerToken = loginResp.client.token;
      this.emitToken(this._bearerToken);
      const ttlSec = tokenTtlSeconds(loginResp.client.token_expire_cycle ?? loginResp.client.tokenExpireCycle);
      const newExpiresAt = Date.now() + ttlSec * 1000;
      // Persist the new bearer + cert so the next restart skips full login.
      // When the IoT-key request fails, the current certificate stays in the
      // bundle with the NEW bearer — otherwise the bundle in memory would keep
      // the old, expiring token.
      let iot: { iotEndpoint: string; p12Cert: string; p12Pass: string } | null = null;
      try {
        const iotResp = await this.getIotKey();
        if (iotResp?.data?.endpoint) {
          iot = { iotEndpoint: iotResp.data.endpoint, p12Cert: iotResp.data.p12, p12Pass: iotResp.data.p12Pass };
        }
      } catch (e) {
        this.log.debug(`Silent IoT-key refresh failed: ${errText(e)}`);
      }
      if (!iot && this.persisted) {
        iot = {
          iotEndpoint: this.persisted.iotEndpoint,
          p12Cert: this.persisted.p12Cert,
          p12Pass: this.persisted.p12Pass,
        };
      }
      if (iot) {
        this.rememberCredentials({
          ...iot,
          bearerToken: this._bearerToken,
          accountId: this.accountId,
          accountTopic: this.accountTopic,
          tokenExpiresAt: newExpiresAt,
        });
      }
      this.scheduleProactiveRefresh(newExpiresAt);
    } catch (e) {
      // Network error / 5xx — the live MQTT session continues.
      this.log.debug(`Silent bearer refresh failed: ${errText(e)} — current session kept, retrying later`);
      this.armRefresh(MQTT_REFRESH_RETRY_MS);
    } finally {
      this.refreshInFlight = false;
    }
  }

  /**
   * Keep a freshly issued bundle — in memory for the next reconnect (until
   * 2.40.0 only the startup bundle was reused, so every reconnect after its
   * expiry, and every reconnect of a first installation, was a full login)
   * and on disk via {@link onCredentialsRefresh} for the next start.
   *
   * @param bundle The bundle of a successful login or refresh
   */
  private rememberCredentials(bundle: PersistedMqttCredentials): void {
    const tokenExpiresAt = Number.isFinite(bundle.tokenExpiresAt)
      ? bundle.tokenExpiresAt
      : Date.now() + tokenTtlSeconds(undefined) * 1000;
    const kept = { ...bundle, tokenExpiresAt };
    this.persisted = kept;
    this.onCredentialsRefresh?.(kept);
  }

  /**
   * Hand a bearer to the dependents — only when it changed.
   *
   * @param token The current bearer
   */
  private emitToken(token: string): void {
    if (!token || token === this.lastEmittedToken) {
      return;
    }
    this.lastEmittedToken = token;
    this.onToken?.(token);
  }

  /**
   * Milliseconds until the next login is allowed — 0 while the window has room.
   *
   * @param now Current time in ms
   */
  private loginWaitMs(now: number): number {
    return this.loginWindow.waitMs(now);
  }

  /**
   * Count a login against the window.
   *
   * @param now Current time in ms
   */
  private noteLogin(now: number): void {
    this.loginWindow.note(now);
  }

  /**
   * The login window is full: no login now, one retry when it has room again.
   * A probe does not wait — it reports the pause as its result.
   *
   * @param waitMs Time until the window has room
   */
  private pauseLogins(waitMs: number): void {
    const until = Date.now() + waitMs;
    if (this.probeMode) {
      this.lastErrorCategory = "RATE_LIMIT";
      this.lastErrorReason = "loginWindowFull";
      this.lastErrorRetryAt = until;
      this.lastErrorMessage = `login window full until ${new Date(until).toISOString()}`;
      this.onConnection?.(false);
      return;
    }
    if (this.loginPausedUntil <= Date.now()) {
      this.log.warn(
        `MQTT: ${MQTT_MAX_LOGINS_PER_WINDOW} Govee logins within an hour — pausing logins until ${new Date(until).toLocaleTimeString()} to protect the account from a lock`,
      );
    }
    this.loginPausedUntil = until;
    this.onConnection?.(false);
    // connect() runs at start and from the reconnect timer, which clears its
    // own handle before calling — no timer is armed here.
    this.reconnectTimer = this.timers.setTimeout(
      () => {
        this.reconnectTimer = undefined;
        if (!this.disposed) {
          this.reconnect();
        }
      },
      clampTimerMs(waitMs, MQTT_LOGIN_WINDOW_MS),
    );
  }

  /** The client id with the account id masked — for log lines. */
  private clientIdLabel(): string {
    return `AP/${maskSecret(this.accountId)}/${this.sessionUuid.slice(0, 8)}`;
  }

  /** The account topic with its id masked — for log lines. */
  private topicLabel(): string {
    const [prefix, rest] = this.accountTopic.split("/", 2);
    return rest ? `${prefix}/${maskSecret(rest)}` : maskSecret(this.accountTopic);
  }

  /** Login to Govee account */
  private async login(): Promise<GoveeLoginResponse> {
    const body: Record<string, string> = {
      email: this.email,
      password: this.password,
      client: this.clientId,
    };
    const code = (this.verificationCode ?? "").trim();
    if (code) {
      body.code = code;
    }
    const result = await this.httpsRequestImpl<GoveeLoginResponse>({
      method: "POST",
      url: LOGIN_URL,
      headers: buildGoveeAppHeaders(this.clientId, { withTimestamp: true }),
      body,
    });
    // Govee answers HTTP 200 even for a rejected login and puts the verdict in
    // the payload — so the status code alone says nothing. Report both.
    this.onAccountCall?.(
      "/account/rest/account/v2/login",
      typeof result.value?.status === "number" ? result.value.status === 200 : !!result.value,
      typeof result.value?.status === "number" ? result.value.status : result.statusCode,
      typeof result.value?.message === "string" ? result.value.message : undefined,
    );
    if (!result.value) {
      throw new Error(
        `Govee login returned no body (status=${result.statusCode}${result.fallback ? `, fallback=${result.fallback}` : ""}${result.bodySnippet ? `, body=${JSON.stringify(result.bodySnippet)}` : ""})`,
      );
    }
    return result.value;
  }

  /**
   * Trigger Govee's verification-code email. Govee sends a one-time code
   * to the account email; the user pastes it into Settings.
   *
   * Status 200 → email queued. The response body is irrelevant for the
   * adapter — Govee may include a tracking token but we don't use it.
   *
   * In-memory throttle of {@link VERIFICATION_REQUEST_THROTTLE_MS} (30 s)
   * mirrors the message-router's user-side throttle but lives here too so
   * other entry points (programmatic restarts, future scripted access)
   * can't bypass it.
   *
   * Throws on non-200, network failure or throttle-block so the caller
   * (onMessage handler) can surface the error to the admin UI.
   */
  async requestVerificationCode(): Promise<void> {
    const now = Date.now();
    const elapsed = now - this.lastVerificationRequestMs;
    if (this.lastVerificationRequestMs > 0 && elapsed < VERIFICATION_REQUEST_THROTTLE_MS) {
      const throttleRemainingSec = Math.ceil((VERIFICATION_REQUEST_THROTTLE_MS - elapsed) / 1000);
      throw new Error(`Verification code request throttled — wait ${throttleRemainingSec}s before retrying.`);
    }
    this.lastVerificationRequestMs = now;
    await this.httpsRequestImpl<unknown>({
      method: "POST",
      url: VERIFICATION_URL,
      headers: buildGoveeAppHeaders(this.clientId, { withTimestamp: true }),
      body: {
        type: 8,
        email: this.email,
      },
    });
  }

  /** Get IoT key (P12 certificate) */
  private async getIotKey(): Promise<GoveeIotKeyResponse> {
    const result = await this.httpsRequestImpl<GoveeIotKeyResponse>({
      method: "GET",
      url: IOT_KEY_URL,
      headers: buildGoveeAppHeaders(this.clientId, { bearer: this._bearerToken }),
    });
    // Second account call — invisible in the report until 2.30.0. A login that
    // succeeds while the key request fails leaves the push channel dead with no
    // trace at all, which reads exactly like "the user never entered an account".
    this.onAccountCall?.(
      "/app/v1/account/iot/key",
      !!result.value,
      result.statusCode,
      result.value ? undefined : "no body",
    );
    if (!result.value) {
      throw new Error(
        `Govee IoT-key request returned no body (status=${result.statusCode}${result.fallback ? `, fallback=${result.fallback}` : ""})`,
      );
    }
    return result.value;
  }

  /**
   * Extract PEM key + cert from PKCS12
   *
   * @param p12Base64 Base64-encoded PKCS12 data
   * @param password PKCS12 password
   */
  private extractCertsFromP12(p12Base64: string, password: string): { key: string; cert: string; ca: string } {
    const { key, cert } = readPkcs12(Buffer.from(p12Base64, "base64"), password);

    // AWS IoT uses Amazon Root CA
    const ca = AMAZON_ROOT_CA1;

    return { key, cert, ca };
  }
}

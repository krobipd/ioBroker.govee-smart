import * as crypto from "node:crypto";
import * as mqtt from "mqtt";
import { OPENAPI_MQTT_MAX_AUTH_FAILURES } from "./timing-constants";
import {
  BROKER_PORT,
  brokerLimitsOf,
  MQTT_MAX_MESSAGE_BYTES,
  ReconnectingMqttClient,
  type BrokerLimits,
} from "./reconnecting-mqtt-client";
import { type OpenApiMqttEvent, type CloudStateCapability, type TimerAdapter, errText, maskSecret } from "./types";
import { classifyError, logCallFailure } from "./error-category";
import { LogOnce } from "./log-once";

const BROKER_HOST = "mqtt.openapi.govee.com";
const BROKER_URL = `mqtts://${BROKER_HOST}:${BROKER_PORT}`;

/** Callback for incoming sensor events */
export type OpenApiEventCallback = (event: OpenApiMqttEvent) => void;

/** Callback for raw MQTT messages (for diagnostics) */
export type OpenApiRawCallback = (rawJson: string) => void;

/** Callback for connection state changes */
export type OpenApiConnectionCallback = (connected: boolean) => void;

/**
 * Govee Cloud-events client for real-time sensor events.
 * Connects to mqtt.openapi.govee.com:8883 using the API key for auth.
 * Receives event capabilities (lackWater, iceFull, bodyAppeared etc.)
 * without consuming Cloud API budget.
 *
 * Reconnect/lifecycle scaffolding (backoff timer, disposed guard,
 * subscribe-fail-forces-close) is inherited from {@link ReconnectingMqttClient}.
 */
export class GoveeOpenapiMqttClient extends ReconnectingMqttClient {
  private readonly apiKey: string;
  /**
   * Stable client ID for the lifetime of the adapter instance. Generated once
   * in the constructor so reconnects keep the same identity — Govee's broker
   * can then take over the previous socket cleanly instead of rejecting the
   * new connection as a duplicate. Reusing Date.now() per connect() created a
   * fresh ID on every reconnect.
   */
  private readonly sessionUuid: string = crypto.randomUUID();
  private topic: string;
  /** Masked form of {@link topic} for logging — never exposes the raw API key (H1). */
  private readonly topicLabel: string;
  /** Consecutive connect/auth failures — caps reconnect via reconnectExhausted(). */
  private connectFailCount = 0;
  private onEvent: OpenApiEventCallback | null = null;
  private onRaw: OpenApiRawCallback | null = null;
  private onConnection: OpenApiConnectionCallback | null = null;

  /** Channel label used in reconnect log lines. */
  protected readonly channelLabel = "Cloud-events";
  /** The broker's connection and write windows in api-limits.json (GV-08). */
  private readonly limits = brokerLimitsOf(BROKER_HOST);
  /** The fleet's log rule (`log-once.ts`): a failure is said once per kind; an unreachable broker is a state, not a line. */
  private readonly logOnce: LogOnce;
  /**
   * Told every packet the client could not read — the diagnostics report keeps them (plan G5).
   */
  onUnreadable?: (from: string, raw: string, reason: string) => void;

  /**
   * @param apiKey Govee Cloud API key (used as username AND password)
   * @param log ioBroker logger
   * @param timers Timer adapter
   */
  constructor(apiKey: string, log: ioBroker.Logger, timers: TimerAdapter) {
    super(log, timers);
    this.logOnce = new LogOnce(log);
    this.apiKey = apiKey;
    this.topic = `GA/${apiKey}`;
    this.topicLabel = `GA/${maskSecret(apiKey)}`;
  }

  /** The broker's declared counterparts (a fixed host). */
  protected brokerLimits(): BrokerLimits {
    return this.limits;
  }

  /** Stop reconnecting once the API key has been rejected too many times. */
  protected reconnectExhausted(): boolean {
    return this.connectFailCount >= OPENAPI_MQTT_MAX_AUTH_FAILURES;
  }

  /** Re-enter connect() with the stored callbacks when a backoff timer fires. */
  protected reconnect(): void {
    if (this.onEvent && this.onConnection) {
      this.connect(this.onEvent, this.onConnection, this.onRaw ?? undefined);
    }
  }

  /**
   * Connect to the Cloud-events broker.
   *
   * @param onEvent Called on incoming sensor events
   * @param onConnection Called on connection state changes
   * @param onRaw Called with raw JSON for diagnostics
   */
  connect(onEvent: OpenApiEventCallback, onConnection: OpenApiConnectionCallback, onRaw?: OpenApiRawCallback): void {
    this.onEvent = onEvent;
    this.onConnection = onConnection;
    this.onRaw = onRaw ?? null;

    try {
      const clientId = `iob_govee_smart_${this.sessionUuid}`;
      const opened = this.openBroker(mqtt.connect, BROKER_URL, {
        username: this.apiKey,
        password: this.apiKey,
        clientId,
        protocolVersion: 4,
        keepalive: 60,
        rejectUnauthorized: true,
      });
      if (!opened) {
        // the broker's windows are full (a restart right after a connect) — the backoff waits for room
        this.scheduleReconnect();
        return;
      }
      const client = this.client!;
      this.log.debug(`Cloud-events connecting: broker=${BROKER_URL} clientId=${clientId} authMode=apiKey`);
      client.on("connect", () => {
        // CONNACK only — do NOT reset the backoff/fail counters or clear the
        // error category yet. A persistent post-CONNACK subscribe failure must
        // let the backoff climb toward its cap instead of a tight ~5-10s
        // relogin loop (M3). Success handling lives in onSubscribed below.
        this.log.debug(
          `Cloud-events connected (CONNACK): broker=${BROKER_URL} clientId=${clientId} topic=${this.topicLabel}`,
        );

        this.subscribeOrForceClose(
          this.topic,
          () => {
            this.reconnectAttempts = 0;
            this.connectFailCount = 0;
            if (this.lastErrorCategory) {
              // One info line only where a loud line came before; a return from an outage is a state.
              this.logOnce.recovered(
                "events",
                `Cloud-events connection restored: broker=${BROKER_URL} clientId=${clientId} topic=${this.topicLabel}`,
              );
              this.lastErrorCategory = null;
            }
            this.log.debug(`Cloud-events subscribed to event topic: topic=${this.topicLabel} qos=0`);
            this.onConnection?.(true);
          },
          msg =>
            // The connection's own key — the "restored" line above clears it.
            this.logOnce.report(
              "events",
              `Cloud-events subscribe failed: topic=${this.topicLabel} err="${msg}" — forcing reconnect`,
              { kind: "subscribe" },
            ),
        );
      });

      client.on("message", (_topic, payload) => {
        this.handleMessage(payload);
      });

      client.on("error", err => {
        const category = classifyError(err);
        if (category === "AUTH") {
          this.connectFailCount++;
          if (this.connectFailCount >= OPENAPI_MQTT_MAX_AUTH_FAILURES) {
            this.log.warn(`Cloud-events auth failed repeatedly — check API key`);
            this.onConnection?.(false);
            this.disconnect();
            return;
          }
        }
        this.log.debug(`Cloud-events error: ${errText(err)}`);
        // Some error types (TLS handshake fail, unsolicited disconnect) keep
        // the client object alive without firing `close`. Force a close so
        // the close-handler scheduleReconnect runs — without this the
        // connection silently sits in a dead state.
        if (category === "NETWORK" || category === "TIMEOUT") {
          try {
            this.client?.end(true);
          } catch {
            // ignore — the handler runs once a close eventually fires
          }
        }
      });

      client.on("close", () => {
        this.onConnection?.(false);
        if (!this.lastErrorCategory) {
          this.lastErrorCategory = "NETWORK";
          this.log.debug("Cloud-events disconnected — will reconnect");
        }
        this.scheduleReconnect();
      });
    } catch (err) {
      // Said once per kind; an unreachable broker (NETWORK/TIMEOUT) is a state, never a line.
      this.lastErrorCategory = logCallFailure(
        this.logOnce,
        this.log,
        "events",
        err,
        `Cloud-events connection failed: ${errText(err)}`,
      );

      this.scheduleReconnect();
    }
  }

  /**
   * Parse incoming MQTT event message.
   *
   * Govee's format (developer.govee.com/reference/subscribe-device-event):
   * `{ sku, device, deviceName, capabilities: [{ type, instance, state: [{ name, value, message? }] }] }`
   * — `state` is an ARRAY here, unlike `/device/state`'s `state: { value }`.
   * It is normalised to `state: { value }` at this boundary, so every consumer
   * reads the one shape; until 2.40.0 it went through unchanged, `state.value`
   * was undefined and no event ever reached a datapoint (audit H2).
   *
   * @param payload Raw MQTT message buffer
   */
  private handleMessage(payload: Buffer): void {
    // SEC-I2: bound the message size before parsing — mirrors the AWS-IoT MQTT
    // client (govee-mqtt-client.ts). TLS is CA-pinned, so this needs a rogue or
    // compromised broker, but dropping a multi-MB payload before it reaches
    // onRaw + JSON.parse + downstream cap-expansion is cheap defence-in-depth
    // (real Cloud-events messages are a few KB).
    if (payload.length > MQTT_MAX_MESSAGE_BYTES) {
      this.log.debug(`Cloud-events: dropping oversized MQTT message (${payload.length} bytes)`);
      return;
    }
    let event: OpenApiMqttEvent;
    try {
      const rawStr = payload.toString();

      // Always forward raw JSON for diagnostics
      this.onRaw?.(rawStr);

      const raw = JSON.parse(rawStr) as Record<string, unknown>;

      // typeof guards (like the account MQTT client) — Govee occasionally sends
      // sku/device as a number; without the guard a later .replace()/.split()
      // on the consumer side would crash.
      const sku = typeof raw.sku === "string" ? raw.sku : "";
      const device = typeof raw.device === "string" ? raw.device : "";

      if (!sku && !device) {
        this.log.debug(`Cloud-events: message without device info: ${payload.toString().slice(0, 200)}`);
        return;
      }

      // Extract capabilities array. Element-level type-checks happen here
      // (downstream `applyOnlineCap` reads `c.type`/`c.state.value` and
      // would otherwise faceplant on malformed entries that slipped through
      // the array check).
      const rawCaps = raw.capabilities;
      if (!Array.isArray(rawCaps) || rawCaps.length === 0) {
        this.log.debug(`Cloud-events: message without capabilities from ${sku}: ${payload.toString().slice(0, 300)}`);
        return;
      }
      const caps: CloudStateCapability[] = rawCaps.filter(
        (c: unknown): c is CloudStateCapability =>
          c !== null &&
          typeof c === "object" &&
          typeof (c as { type?: unknown }).type === "string" &&
          typeof (c as { instance?: unknown }).instance === "string",
      );
      if (caps.length === 0) {
        this.log.debug(`Cloud-events: capabilities all malformed from ${sku}`);
        this.onUnreadable?.("openapi-events", payload.toString(), "every capability malformed");
        return;
      }

      event = { sku, device, capabilities: caps.map(normaliseEventState) };
    } catch {
      this.log.debug(`Cloud-events: failed to parse message: ${payload.toString().slice(0, 200)}`);
      this.onUnreadable?.("openapi-events", payload.toString(), "not JSON");
      return;
    }
    // Hand-over outside the parse `try` (as in the account client): an
    // exception downstream is a handler failure, not a parse error.
    try {
      this.onEvent?.(event);
    } catch (e) {
      this.log.debug(`Cloud-events: event handler failed: ${errText(e)}`);
    }
  }
}

/**
 * `state: [{ name, value }]` (the event form) → `state: { value }` (the form
 * every other Cloud path delivers). The first entry that carries a value wins —
 * Govee's examples carry exactly one. Any other shape passes unchanged.
 *
 * @param cap One capability of an event message
 */
function normaliseEventState(cap: CloudStateCapability): CloudStateCapability {
  const state: unknown = (cap as { state?: unknown }).state;
  if (!Array.isArray(state)) {
    return cap;
  }
  const entry = state.find(
    (e: unknown): e is { value: unknown } => e !== null && typeof e === "object" && "value" in e,
  );
  return { ...cap, state: { value: entry?.value } };
}

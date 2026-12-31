import {
  capMatchesControl,
  coerceFiniteNumber,
  deviceLabel,
  errText,
  readSwitch,
  type GoveeDevice,
  type TimerAdapter,
} from "./types";
import { hexToRgb, readColor } from "./color";
import {
  COMMAND_RETRY_DELAYS_MS,
  COMMAND_RETRY_WINDOW_MS,
  FORCE_COLOR_MODE_SETTLE_MS,
  LAN_STATUS_AFTER_COMMAND_MS,
} from "./timing-constants";
import { declaredOptionValue } from "./capability-mapper";
import { applianceBudget, limiterDeviceKey, type CallLane, type RateLimiter } from "./rate-limiter";

import type { GoveeCloudClient } from "./govee-cloud-client";
import type { GoveeLanClient } from "./govee-lan-client";
import { lanColorTemperatureK } from "./govee-lan-client";
import { applySceneSpeed, buildSegmentBrightnessPacket, buildSegmentColorPacket, usesSceneEncoding } from "./ble-frame";
import type { ConfigurableOverrideCommand, SegmentEncoding, TransportTarget } from "./device-catalog";
import type { DeviceRegistry } from "./device-registry";
import { GOVEE_CAP_TYPE, GOVEE_DEVICE_TYPE } from "./govee-constants";
import { isLanDriven, isOneSurface, resolveSegmentCount } from "./device-manager/lookups";
import { SEGMENT_HARD_MAX } from "./segment-list";
import { effectWays, type EffectOrder } from "./effects";
import { PROJECTOR_COMMAND, projectorPackets, withProjectorValue } from "./projector";
import { brokerCarries, brokerCarriesFrames, brokerForm, brokerMessage } from "./broker-commands";

/**
 * Outcome of `resolveTransport` — decides which channel handles a command
 * before any I/O happens. Carries the reason so diag-logs and tests can
 * tell an override-routed cloud send apart from a default cloud fallback.
 */
export type TransportDecision =
  | { kind: "lan"; reason: "default" }
  | { kind: "broker"; reason: "no-lan" | "frames" }
  | {
      kind: "cloud";
      reason: "override" | "no-lan" | "no-lan-form" | "no-segments-heuristic" | "light-no-lan-fallback" | "frames";
    }
  | { kind: "skip"; reason: "no-channel" | "override-cloud-missing" | "frames" };

/** The commands with a LAN form, beside the segments. Every other one goes through the API on a light with a LAN address. */
const LAN_COMMANDS: ReadonlySet<string> = new Set([
  "power",
  "brightness",
  "colorRgb",
  "colorTemperature",
  "gradientToggle",
  "lightScene",
  "snapshot",
]);

/** The commands that go over the LAN as raw frames — a light with `brokenLanFrames` ignores them there. */
const FRAME_COMMANDS: ReadonlySet<string> = new Set(["lightScene", "snapshot", "gradientToggle"]);

/**
 * A written value in the form its command sends. ioBroker does not convert a
 * value to the datapoint's type — a script or a visualisation may write "50" or
 * "false" — and each way made something else of it: over the LAN a text became
 * 0 % or the warmest white, an unreadable colour black. A value the command
 * cannot read is refused before anything goes out.
 *
 * @param command Command type
 * @param value The written value
 * @throws {Error} When the command cannot read it
 */
export function readOrder(command: string, value: unknown): unknown {
  switch (command.split(":")[0]) {
    case "power":
    case "gradientToggle":
      return readSwitch(value);
    case "brightness":
    case "segmentBrightness": {
      const percent = coerceFiniteNumber(value);
      if (percent === null) {
        throw new Error(`Brightness ${JSON.stringify(value)} is no number`);
      }
      return percent;
    }
    case "colorTemperature": {
      const kelvin = coerceFiniteNumber(value);
      if (kelvin === null || kelvin <= 0) {
        throw new Error(`Colour temperature ${JSON.stringify(value)} is no Kelvin value`);
      }
      return kelvin;
    }
    case "colorRgb":
    case "segmentColor":
      return readColor(value);
    default:
      return value;
  }
}

/**
 * Whether a command addresses single segments.
 *
 * @param command Command type
 */
const isSegmentCommand = (command: string): boolean =>
  command === "segmentBatch" || command.startsWith("segmentColor:") || command.startsWith("segmentBrightness:");

/**
 * Commands that address one fixed Cloud capability: its type without the `devices.capabilities.`
 * prefix and its instance. One row per command instead of one branch each (audit S9).
 */
const CAPABILITY_OF_COMMAND: Readonly<Record<string, { shortType: string; instance: string }>> = {
  scene: { shortType: "mode", instance: "presetScene" },
  lightScene: { shortType: "dynamic_scene", instance: "lightScene" },
  diyScene: { shortType: "dynamic_scene", instance: "diyScene" },
  snapshot: { shortType: "dynamic_scene", instance: "snapshot" },
  gradientToggle: { shortType: "toggle", instance: "gradientToggle" },
};

/** The account broker as far as commands need it (K18) — `GoveeMqttClient` fulfils it. */
export interface BrokerCommandClient {
  /** The broker connection is up. */
  readonly connected: boolean;
  /**
   * Publish one command on a device topic; false when nothing was sent.
   *
   * @param deviceTopic The device's publish topic
   * @param cmd Govee's command word
   * @param data The command's data object
   */
  publishCommand(deviceTopic: string, cmd: string, data: Record<string, unknown>): boolean;
}

/**
 * Command router — routes device commands through the fastest available
 * channel: LAN → account broker (the four light commands, K18) → Cloud.
 * Quirk-driven overrides (devices.json `transportOverrides`) take precedence
 * over the LAN-first default.
 */
export class CommandRouter {
  private readonly log: ioBroker.Logger;
  private readonly timers: TimerAdapter;
  /** Pending read-back after a LAN command, per light IP (audit B5). */
  private readonly lanReadBack = new Map<string, ReturnType<TimerAdapter["setTimeout"]>>();
  /** Pending status request after a broker command, per device (K18, GV-13). */
  private readonly brokerReadBack = new Map<string, ReturnType<TimerAdapter["setTimeout"]>>();
  private readonly registry: DeviceRegistry;
  private lanClient: GoveeLanClient | null = null;
  private cloudClient: GoveeCloudClient | null = null;
  private rateLimiter: RateLimiter | null = null;
  private brokerClient: BrokerCommandClient | null = null;
  /** The way the latest command per device + command really went — the ack reads it (GV-13, K18). */
  private readonly lastTransport = new Map<string, TransportDecision["kind"]>();
  /** The latest cloud send per device + datapoint — a newer write supersedes an older one's retries (issue #51). */
  private readonly sendSeq = new Map<string, number>();

  /**
   * Asks the device for its status over the account broker — fired once,
   * {@link LAN_STATUS_AFTER_COMMAND_MS} after the last broker command to it.
   */
  onBrokerReadBack?: (device: GoveeDevice) => void;

  /** Whether the adapter is stopping — a command cut off by the stop asks for nothing any more. */
  isUnloading: () => boolean = () => false;

  /** Callback for batch segment state sync */
  onSegmentBatchUpdate?: (
    device: GoveeDevice,
    batch: {
      segments: number[];
      color?: number;
      brightness?: number;
    },
  ) => void;

  /**
   * Optional diag-log hook fired once per `sendCommand` call so the per-device
   * diag ring buffer carries the channel-routing decision ("LAN took it",
   * "Cloud fallback", "no channel available"). Without this, the diag JSON
   * couldn't show why a user's state-write didn't reach the device.
   */
  onDiagLog?: (deviceId: string, level: "debug" | "info" | "warn", msg: string) => void;
  /**
   * Outcome of a user-triggered command, for the diagnostics report. The LAN
   * send capture ends at the wire and says nothing about whether the write was
   * accepted — which is precisely the gap in a "switching does not work"
   * report.
   */
  onCommandResult?: (
    device: GoveeDevice,
    entry: {
      stateId: string;
      value: unknown;
      transport: string;
      ok: boolean;
      error?: string;
    },
  ) => void;

  /**
   * @param log ioBroker logger
   * @param timers Adapter timer wrapper — routed through `this.setTimeout` so
   *   pending color-mode delays get cleared on onUnload.
   * @param registry This instance's device catalog (transportOverrides quirks)
   */
  constructor(log: ioBroker.Logger, timers: TimerAdapter, registry: DeviceRegistry) {
    this.log = log;
    this.timers = timers;
    this.registry = registry;
  }

  /**
   * Register the LAN client
   *
   * @param client LAN UDP client instance
   */
  setLanClient(client: GoveeLanClient): void {
    this.lanClient = client;
  }

  /**
   * Register the Cloud client
   *
   * @param client Cloud API client instance
   */
  setCloudClient(client: GoveeCloudClient): void {
    this.cloudClient = client;
  }

  /**
   * Register the account broker for light commands (K18)
   *
   * @param client The account broker client
   */
  setBrokerClient(client: BrokerCommandClient): void {
    this.brokerClient = client;
  }

  /** Whether the account broker is connected. */
  get brokerConnected(): boolean {
    return this.brokerClient?.connected === true;
  }

  /**
   * The way the latest successful command to this device went — `broker` means only the device's own status packet
   * may confirm it (the publish has no receipt).
   *
   * @param device Target device
   * @param command Command token
   */
  transportUsed(device: GoveeDevice, command: string): TransportDecision["kind"] | undefined {
    return this.lastTransport.get(`${device.deviceId}|${command}`);
  }

  /**
   * Register the rate limiter for cloud calls
   *
   * @param limiter Rate limiter instance
   */
  setRateLimiter(limiter: RateLimiter): void {
    this.rateLimiter = limiter;
  }

  /**
   * Budgeted USER-COMMAND send, coupled to the ACTUAL execution: on an
   * exhausted budget tryExecute resolves on enqueue, the state-change router
   * acks the write, and a later queue failure would only surface as a debug
   * line — the user sees ack=true and nothing happens (M3). executeTracked
   * settles when the call really ran (or was evicted/cancelled), so the
   * existing "Command failed" warn path fires and no false ack is written.
   *
   * @param fn The cloud send to execute
   * @param device The target device, for its own daily allowance
   * @param key The datapoint the send writes (capability instance, plus the segments) — enables the retry
   */
  private async sendBudgeted(fn: () => Promise<void>, device: GoveeDevice, key: string): Promise<void> {
    // A command that never reached Govee (issue #51: the name did not resolve)
    // is sent again after 1 s and 2 s while the first attempt is at most
    // COMMAND_RETRY_WINDOW_MS old — Govee never received it, so it cannot run
    // twice. A newer write to the same datapoint supersedes it: an old value
    // is never delivered after a new one. Every attempt goes through the
    // limiter, and one that never left is given back there.
    const slot = `${limiterDeviceKey(device)}:${key}`;
    const seq = (this.sendSeq.get(slot) ?? 0) + 1;
    this.sendSeq.set(slot, seq);
    const startedAt = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        await this.sendOnce(fn, device);
        return;
      } catch (err) {
        const pause = COMMAND_RETRY_DELAYS_MS[attempt - 1];
        const again =
          (err as { neverSent?: unknown } | null)?.neverSent === true &&
          pause !== undefined &&
          Date.now() - startedAt + pause <= COMMAND_RETRY_WINDOW_MS &&
          this.sendSeq.get(slot) === seq;
        if (!again) {
          throw attempt > 1 && err instanceof Error ? Object.assign(err, { attempts: attempt }) : err;
        }
        this.onDiagLog?.(device.deviceId, "debug", `${key}: never reached Govee — sending again in ${pause} ms`);
        await this.timers.delay(pause);
        if (this.sendSeq.get(slot) !== seq) {
          // Superseded while waiting — the newer write carries its own outcome.
          throw Object.assign(err as Error, { attempts: attempt });
        }
      }
    }
  }

  /**
   * One budgeted send.
   *
   * @param fn The cloud send to execute
   * @param device The target device, for its own daily allowance
   */
  private async sendOnce(fn: () => Promise<void>, device: GoveeDevice): Promise<void> {
    if (this.rateLimiter) {
      // The control lane of THIS device: a command never waits for another
      // device's calls, only for its own burst of six per second (v2 docs).
      const lane: CallLane = { kind: "device-control", deviceKey: limiterDeviceKey(device) };
      await this.rateLimiter.executeTracked(fn, lane, 0, applianceBudget(device));
    } else {
      await fn();
    }
  }

  /**
   * Force the device into static-color mode before sending segment_color_setting
   * ptReal packets. Without this, the device silently ignores segment-level
   * overrides while it's in Scene/Gradient/Music mode — the classic "I set
   * segment 5 red and nothing happened" symptom. Sends a `colorwc` command with
   * the device's last-known colorRgb (so the strip doesn't visibly change if it
   * was already in color mode), then waits 150 ms so the firmware can switch.
   *
   * As a bonus: once the device is in color mode, subsequent segment commands
   * trigger AA A5 MQTT pushes — so the adapter learns the real segmentCount
   * automatically the first time the user touches segment controls.
   *
   * @param device Target device
   */
  private async forceColorMode(device: GoveeDevice): Promise<void> {
    if (!device.lanIp || !this.lanClient) {
      return;
    }
    const current = typeof device.state.colorRgb === "string" ? device.state.colorRgb : null;
    const { r, g, b } = current ? hexToRgb(current) : { r: 255, g: 255, b: 255 };
    await this.lanClient.setColor(device.lanIp, r, g, b);
    await this.timers.delay(FORCE_COLOR_MODE_SETTLE_MS);
  }

  /**
   * Look up the quirk-driven transport override for a (device, command) pair. Only the
   * commands devices.json names carry one; a per-segment command (segmentColor:N) has
   * none — until 3.1.0 it inherited segmentBatch's, which no catalog entry used (YAGNI-6).
   *
   * @param device Target device
   * @param command Command type
   */
  private lookupOverride(device: GoveeDevice, command: string): TransportTarget | undefined {
    const overrides = this.registry.getQuirks(device.sku)?.transportOverrides;
    return overrides && command in overrides ? overrides[command as ConfigurableOverrideCommand] : undefined;
  }

  /**
   * Catch for no-segment devices: when a lightScene activation with
   * scenceParam data hits a device that doesn't have any segments, the
   * A3-framed multi-packet ptReal protocol gets silently dropped by the
   * firmware. Cloud activation is the safer default. The heuristic looks at
   * the learned segment count only — catalog membership plays no part; a SKU
   * whose routing is known for sure pins it in devices.json
   * `transportOverrides.lightScene`, which `resolveTransport` checks first.
   *
   * @param device Target device
   * @param command Command type
   */
  private shouldHeuristicallyUseCloud(device: GoveeDevice, command: string): boolean {
    // A light the catalog knows as one surface is no curtain: its scenes run over the LAN (H6022, issue #126).
    if (command !== "lightScene" || isOneSurface(device, this.registry)) {
      return false;
    }
    // The count the tree is built from, not the learned value: an unmeasured
    // strip with segment capabilities sent every scene over the cloud.
    return resolveSegmentCount(device, this.registry) === 0;
  }

  /**
   * The way of a command made of raw frames to a light that ignores those over the LAN (`brokenLanFrames`), or
   * undefined where the usual order decides. Segments go over the account, and to the API only when it lists
   * segments for the light; the API carries every other such command.
   *
   * @param device Target device
   * @param command Command type
   */
  private frameTransport(device: GoveeDevice, command: string): TransportDecision | undefined {
    const segment = isSegmentCommand(command);
    const quirks = this.registry.getQuirks(device.sku);
    if (!quirks?.brokenLanFrames || !(segment || FRAME_COMMANDS.has(command))) {
      return undefined;
    }
    const route = {
      brokerConnected: this.brokerConnected,
      brokerExcluded: quirks.brokenBrokerCommands === true,
    };
    if (segment && brokerCarriesFrames(device, route)) {
      return { kind: "broker", reason: "frames" };
    }
    const apiCarries = !segment || device.capabilities.some(c => c.type === GOVEE_CAP_TYPE.SEGMENT_COLOR);
    return apiCarries && device.channels.cloud && this.cloudClient
      ? { kind: "cloud", reason: "frames" }
      : { kind: "skip", reason: segment ? "frames" : "no-channel" };
  }

  /**
   * The way of a projector setting: the Govee account or none — the API has no such command, and no projector has
   * answered over the LAN.
   *
   * @param device Target device
   */
  private projectorTransport(device: GoveeDevice): TransportDecision {
    const route = {
      brokerConnected: this.brokerConnected,
      brokerExcluded: this.registry.getQuirks(device.sku)?.brokenBrokerCommands === true,
    };
    return brokerCarriesFrames(device, route)
      ? { kind: "broker", reason: "frames" }
      : { kind: "skip", reason: "frames" };
  }

  /**
   * The way of an own effect: its frames go over the LAN, else over the Govee account; the API has no such command.
   * The catalog's way for scenes does not count here: it stands for the form of a scene, not for frames that get lost.
   *
   * @param device Target device
   */
  private effectTransport(device: GoveeDevice): TransportDecision {
    const ways = effectWays(this.registry.getQuirks(device.sku));
    if (ways.lan && device.lanIp && this.lanClient) {
      return { kind: "lan", reason: "default" };
    }
    return ways.account && device.iotTopic && this.brokerConnected
      ? { kind: "broker", reason: "frames" }
      : { kind: "skip", reason: "no-channel" };
  }

  /**
   * Single point of truth for channel routing. Quirk-driven `transportOverrides`
   * take precedence over the LAN-first default. Returns a `TransportDecision`
   * carrying both the chosen kind and a reason — caller emits the reason
   * into the diag log so a cloud-override and a cloud-fallback aren't
   * confused in user-submitted JSON.
   *
   * @param device Target device
   * @param command Command type
   */
  resolveTransport(device: GoveeDevice, command: string): TransportDecision {
    const overrideTarget = this.lookupOverride(device, command);
    if (overrideTarget === "cloud") {
      if (device.channels.cloud && this.cloudClient) {
        return { kind: "cloud", reason: "override" };
      }
      return { kind: "skip", reason: "override-cloud-missing" };
    }
    if (command.startsWith(PROJECTOR_COMMAND)) {
      return this.projectorTransport(device);
    }
    if (command === "effect") {
      return this.effectTransport(device);
    }
    // overrideTarget === "lan" is a no-op fall-through to default routing.
    const byFrames = this.frameTransport(device, command);
    if (byFrames) {
      return byFrames;
    }

    if (device.lanIp && this.lanClient && !LAN_COMMANDS.has(command) && !isSegmentCommand(command)) {
      return device.channels.cloud && this.cloudClient
        ? { kind: "cloud", reason: "no-lan-form" }
        : { kind: "skip", reason: "no-channel" };
    }

    if (device.lanIp && this.lanClient) {
      if (this.shouldHeuristicallyUseCloud(device, command)) {
        return device.channels.cloud && this.cloudClient
          ? { kind: "cloud", reason: "no-segments-heuristic" }
          : { kind: "skip", reason: "no-channel" };
      }
      return { kind: "lan", reason: "default" };
    }
    if (
      brokerCarries(device, command, {
        lanPath: false,
        brokerConnected: this.brokerConnected,
        brokerExcluded: this.registry.getQuirks(device.sku)?.brokenBrokerCommands === true,
      })
    ) {
      return { kind: "broker", reason: "no-lan" };
    }
    if (device.channels.cloud && this.cloudClient) {
      if (device.type === GOVEE_DEVICE_TYPE.LIGHT && !device.lanIp) {
        return { kind: "cloud", reason: "light-no-lan-fallback" };
      }
      return { kind: "cloud", reason: "no-lan" };
    }
    return { kind: "skip", reason: "no-channel" };
  }

  /**
   * Format a decision into a human-readable channel marker for the diag
   * log. One line per `sendCommand` so user-submitted JSON shows what the
   * router decided, not what it was nominally configured for.
   *
   * @param decision Output of resolveTransport
   */
  private decisionToChannelMarker(decision: TransportDecision): string {
    switch (decision.kind) {
      case "lan":
        return "LAN";
      case "broker":
        return "Account broker";
      case "cloud":
        if (decision.reason === "light-no-lan-fallback") {
          return "Cloud (no LAN, fallback)";
        }
        return decision.reason === "override"
          ? "Cloud (override)"
          : decision.reason === "no-segments-heuristic"
            ? "Cloud (no-segments)"
            : "Cloud";
      case "skip":
        return decision.reason === "override-cloud-missing" ? "skip (cloud-override, no cloud)" : "skip (no-channel)";
    }
  }

  /**
   * Why a command has nowhere to go — the message the refusal carries.
   *
   * Until 2026-09-14 this LOGGED (warn, or debug in the init race) and the
   * skip returned normally: every caller then acked the datapoint and the
   * report recorded `ok:true` for a command that never left the adapter —
   * the same defect as the appliance path (audit 2026-09-12, F1), on the
   * light path (F9). Now the skip throws this text; the state-change router
   * turns it into the single "Command failed" warn the user sees, so nothing
   * is logged here beyond debug. A user-initiated command is the only thing
   * that reaches this point, which is why the init-race case is no longer a
   * false alarm: the user asked, and the answer is "not yet".
   *
   * @param device Target device
   * @param command Command type
   * @param reason Skip reason from resolveTransport
   */
  private describeSkip(
    device: GoveeDevice,
    command: string,
    reason: Extract<TransportDecision, { kind: "skip" }>["reason"],
  ): string {
    let message: string;
    if (reason === "override-cloud-missing") {
      message = `Cloud transport override for ${deviceLabel(device)}/${command} but no Cloud channel available`;
    } else if (command === "effect") {
      const ways = effectWays(this.registry.getQuirks(device.sku));
      const missing = !ways.lan
        ? "the Govee account only, and it is not connected"
        : !ways.account
          ? "the LAN only, and the light was not found there"
          : "the LAN or the Govee account, and neither is there";
      message = `The effects of ${deviceLabel(device)} work over ${missing}`;
    } else if (reason === "frames") {
      const what = isSegmentCommand(command) ? "segments" : "laser and aurora";
      message = `The ${what} of ${deviceLabel(device)} work over the Govee account only, and it is not connected (${command})`;
    } else if (device.channels.cloud && !this.cloudClient) {
      // init race: the cloud client is built a moment after the tree
      message = `Cloud client not ready yet for ${deviceLabel(device)}/${command}`;
    } else {
      const missing = device.lanIp ? "it needs the Cloud" : "no LAN address, no Cloud";
      message = `No channel available for ${deviceLabel(device)}/${command} (${missing})`;
    }
    this.log.debug(`Command refused: ${message}`);
    return message;
  }

  /**
   * Send a command to a device. Routing is decided up-front by
   * `resolveTransport`; segment-special-cases (segmentColor:N / segmentBatch /
   * segmentBrightness:N) have their own Cloud-side handlers because cloud
   * routing for batch segment ops goes through `sendSegmentBatchParsed`,
   * not `sendCloudCommand`.
   *
   * The account broker carries the four light commands of a light without a
   * LAN path (K18); its publish has no receipt, so only the device's status
   * packet confirms them.
   *
   * @param device Target device
   * @param command Command type
   * @param value Command value
   * @returns The value that went out — the written one, except where the
   *   transport carries less (LAN colour temperature, N19); the caller acks it
   */
  async sendCommand(device: GoveeDevice, command: string, value: unknown): Promise<unknown> {
    const decision = this.resolveTransport(device, command);
    const transport = this.decisionToChannelMarker(decision);
    try {
      const { sent, via } = await this.dispatchCommand(device, command, readOrder(command, value), decision);
      this.lastTransport.set(`${device.deviceId}|${command}`, via);
      this.onCommandResult?.(device, {
        stateId: command,
        value: sent,
        transport:
          via === decision.kind
            ? transport
            : decision.kind === "lan"
              ? "Cloud (no LAN data)"
              : "Cloud (broker not connected)",
        ok: true,
      });
      return sent;
    } catch (e) {
      this.commandFailed(device, { stateId: command, value, transport }, e);
      throw e;
    }
  }

  /**
   * A command that did not go out: named in the diagnostics report, and the device is asked once (GV-13). The caller
   * rethrows — whoever sent the command owns the "Command failed" warn and the ack decision.
   *
   * @param device The device the command did not reach
   * @param entry The command
   * @param entry.stateId Its name
   * @param entry.value The value that was to go out
   * @param entry.transport The way it was to take
   * @param e Why it failed
   */
  private commandFailed(
    device: GoveeDevice,
    entry: { stateId: string; value: unknown; transport: string },
    e: unknown,
  ): void {
    this.onCommandResult?.(device, { ...entry, ok: false, error: errText(e) });
    this.askAfterFailure(device);
  }

  /**
   * The one question after a failed command (GV-13), for a light its LAN answers speak for. Every other device is asked
   * by the periodic checks of the device manager, which leave such a light out.
   *
   * @param device The device the command did not reach
   */
  askAfterFailure(device: GoveeDevice): void {
    if (!this.isUnloading() && isLanDriven(device)) {
      this.scheduleLanReadBack(device);
    }
  }

  /**
   * The actual dispatch, split out so {@link sendCommand} can wrap it once and
   * report the outcome for every route rather than at each return.
   *
   * @param device Target device
   * @param command Command type
   * @param value Command value
   * @param decision Routing decision from resolveTransport
   * @returns The value that went out (see {@link sendCommand}) and the way it went
   */
  private async dispatchCommand(
    device: GoveeDevice,
    command: string,
    value: unknown,
    decision: TransportDecision,
  ): Promise<{ sent: unknown; via: TransportDecision["kind"] }> {
    // Diag-log: one line, marker derived from the actual decision (not the
    // configured channel). JSON.stringify keeps `[object Object]` out of
    // the trace for object-valued commands like segmentBatch.
    const summary = `${command}=${JSON.stringify(value)}`;
    this.onDiagLog?.(device.deviceId, "debug", `sendCommand ${summary} → ${this.decisionToChannelMarker(decision)}`);

    if (decision.kind === "skip") {
      // Refuse, never return: a normal return here acked the datapoint and
      // reported the command as sent (F9). Every caller already catches.
      throw new Error(this.describeSkip(device, command, decision.reason));
    }

    // Segment-special cases — they bypass sendCloudCommand for Cloud sends
    // because the batch ops resolve their own capability set via
    // sendSegmentBatchParsed.
    if (decision.kind === "broker" && command.startsWith(PROJECTOR_COMMAND)) {
      this.publishProjector(device, command, value);
      return { sent: value, via: "broker" };
    }
    if (decision.kind === "broker" && command === "effect") {
      this.publishFrames(device, command, (value as EffectOrder).frames);
      return { sent: value, via: "broker" };
    }
    if (decision.kind === "broker" && isSegmentCommand(command)) {
      this.publishSegments(device, command, value);
      return { sent: value, via: "broker" };
    }
    if (command.startsWith("segmentColor:")) {
      await this.dispatchSegmentColor(device, command, value, decision);
      return { sent: value, via: decision.kind };
    }
    if (command === "segmentBatch") {
      await this.dispatchSegmentBatch(device, value, decision);
      return { sent: value, via: decision.kind };
    }
    if (command.startsWith("segmentBrightness:")) {
      await this.dispatchSegmentBrightness(device, command, value, decision);
      return { sent: value, via: decision.kind };
    }

    // Generic dispatch
    if (decision.kind === "lan") {
      const via = await this.sendLanCommand(device, command, value);
      this.scheduleLanReadBack(device);
      // The LAN packet carries 2000–9000 K whatever the device declares (N19).
      return {
        sent: command === "colorTemperature" && typeof value === "number" ? lanColorTemperatureK(value) : value,
        via,
      };
    }
    if (decision.kind === "broker") {
      const message = brokerMessage(command, value, brokerForm(device, this.registry.getQuirks(device.sku)));
      if (device.iotTopic && this.brokerClient?.publishCommand(device.iotTopic, message.cmd, message.data)) {
        this.scheduleBrokerReadBack(device);
        return { sent: message.sent, via: "broker" };
      }
      // The broker dropped between the decision and the send — the next way in the order is the Cloud.
      if (!(device.channels.cloud && this.cloudClient)) {
        throw new Error(`Account broker not connected for ${deviceLabel(device)}/${command}, and no Cloud path`);
      }
    }
    await this.sendCloudCommand(device, command, value);
    return { sent: value, via: "cloud" };
  }

  /**
   * How this model's segments are addressed over the LAN — undefined = the strip form.
   *
   * @param device Target device
   */
  private segmentEncoding(device: GoveeDevice): SegmentEncoding | undefined {
    return this.registry.getQuirks(device.sku)?.segmentEncoding;
  }

  /**
   * Segment commands as frames over the account broker. The frame itself puts the light into its colour mode, so the
   * whole-lamp colour the LAN way sends first is left out: it would paint the other parts too. The publish has no
   * receipt — the light's own report fills the datapoints (K18, GV-13).
   *
   * @param device Target device
   * @param command `segmentColor:N`, `segmentBrightness:N` or `segmentBatch`
   * @param value Colour, brightness or batch
   */
  private publishSegments(device: GoveeDevice, command: string, value: unknown): void {
    const batch = this.segmentBatchOf(device, command, value);
    const encoding = this.segmentEncoding(device);
    const frames: string[] = [];
    if (batch.color !== undefined) {
      const { color } = batch;
      frames.push(
        buildSegmentColorPacket((color >> 16) & 0xff, (color >> 8) & 0xff, color & 0xff, batch.segments, encoding),
      );
    }
    if (batch.brightness !== undefined) {
      frames.push(buildSegmentBrightnessPacket(batch.brightness, batch.segments, encoding));
    }
    this.publishFrames(device, command, frames);
  }

  /**
   * Frames over the account broker, and one question to the device after them (K18).
   *
   * @param device Target device
   * @param command The command they stand for
   * @param frames The frames, base64
   */
  private publishFrames(device: GoveeDevice, command: string, frames: string[]): void {
    if (!device.iotTopic || !this.brokerClient?.publishCommand(device.iotTopic, "ptReal", { command: frames })) {
      throw new Error(this.describeSkip(device, command, "frames"));
    }
    this.scheduleBrokerReadBack(device);
  }

  /**
   * One setting of a projector: the last known block with that setting changed, as frames over the account broker. The
   * sent block is kept, so a second setting written before the next report does not undo the first.
   *
   * @param device Target device
   * @param command `projector:<datapoint>`
   * @param value The written value
   */
  private publishProjector(device: GoveeDevice, command: string, value: unknown): void {
    const id = command.slice(PROJECTOR_COMMAND.length);
    if (!device.projectorBlock) {
      throw new Error(
        `${deviceLabel(device)} has not reported its laser and aurora settings yet, ${id} cannot be set alone`,
      );
    }
    const block = withProjectorValue(device.projectorBlock, id, value);
    if (!block) {
      throw new Error(`${id} does not take ${JSON.stringify(value)}`);
    }
    const frames = projectorPackets(block);
    this.publishFrames(device, command, frames);
    device.projectorBlock = block;
  }

  /**
   * One segment command as a batch: the segments it addresses and what it sets on them.
   *
   * @param device Target device
   * @param command `segmentColor:N`, `segmentBrightness:N` or `segmentBatch`
   * @param value Colour, brightness or batch
   */
  private segmentBatchOf(
    device: GoveeDevice,
    command: string,
    value: unknown,
  ): { segments: number[]; color?: number; brightness?: number } {
    if (command === "segmentBatch") {
      return this.requireSegmentBatch(device, value);
    }
    const [kind, index] = command.split(":");
    const segment = parseInt(index, 10);
    if (isNaN(segment) || segment < 0) {
      throw new Error(`invalid segment index in ${command}`);
    }
    if (kind === "segmentBrightness") {
      return { segments: [segment], brightness: value as number };
    }
    const { r, g, b } = hexToRgb(value as string);
    return { segments: [segment], color: (r << 16) | (g << 8) | b };
  }

  /**
   * The batch a written value stands for; a value that is none is refused.
   *
   * @param device Target device
   * @param value Either a batch-syntax string or a pre-parsed object
   */
  private requireSegmentBatch(
    device: GoveeDevice,
    value: unknown,
  ): { segments: number[]; color?: number; brightness?: number } {
    const parsed = typeof value === "string" ? this.parseSegmentBatch(device, value) : this.coerceParsedBatch(value);
    if (!parsed) {
      // A malformed string (wrong separator, bad range, …) used to be swallowed
      // silently while the state still acked "ok" (A4, live: h61d5
      // "1-15;#ffca91"), and after the warn of 2.x it still acked (audit
      // 2026-09-24 D2). Principle 5: thrown — the router warns once with this
      // text and does not confirm.
      throw new Error(
        typeof value === "string"
          ? `could not parse segment command "${value}" — expected e.g. "1-5:#ff0000:80", "all:#00ff00" or "0,3,7::50"`
          : "invalid segment batch",
      );
    }
    return parsed;
  }

  /**
   * Segment-color dispatcher honouring the resolved transport decision.
   *
   * @param device Target device
   * @param command Command type (segmentColor:N form)
   * @param value Color value (hex string)
   * @param decision Routing decision from resolveTransport
   */
  private async dispatchSegmentColor(
    device: GoveeDevice,
    command: string,
    value: unknown,
    decision: TransportDecision,
  ): Promise<void> {
    // No skip-guard here: sendCommand() returns on a skip decision before it
    // ever dispatches to a segment handler, so `decision` is lan|cloud here.
    const segIdx = parseInt(command.split(":")[1], 10);
    if (isNaN(segIdx) || segIdx < 0) {
      // Principle 5: a command that does not go out is not confirmed.
      throw new Error(`invalid segment index in ${command}`);
    }
    if (decision.kind === "lan" && device.lanIp && this.lanClient) {
      await this.forceColorMode(device);
      const { r, g, b } = hexToRgb(value as string);
      await this.lanClient.setSegmentColor(device.lanIp, r, g, b, [segIdx], this.segmentEncoding(device));
      return;
    }
    if (decision.kind === "cloud") {
      await this.sendCloudCommand(device, command, value);
    }
  }

  /**
   * Segment-batch dispatcher. LAN path issues one multi-segment ptReal
   * burst; Cloud path goes through `sendSegmentBatchParsed` which resolves
   * segment_color_setting + segment-brightness capabilities separately.
   *
   * @param device Target device
   * @param value Either a batch-syntax string or a pre-parsed object
   * @param decision Routing decision from resolveTransport
   */
  private async dispatchSegmentBatch(device: GoveeDevice, value: unknown, decision: TransportDecision): Promise<void> {
    // sendCommand() already returned on a skip decision — `decision` is lan|cloud.
    const parsed = this.requireSegmentBatch(device, value);
    // The segment datapoints are confirmed only once the batch went out
    // (principle 5): the Cloud path can still refuse after parsing — no
    // capability, the limiter, Govee — and an echo before it acked colours the
    // strip never got.
    if (decision.kind === "lan" && device.lanIp && this.lanClient) {
      await this.forceColorMode(device);
      if (parsed.color !== undefined) {
        const r = (parsed.color >> 16) & 0xff;
        const g = (parsed.color >> 8) & 0xff;
        const b = parsed.color & 0xff;
        await this.lanClient.setSegmentColor(device.lanIp, r, g, b, parsed.segments, this.segmentEncoding(device));
      }
      if (parsed.brightness !== undefined) {
        await this.lanClient.setSegmentBrightness(
          device.lanIp,
          parsed.brightness,
          parsed.segments,
          this.segmentEncoding(device),
        );
      }
      this.onSegmentBatchUpdate?.(device, parsed);
      return;
    }
    if (decision.kind === "cloud") {
      await this.sendSegmentBatchParsed(device, parsed);
      this.onSegmentBatchUpdate?.(device, parsed);
    }
  }

  /**
   * Segment-brightness dispatcher honouring the resolved transport decision.
   *
   * @param device Target device
   * @param command Command type (segmentBrightness:N form)
   * @param value Brightness value (0-100)
   * @param decision Routing decision from resolveTransport
   */
  private async dispatchSegmentBrightness(
    device: GoveeDevice,
    command: string,
    value: unknown,
    decision: TransportDecision,
  ): Promise<void> {
    // sendCommand() already returned on a skip decision — `decision` is lan|cloud.
    const segIdx = parseInt(command.split(":")[1], 10);
    if (isNaN(segIdx) || segIdx < 0) {
      throw new Error(`invalid segment index in ${command}`);
    }
    if (decision.kind === "lan" && device.lanIp && this.lanClient) {
      await this.forceColorMode(device);
      await this.lanClient.setSegmentBrightness(device.lanIp, value as number, [segIdx], this.segmentEncoding(device));
      return;
    }
    if (decision.kind === "cloud") {
      await this.sendCloudCommand(device, command, value);
    }
  }

  /**
   * Send a generic capability command: a part switch of a lamp over the LAN, everything else via Cloud API.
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
    const quirks = this.registry.getQuirks(device.sku);
    const part = quirks?.brokenLanFrames ? -1 : (quirks?.partSwitches?.indexOf(capabilityInstance) ?? -1);
    if (part >= 0 && device.lanIp && this.lanClient) {
      this.onDiagLog?.(device.deviceId, "debug", `sendCommand ${capabilityInstance}=${JSON.stringify(value)} → LAN`);
      const entry = { stateId: capabilityInstance, value, transport: "LAN" };
      try {
        await this.lanClient.setPartSwitch(device.lanIp, part, readSwitch(value), quirks?.partSwitchEncoding);
      } catch (e) {
        this.commandFailed(device, entry, e);
        throw e;
      }
      this.onCommandResult?.(device, { ...entry, ok: true });
      return;
    }
    if (!this.cloudClient || !device.channels.cloud) {
      // Throw rather than return, same rule as sendCloudCommand below: the
      // command did NOT run, and a silent return let every caller ack the
      // state as if it had — every appliance write (work mode, mode value,
      // target temperature, music struct, any generic capability) goes through
      // here. Reached after the API key is removed from a configured
      // installation, in the init race right after start, and while stopping.
      const refusal = new Error(
        `No Cloud connection for ${deviceLabel(device)}/${capabilityInstance} (no API key, or adapter stopping)`,
      );
      this.commandFailed(device, { stateId: capabilityInstance, value, transport: "skip (no-channel)" }, refusal);
      throw refusal;
    }

    const isToggle = capabilityType === "devices.capabilities.toggle";
    // Same trace as sendCommand: this is the route every appliance command
    // takes (work mode, target temperature, music), and the diagnostics report
    // was blind to all of them — the reporter's export showed four level
    // writes with no command line and no result (issue #47).
    this.onDiagLog?.(device.deviceId, "debug", `sendCommand ${capabilityInstance}=${JSON.stringify(value)} → Cloud`);

    let cloudValue = value;
    try {
      if (isToggle) {
        cloudValue = readSwitch(value) ? 1 : 0;
      }
      const execute = async (): Promise<void> => {
        await this.cloudClient!.controlDevice(
          device.sku,
          device.deviceId,
          capabilityType,
          capabilityInstance,
          cloudValue,
        );
      };
      await this.sendBudgeted(execute, device, capabilityInstance);
      this.onCommandResult?.(device, {
        stateId: capabilityInstance,
        value: cloudValue,
        transport: "Cloud",
        ok: true,
      });
    } catch (e) {
      this.commandFailed(device, { stateId: capabilityInstance, value: cloudValue, transport: "Cloud" }, e);
      throw e;
    }
  }

  /**
   * Send a batch segment command with pre-parsed data.
   *
   * @param device Target device
   * @param parsed Pre-parsed batch data — the dispatcher refuses an unparsable command before
   * @param parsed.segments Segment indices to address
   * @param parsed.color Packed RGB colour, when the batch sets one
   * @param parsed.brightness Brightness 0–100, when the batch sets one
   */
  private async sendSegmentBatchParsed(
    device: GoveeDevice,
    parsed: {
      segments: number[];
      color?: number;
      brightness?: number;
    },
  ): Promise<void> {
    // Only a cloud decision leads here, and resolveTransport decides for the
    // cloud only with a client, which is never taken away again.
    // Principle 5 — every refusal throws, so the caller never acks what did
    // not go out (audit C9; these returned silently until 2.40.0).
    const cap = this.findCapabilityForCommand(device, "segmentColor:0");
    if (!cap) {
      throw new Error(`${deviceLabel(device)} declares no segment capability`);
    }

    if (parsed.color !== undefined) {
      const execute = async (): Promise<void> => {
        await this.cloudClient!.controlDevice(device.sku, device.deviceId, cap.type, cap.instance, {
          segment: parsed.segments,
          rgb: parsed.color,
        });
      };
      await this.sendBudgeted(execute, device, `${cap.instance}:${parsed.segments.join(",")}`);
    }

    if (parsed.brightness !== undefined) {
      // Prefer the dedicated segment-brightness cap via the same resolver the
      // colour path uses; fall back to the colour cap when none is declared.
      const brightCap = this.findCapabilityForCommand(device, "segmentBrightness:0");
      const execute = async (): Promise<void> => {
        await this.cloudClient!.controlDevice(
          device.sku,
          device.deviceId,
          (brightCap ?? cap).type,
          (brightCap ?? cap).instance,
          { segment: parsed.segments, brightness: parsed.brightness },
        );
      };
      await this.sendBudgeted(execute, device, `${(brightCap ?? cap).instance}:${parsed.segments.join(",")}`);
    }
    // NOTE: no onSegmentBatchUpdate here — dispatchSegmentBatch (the only caller)
    // emits it once for both the LAN and Cloud paths, after the send (I2).
  }

  /**
   * Parse batch segment command string. A part that is written but cannot be read refuses the whole batch: the rest
   * alone would be sent and confirmed as if it were what the user wrote (GV-13). Only an index beyond the strip is
   * left out — "0-14" on a cut strip means its segments.
   *
   * @param device Target device (for segment count)
   * @param cmd Command string (e.g. "1-5:#ff0000:20")
   */
  parseSegmentBatch(
    device: GoveeDevice,
    cmd: string,
  ): {
    segments: number[];
    color?: number;
    brightness?: number;
  } | null {
    // Defensive guard — non-string input (e.g. from internal caller passing
    // an already-parsed object) would crash cmd.split(). Treat as no-op.
    if (typeof cmd !== "string") {
      return null;
    }
    const [segStr, colorStr = "", brightnessStr = ""] = cmd.split(":").map(part => part.trim());
    if (!segStr) {
      return null;
    }

    // Effective physical segments: honor manual override for cut strips
    const validIndices =
      device.manualMode && Array.isArray(device.manualSegments) && device.manualSegments.length > 0
        ? new Set(device.manualSegments)
        : null;
    // Physical length incl. cloud capabilities — the learned value alone is
    // unset on a strip nothing has measured yet, and every index was rejected.
    const segCount = resolveSegmentCount(device, this.registry);
    const isValid = (i: number): boolean => (validIndices ? validIndices.has(i) : i >= 0 && i < segCount);

    // Parse segment indices
    let segments: number[];

    if (segStr === "all") {
      // "all" expands to valid physical segments only (skip cut ones)
      segments = validIndices
        ? Array.from(validIndices).sort((a, b) => a - b)
        : Array.from({ length: segCount }, (_, i) => i);
    } else {
      segments = [];
      for (const part of segStr.split(",")) {
        if (!part.trim()) {
          continue; // "1,2," — nothing is written there
        }
        const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(part.trim());
        if (rangeMatch) {
          const start = parseInt(rangeMatch[1], 10);
          if (parseInt(rangeMatch[2], 10) < start) {
            return null;
          }
          // Clamp the upper bound to the protocol limit BEFORE the loop. Any
          // index past SEGMENT_HARD_MAX is never valid, so without the clamp a
          // pathological range like "0-2000000000" would spin the loop billions
          // of times (isValid only filters what gets pushed, not the iteration)
          // and block the event loop (L1 / SEC-L1). Admin-only, but a real hang.
          const end = Math.min(parseInt(rangeMatch[2], 10), SEGMENT_HARD_MAX);
          for (let i = start; i <= end; i++) {
            if (isValid(i)) {
              segments.push(i);
            }
          }
        } else {
          if (!/^\d+$/.test(part.trim())) {
            return null;
          }
          const idx = parseInt(part, 10);
          if (isValid(idx)) {
            segments.push(idx);
          }
        }
      }
    }

    if (segments.length === 0) {
      return null;
    }

    // Parse color (#RRGGBB → packed int)
    let color: number | undefined;
    if (colorStr) {
      if (!/^#?[0-9a-fA-F]{6}$/.test(colorStr)) {
        return null;
      }
      color = parseInt(colorStr.replace("#", ""), 16);
    }

    // Parse brightness (0-100)
    let brightness: number | undefined;
    if (brightnessStr) {
      brightness = /^\d+$/.test(brightnessStr) ? parseInt(brightnessStr, 10) : NaN;
      if (isNaN(brightness) || brightness > 100) {
        return null;
      }
    }

    if (color === undefined && brightness === undefined) {
      return null;
    }

    return { segments, color, brightness };
  }

  /**
   * Coerce a pre-parsed batch object (from internal callers) to the canonical
   * shape. Returns null if the input is not a valid {segments, ...} object.
   *
   * @param value Candidate object
   */
  private coerceParsedBatch(value: unknown): {
    segments: number[];
    color?: number;
    brightness?: number;
  } | null {
    if (!value || typeof value !== "object") {
      return null;
    }
    const v = value as Record<string, unknown>;
    if (!Array.isArray(v.segments) || v.segments.length === 0) {
      return null;
    }
    const segments = v.segments.filter(n => typeof n === "number" && Number.isFinite(n) && n >= 0) as number[];
    if (segments.length === 0) {
      return null;
    }
    const color = typeof v.color === "number" && Number.isFinite(v.color) ? v.color & 0xffffff : undefined;
    const brightness =
      typeof v.brightness === "number" && Number.isFinite(v.brightness)
        ? Math.max(0, Math.min(100, Math.round(v.brightness)))
        : undefined;
    if (color === undefined && brightness === undefined) {
      return null;
    }
    return { segments, color, brightness };
  }

  /**
   * Convert adapter value to Cloud API value
   *
   * @param device Target device (for scene/snapshot lookup)
   * @param command Command type
   * @param value Adapter-side value to convert
   */
  toCloudValue(device: GoveeDevice, command: string, value: unknown): unknown {
    switch (command) {
      case "power":
        return value ? 1 : 0;
      case "brightness":
        return value;
      case "colorRgb": {
        const { r, g, b } = hexToRgb(value as string);
        return (r << 16) | (g << 8) | b;
      }
      case "colorTemperature":
        return value;
      case "scene":
        // The dropdown key is text; Govee declared a number (M16).
        return declaredOptionValue(device.capabilities, "devices.capabilities.mode", "presetScene", value);
      case "gradientToggle":
        // Govee toggle-cap expects 0/1, not boolean.
        return value ? 1 : 0;
      case "lightScene": {
        // Value is the dropdown index (string) — resolve to scene activation payload
        const idx = parseInt(String(value), 10);
        if (isNaN(idx) || idx < 1 || idx > device.scenes.length) {
          // Never Govee's raw dropdown key as a scene payload (N21).
          throw new Error(`${deviceLabel(device)}: invalid scene index ${String(value)}`);
        }
        return device.scenes[idx - 1].value;
      }
      case "diyScene": {
        const idx = parseInt(String(value), 10);
        if (isNaN(idx) || idx < 1 || idx > device.diyScenes.length) {
          throw new Error(`${deviceLabel(device)}: invalid scene index ${String(value)}`);
        }
        return device.diyScenes[idx - 1].value;
      }
      case "snapshot": {
        const idx = parseInt(String(value), 10);
        if (isNaN(idx) || idx < 1 || idx > device.snapshots.length) {
          throw new Error(`${deviceLabel(device)}: invalid snapshot index ${String(value)}`);
        }
        return device.snapshots[idx - 1].value;
      }
      default:
        if (command.startsWith("segmentColor:")) {
          const segIdx = parseInt(command.split(":")[1], 10);
          if (isNaN(segIdx) || segIdx < 0) {
            // Unreachable from the dispatchers, which validate first (N41) —
            // kept as the last guard, and it refuses like they do.
            throw new Error(`${deviceLabel(device)}: invalid segment index in ${command}`);
          }
          const { r, g, b } = hexToRgb(value as string);
          return { segment: [segIdx], rgb: (r << 16) | (g << 8) | b };
        }
        if (command.startsWith("segmentBrightness:")) {
          const segIdx = parseInt(command.split(":")[1], 10);
          if (isNaN(segIdx) || segIdx < 0) {
            // Unreachable from the dispatchers, which validate first (N41) —
            // kept as the last guard, and it refuses like they do.
            throw new Error(`${deviceLabel(device)}: invalid segment index in ${command}`);
          }
          return { segment: [segIdx], brightness: value };
        }
        return value;
    }
  }

  /**
   * Find capability matching a command name
   *
   * @param device Target device
   * @param command Command type to find capability for
   */
  findCapabilityForCommand(
    device: GoveeDevice,
    command: string,
  ):
    | {
        type: string;
        instance: string;
      }
    | undefined {
    const caps = Array.isArray(device.capabilities) ? device.capabilities : [];
    for (const cap of caps) {
      if (!cap || typeof cap.type !== "string" || typeof cap.instance !== "string") {
        continue;
      }
      const shortType = cap.type.replace("devices.capabilities.", "");
      if (
        (command === "power" || command === "brightness" || command === "colorRgb" || command === "colorTemperature") &&
        capMatchesControl(cap, command)
      ) {
        return cap;
      }
      const fixed = CAPABILITY_OF_COMMAND[command];
      if (fixed && shortType === fixed.shortType && cap.instance === fixed.instance) {
        return cap;
      }
      if (
        command.startsWith("segmentColor:") &&
        shortType === "segment_color_setting" &&
        !cap.instance.toLowerCase().includes("brightness")
      ) {
        return cap;
      }
      if (
        command.startsWith("segmentBrightness:") &&
        shortType === "segment_color_setting" &&
        cap.instance.toLowerCase().includes("brightness")
      ) {
        return cap;
      }
    }
    return undefined;
  }

  /**
   * One status request after the last LAN command to a light (audit B5) — the
   * read corrects a datapoint whose UDP command was lost, instead of waiting
   * for the next change push. Debounced per light: a burst of commands asks
   * once, {@link LAN_STATUS_AFTER_COMMAND_MS} after the last.
   *
   * @param device The light the command went to
   */
  private scheduleLanReadBack(device: GoveeDevice): void {
    const ip = device.lanIp;
    if (!ip || !this.lanClient) {
      return;
    }
    const pending = this.lanReadBack.get(ip);
    if (pending !== undefined) {
      this.timers.clearTimeout(pending);
    }
    this.lanReadBack.set(
      ip,
      this.timers.setTimeout(() => {
        this.lanReadBack.delete(ip);
        // Its address of now — a device whose gateway became known meanwhile has none any more (GV-24)
        if (device.lanIp) {
          this.lanClient?.requestStatus(device.lanIp);
        }
      }, LAN_STATUS_AFTER_COMMAND_MS),
    );
  }

  /**
   * One status request after the last broker command to a device (K18, GV-13:
   * the adapter asks once, and the answer confirms or corrects the datapoint).
   * The publish has no receipt; a device that ignores the command answers with
   * its old state. Debounced per device like the LAN read-back. A music mode asks too, whichever way it went: the light
   * changes it without a report of its own (H61BE 2026-12-23, H70B3 2026-12-16).
   *
   * @param device The device the command went to
   * @param after How long after the command
   */
  scheduleBrokerReadBack(device: GoveeDevice, after = LAN_STATUS_AFTER_COMMAND_MS): void {
    const key = device.deviceId;
    const pending = this.brokerReadBack.get(key);
    if (pending !== undefined) {
      this.timers.clearTimeout(pending);
    }
    this.brokerReadBack.set(
      key,
      this.timers.setTimeout(() => {
        this.brokerReadBack.delete(key);
        this.onBrokerReadBack?.(device);
      }, after),
    );
  }

  /**
   * Send command via LAN UDP
   *
   * @param device Target device
   * @param command Command type
   * @param value Command value
   * @returns The way it really went: a scene or snapshot the LAN has no data for goes to the API
   */
  private async sendLanCommand(device: GoveeDevice, command: string, value: unknown): Promise<"lan" | "cloud"> {
    if (!device.lanIp || !this.lanClient) {
      throw new Error(`No LAN path for ${deviceLabel(device)}/${command} (no address, or adapter stopping)`);
    }

    switch (command) {
      case "power":
        await this.lanClient.setPower(device.lanIp, value as boolean);
        break;
      case "brightness":
        await this.lanClient.setBrightness(device.lanIp, value as number);
        break;
      case "colorRgb": {
        const { r, g, b } = hexToRgb(value as string);
        await this.lanClient.setColor(device.lanIp, r, g, b);
        break;
      }
      case "colorTemperature":
        await this.lanClient.setColorTemperature(device.lanIp, value as number);
        break;
      case "gradientToggle":
        await this.lanClient.setGradient(
          device.lanIp,
          value as boolean,
          this.registry.getQuirks(device.sku)?.gradientEncoding,
        );
        break;
      case "lightScene": {
        // Try ptReal BLE-over-LAN if scene is in scene library.
        // The no-segments → Cloud heuristic now lives centrally in
        // resolveTransport.shouldHeuristicallyUseCloud — if we get here,
        // the device either has segments or is unknown to the catalog with
        // a registered scene library. Either way the local ptReal path is
        // worth trying.
        const idx = parseInt(String(value), 10);
        if (isNaN(idx) || idx < 1 || idx > device.scenes.length) {
          throw new Error(`${deviceLabel(device)}: invalid scene index ${String(value)}`);
        }
        const scene = device.scenes[idx - 1];
        if (scene) {
          // Match by exact name first, then by base name (strip -A/-B suffix)
          const baseName = scene.name.replace(/-[A-Z]$/, "");
          const libEntry =
            device.sceneLibrary.find(s => s.name === scene.name) ?? device.sceneLibrary.find(s => s.name === baseName);
          if (libEntry) {
            const baseParam = libEntry.scenceParam ?? "";
            const encoding = this.registry.getQuirks(device.sku)?.sceneEncoding;
            let param = baseParam;
            // The speed byte sits in the page layout of the generic form; an encoded scene keeps Govee's data as is.
            if (
              !usesSceneEncoding(libEntry.sceneType, encoding) &&
              device.sceneSpeed !== undefined &&
              device.sceneSpeed > 0 &&
              libEntry.speedInfo?.supSpeed &&
              libEntry.speedInfo.config
            ) {
              param = applySceneSpeed(param, device.sceneSpeed, libEntry.speedInfo.config);
            }
            this.log.debug(`ptReal: ${scene.name} → code=${libEntry.sceneCode}`);
            await this.lanClient.setScene(device.lanIp, libEntry.sceneCode, param, libEntry.sceneType, encoding);
            return "lan";
          }
        }
        // Scene not in library — fall through to Cloud
        await this.sendCloudCommand(device, command, value);
        return "cloud";
      }
      case "snapshot": {
        const idx = parseInt(String(value), 10);
        if (isNaN(idx) || idx < 1 || idx > device.snapshots.length) {
          throw new Error(`${deviceLabel(device)}: invalid snapshot index ${String(value)}`);
        }
        // By name, never by position (M10): the index is the dropdown's.
        const cmdGroups = device.snapshotBleCmds?.find(p => p.name === device.snapshots[idx - 1].name)?.cmds;
        if (cmdGroups && cmdGroups.length > 0) {
          const allPackets = cmdGroups.flat();
          if (allPackets.length > 0) {
            this.log.debug(`ptReal Snapshot: ${device.snapshots[idx - 1].name} → ${allPackets.length} packets`);
            await this.lanClient.sendPtReal(device.lanIp, allPackets);
            return "lan";
          }
        }
        // No BLE data — fall through to Cloud
        await this.sendCloudCommand(device, command, value);
        return "cloud";
      }
      case "effect":
        await this.lanClient.sendPtReal(device.lanIp, (value as EffectOrder).frames);
        break;
      default:
        // resolveTransport sends only LAN_COMMANDS here; a silent return would confirm what was never sent.
        throw new Error(`${deviceLabel(device)}/${command} has no LAN form`);
    }
    return "lan";
  }

  /**
   * Send command via Cloud API (rate-limited)
   *
   * @param device Target device
   * @param command Command type
   * @param value Command value
   */
  private async sendCloudCommand(device: GoveeDevice, command: string, value: unknown): Promise<void> {
    // M19 — closure capture: local variable after the guard. Prevents a race
    // when `setCloudClient(null)` runs between the guard check and
    // sendBudgeted (e.g. adapter stop mid-await).
    const cloudClient = this.cloudClient;
    if (!cloudClient) {
      // Throw rather than return: the command did NOT run, and a silent return
      // let the caller ack the state as if it had. Reached when the adapter is
      // stopping mid-command, and on a fallback in an installation with no API
      // key at all — where the user would otherwise get a confirmation for a
      // scene that could never be sent.
      throw new Error(`No Cloud connection for ${deviceLabel(device)}/${command} (no API key, or adapter stopping)`);
    }

    // Find the matching capability
    const cap = this.findCapabilityForCommand(device, command);
    if (!cap) {
      // Same reason as above — nothing was sent, so nothing may be acked.
      throw new Error(`No matching capability for ${deviceLabel(device)}/${command}`);
    }

    const cloudValue = this.toCloudValue(device, command, value);

    const execute = async (): Promise<void> => {
      await cloudClient.controlDevice(device.sku, device.deviceId, cap.type, cap.instance, cloudValue);
    };

    // The segment belongs to the key: a newer write to another segment must not cancel this one's retry.
    const key = isSegmentCommand(command) ? `${cap.instance}:${command.split(":")[1]}` : cap.instance;
    await this.sendBudgeted(execute, device, key);
  }
}

import { AsyncResource } from "node:async_hooks";
import * as dgram from "node:dgram";
import { errText, type LanDevice, type LanMessage, type LanStatus, type TimerAdapter } from "./types";
import { clampByte } from "./color";
import {
  buildScenePackets,
  buildDiyPackets,
  buildGradientPacket,
  buildPartSwitchPacket,
  buildMusicModePacket,
  buildSegmentColorPacket,
  buildSegmentBrightnessPacket,
  clampByte0_100,
} from "./ble-frame";
import { FORCE_COLOR_MODE_SETTLE_MS } from "./timing-constants";
import { logCallFailure } from "./error-category";
import { LogOnce } from "./log-once";
import { counterpartNamed } from "./api-limits";
import type { PartSwitchEncoding, SceneEncoding, SegmentEncoding } from "./device-catalog";
import type { MusicEffect } from "./music-codes";
import { carriesAddress, chosenAddress, localNets, type LocalNet } from "./network-address";
import { CallGate } from "./call-gate";
import type { LaneMemory } from "./call-window";

/** The LAN counterparts of api-limits.json (GV-08). */
const LAN_DISCOVERY = counterpartNamed("Govee LAN discovery");
const LAN_CONTROL = counterpartNamed("Govee LAN control");
import { SEGMENT_COUNT_MAX } from "./device-manager/lookups";

const MULTICAST_ADDR = "239.255.255.250";
const SCAN_PORT = 4001;
const LISTEN_PORT = 4002;
const COMMAND_PORT = 4003;
/** Cap on distinct LAN device identities we track/create — bounds a spoofed-discovery flood (SEC-H2). */
const MAX_DISTINCT_LAN_DEVICES = 512;

/**
 * Where the adapter searches for lights (`native.discovery`, yamaha's way adapted to govee, krobi 2026-12-15 16:07):
 * `mixed` searches the network AND asks every address entered by hand, `manual` asks only the entered addresses,
 * `search` only searches the network. Both searching modes also ask the address Govee's account reports for a light.
 */
export type DiscoveryMode = "mixed" | "manual" | "search";

/** The modes in the order the settings offer them; the first is the default. */
export const DISCOVERY_MODES: readonly DiscoveryMode[] = ["mixed", "manual", "search"];

/**
 * The mode a setting names — anything else (an older instance without the key) is the default, `mixed`.
 *
 * @param value `native.discovery`
 */
export function discoveryModeOf(value: unknown): DiscoveryMode {
  return DISCOVERY_MODES.find(mode => mode === value) ?? "mixed";
}

/**
 * Whether a setting names a mode no setting offers — a value that is there and none of {@link DISCOVERY_MODES}. An
 * instance without the key, or with the key emptied to `null` (how a setting is removed, the instance config is only
 * ever extended), searches in the default mode ({@link discoveryModeOf}); such a value is a settings error.
 *
 * @param value `native.discovery`
 */
export function unknownDiscoveryMode(value: unknown): boolean {
  return value !== undefined && value !== null && !DISCOVERY_MODES.some(mode => mode === value);
}

/**
 * What one address said when it was asked directly ({@link GoveeLanClient.probe}): the light that answered, nothing in
 * time, a refusal of the LAN limit, or no LAN channel to hear an answer.
 */
export type LanProbe =
  { kind: "answered"; device: LanDevice } | { kind: "silent" } | { kind: "limit" } | { kind: "notListening" };

/** Callback for discovered LAN devices */
export type LanDiscoveryCallback = (device: LanDevice) => void;

/** Callback for status updates (matched by source IP, not device ID) */
export type LanStatusCallback = (sourceIp: string, status: LanStatus) => void;

/**
 * Callback fired for every outgoing UDP datagram. Wired to the DiagnosticsCollector
 * via main.ts so the report carries the verbatim bytes the adapter put on the
 * wire — closes the "did the adapter even send the snapshot?" diag blind spot.
 *
 * Note: ip is the destination, not a device id. main.ts resolves to deviceId.
 */
export type LanSendCallback = (ip: string, cmd: string, payload: unknown, bytes: number, error?: string) => void;

/**
 * Callback fired for every parsed devStatus reply. Wired to the
 * DiagnosticsCollector so a "device ack'd the command but didn't render"
 * report has the actual response payload in the diag JSON.
 */
export type LanStatusRecordCallback = (sourceIp: string, status: LanStatus) => void;

/**
 * Callback fired for every parsed scan reply. Diag-only side-channel that
 * lets the DiagnosticsCollector log the raw LAN discovery handshake — useful
 * for "device shows up in scan but the adapter doesn't add it" reports.
 */
export type LanScanRecordCallback = (lanDevice: LanDevice) => void;

/**
 * Govee LAN UDP client for device discovery and control.
 * Handles multicast discovery on port 4001, listens on 4002, sends commands to 4003.
 */
export class GoveeLanClient {
  private scanSocket: dgram.Socket | null = null;
  private listenSocket: dgram.Socket | null = null;
  /**
   * Persistent send-socket — previously a new dgram socket was created, used to
   * send, and closed per command. On adapter stop mid-send the callback could
   * fire into a half-torn-down adapter.
   */
  private sendSocket: dgram.Socket | null = null;
  /** Send failures per address — said once per kind, repeats on debug until a send succeeds. */
  private readonly logOnce: LogOnce;
  /**
   * Told every packet the client could not read — the diagnostics report keeps them (plan G5).
   */
  onUnreadable?: (from: string, raw: string, reason: string) => void;
  /** The LAN limits of api-limits.json: scan targets per host, control datagrams per light (GV-08). */
  private readonly gate: CallGate;
  /**
   * Datagrams to a light that wait for its control limit, oldest first — delayed, and dropped only by {@link stop};
   * whoever waits for one of those hears nothing any more.
   */
  private readonly paced = new Map<string, Array<() => void>>();
  /** The timer that releases the waiting datagrams of a light. */
  private readonly pacedTimers = new Map<string, ioBroker.Timeout | undefined>();
  private scanTimer: ioBroker.Interval | undefined = undefined;
  /**
   * True after `stop()` was called — bind-callbacks check this flag before
   * starting timers/scans, so a `stop()` during the async listen+scan bind
   * sequence cannot leave a runaway scanTimer behind.
   */
  private stopped = false;
  /**
   * Pending one-shot timeouts created by {@link flashSingleSegment} — kept
   * so {@link stop} can cancel them before the deferred ptReal burst fires
   * into a torn-down LAN client.
   */
  private readonly pendingFlashTimers = new Set<ioBroker.Timeout>();
  private readonly timers: TimerAdapter;
  private readonly log: ioBroker.Logger;
  private onDiscovery: LanDiscoveryCallback | null = null;
  private onStatus: LanStatusCallback | null = null;
  /**
   * Fired when a socket on a PINNED interface errors (e.g. EADDRNOTAVAIL
   * after a DHCP change killed the selected IP) — the adapter surfaces it
   * as an actionable problem; a debug line alone left the LAN channel dead
   * with the ready-hint pointing users at the Govee app instead of the
   * Network Interface setting (M11).
   */
  public onInterfaceError: ((message: string) => void) | null = null;
  /** Fired when the listen socket is up — resolves a prior interface problem. */
  public onListenReady: (() => void) | null = null;
  /**
   * Fired when port 4002 is taken by another process (a second instance,
   * homebridge-govee, govee2mqtt). The LAN channel is down then — the adapter
   * reports it as an actionable problem (audit A5).
   */
  public onListenPortBusy: ((message: string) => void) | null = null;
  /** The listen socket is bound — the LAN channel can hear replies (audit N1). */
  private listening = false;
  /** warn-once guard for non-EADDRINUSE socket errors. */
  private socketErrorWarned = false;
  private onSend: LanSendCallback | null = null;
  private onStatusRecord: LanStatusRecordCallback | null = null;
  private onScanRecord: LanScanRecordCallback | null = null;
  private readonly seenDeviceIps = new Set<string>();
  /** Warn-once latch when the LAN discovery cap is hit (SEC-H2). */
  private lanFloodWarned = false;
  /**
   * Per-IP timestamp of the last command we sent (ptReal/setScene/etc).
   * Used to annotate incoming LAN-status responses with the Δt — gives an
   * approximate "did this status follow a command of ours?" signal in the
   * debug log. Proximity, not proof: Govee's UDP protocol doesn't carry
   * command IDs, so a small Δ is *probably* a response but could be
   * unrelated polling.
   */
  private readonly lastCommandSentMs = new Map<string, number>();
  /** Multicast membership address — remembered for dropMembership in stop(). */
  private multicastBind: string | undefined;
  /** Where the scan goes ({@link DiscoveryMode}). */
  private discovery: DiscoveryMode = "mixed";
  /** The address the user entered per light, by Govee's device id — read from the device objects at the start. */
  private readonly typedAddresses = new Map<string, string>();
  /** The address Govee's account reports per light (`lanInfo.addr` of its status push), for this session. */
  private readonly accountAddresses = new Map<string, string>();
  /** The askers waiting for an answer of one address ({@link probe}), by address. */
  private readonly probes = new Map<string, Set<(answer: LanProbe) => void>>();
  /** The timers that end a probe without an answer. */
  private readonly probeTimers = new Set<ioBroker.Timeout>();

  /**
   * @param log ioBroker logger
   * @param timers Timer adapter for setInterval/setTimeout
   */
  constructor(log: ioBroker.Logger, timers: TimerAdapter) {
    this.log = log;
    this.timers = timers;
    this.logOnce = new LogOnce(log);
    this.gate = new CallGate(ms => timers.delay(ms));
  }

  /**
   * Register a send hook called for every outgoing UDP datagram. main.ts
   * resolves the destination IP to a deviceId and forwards into the
   * DiagnosticsCollector — closes the v2.9.0 diag blind spot where ptReal
   * sends were only visible in the adapter log, not in per-device diag.
   *
   * @param cb Callback receiving (ip, cmd, payload, bytes, error?)
   */
  setSendHook(cb: LanSendCallback | null): void {
    this.onSend = cb;
  }

  /**
   * Socket-error funnel: with a pinned interface the error is user-fixable
   * (Network Interface setting) → warn-once + onInterfaceError for the
   * actionable-problems registry. Without pinning it stays a warn-once —
   * still visible (a dead socket kills the LAN channel), but not actionable
   * config-wise.
   *
   * @param kind     Which socket errored (send/listen/scan)
   * @param err      The socket error
   * @param bindAddr The pinned interface IP, if any
   */
  private reportSocketError(kind: string, err: Error, bindAddr: string | undefined): void {
    const msg = `LAN ${kind} socket error: ${errText(err)}`;
    if (this.socketErrorWarned) {
      this.log.debug(msg);
    } else {
      this.socketErrorWarned = true;
      this.log.warn(msg);
    }
    if (bindAddr) {
      this.onInterfaceError?.(
        `LAN ${kind} socket failed on the selected network interface ${bindAddr} (${errText(err)}) — check the Network Interface setting; the selected IP may no longer exist`,
      );
    }
  }

  /**
   * Register a hook called for every parsed devStatus reply. Used for diag
   * capture — adapter looks up the device by IP and records the payload as
   * a pseudo-endpoint (`lan://devStatus`).
   *
   * @param cb Callback receiving (sourceIp, status)
   */
  setStatusRecordHook(cb: LanStatusRecordCallback | null): void {
    this.onStatusRecord = cb;
  }

  /**
   * Register a hook called for every parsed scan reply. Diag-only.
   *
   * @param cb Callback receiving (lanDevice)
   */
  setScanRecordHook(cb: LanScanRecordCallback | null): void {
    this.onScanRecord = cb;
  }

  /**
   * Start LAN discovery and listening for responses.
   *
   * @param onDiscovery Called when a new device is found
   * @param onStatus Called when a status response arrives
   * @param scanIntervalMs How often to send multicast scan (default 30s)
   * @param bind listen address for the LAN sockets (`native.bind`; empty or 0.0.0.0 = all interfaces)
   */
  start(onDiscovery: LanDiscoveryCallback, onStatus: LanStatusCallback, scanIntervalMs = 30_000, bind = ""): void {
    this.onDiscovery = onDiscovery;
    this.onStatus = onStatus;

    // The fleet's address choice (network-address.ts): empty and the wildcards choose every address; a chosen address
    // no interface of this host carries falls back to every address, with exactly one warning.
    let bindAddr = chosenAddress(bind);
    if (bindAddr && !carriesAddress(bindAddr, "IPv4")) {
      this.log.warn(
        `LAN: the selected network address ${bindAddr} is on no network interface of this host — using every address`,
      );
      bindAddr = undefined;
    }
    if (bindAddr) {
      this.log.info(`LAN binding to network interface ${bindAddr}`);
    }

    this.multicastBind = bindAddr;

    // Persistent send-socket for commands — create once, close in stop().
    this.sendSocket = dgram.createSocket("udp4");
    this.sendSocket.on("error", err => {
      this.reportSocketError("send", err, bindAddr);
    });
    // Pin the command socket's source to the chosen interface so unicast
    // commands/devStatus egress it AND devices reply to bindAddr:4002 (where
    // listenSocket is bound). Without binding, the OS auto-selects the source on
    // a multi-homed host and replies can miss the listen socket. Skipped for the
    // all-interfaces default (bindAddr undefined) — behaviour unchanged there.
    if (bindAddr) {
      this.sendSocket.bind(0, bindAddr);
    }

    // Listen socket for responses (port 4002) — must be ready before first scan.
    // NOT reuseAddr (audit A5): UDP has no TIME_WAIT, a restart does not need it,
    // and with it two processes both got the port and each heard only part of
    // the replies — silently. Without it a second process fails loudly.
    this.listenSocket = dgram.createSocket("udp4");
    this.listenSocket.on("message", (msg, rinfo) => {
      this.handleMessage(msg, rinfo.address);
    });
    this.listenSocket.on("error", err => {
      this.listening = false;
      // EADDRINUSE = port 4002 already taken by another process. The bind
      // fails, so no scan starts and the LAN channel is down as a whole — the
      // user has to free the port (audit A5).
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EADDRINUSE") {
        const message = `LAN listen port ${LISTEN_PORT} is already in use by another process (a second instance, homebridge-govee, govee2mqtt) — local control is off until it is free`;
        this.log.warn(message);
        this.onListenPortBusy?.(message);
      } else {
        this.reportSocketError("listen", err, bindAddr);
      }
    });
    this.listenSocket.bind(LISTEN_PORT, bindAddr, () => {
      // stop() may have been called between listenSocket.bind and this
      // callback firing — bail out so we don't spin up a scan socket and a
      // recurring timer behind the back of a torn-down LAN client.
      if (this.stopped) {
        return;
      }
      this.listening = true;
      this.log.debug(`LAN listening on port ${LISTEN_PORT}`);
      this.onListenReady?.();

      // Scan socket for multicast discovery (port 4001) — started after listen is ready
      this.scanSocket = dgram.createSocket({ type: "udp4", reuseAddr: true });
      this.scanSocket.on("error", err => {
        this.reportSocketError("scan", err, bindAddr);
      });
      // bind(0, bindAddr) — ephemeral port, but bound to the chosen interface.
      // Previously bind() without an address → ANY → asymmetric to the listen
      // socket that uses bindAddr.
      this.scanSocket.bind(0, bindAddr, () => {
        if (this.stopped) {
          return;
        }
        this.scanSocket?.setBroadcast(true);
        try {
          this.scanSocket?.addMembership(MULTICAST_ADDR, bindAddr);
        } catch {
          // A membership fail is typically an OS routing issue (e.g. interface
          // bindAddr not in the multicast routing table). LAN discovery stays
          // partially functional via setBroadcast(true), but that is asymmetric
          // — replies may not come back. Log at info level so the user can find
          // the cause of the "no devices" symptom in the logs.
          this.log.info(
            `LAN: could not join multicast group on ${bindAddr ?? "default interface"} — discovery may be incomplete`,
          );
        }
        // Pin OUTGOING multicast to the chosen interface. Binding the socket to
        // bindAddr only sets the source address — the multicast egress interface
        // is controlled by IP_MULTICAST_IF (setMulticastInterface); without it the
        // OS picks via its default route, so the discovery scan can leave the
        // wrong interface on a multi-homed host despite an explicit selection
        // (Node dgram docs). Skipped for the all-interfaces default.
        if (bindAddr) {
          try {
            this.scanSocket?.setMulticastInterface(bindAddr);
          } catch {
            this.log.info(
              `LAN: could not pin multicast egress to ${bindAddr} — outgoing discovery may use the default interface`,
            );
          }
        }
        this.sendScan();
      });

      // Periodic scan — guard the timer creation in case stop() raced with
      // the bind callback, otherwise we'd leave a setInterval running
      // against a torn-down LAN client.
      if (!this.stopped) {
        this.scanTimer = this.timers.setInterval(() => {
          this.sendScan();
        }, scanIntervalMs);
      }
    });
  }

  /**
   * Snapshot of the discovery cache + last-command-sent timestamps for
   * the runtime-state diag export. Returns plain serialisable shapes so
   * the DiagnosticsCollector can clone-and-cap them safely.
   */
  getDiagSnapshot(): {
    seenDeviceIps: string[];
    lastCommandSentMs: Record<string, number>;
    discovery: DiscoveryMode;
    enteredAddresses: string[];
    accountAddresses: string[];
  } {
    // `<id>:<address>` like the seen ones — the report's placeholders take a Govee id beside a colon.
    const pairs = (map: Map<string, string>): string[] => [...map].map(([id, ip]) => `${id}:${ip}`);
    return {
      seenDeviceIps: Array.from(this.seenDeviceIps),
      lastCommandSentMs: Object.fromEntries(this.lastCommandSentMs),
      discovery: this.discovery,
      enteredAddresses: pairs(this.typedAddresses),
      accountAddresses: pairs(this.accountAddresses),
    };
  }

  /**
   * Set where the scan goes — before {@link start}; the setting does not change while the instance runs.
   *
   * @param mode The mode of `native.discovery`
   */
  setDiscovery(mode: DiscoveryMode): void {
    this.discovery = mode;
  }

  /**
   * Set or remove the address the user entered for a light — the scan asks it from now on (not with `search`).
   *
   * @param deviceId Govee's device id of the light
   * @param ip The address, or null to remove it
   */
  setTypedAddress(deviceId: string, ip: string | null): void {
    if (ip === null) {
      this.typedAddresses.delete(deviceId);
    } else {
      this.typedAddresses.set(deviceId, ip);
    }
  }

  /**
   * The address the user entered for a light, or undefined.
   *
   * @param deviceId Govee's device id of the light
   */
  typedAddressOf(deviceId: string): string | undefined {
    return this.typedAddresses.get(deviceId);
  }

  /**
   * Every address the user entered, by Govee's device id — also of a light that has not answered yet in this run.
   */
  typedAddressList(): Array<{ deviceId: string; ip: string }> {
    return [...this.typedAddresses].map(([deviceId, ip]) => ({ deviceId, ip }));
  }

  /**
   * Remember the address Govee's account reports for a light — the scan asks it too (not with `manual`). A light whose
   * network drops multicast and broadcast (a container's bridge) is then still found, by its own address.
   *
   * @param deviceId Govee's device id of the light
   * @param ip The reported address
   */
  rememberAccountAddress(deviceId: string, ip: string): void {
    this.accountAddresses.set(deviceId, ip);
  }

  /**
   * Forget every address of a light the user deleted — the scan stops asking it.
   *
   * @param deviceId Govee's device id of the light
   */
  forgetDevice(deviceId: string): void {
    this.typedAddresses.delete(deviceId);
    this.accountAddresses.delete(deviceId);
  }

  /**
   * Ask one address directly who answers there — the add and edit dialog of the device manager. One scan datagram
   * within the LAN limit of that address; the light that answers from the address in time is the answer. Its answer
   * also goes the usual way (`onDiscovery`), like every answer to the search.
   *
   * @param ip The address to ask
   * @param waitMs How long to wait for the answer
   */
  probe(ip: string, waitMs: number): Promise<LanProbe> {
    if (!this.listening || !this.scanSocket || this.stopped) {
      return Promise.resolve({ kind: "notListening" });
    }
    const sent = this.gate.tryAdmit(LAN_DISCOVERY, ip);
    if (!sent) {
      return Promise.resolve({ kind: "limit" });
    }
    return new Promise<LanProbe>(resolve => {
      let timer: ioBroker.Timeout | undefined = undefined;
      const answer = (result: LanProbe): void => {
        this.probes.get(ip)?.delete(answer);
        if (this.probes.get(ip)?.size === 0) {
          this.probes.delete(ip);
        }
        if (timer !== undefined) {
          this.timers.clearTimeout(timer);
          this.probeTimers.delete(timer);
        }
        resolve(result);
      };
      const askers = this.probes.get(ip) ?? new Set<(answer: LanProbe) => void>();
      askers.add(answer);
      this.probes.set(ip, askers);
      timer = this.timers.setTimeout(() => answer({ kind: "silent" }), waitMs);
      if (timer === undefined) {
        // the adapter is stopping — no timer, no answer to wait for
        answer({ kind: "notListening" });
        return;
      }
      this.probeTimers.add(timer);
      const buf = this.scanDatagram();
      this.scanSocket?.send(buf, 0, buf.length, SCAN_PORT, ip, err => {
        if (err) {
          this.log.debug(`LAN probe send error (${ip}): ${err.message}`);
        }
      });
      sent();
    });
  }

  /** What the next process of this instance must know of the LAN limits (limit-memory.ts). */
  limitMemory(): LaneMemory {
    return this.gate.memory();
  }

  /**
   * Lay in what the previous process sent within the LAN limits — a scan right after a restart counts with the one
   * before it.
   *
   * @param memory What the previous process left
   */
  rememberLimits(memory: LaneMemory): void {
    this.gate.remember(memory);
  }

  /** Stop all sockets and timers */
  stop(): void {
    this.stopped = true;
    this.listening = false;
    if (this.scanTimer) {
      this.timers.clearInterval(this.scanTimer);
      this.scanTimer = undefined;
    }
    // Cancel any deferred wizard-flash bursts that haven't fired yet.
    for (const handle of this.pendingFlashTimers) {
      this.timers.clearTimeout(handle);
    }
    this.pendingFlashTimers.clear();
    // Datagrams still waiting for a light's limit go nowhere after a stop.
    for (const handle of this.pacedTimers.values()) {
      if (handle !== undefined) {
        this.timers.clearTimeout(handle);
      }
    }
    this.pacedTimers.clear();
    this.paced.clear();
    // An asker still waiting hears that nothing can answer any more.
    for (const handle of this.probeTimers) {
      this.timers.clearTimeout(handle);
    }
    this.probeTimers.clear();
    const waiting = [...this.probes.values()].flatMap(askers => [...askers]);
    this.probes.clear();
    waiting.forEach(answer => answer({ kind: "notListening" }));
    if (this.scanSocket) {
      // dropMembership symmetric to addMembership — on macOS/Windows the
      // multicast filter could otherwise linger on the NIC until process exit.
      try {
        if (this.multicastBind) {
          this.scanSocket.dropMembership(MULTICAST_ADDR, this.multicastBind);
        }
      } catch {
        /* ignore — best-effort */
      }
      try {
        this.scanSocket.close();
      } catch {
        /* ignore */
      }
      this.scanSocket = null;
    }
    if (this.listenSocket) {
      try {
        this.listenSocket.close();
      } catch {
        /* ignore */
      }
      this.listenSocket = null;
    }
    if (this.sendSocket) {
      try {
        this.sendSocket.close();
      } catch {
        /* ignore */
      }
      this.sendSocket = null;
    }
    // L4 — clear seenDeviceIps, otherwise entries survive between start/stop
    // cycles in the same process (correctness unaffected, but the
    // discovery-log info on an IP change would be lost).
    this.seenDeviceIps.clear();
    // Same for the per-IP command timestamps — symmetric teardown so a
    // start/stop cycle doesn't carry stale Δt annotations into the next run.
    this.lastCommandSentMs.clear();
    this.multicastBind = undefined;
  }

  /**
   * Send a control command to a device via LAN.
   *
   * @param ip Device IP address
   * @param cmd Command name (turn, brightness, colorwc, devStatus)
   * @param data Command data
   * @returns Settles once the datagram is on the wire; rejects when it could not be sent (GV-13)
   */
  private sendCommand(ip: string, cmd: string, data: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
      this.enqueue(ip, cmd, data, err => (err ? reject(err) : resolve()));
    });
  }

  /**
   * Put a datagram on the wire, or behind the ones that wait for the light's control limit.
   *
   * @param ip Device IP address
   * @param cmd Command name
   * @param data Command data
   * @param done Told once whether it could be sent
   */
  private enqueue(ip: string, cmd: string, data: Record<string, unknown>, done: (err: Error | null) => void): void {
    if (!this.sendSocket) {
      this.dropUnsent(ip, cmd, data, done);
      return;
    }
    // The light's control limit (api-limits.json): a datagram over it waits, in order, behind the ones before it. Bound to
    // the context it was asked in — released by a timer another command armed, it still belongs to its own command.
    const send = AsyncResource.bind((): void => this.transmit(ip, cmd, data, done));
    const waiting = this.paced.get(ip);
    if (waiting) {
      waiting.push(send);
      return;
    }
    const sent = this.gate.tryAdmit(LAN_CONTROL, ip);
    if (sent) {
      send();
      // the datagram counts from its send — the stamp comes right after it (call-gate.ts)
      sent();
      return;
    }
    this.log.debug(`LAN ${cmd} to ${ip} waits for the control limit`);
    this.paced.set(ip, [send]);
    this.releaseLater(ip);
  }

  /**
   * Arm the release of the datagrams waiting for a light, at the moment its limit has room again.
   *
   * @param ip Device IP address
   */
  private releaseLater(ip: string): void {
    this.pacedTimers.set(
      ip,
      this.timers.setTimeout(
        () => {
          this.pacedTimers.delete(ip);
          const waiting = this.paced.get(ip);
          while (waiting && waiting.length > 0) {
            const sent = this.gate.tryAdmit(LAN_CONTROL, ip);
            if (!sent) {
              break;
            }
            waiting.shift()!();
            sent();
          }
          if (!waiting || waiting.length === 0) {
            this.paced.delete(ip);
          } else {
            this.releaseLater(ip);
          }
        },
        this.gate.waitMs(LAN_CONTROL, ip),
      ),
    );
  }

  /**
   * A datagram there is no socket for.
   *
   * @param ip Device IP address
   * @param cmd Command name
   * @param data Command data
   * @param done Told that it was not sent
   */
  private dropUnsent(ip: string, cmd: string, data: Record<string, unknown>, done: (err: Error | null) => void): void {
    this.log.debug(`LAN send dropped (socket not ready): ${cmd} → ${ip}`);
    this.onSend?.(ip, cmd, data, 0, "socket not ready");
    done(new Error("the LAN connection is not ready"));
  }

  /**
   * Put one control datagram on the wire.
   *
   * @param ip Device IP address
   * @param cmd Command name
   * @param data Command data
   * @param done Told once whether it could be sent
   */
  private transmit(ip: string, cmd: string, data: Record<string, unknown>, done: (err: Error | null) => void): void {
    if (!this.sendSocket) {
      this.dropUnsent(ip, cmd, data, done);
      return;
    }
    const message: LanMessage = {
      msg: { cmd, data },
    };
    const buf = Buffer.from(JSON.stringify(message));
    // L5 — the Govee spec is UDP-PMTU-bound. Warn on very large ptReal payloads
    // (many BLE packets in JSON) so the user knows why something gets lost.
    if (buf.length > 1400) {
      this.log.debug(`LAN payload large (${buf.length} bytes) — may be PMTU-fragmented for ${ip}`);
    }
    this.sendSocket.send(buf, 0, buf.length, COMMAND_PORT, ip, err => {
      if (err) {
        // One send path, one rule (audit DRY-9): an unreachable lamp is a state,
        // not a line (krobi 2026-10-03), so a network failure stays on debug; any
        // other failure towards an address warns once per kind until a send to
        // it succeeds again.
        logCallFailure(this.logOnce, this.log, `send:${ip}`, err, `LAN ${cmd} to ${ip} failed: ${err.message}`);
        this.onSend?.(ip, cmd, data, buf.length, err.message);
      } else {
        this.logOnce.forget(`send:${ip}`);
        this.log.debug(`LAN ${cmd} sent to ${ip}: ${buf.length} bytes`);
        this.lastCommandSentMs.set(ip, Date.now());
        this.onSend?.(ip, cmd, data, buf.length);
      }
      done(err);
    });
  }

  /**
   * A datagram nobody waits for — a status question, a step of the segment wizard. That it failed is in the log and in
   * the report already.
   *
   * @param sent The datagram
   */
  private unattended(sent: Promise<void>): void {
    sent.catch(() => {});
  }

  /**
   * Send power command
   *
   * @param ip Device IP address
   * @param on Power state
   */
  setPower(ip: string, on: boolean): Promise<void> {
    return this.sendCommand(ip, "turn", { value: on ? 1 : 0 });
  }

  /**
   * Send brightness command
   *
   * @param ip Device IP address
   * @param brightness Brightness 0-100
   */
  setBrightness(ip: string, brightness: number): Promise<void> {
    return this.sendCommand(ip, "brightness", {
      value: clampByte0_100(brightness),
    });
  }

  /**
   * Send color command. Inputs are clamped to 0-255 — out-of-range values
   * from upstream coercion paths (capability-mapper, command-router) would
   * otherwise be sent verbatim and produce undefined-behaviour at the device.
   *
   * @param ip Device IP address
   * @param r Red channel 0-255
   * @param g Green channel 0-255
   * @param b Blue channel 0-255
   */
  setColor(ip: string, r: number, g: number, b: number): Promise<void> {
    return this.sendCommand(ip, "colorwc", {
      color: { r: clampByte(r), g: clampByte(g), b: clampByte(b) },
      colorTemInKelvin: 0,
    });
  }

  /**
   * Send color temperature command. Out-of-band kelvin values are clamped
   * to Govee's published 2000-9000 K range (per-device range may be tighter,
   * those are corrected via {@link applyColorTempQuirk} upstream).
   *
   * @param ip Device IP address
   * @param kelvin Color temperature in Kelvin
   */
  setColorTemperature(ip: string, kelvin: number): Promise<void> {
    const clamped = lanColorTemperatureK(kelvin);
    return this.sendCommand(ip, "colorwc", {
      color: { r: 0, g: 0, b: 0 },
      colorTemInKelvin: clamped,
    });
  }

  /**
   * Send a scene via ptReal BLE-passthrough.
   * Builds multi-packet BLE data from scenceParam + final scene-code packet.
   *
   * @param ip Device IP address
   * @param sceneCode Scene code from scene library (must be > 0)
   * @param scenceParam Base64-encoded scene parameter data (may be empty for simple presets)
   * @param sceneType Govee's `sceneType` of the library effect (picks the command byte)
   * @param encoding The model's `sceneEncoding` quirk, if any
   */
  setScene(
    ip: string,
    sceneCode: number,
    scenceParam: string,
    sceneType?: number | null,
    encoding?: SceneEncoding,
  ): Promise<void> {
    if (sceneCode <= 0) {
      return Promise.reject(new Error("Govee names no code for this scene"));
    }
    const packets = buildScenePackets(sceneCode, scenceParam, sceneType, encoding);
    return this.sendPtReal(ip, packets);
  }

  /**
   * Send raw ptReal BLE-passthrough packets to a device.
   *
   * @param ip Device IP address
   * @param base64Packets Array of Base64-encoded 20-byte BLE packets
   */
  sendPtReal(ip: string, base64Packets: string[]): Promise<void> {
    return this.sendCommand(ip, "ptReal", { command: base64Packets });
  }

  /**
   * Set gradient toggle via ptReal BLE-passthrough.
   *
   * @param ip Device IP address
   * @param on Gradient on/off
   */
  setGradient(ip: string, on: boolean): Promise<void> {
    return this.sendPtReal(ip, [buildGradientPacket(on)]);
  }

  /**
   * Switch one part of a lamp via ptReal BLE-passthrough.
   *
   * @param ip Device IP address
   * @param part The device's part number (catalogue quirk `partSwitches`)
   * @param on Part on/off
   * @param encoding The catalogue's `partSwitchEncoding` quirk, none for the usual frame
   */
  setPartSwitch(ip: string, part: number, on: boolean, encoding?: PartSwitchEncoding): Promise<void> {
    return this.sendPtReal(ip, [buildPartSwitchPacket(part, on, encoding)]);
  }

  /**
   * Activate a DIY scene via ptReal BLE-passthrough.
   * Sends A1 multi-packet data (if provided) + activation command.
   *
   * @param ip Device IP address
   * @param scenceParam Base64-encoded DIY parameter data (may be empty to activate last DIY)
   */
  setDiyScene(ip: string, scenceParam: string): Promise<void> {
    const packets = buildDiyPackets(scenceParam);
    return this.sendPtReal(ip, packets);
  }

  /**
   * Set music mode via ptReal BLE-passthrough.
   *
   * @param ip Device IP address
   * @param effect The effect as the device knows it
   * @param sensitivity Sensitivity 0-100
   * @param color Fixed colour; absent = the effect picks its own
   * @param color.r Red 0-255
   * @param color.g Green 0-255
   * @param color.b Blue 0-255
   */
  setMusicMode(
    ip: string,
    effect: MusicEffect,
    sensitivity: number,
    color?: { r: number; g: number; b: number },
  ): Promise<void> {
    return this.sendPtReal(ip, [buildMusicModePacket(effect, sensitivity, color)]);
  }

  /**
   * Set segment color via ptReal BLE-passthrough.
   *
   * @param ip Device IP address
   * @param r Red 0-255
   * @param g Green 0-255
   * @param b Blue 0-255
   * @param segments Array of 0-based segment indices
   * @param encoding The model's `segmentEncoding` quirk, if any
   */
  setSegmentColor(
    ip: string,
    r: number,
    g: number,
    b: number,
    segments: number[],
    encoding?: SegmentEncoding,
  ): Promise<void> {
    return this.sendPtReal(ip, [buildSegmentColorPacket(r, g, b, segments, encoding)]);
  }

  /**
   * Set segment brightness via ptReal BLE-passthrough.
   *
   * @param ip Device IP address
   * @param brightness Brightness 0-100
   * @param segments Array of 0-based segment indices
   * @param encoding The model's `segmentEncoding` quirk, if any
   */
  setSegmentBrightness(ip: string, brightness: number, segments: number[], encoding?: SegmentEncoding): Promise<void> {
    return this.sendPtReal(ip, [buildSegmentBrightnessPacket(brightness, segments, encoding)]);
  }

  /**
   * Flash a single segment bright white and dim all other segments, in ONE
   * atomic ptReal transmission. All three required BLE packets are bundled
   * into a single UDP datagram so the device cannot drop intermediate steps.
   *
   * The "dim everything else" packet targets the full bitmask width (56
   * segments — the Govee protocol's upper bound: 7 bytes × 8 bits). This
   * covers under-report cases where the Cloud says "15 segments" but the
   * strip physically has more. Without this the unreported segments keep
   * shining at whatever brightness they had before the wizard started.
   *
   * Packet order:
   *   0. `colorwc` — force static-color mode (segment_color_setting packets
   *      are ignored while the device is in Scene/Gradient/Music mode)
   *   1. All segments except idx (up to idx 55) → brightness 0
   *   2. Target segment → color 0xFFFFFF (full white)
   *   3. Target segment → brightness 100 (make it bright)
   *
   * @param ip Device IP address
   * @param idx Target segment index (0-based) to flash white
   * @param encoding The model's `segmentEncoding` quirk, if any
   */
  flashSingleSegment(ip: string, idx: number, encoding?: SegmentEncoding): void {
    if (idx < 0 || idx >= SEGMENT_COUNT_MAX) {
      return;
    }
    const MAX_SEGMENTS = SEGMENT_COUNT_MAX;
    const others = Array.from({ length: MAX_SEGMENTS }, (_, i) => i).filter(i => i !== idx);
    // Step 0: force color mode. Without this, the strip stays in whatever
    // mode it was (Scene/Gradient/Music) and silently ignores the three
    // ptReal packets below. The colorwc command resets to a known static
    // state that accepts segment-level overrides.
    this.unattended(this.setColor(ip, 0xff, 0xff, 0xff));
    // Small delay so the firmware can apply the mode switch before the
    // next UDP burst — Govee's observed minimum is ~50 ms. The handle is
    // tracked so stop() can cancel it explicitly: ioBroker timers eventually
    // fire into a torn-down adapter otherwise (the wrapper-tracked handles
    // get cleared in onUnload, but only via this Set).
    const delayMs = FORCE_COLOR_MODE_SETTLE_MS;
    const handle = this.timers.setTimeout(() => {
      if (handle !== undefined) {
        this.pendingFlashTimers.delete(handle);
      }
      if (this.stopped || !this.sendSocket) {
        return;
      }
      this.unattended(
        this.sendPtReal(ip, [
          buildSegmentBrightnessPacket(0, others, encoding),
          buildSegmentColorPacket(0xff, 0xff, 0xff, [idx], encoding),
          buildSegmentBrightnessPacket(100, [idx], encoding),
        ]),
      );
    }, delayMs);
    if (handle !== undefined) {
      this.pendingFlashTimers.add(handle);
    }
  }

  /**
   * Restore a segment strip to a uniform color + brightness in one atomic
   * ptReal transmission. Used at wizard end/abort to put the strip back to
   * the captured baseline.
   *
   * @param ip Device IP address
   * @param total Total number of segments
   * @param r Red 0-255
   * @param g Green 0-255
   * @param b Blue 0-255
   * @param brightness Brightness 0-100
   * @param encoding The model's `segmentEncoding` quirk, if any
   */
  restoreAllSegments(
    ip: string,
    total: number,
    r: number,
    g: number,
    b: number,
    brightness: number,
    encoding?: SegmentEncoding,
  ): void {
    if (total <= 0) {
      return;
    }
    const all = Array.from({ length: total }, (_, i) => i);
    this.unattended(
      this.sendPtReal(ip, [
        buildSegmentColorPacket(r, g, b, all, encoding),
        buildSegmentBrightnessPacket(brightness, all, encoding),
      ]),
    );
  }

  /**
   * Request device status
   *
   * @param ip Device IP address
   */
  requestStatus(ip: string): void {
    this.unattended(this.sendCommand(ip, "devStatus", {}));
  }

  /** Whether the listen socket is bound — the LAN channel can hear replies. */
  isListening(): boolean {
    return this.listening;
  }

  /** The scan datagram Govee's lights answer. */
  private scanDatagram(): Buffer {
    const scanMsg: LanMessage = {
      msg: { cmd: "scan", data: { account_topic: "reserve" } },
    };
    return Buffer.from(JSON.stringify(scanMsg));
  }

  /**
   * Where the scan goes, by the {@link DiscoveryMode}:
   *
   * - The network search (`mixed`, `search`): the multicast group, the broadcast address of the selected network
   *   interface (every interface's for "all interfaces"), every address a light answered from, and every address
   *   Govee's account reports for a light. Multicast alone missed devices whose network drops it (govee2mqtt
   *   `lan_api.rs`, homebridge-govee `lan.js`); no fixed limited broadcast (2.41.0).
   * - The addresses the user entered (`mixed`, `manual`).
   *
   * `manual` asks the entered addresses alone — no multicast, no broadcast, no other address.
   */
  scanTargets(): string[] {
    const targets = new Set<string>();
    if (this.discovery !== "manual") {
      targets.add(MULTICAST_ADDR);
      interfaceBroadcasts(this.multicastBind, localNets()).forEach(ip => targets.add(ip));
      this.seenDeviceIps.forEach(key => targets.add(key.slice(key.lastIndexOf(":") + 1)));
      this.accountAddresses.forEach(ip => targets.add(ip));
    }
    if (this.discovery !== "search") {
      this.typedAddresses.forEach(ip => targets.add(ip));
    }
    return [...targets];
  }

  /** Send the scan to every target of {@link scanTargets}, each within its LAN limit. */
  private sendScan(): void {
    const buf = this.scanDatagram();
    for (const target of this.scanTargets()) {
      // The discovery limit per host (api-limits.json): a target scanned too often is skipped this round.
      const sent = this.gate.tryAdmit(LAN_DISCOVERY, target);
      if (!sent) {
        this.log.debug(`LAN scan to ${target} skipped — discovery limit`);
        continue;
      }
      this.scanSocket?.send(buf, 0, buf.length, SCAN_PORT, target, err => {
        if (err) {
          this.log.debug(`LAN scan send error (${target}): ${err.message}`);
        }
      });
      sent();
    }
  }

  /**
   * Parse incoming UDP message
   *
   * @param msg Raw UDP message buffer
   * @param sourceIp Source IP address from UDP rinfo
   */
  private handleMessage(msg: Buffer, sourceIp: string): void {
    // L9 — size bound. Pathological packets (several reassembled UDP frames)
    // could be 64KB+. JSON.parse of 64KB+ blocks the event loop for ms spans —
    // noticeable with many devices at once.
    if (msg.length > 8192) {
      this.log.debug(`LAN message dropped from ${sourceIp}: oversize ${msg.length} bytes`);
      this.onUnreadable?.(sourceIp, msg.toString(), `oversize ${msg.length} bytes`);
      return;
    }
    let cmd: string;
    let payload: Record<string, unknown>;
    try {
      const data = JSON.parse(msg.toString()) as {
        msg?: { cmd?: string; data?: Record<string, unknown> };
      };
      if (!data.msg?.cmd || typeof data.msg.cmd !== "string") {
        return;
      }
      cmd = data.msg.cmd;
      const rawPayload = data.msg.data;
      if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
        // No data object is no report — handed on as `{}`, a devStatus without
        // data read as "off, brightness 0" and switched the light off in the tree.
        this.log.debug(`LAN: ${cmd} from ${sourceIp} carries no data object — ignored`);
        this.onUnreadable?.(sourceIp, msg.toString(), `${cmd} without a data object`);
        return;
      }
      payload = rawPayload;
    } catch {
      this.log.debug(`LAN: Failed to parse message: ${msg.toString().slice(0, 200)}`);
      this.onUnreadable?.(sourceIp, msg.toString(), "not JSON");
      return;
    }
    // Handing on is separate from parsing (audit A9): a handler that throws
    // is a handler failure, never "failed to parse" — the old single try
    // blamed the packet for the adapter's own error.
    try {
      if (cmd === "scan") {
        this.handleScanResponse(payload, sourceIp);
      } else if (cmd === "devStatus") {
        this.handleStatusResponse(payload, sourceIp);
      }
    } catch (e) {
      this.log.debug(`LAN: ${cmd} handler failed for ${sourceIp}: ${errText(e)}`);
    }
  }

  /**
   * Handle scan response — new device found. The device's IP is taken from the
   * UDP source address, NOT the attacker-controllable `data.ip` payload field
   * (SEC-M1) — otherwise a spoofed scan reply could redirect a device's
   * outbound commands to an attacker-chosen IP.
   *
   * @param data Parsed scan response payload
   * @param sourceIp Source IP from the UDP rinfo — the authentic device address
   */
  private handleScanResponse(data: Record<string, unknown>, sourceIp: string): void {
    // Defensive type checks — LAN payload comes over the wire, treat as untrusted
    // `ip` is not required (audit M2): the address comes from the UDP source,
    // and firmware that omits the field was ignored until 2.40.0
    // (homebridge-govee #1313; govee2mqtt `lan_api.rs` reads the source too).
    if (typeof data.device !== "string" || typeof data.sku !== "string" || !data.device || !data.sku) {
      return;
    }

    // Length bounds — a spoofed-discovery flood could carry absurdly padded
    // device/sku strings; a real Govee deviceId is <=47 chars, a SKU <=~8 (SEC-H2).
    if (data.device.length > 64 || data.sku.length > 24) {
      return;
    }

    const lanDevice: LanDevice = {
      // data.ip is never trusted for the binding — the authentic address is the UDP source.
      ip: sourceIp,
      device: data.device,
      sku: data.sku,
    };
    // Whoever asked this address directly hears who answered — before the cap below, which only bounds new identities.
    const askers = this.probes.get(sourceIp);
    if (askers) {
      [...askers].forEach(answer => answer({ kind: "answered", device: lanDevice }));
    }

    const key = `${lanDevice.device}:${lanDevice.ip}`;
    if (!this.seenDeviceIps.has(key)) {
      // Cap distinct LAN identities so a spoofed-discovery flood can't grow the
      // set (and the downstream device map) without bound (SEC-H2). Known
      // devices always pass; only brand-new identities beyond the cap drop.
      if (this.seenDeviceIps.size >= MAX_DISTINCT_LAN_DEVICES) {
        if (!this.lanFloodWarned) {
          this.lanFloodWarned = true;
          this.log.warn(
            `LAN discovery cap reached (${MAX_DISTINCT_LAN_DEVICES}) — ignoring further new devices; check for a misbehaving or hostile device on your network`,
          );
        }
        return;
      }
      // Evict any stale entries for the same device at different IPs so the
      // set stays bounded by the actual number of devices, not the full
      // history of IPs they ever had.
      const staleSuffix = `${lanDevice.device}:`;
      for (const existing of this.seenDeviceIps) {
        if (existing.startsWith(staleSuffix) && existing !== key) {
          this.seenDeviceIps.delete(existing);
          // The command-timestamp map is keyed by IP — drop the entry for the
          // device's abandoned IP so the map stays bounded by live addresses.
          this.lastCommandSentMs.delete(existing.slice(staleSuffix.length));
        }
      }
      this.seenDeviceIps.add(key);
      this.log.debug(`LAN: Found ${lanDevice.sku} (${lanDevice.device}) at ${lanDevice.ip}`);
    }
    this.onScanRecord?.(lanDevice);
    this.onDiscovery?.(lanDevice);
  }

  /**
   * Handle status response — matched to device by source IP.
   * Defensive against malformed/partial payloads — all fields coerced to safe defaults.
   *
   * @param data Parsed status response payload
   * @param sourceIp Source IP address from UDP message
   */
  private handleStatusResponse(data: Record<string, unknown>, sourceIp: string): void {
    const toNum = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    const colorRaw = data.color;
    const color =
      colorRaw && typeof colorRaw === "object"
        ? {
            r: toNum((colorRaw as Record<string, unknown>).r),
            g: toNum((colorRaw as Record<string, unknown>).g),
            b: toNum((colorRaw as Record<string, unknown>).b),
          }
        : { r: 0, g: 0, b: 0 };

    const status: LanStatus = {
      onOff: toNum(data.onOff),
      brightness: toNum(data.brightness),
      color,
      colorTemInKelvin: toNum(data.colorTemInKelvin),
    };

    // Approximate "did this follow a command of ours?" signal — small Δ is
    // *probably* a response, but UDP carries no command ID so it can't be
    // proven. Honest framing: proximity, not proof.
    const lastSend = this.lastCommandSentMs.get(sourceIp);
    if (lastSend !== undefined) {
      const dt = Date.now() - lastSend;
      this.log.debug(`LAN status from ${sourceIp}: Δ ${dt}ms since last command (proximity, not ack)`);
    }

    this.onStatusRecord?.(sourceIp, status);
    this.onStatus?.(sourceIp, status);
  }
}

/**
 * The directed broadcast address of each IPv4 network the scan may use:
 * only the network of the selected address, or every non-internal IPv4
 * network for "all interfaces". Computed from address and prefix length, so a /23
 * gets its real broadcast. A selected address the host no longer has yields
 * none — the bind error already reports that. A /31 or /32 has no broadcast.
 * The networks come from the fleet master `network-address.ts` (`localNets`),
 * the one place that reads the host's interfaces.
 *
 * @param bind The selected interface address, undefined for all interfaces
 * @param nets The host's networks (`localNets()`)
 */
export function interfaceBroadcasts(bind: string | undefined, nets: readonly LocalNet[]): string[] {
  const toInt = (ip: string): number => ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
  const out = new Set<string>();
  for (const net of nets) {
    if (net.family !== "IPv4" || net.internal) {
      continue;
    }
    if (bind !== undefined && net.address !== bind) {
      continue;
    }
    if (net.prefixLength >= 31) {
      continue;
    }
    const mask = net.prefixLength === 0 ? 0 : (0xffffffff << (32 - net.prefixLength)) >>> 0;
    const broadcast = (toInt(net.address) | ~mask) >>> 0;
    out.add([24, 16, 8, 0].map(shift => (broadcast >>> shift) & 0xff).join("."));
  }
  return [...out];
}

/**
 * The colour temperature the LAN protocol actually carries: Govee's published
 * LAN range 2000–9000 K, rounded. A device may declare a wider range
 * (H1630/H1771: 1000–10000) — what goes out over LAN is still this, and the
 * router confirms THIS value, not the written one (audit N19).
 *
 * @param kelvin Requested colour temperature
 */
export function lanColorTemperatureK(kelvin: number): number {
  return Number.isFinite(kelvin) ? Math.max(2000, Math.min(9000, Math.round(kelvin))) : 2000;
}

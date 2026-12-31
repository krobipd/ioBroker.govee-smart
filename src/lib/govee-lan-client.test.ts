import { AsyncLocalStorage } from "node:async_hooks";
import {
  DISCOVERY_MODES,
  discoveryModeOf,
  GoveeLanClient,
  interfaceBroadcasts,
  unknownDiscoveryMode,
} from "./govee-lan-client";
import { localNets } from "./network-address";
import {
  buildGradientPacket,
  buildMusicModePacket,
  buildScenePackets,
  buildSegmentBrightnessPacket,
  buildSegmentColorPacket,
} from "./ble-frame";
import type { LanDevice, LanStatus, TimerAdapter } from "./types";
import type * as NodeOs from "node:os";

// dgram is mocked so the interface-pinning behaviour in start() (setMulticastInterface
// on the scan socket + bind on the command socket) is unit-testable. The rest of the
// suite never calls start(), so these mocks stay inert for those tests.
const dgramMock = vi.hoisted(() => {
  interface SentDatagram {
    buf: Buffer;
    port: number;
    address: string;
  }
  const sockets: Array<{
    binds: Array<[unknown, unknown]>;
    mcastIf: unknown[];
    handlers: Record<string, Array<(...a: unknown[]) => void>>;
    sends: SentDatagram[];
    /** When set, every send() reports this error to its callback instead of success. */
    sendError: Error | null;
    /** The options createSocket() was called with (A5: reuseAddr on the listen socket). */
    opts: unknown;
  }> = [];
  const make = (opts?: unknown): unknown => {
    const s = {
      opts,
      binds: [] as Array<[unknown, unknown]>,
      mcastIf: [] as unknown[],
      handlers: {} as Record<string, Array<(...a: unknown[]) => void>>,
      sends: [] as SentDatagram[],
      sendError: null as Error | null,
      on: (ev: unknown, cb: unknown) => {
        const key = String(ev);
        (s.handlers[key] ??= []).push(cb as (...a: unknown[]) => void);
      },
      bind: (a: unknown, b: unknown, c: unknown) => {
        s.binds.push([a, b]);
        if (typeof b === "function") {
          (b as () => void)();
        } else if (typeof c === "function") {
          (c as () => void)();
        }
      },
      setBroadcast: () => {},
      addMembership: () => {},
      dropMembership: () => {},
      setMulticastInterface: (iface: unknown) => s.mcastIf.push(iface),
      // Records the datagram the way node:dgram would put it on the wire and
      // completes the callback, so the send-hook / last-sent bookkeeping runs.
      send: (
        buf: Buffer,
        _off: number,
        _len: number,
        port: number,
        address: string,
        cb?: (e: Error | null) => void,
      ) => {
        s.sends.push({ buf, port, address });
        cb?.(s.sendError);
      },
      close: () => {},
    };
    sockets.push(s);
    return s;
  };
  return { sockets, make };
});
vi.mock("node:dgram", () => ({ createSocket: (opts: unknown) => dgramMock.make(opts) }));

// The host's network cards as os.networkInterfaces() reports them — the scan's
// broadcast targets come from here. One /24 card unless a test sets its own.
const osMock = vi.hoisted(() => {
  // the prefix length as the OS writes it into `cidr` — the fleet master `localNets` reads it from there
  const prefix = (netmask: string): number =>
    netmask.split(".").reduce((bits, part) => bits + Number(part).toString(2).replace(/0/g, "").length, 0);
  const nic = (address: string, netmask: string, internal = false): Record<string, unknown> => ({
    address,
    netmask,
    family: "IPv4",
    mac: "00:00:00:00:00:00",
    internal,
    cidr: `${address}/${prefix(netmask)}`,
  });
  const standard = (): Record<string, Array<Record<string, unknown>>> => ({
    lo0: [nic("127.0.0.1", "255.0.0.0", true)],
    en0: [nic("192.168.1.5", "255.255.255.0")],
  });
  return { nic, standard, interfaces: standard() };
});
vi.mock("node:os", async orig => ({
  ...(await orig<typeof NodeOs>()),
  networkInterfaces: () => osMock.interfaces,
}));

const lanLog = {
  silly: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  level: "debug",
} as unknown as ioBroker.Logger;

const lanTimers = {
  setInterval: () => undefined,
  clearInterval: () => {},
  setTimeout: () => undefined,
  clearTimeout: () => {},
  delay: () => Promise.resolve(),
} as unknown as TimerAdapter;

describe("GoveeLanClient — handleMessage (LAN reply parsing)", () => {
  function makeClient(): {
    client: GoveeLanClient;
    discovered: LanDevice[];
    statuses: Array<{ ip: string; status: LanStatus }>;
    feed: (obj: unknown, ip?: string) => void;
  } {
    const client = new GoveeLanClient(lanLog, lanTimers);
    const discovered: LanDevice[] = [];
    const statuses: Array<{ ip: string; status: LanStatus }> = [];
    (client as any).onDiscovery = (d: LanDevice) => discovered.push(d);
    (client as any).onStatus = (ip: string, s: LanStatus) => statuses.push({ ip, status: s });
    const feed = (obj: unknown, ip = "192.168.1.5"): void =>
      (client as any).handleMessage(Buffer.from(JSON.stringify(obj)), ip);
    return { client, discovered, statuses, feed };
  }

  it("parses a scan response into a discovered LanDevice (ip taken from the UDP source)", () => {
    const { discovered, feed } = makeClient();
    feed({ msg: { cmd: "scan", data: { ip: "192.168.1.50", device: "AA:BB", sku: "H61BE" } } }, "192.168.1.50");
    expect(discovered).toEqual([{ ip: "192.168.1.50", device: "AA:BB", sku: "H61BE" }]);
  });

  it("uses the UDP source IP for a scan reply, ignoring an attacker-claimed payload ip (SEC-M1)", () => {
    const { discovered, feed } = makeClient();
    // data.ip is attacker-controllable; the real device IP is where the packet came from.
    feed({ msg: { cmd: "scan", data: { ip: "10.6.6.6", device: "AA:BB", sku: "H61BE" } } }, "192.168.1.77");
    expect(discovered).toEqual([{ ip: "192.168.1.77", device: "AA:BB", sku: "H61BE" }]);
  });

  it("rejects a scan reply with an absurdly long device or sku (flood padding) (SEC-H2)", () => {
    const { discovered, feed } = makeClient();
    feed({ msg: { cmd: "scan", data: { ip: "x", device: "A".repeat(100), sku: "H61BE" } } }, "10.0.0.1");
    feed({ msg: { cmd: "scan", data: { ip: "x", device: "AA:BB", sku: "H".repeat(50) } } }, "10.0.0.1");
    expect(discovered).toHaveLength(0);
  });

  it("caps distinct LAN identities so a spoofed-discovery flood can't grow unbounded (SEC-H2)", () => {
    const { client, discovered, feed } = makeClient();
    for (let i = 0; i < 600; i++) {
      feed({ msg: { cmd: "scan", data: { ip: "x", device: `AA:BB:${i}`, sku: "H61BE" } } }, "10.0.0.1");
    }
    const seen = (client as any).seenDeviceIps as Set<string>;
    expect(seen.size).toBeLessThanOrEqual(512);
    expect(discovered.length).toBeLessThanOrEqual(512);
  });

  it("ignores a scan response missing a required field (untrusted wire data)", () => {
    const { discovered, feed } = makeClient();
    feed({ msg: { cmd: "scan", data: { ip: "192.168.1.50", device: "AA:BB" } } }); // no sku
    expect(discovered).toHaveLength(0);
  });

  it("parses a devStatus response, coercing fields to safe numbers", () => {
    const { statuses, feed } = makeClient();
    feed(
      {
        msg: {
          cmd: "devStatus",
          data: { onOff: 1, brightness: 80, color: { r: 255, g: 0, b: 128 }, colorTemInKelvin: 4000 },
        },
      },
      "10.0.0.1",
    );
    expect(statuses).toEqual([
      { ip: "10.0.0.1", status: { onOff: 1, brightness: 80, color: { r: 255, g: 0, b: 128 }, colorTemInKelvin: 4000 } },
    ]);
  });

  it("a status field that is missing or unreadable has no value — never 'off', 0 or black", () => {
    // Until 3.3.0 every gap became a zero: a reply without `onOff` read as a light
    // that had switched itself off, and the zero confirmed the datapoint (GV-13).
    const { statuses, feed } = makeClient();
    feed({ msg: { cmd: "devStatus", data: { onOff: "on", brightness: 40, color: "nope" } } });
    feed({ msg: { cmd: "devStatus", data: { onOff: 1, color: { r: 1, g: 2 }, colorTemInKelvin: "4000" } } });
    expect(statuses.map(s => s.status)).toEqual([
      { onOff: null, brightness: 40, color: null, colorTemInKelvin: null },
      { onOff: 1, brightness: null, color: null, colorTemInKelvin: 4000 },
    ]);
  });

  it("a devStatus with no readable field is no report — it goes to the unreadable packets", () => {
    const { client, statuses, feed } = makeClient();
    const unreadable: string[] = [];
    client.onUnreadable = (_from, _raw, reason) => unreadable.push(reason);
    feed({ msg: { cmd: "devStatus", data: { onOff: "on", brightness: null } } });
    feed({ msg: { cmd: "devStatus", data: {} } });
    expect(statuses).toEqual([]);
    expect(unreadable).toHaveLength(2);
    expect(unreadable[0]).toContain("devStatus");
  });

  it("a devStatus without a data object is no report — never 'off, brightness 0'", () => {
    // Handed on as `{}` (2.40.0 development), such a packet read as a light that
    // had switched itself off.
    const { statuses, discovered, feed } = makeClient();
    feed({ msg: { cmd: "devStatus", data: null } }, "10.0.0.1");
    feed({ msg: { cmd: "devStatus", data: [1, 80] } }, "10.0.0.1");
    feed({ msg: { cmd: "devStatus" } }, "10.0.0.1");
    feed({ msg: { cmd: "scan", data: "AA:BB" } }, "10.0.0.1");
    expect(statuses).toEqual([]);
    expect(discovered).toEqual([]);
  });

  it("drops oversize messages (>8192 bytes) without parsing", () => {
    const { discovered, statuses, feed } = makeClient();
    feed({ msg: { cmd: "scan", data: { ip: "1", device: "x", sku: "y", pad: "A".repeat(9000) } } });
    expect(discovered).toHaveLength(0);
    expect(statuses).toHaveLength(0);
  });

  it("ignores invalid JSON and messages without a cmd", () => {
    const client = new GoveeLanClient(lanLog, lanTimers);
    let fired = 0;
    (client as any).onDiscovery = () => fired++;
    (client as any).onStatus = () => fired++;
    (client as any).handleMessage(Buffer.from("{ not json"), "1.2.3.4");
    (client as any).handleMessage(Buffer.from(JSON.stringify({ msg: { data: {} } })), "1.2.3.4");
    expect(fired).toBe(0);
  });

  it("evicts the stale IP entry when the same device reappears at a new (source) IP", () => {
    const { client, feed } = makeClient();
    // The binding IP is the UDP source (SEC-M1), so a device "moving" is a new sourceIp.
    feed({ msg: { cmd: "scan", data: { ip: "unused", device: "AA:BB", sku: "H61BE" } } }, "192.168.1.50");
    feed({ msg: { cmd: "scan", data: { ip: "unused", device: "AA:BB", sku: "H61BE" } } }, "192.168.1.99");
    const seen = (client as any).seenDeviceIps as Set<string>;
    expect(seen.has("AA:BB:192.168.1.99")).toBe(true);
    expect(seen.has("AA:BB:192.168.1.50")).toBe(false); // stale entry evicted
  });
});

describe("GoveeLanClient — network interface pinning (multi-homed)", () => {
  beforeEach(() => {
    dgramMock.sockets.length = 0;
  });

  // createSocket order in start(): [0]=sendSocket, [1]=listenSocket, [2]=scanSocket
  it("pins multicast egress and binds the command socket when a concrete interface is selected", () => {
    const client = new GoveeLanClient(lanLog, lanTimers);
    client.start(
      () => {},
      () => {},
      30_000,
      "192.168.1.5",
    );
    const sendSock = dgramMock.sockets[0];
    const scanSock = dgramMock.sockets[2];
    expect(sendSock.binds).toContainEqual([0, "192.168.1.5"]); // command socket source-bound to the interface
    expect(scanSock.mcastIf).toContain("192.168.1.5"); // outgoing multicast pinned to the interface
    client.stop();
  });

  it("surfaces a socket error on a pinned interface as warn + onInterfaceError (M11)", () => {
    const warns: string[] = [];
    const debugs: string[] = [];
    const log = { ...lanLog, warn: (m: string) => warns.push(m), debug: (m: string) => debugs.push(m) };
    const client = new GoveeLanClient(log, lanTimers);
    const problems: string[] = [];
    client.onInterfaceError = m => problems.push(m);
    client.start(
      () => {},
      () => {},
      30_000,
      "192.168.1.5",
    );
    const listenSock = dgramMock.sockets[1];
    const err = Object.assign(new Error("bind EADDRNOTAVAIL 192.168.1.5"), { code: "EADDRNOTAVAIL" });
    listenSock.handlers.error?.forEach(h => h(err));
    // warn-once + actionable message pointing at the Network Interface setting
    expect(warns.some(m => m.includes("LAN listen socket error"))).toBe(true);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("192.168.1.5");
    expect(problems[0]).toContain("Network Interface setting");
    // repeat errors stay on debug (no warn spam)
    listenSock.handlers.error?.forEach(h => h(err));
    expect(warns.filter(m => m.includes("socket error"))).toHaveLength(1);
    client.stop();
  });

  it("a chosen address no interface carries falls back to every address — with exactly one warning", () => {
    const warns: string[] = [];
    const client = new GoveeLanClient({ ...lanLog, warn: (m: string) => warns.push(m) }, lanTimers);
    client.start(
      () => {},
      () => {},
      30_000,
      "10.9.9.9",
    );
    const sendSock = dgramMock.sockets[0];
    const scanSock = dgramMock.sockets[2];
    expect(sendSock.binds).toHaveLength(0);
    expect(scanSock.mcastIf).toHaveLength(0);
    expect(warns).toEqual([expect.stringContaining("10.9.9.9 is on no network interface")]);
    client.stop();
  });

  it("does NOT raise onInterfaceError without a pinned interface — warn only", () => {
    const warns: string[] = [];
    const log = { ...lanLog, warn: (m: string) => warns.push(m) };
    const client = new GoveeLanClient(log, lanTimers);
    const problems: string[] = [];
    client.onInterfaceError = m => problems.push(m);
    client.start(
      () => {},
      () => {},
      30_000,
      "0.0.0.0",
    );
    const listenSock = dgramMock.sockets[1];
    const err = Object.assign(new Error("something"), { code: "EINVAL" });
    listenSock.handlers.error?.forEach(h => h(err));
    expect(warns.some(m => m.includes("LAN listen socket error"))).toBe(true);
    expect(problems).toHaveLength(0);
    client.stop();
  });

  it("leaves egress at the OS default for the all-interfaces setting (0.0.0.0)", () => {
    const client = new GoveeLanClient(lanLog, lanTimers);
    client.start(
      () => {},
      () => {},
      30_000,
      "0.0.0.0",
    );
    const sendSock = dgramMock.sockets[0];
    const scanSock = dgramMock.sockets[2];
    expect(sendSock.binds).toHaveLength(0); // command socket not explicitly bound
    expect(scanSock.mcastIf).toHaveLength(0); // no multicast pinning
    client.stop();
  });
});

const MUSIC = { subMode: 0x13, code: 0x04, colorLead: [0] } as const;

/** The outcome of a send this test looks at from the hook's side. */
const notSent = (): void => {};

describe("setColorTemperature — range clamping", () => {
  /** Captures the outgoing command data via the diagnostics send-hook. */
  function makeCapturingClient(): { client: GoveeLanClient; sent: Array<Record<string, unknown>> } {
    const client = new GoveeLanClient(lanLog, lanTimers);
    const sent: Array<Record<string, unknown>> = [];
    client.setSendHook((_ip, _cmd, payload) => {
      sent.push(payload as Record<string, unknown>);
    });
    return { client, sent };
  }

  it("clamps out-of-band kelvin into Govee's published 2000-9000 K range", () => {
    const { client, sent } = makeCapturingClient();
    client.setColorTemperature("10.0.0.1", 1000).catch(notSent);
    client.setColorTemperature("10.0.0.1", 12000).catch(notSent);
    client.setColorTemperature("10.0.0.1", 4321.6).catch(notSent);
    // A device fed a value outside its firmware range answers with a dropped
    // packet or an unpredictable colour — clamping keeps the command valid.
    expect(sent.map(d => d.colorTemInKelvin)).toEqual([2000, 9000, 4322]);
  });

  it("falls back to the lower bound for a non-numeric value", () => {
    const { client, sent } = makeCapturingClient();
    client.setColorTemperature("10.0.0.1", NaN).catch(notSent);
    client.setColorTemperature("10.0.0.1", Infinity).catch(notSent);
    expect(sent.map(d => d.colorTemInKelvin)).toEqual([2000, 2000]);
  });
});

// ---------------------------------------------------------------------------
// The whole UDP command path was untested until 2.28.0: every setX() built a
// packet, but no test ever looked at what left the socket. These drive the
// real client against the dgram mock and read the datagram back.
// ---------------------------------------------------------------------------
describe("GoveeLanClient — command send path (what really leaves the socket)", () => {
  beforeEach(() => {
    dgramMock.sockets.length = 0;
  });

  interface SendRecord {
    ip: string;
    cmd: string;
    payload: unknown;
    bytes: number;
    error?: string;
  }

  /** Started client + the send socket the commands go out on + the diag send-hook log. */
  function startedClient(): {
    client: GoveeLanClient;
    sendSock: (typeof dgramMock.sockets)[number];
    hook: SendRecord[];
  } {
    const client = new GoveeLanClient(lanLog, lanTimers);
    const hook: SendRecord[] = [];
    client.setSendHook((ip, cmd, payload, bytes, error) => hook.push({ ip, cmd, payload, bytes, error }));
    client.start(
      () => {},
      () => {},
      30_000,
      "0.0.0.0",
    );
    return { client, sendSock: dgramMock.sockets[0], hook };
  }

  const decode = (d: { buf: Buffer }): unknown => JSON.parse(d.buf.toString());

  it("setPower sends the Govee `turn` envelope to port 4003 of the device and reports it to the diag hook", () => {
    const { client, sendSock, hook } = startedClient();
    void client.setPower("10.0.0.5", true);
    void client.setPower("10.0.0.5", false);
    expect(sendSock.sends.map(d => [d.address, d.port])).toEqual([
      ["10.0.0.5", 4003],
      ["10.0.0.5", 4003],
    ]);
    expect(decode(sendSock.sends[0])).toEqual({ msg: { cmd: "turn", data: { value: 1 } } });
    expect(decode(sendSock.sends[1])).toEqual({ msg: { cmd: "turn", data: { value: 0 } } });
    expect(hook).toEqual([
      { ip: "10.0.0.5", cmd: "turn", payload: { value: 1 }, bytes: sendSock.sends[0].buf.length, error: undefined },
      { ip: "10.0.0.5", cmd: "turn", payload: { value: 0 }, bytes: sendSock.sends[1].buf.length, error: undefined },
    ]);
    // A successful send stamps the per-IP last-command time (rate/diag bookkeeping).
    expect(client.getDiagSnapshot().lastCommandSentMs["10.0.0.5"]).toBeGreaterThan(0);
    client.stop();
  });

  // Audit 2026-09-12 (T6): these five senders had ZERO calls in the whole
  // suite. Their packet builders are tested one by one, the wiring was not:
  // which socket, which port, which IP, and which builder each one reaches.
  // That is the class of defect the dead sync button was (a path nothing ever
  // drove), and CLAUDE.md claimed the send path as covered.
  it("the four ptReal senders each put their builder's packet on port 4003 of the device", () => {
    const { client, sendSock, hook } = startedClient();
    void client.setGradient("10.0.0.5", true);
    void client.setMusicMode("10.0.0.5", MUSIC, 50, { r: 255, g: 0, b: 0 });
    void client.setSegmentColor("10.0.0.5", 255, 0, 0, [0, 1]);
    void client.setSegmentBrightness("10.0.0.5", 50, [0, 1]);

    // every one of them is a ptReal datagram to the device's command port
    expect(sendSock.sends.map(d => [d.address, d.port])).toEqual(Array(4).fill(["10.0.0.5", 4003]));
    expect(hook.map(h => h.cmd)).toEqual(Array(4).fill("ptReal"));

    // …and each carries exactly what its own builder produces
    const command = (i: number): string[] =>
      (decode(sendSock.sends[i]) as { msg: { cmd: string; data: { command: string[] } } }).msg.data.command;
    expect(command(0)).toEqual([buildGradientPacket(true)]);
    expect(command(1)).toEqual([buildMusicModePacket(MUSIC, 50, { r: 255, g: 0, b: 0 })]);
    expect(command(2)).toEqual([buildSegmentColorPacket(255, 0, 0, [0, 1])]);
    expect(command(3)).toEqual([buildSegmentBrightnessPacket(50, [0, 1])]);
    client.stop();
  });

  it("a ptReal sender reports the failed send to the diag hook instead of swallowing it", () => {
    const { client, sendSock, hook } = startedClient();
    sendSock.sendError = new Error("network unreachable");
    client.setGradient("10.0.0.5", true).catch(notSent);
    expect(hook).toEqual([expect.objectContaining({ ip: "10.0.0.5", cmd: "ptReal", error: "network unreachable" })]);
    client.stop();
  });

  it("an eleventh datagram to a light within a second waits for its control limit — delayed in order, never dropped (GV-08)", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const pending: Array<() => void> = [];
    const timers = { ...lanTimers, setTimeout: (fn: () => void) => pending.push(fn) } as unknown as TimerAdapter;
    const client = new GoveeLanClient(lanLog, timers);
    client.start(
      () => {},
      () => {},
      30_000,
      "0.0.0.0",
    );
    const sendSock = dgramMock.sockets[0];
    const levels = Array.from({ length: 12 }, (_, i) => i + 1);
    for (const level of levels) {
      void client.setBrightness("10.0.0.7", level);
    }
    const sent = (): number[] =>
      sendSock.sends
        .filter(d => d.address === "10.0.0.7")
        .map(d => (decode(d) as { msg: { data: { value: number } } }).msg.data.value);
    expect(sent()).toEqual(levels.slice(0, 10));
    // a second light is not held up by the first one's limit
    void client.setPower("10.0.0.8", true);
    expect(sendSock.sends.at(-1)?.address).toBe("10.0.0.8");
    vi.setSystemTime(Date.now() + 1001);
    expect(pending).toHaveLength(1);
    pending.shift()!();
    expect(sent()).toEqual(levels);
    client.stop();
    vi.useRealTimers();
  });

  it("the control limit outlives a restart — a client that remembers holds the eleventh datagram of the second", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const pending: Array<() => void> = [];
    const timers = { ...lanTimers, setTimeout: (fn: () => void) => pending.push(fn) } as unknown as TimerAdapter;
    const first = new GoveeLanClient(lanLog, timers);
    first.start(
      () => {},
      () => {},
      30_000,
      "0.0.0.0",
    );
    for (let level = 1; level <= 10; level++) {
      void first.setBrightness("10.0.0.7", level);
    }
    const memory = first.limitMemory();
    first.stop();
    const before = dgramMock.sockets.length;
    const second = new GoveeLanClient(lanLog, timers);
    second.rememberLimits(memory);
    second.start(
      () => {},
      () => {},
      30_000,
      "0.0.0.0",
    );
    const sendSock = dgramMock.sockets[before];
    void second.setBrightness("10.0.0.7", 11);
    expect(sendSock.sends.filter(d => d.address === "10.0.0.7")).toHaveLength(0);
    vi.setSystemTime(Date.now() + 1001);
    pending.at(-1)!();
    expect(sendSock.sends.filter(d => d.address === "10.0.0.7")).toHaveLength(1);
    second.stop();
    vi.useRealTimers();
  });

  it("a release that leaves datagrams waiting arms the next one, an empty queue arms none, and stop drops the wait", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const pending: Array<() => void> = [];
    const cleared: unknown[] = [];
    const timers = {
      ...lanTimers,
      setTimeout: (fn: () => void) => pending.push(fn),
      clearTimeout: (h: unknown) => cleared.push(h),
    } as unknown as TimerAdapter;
    const client = new GoveeLanClient(lanLog, timers);
    client.start(
      () => {},
      () => {},
      30_000,
      "0.0.0.0",
    );
    const sendSock = dgramMock.sockets[0];
    const levels = Array.from({ length: 25 }, (_, i) => i + 1);
    for (const level of levels) {
      void client.setBrightness("10.0.0.7", level);
    }
    const sent = (): number[] =>
      sendSock.sends
        .filter(d => d.address === "10.0.0.7")
        .map(d => (decode(d) as { msg: { data: { value: number } } }).msg.data.value);
    vi.setSystemTime(Date.now() + 1001);
    pending.shift()!();
    expect(sent()).toEqual(levels.slice(0, 20));
    expect(pending, "five still wait — the next release is armed").toHaveLength(1);
    vi.setSystemTime(Date.now() + 1001);
    pending.shift()!();
    expect(sent()).toEqual(levels);
    expect(pending, "nothing waits — nothing is armed").toHaveLength(0);
    for (const level of levels.slice(0, 12)) {
      void client.setBrightness("10.0.0.9", level);
    }
    expect(pending).toHaveLength(1);
    client.stop();
    expect(cleared, "the waiting release is dropped").toContain(1);
    vi.useRealTimers();
  });

  it("a datagram held for the limit goes out in the context of its own command — not of the one that armed the release", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const pending: Array<() => void> = [];
    const timers = { ...lanTimers, setTimeout: (fn: () => void) => pending.push(fn) } as unknown as TimerAdapter;
    const client = new GoveeLanClient(lanLog, timers);
    client.start(
      () => {},
      () => {},
      30_000,
      "0.0.0.0",
    );
    const sendSock = dgramMock.sockets[0] as unknown as { send: (...args: unknown[]) => unknown };
    const command = new AsyncLocalStorage<string>();
    const contexts: Array<string | undefined> = [];
    const send = sendSock.send.bind(sendSock);
    sendSock.send = (...args: unknown[]) => {
      contexts.push(command.getStore());
      return send(...args);
    };
    for (let level = 1; level <= 12; level++) {
      void command.run(`command ${level}`, () => client.setBrightness("10.0.0.7", level));
    }
    vi.setSystemTime(Date.now() + 1001);
    pending.shift()!();
    expect(contexts.slice(10)).toEqual(["command 11", "command 12"]);
    client.stop();
    vi.useRealTimers();
  });

  it("hands a packet it cannot read to the report instead of only a debug line (plan G5)", () => {
    const client = new GoveeLanClient(lanLog, lanTimers);
    const unreadable: string[] = [];
    client.onUnreadable = (from, raw, reason) => unreadable.push(`${from} ${reason} ${raw}`);
    (client as unknown as { handleMessage(msg: Buffer, ip: string): void }).handleMessage(
      Buffer.from("{broken"),
      "10.0.0.9",
    );
    expect(unreadable).toEqual(["10.0.0.9 not JSON {broken"]);
  });

  it("setBrightness clamps into 0..100 before it goes on the wire", () => {
    const { client, sendSock } = startedClient();
    void client.setBrightness("10.0.0.5", 150);
    void client.setBrightness("10.0.0.5", -5);
    void client.setBrightness("10.0.0.5", 42.6);
    expect(sendSock.sends.map(d => (decode(d) as { msg: { cmd: string; data: { value: number } } }).msg)).toEqual([
      { cmd: "brightness", data: { value: 100 } },
      { cmd: "brightness", data: { value: 0 } },
      { cmd: "brightness", data: { value: 43 } },
    ]);
    client.stop();
  });

  it("setColor sends colorwc with the RGB triple and colour temperature 0 (RGB mode)", () => {
    const { client, sendSock } = startedClient();
    void client.setColor("10.0.0.5", 255, 128, 0);
    expect(decode(sendSock.sends[0])).toEqual({
      msg: { cmd: "colorwc", data: { color: { r: 255, g: 128, b: 0 }, colorTemInKelvin: 0 } },
    });
    client.stop();
  });

  it("requestStatus sends an empty devStatus query", () => {
    const { client, sendSock } = startedClient();
    client.requestStatus("10.0.0.7");
    expect(decode(sendSock.sends[0])).toEqual({ msg: { cmd: "devStatus", data: {} } });
    expect(sendSock.sends[0].address).toBe("10.0.0.7");
    client.stop();
  });

  it("setScene wraps the scene packets in a ptReal envelope and refuses a non-positive code", async () => {
    const { client, sendSock } = startedClient();
    await expect(client.setScene("10.0.0.5", 0, "")).rejects.toThrow("no code for this scene");
    await expect(client.setScene("10.0.0.5", -3, "")).rejects.toThrow("no code for this scene");
    expect(sendSock.sends).toHaveLength(0);
    await client.setScene("10.0.0.5", 42, "");
    expect(decode(sendSock.sends[0])).toEqual({
      msg: { cmd: "ptReal", data: { command: buildScenePackets(42, "") } },
    });
    client.stop();
  });

  it("sendPtReal reports a failed datagram to the hook with the error and does NOT stamp the last-sent time", () => {
    const warns: string[] = [];
    const client = new GoveeLanClient({ ...lanLog, warn: (m: string) => warns.push(m) }, lanTimers);
    const hook: SendRecord[] = [];
    client.setSendHook((ip, cmd, payload, bytes, error) => hook.push({ ip, cmd, payload, bytes, error }));
    client.start(
      () => {},
      () => {},
      30_000,
      "0.0.0.0",
    );
    dgramMock.sockets[0].sendError = new Error("EHOSTUNREACH");
    client.sendPtReal("10.0.0.9", ["AAAA"]).catch(notSent);
    expect(hook[0]).toMatchObject({ ip: "10.0.0.9", cmd: "ptReal", error: "EHOSTUNREACH" });
    // An unreachable lamp is a state, not a line.
    expect(warns).toEqual([]);
    expect(client.getDiagSnapshot().lastCommandSentMs["10.0.0.9"]).toBeUndefined();
    client.stop();
  });

  it("an address that keeps failing warns once — a repeat stays on debug until a send succeeds (audit DRY-9)", () => {
    const warns: string[] = [];
    const client = new GoveeLanClient({ ...lanLog, warn: (m: string) => warns.push(m) }, lanTimers);
    client.start(
      () => {},
      () => {},
      30_000,
      "0.0.0.0",
    );
    const sock = dgramMock.sockets[0];
    sock.sendError = Object.assign(new Error("send EMSGSIZE 10.0.0.9:4003"), { code: "EMSGSIZE" });
    client.sendPtReal("10.0.0.9", ["AAAA"]).catch(notSent);
    client.setPower("10.0.0.9", true).catch(notSent);
    client.sendPtReal("10.0.0.9", ["AAAA"]).catch(notSent);
    expect(warns).toHaveLength(1);
    sock.sendError = null;
    void client.setPower("10.0.0.9", true);
    sock.sendError = Object.assign(new Error("send EMSGSIZE 10.0.0.9:4003"), { code: "EMSGSIZE" });
    client.setPower("10.0.0.9", false).catch(notSent);
    expect(warns).toHaveLength(2);
    client.stop();
  });

  for (const [what, send] of [
    ["setPower", (c: GoveeLanClient) => c.setPower("10.0.0.5", true)],
    ["setBrightness", (c: GoveeLanClient) => c.setBrightness("10.0.0.5", 40)],
    ["setColor", (c: GoveeLanClient) => c.setColor("10.0.0.5", 1, 2, 3)],
    ["setColorTemperature", (c: GoveeLanClient) => c.setColorTemperature("10.0.0.5", 4000)],
    ["setScene", (c: GoveeLanClient) => c.setScene("10.0.0.5", 42, "")],
    ["setGradient", (c: GoveeLanClient) => c.setGradient("10.0.0.5", true)],
    ["setPartSwitch", (c: GoveeLanClient) => c.setPartSwitch("10.0.0.5", 0, true)],
    ["setMusicMode", (c: GoveeLanClient) => c.setMusicMode("10.0.0.5", MUSIC, 50)],
    ["setSegmentColor", (c: GoveeLanClient) => c.setSegmentColor("10.0.0.5", 1, 2, 3, [0])],
    ["setSegmentBrightness", (c: GoveeLanClient) => c.setSegmentBrightness("10.0.0.5", 50, [0])],
  ] as const) {
    it(`${what} hands its caller the outcome of the datagram`, async () => {
      const { client, sendSock } = startedClient();
      await expect(send(client)).resolves.toBeUndefined();
      sendSock.sendError = new Error("send ENETUNREACH");
      await expect(send(client)).rejects.toThrow("send ENETUNREACH");
      client.stop();
      await expect(send(client)).rejects.toThrow("not ready");
    });
  }

  it("a status question and the wizard's datagrams that fail leave no unhandled rejection", async () => {
    const { client, sendSock, hook } = startedClient();
    sendSock.sendError = new Error("send ENETUNREACH");
    client.requestStatus("10.0.0.5");
    client.flashSingleSegment("10.0.0.5", 0);
    client.restoreAllSegments("10.0.0.5", 3, 255, 0, 0, 60);
    await new Promise(resolve => setImmediate(resolve));
    expect(hook.length).toBeGreaterThanOrEqual(3);
    expect(hook.every(h => h.error === "send ENETUNREACH")).toBe(true);
    client.stop();
  });

  it("before start() a command is dropped, but the diag hook still learns about it", () => {
    const client = new GoveeLanClient(lanLog, lanTimers);
    const hook: SendRecord[] = [];
    client.setSendHook((ip, cmd, payload, bytes, error) => hook.push({ ip, cmd, payload, bytes, error }));
    client.setPower("10.0.0.5", true).catch(notSent);
    client.sendPtReal("10.0.0.5", ["AAAA"]).catch(notSent);
    expect(dgramMock.sockets).toHaveLength(0);
    expect(hook.map(h => h.error)).toEqual(["socket not ready", "socket not ready"]);
  });

  it("restoreAllSegments sends one ptReal with colour + brightness for every segment, nothing for total 0", () => {
    const { client, sendSock } = startedClient();
    client.restoreAllSegments("10.0.0.5", 0, 1, 2, 3, 50);
    expect(sendSock.sends).toHaveLength(0);
    client.restoreAllSegments("10.0.0.5", 3, 255, 0, 0, 60);
    const all = [0, 1, 2];
    expect(decode(sendSock.sends[0])).toEqual({
      msg: {
        cmd: "ptReal",
        data: { command: [buildSegmentColorPacket(255, 0, 0, all), buildSegmentBrightnessPacket(60, all)] },
      },
    });
    client.restoreAllSegments("10.0.0.5", 3, 255, 0, 0, 60, "h60b0");
    expect(decode(sendSock.sends[1])).toMatchObject({
      msg: {
        data: {
          command: [buildSegmentColorPacket(255, 0, 0, all, "h60b0"), buildSegmentBrightnessPacket(60, all, "h60b0")],
        },
      },
    });
    client.stop();
  });

  it("flashSingleSegment forces colour mode first and fires the three-packet burst after the settle delay", () => {
    const timeouts: Array<() => void> = [];
    const timers = {
      ...lanTimers,
      setTimeout: (cb: () => void) => {
        timeouts.push(cb);
        return timeouts.length;
      },
    } as never;
    const client = new GoveeLanClient(lanLog, timers);
    client.start(
      () => {},
      () => {},
      30_000,
      "0.0.0.0",
    );
    const sendSock = dgramMock.sockets[0];
    client.flashSingleSegment("10.0.0.5", 4);
    // Step 0 — colorwc white — is on the wire immediately; the burst waits.
    expect(sendSock.sends).toHaveLength(1);
    expect((decode(sendSock.sends[0]) as { msg: { cmd: string } }).msg.cmd).toBe("colorwc");
    expect(timeouts).toHaveLength(1);
    timeouts[0]();
    expect(sendSock.sends).toHaveLength(2);
    const burst = (decode(sendSock.sends[1]) as { msg: { data: { command: string[] } } }).msg.data.command;
    const others = Array.from({ length: 56 }, (_, i) => i).filter(i => i !== 4);
    expect(burst).toEqual([
      buildSegmentBrightnessPacket(0, others),
      buildSegmentColorPacket(0xff, 0xff, 0xff, [4]),
      buildSegmentBrightnessPacket(100, [4]),
    ]);
    client.flashSingleSegment("10.0.0.5", 4, "h60b0");
    timeouts[1]();
    expect((decode(sendSock.sends[3]) as { msg: { data: { command: string[] } } }).msg.data.command).toEqual([
      buildSegmentBrightnessPacket(0, others, "h60b0"),
      buildSegmentColorPacket(0xff, 0xff, 0xff, [4], "h60b0"),
      buildSegmentBrightnessPacket(100, [4], "h60b0"),
    ]);
    // An index the protocol cannot address sends nothing at all.
    client.flashSingleSegment("10.0.0.5", 56);
    client.flashSingleSegment("10.0.0.5", -1);
    expect(sendSock.sends).toHaveLength(4);
    expect(timeouts).toHaveLength(2);
    client.stop();
  });

  it("a flash burst scheduled before stop() never reaches the socket", () => {
    const timeouts: Array<() => void> = [];
    const timers = {
      ...lanTimers,
      setTimeout: (cb: () => void) => {
        timeouts.push(cb);
        return timeouts.length;
      },
    } as never;
    const client = new GoveeLanClient(lanLog, timers);
    client.start(
      () => {},
      () => {},
      30_000,
      "0.0.0.0",
    );
    const sendSock = dgramMock.sockets[0];
    client.flashSingleSegment("10.0.0.5", 1);
    client.stop();
    timeouts[0](); // the stale burst fires into a torn-down client
    expect(sendSock.sends).toHaveLength(1); // only the colorwc from before stop()
  });
});

describe("GoveeLanClient — discovery loop + socket wiring", () => {
  beforeEach(() => {
    dgramMock.sockets.length = 0;
  });

  it("the scan interval really sends the multicast scan every tick (the callback was untested)", () => {
    const intervals: Array<() => void> = [];
    const timers = {
      ...lanTimers,
      setInterval: (cb: () => void) => {
        intervals.push(cb);
        return intervals.length;
      },
    } as never;
    const client = new GoveeLanClient(lanLog, timers);
    client.start(
      () => {},
      () => {},
      30_000,
      "0.0.0.0",
    );
    const scanSock = dgramMock.sockets[2];
    const before = scanSock.sends.length;
    expect(intervals, "the periodic scan must be armed").toHaveLength(1);
    intervals[0]();
    intervals[0]();
    // Each tick: the multicast group and the broadcast of the host's one card.
    expect(scanSock.sends).toHaveLength(before + 4);
    const tick = scanSock.sends.slice(-2);
    expect(tick.map(t => [t.address, t.port])).toEqual([
      ["239.255.255.250", 4001],
      ["192.168.1.255", 4001],
    ]);
    expect(JSON.parse(tick[0].buf.toString())).toEqual({ msg: { cmd: "scan", data: { account_topic: "reserve" } } });
    client.stop();
  });

  it("a datagram on the listen socket reaches the discovery + status callbacks and the diag record hooks", () => {
    const discovered: LanDevice[] = [];
    const statuses: Array<{ ip: string; status: LanStatus }> = [];
    const scanHook: LanDevice[] = [];
    const statusHook: Array<{ ip: string; status: LanStatus }> = [];
    const client = new GoveeLanClient(lanLog, lanTimers);
    client.setScanRecordHook(d => scanHook.push(d));
    client.setStatusRecordHook((ip, status) => statusHook.push({ ip, status }));
    client.start(
      d => discovered.push(d),
      (ip, status) => statuses.push({ ip, status }),
      30_000,
      "0.0.0.0",
    );
    const listenSock = dgramMock.sockets[1];
    const deliver = (obj: unknown, address: string): void =>
      listenSock.handlers.message?.forEach(h => h(Buffer.from(JSON.stringify(obj)), { address }));

    deliver({ msg: { cmd: "scan", data: { ip: "ignored", device: "AA:BB", sku: "H61BE" } } }, "10.0.0.5");
    deliver(
      {
        msg: { cmd: "devStatus", data: { onOff: 1, brightness: 20, color: { r: 1, g: 2, b: 3 }, colorTemInKelvin: 0 } },
      },
      "10.0.0.5",
    );

    expect(discovered).toEqual([{ ip: "10.0.0.5", device: "AA:BB", sku: "H61BE" }]);
    expect(scanHook).toEqual(discovered);
    expect(statuses).toEqual([
      { ip: "10.0.0.5", status: { onOff: 1, brightness: 20, color: { r: 1, g: 2, b: 3 }, colorTemInKelvin: 0 } },
    ]);
    expect(statusHook).toEqual(statuses);
    expect(client.getDiagSnapshot().seenDeviceIps).toEqual(["AA:BB:10.0.0.5"]);
    client.stop();
  });

  it("stop() clears the scan interval and forgets the last-sent stamps", () => {
    let cleared = 0;
    const timers = {
      ...lanTimers,
      setInterval: () => 1,
      clearInterval: () => {
        cleared++;
      },
    } as never;
    const client = new GoveeLanClient(lanLog, timers);
    client.start(
      () => {},
      () => {},
      30_000,
      "0.0.0.0",
    );
    void client.setPower("10.0.0.5", true);
    expect(client.getDiagSnapshot().lastCommandSentMs["10.0.0.5"]).toBeGreaterThan(0);
    client.stop();
    expect(cleared).toBe(1);
    expect(client.getDiagSnapshot().lastCommandSentMs).toEqual({});
  });
});

describe("GoveeLanClient — audit 2026-09-24 (A5, N1, M2, A9, A-O1)", () => {
  const start = (client: GoveeLanClient, onDiscovery: (d: unknown) => void = () => {}): void =>
    client.start(onDiscovery, () => {}, 30_000, "0.0.0.0");
  const listen = (): (typeof dgramMock.sockets)[number] => dgramMock.sockets[dgramMock.sockets.length - 2];
  const scan = (): (typeof dgramMock.sockets)[number] => dgramMock.sockets[dgramMock.sockets.length - 1];

  it("the listen socket on 4002 is NOT shared (no reuseAddr) — a second process fails loudly (A5)", () => {
    const client = new GoveeLanClient(lanLog, lanTimers);
    start(client);
    expect(listen().opts).toBe("udp4");
    client.stop();
  });

  it("a busy port 4002 reports itself and the channel counts as not listening (A5, N1)", () => {
    const client = new GoveeLanClient(lanLog, lanTimers);
    const busy: string[] = [];
    client.onListenPortBusy = m => busy.push(m);
    start(client);
    expect(client.isListening()).toBe(true);
    const err = Object.assign(new Error("bind EADDRINUSE"), { code: "EADDRINUSE" });
    for (const h of listen().handlers.error ?? []) {
      h(err);
    }
    expect(busy).toHaveLength(1);
    expect(busy[0]).toContain("already in use by another process");
    expect(client.isListening()).toBe(false);
    client.stop();
  });

  it("a stopped client no longer counts as listening (N1)", () => {
    const client = new GoveeLanClient(lanLog, lanTimers);
    start(client);
    expect(client.isListening()).toBe(true);
    client.stop();
    expect(client.isListening()).toBe(false);
  });

  it("a scan reply without `ip` is a device all the same — the address is the UDP source (M2)", () => {
    const found: Array<{ ip: string; sku: string }> = [];
    const client = new GoveeLanClient(lanLog, lanTimers);
    start(client, d => found.push(d as { ip: string; sku: string }));
    const reply = Buffer.from(
      JSON.stringify({ msg: { cmd: "scan", data: { device: "AA:BB:CC:DD:EE:FF:00:11", sku: "H6076" } } }),
    );
    for (const h of listen().handlers.message ?? []) {
      h(reply, { address: "192.168.1.77" });
    }
    expect(found).toEqual([{ ip: "192.168.1.77", device: "AA:BB:CC:DD:EE:FF:00:11", sku: "H6076" }]);
    client.stop();
  });

  it("a throwing discovery handler is a handler failure, not a parse failure (A9)", () => {
    const debugs: string[] = [];
    const client = new GoveeLanClient({ ...lanLog, debug: (m: string) => debugs.push(m) }, lanTimers);
    start(client, () => {
      throw new Error("consumer broke");
    });
    const reply = Buffer.from(JSON.stringify({ msg: { cmd: "scan", data: { device: "AA:BB", sku: "H6076" } } }));
    for (const h of listen().handlers.message ?? []) {
      h(reply, { address: "192.168.1.78" });
    }
    expect(debugs.some(d => d.includes("scan handler failed") && d.includes("consumer broke"))).toBe(true);
    expect(debugs.some(d => d.includes("Failed to parse"))).toBe(false);
    client.stop();
  });

  it("the scan also asks every device address seen, and nothing outside the selected interface", () => {
    const intervals: Array<() => void> = [];
    const timers = { ...lanTimers, setInterval: (cb: () => void) => (intervals.push(cb), intervals.length) } as never;
    osMock.interfaces = {
      en0: [osMock.nic("192.168.1.5", "255.255.255.0")],
      en1: [osMock.nic("10.20.0.3", "255.255.0.0")],
    };
    const client = new GoveeLanClient(lanLog, timers);
    client.start(
      () => {},
      () => {},
      30_000,
      "192.168.1.5",
    );
    const reply = Buffer.from(JSON.stringify({ msg: { cmd: "scan", data: { device: "AA:BB:CC:DD", sku: "H6076" } } }));
    for (const h of listen().handlers.message ?? []) {
      h(reply, { address: "192.168.1.79" });
    }
    const before = scan().sends.length;
    intervals[0]();
    expect(
      scan()
        .sends.slice(before)
        .map(t => t.address),
    ).toEqual(["239.255.255.250", "192.168.1.255", "192.168.1.79"]);
    client.stop();
    osMock.interfaces = osMock.standard();
  });

  it("all interfaces broadcast into every card's own network, never the limited broadcast", () => {
    osMock.interfaces = {
      lo0: [osMock.nic("127.0.0.1", "255.0.0.0", true)],
      en0: [osMock.nic("192.168.1.5", "255.255.255.0")],
      en1: [osMock.nic("10.20.0.3", "255.255.0.0")],
    };
    const client = new GoveeLanClient(lanLog, lanTimers);
    start(client);
    const addresses = scan().sends.map(t => t.address);
    expect(addresses).toEqual(["239.255.255.250", "192.168.1.255", "10.20.255.255"]);
    expect(addresses).not.toContain("255.255.255.255");
    client.stop();
    osMock.interfaces = osMock.standard();
  });
});

describe("GoveeLanClient — where the search goes and the direct question (yamaha's way, 2026-12-15)", () => {
  const listen = (): (typeof dgramMock.sockets)[number] => dgramMock.sockets[dgramMock.sockets.length - 2];
  const scan = (): (typeof dgramMock.sockets)[number] => dgramMock.sockets[dgramMock.sockets.length - 1];
  const reply = (device: string, sku: string, from: string): void => {
    const buf = Buffer.from(JSON.stringify({ msg: { cmd: "scan", data: { device, sku } } }));
    for (const h of listen().handlers.message ?? []) {
      h(buf, { address: from });
    }
  };

  /**
   * A started client whose scan tick and probe timers the test fires itself.
   *
   * @param setUp what the start must already know (mode, entered addresses)
   */
  function started(setUp: (client: GoveeLanClient) => void = () => {}): {
    client: GoveeLanClient;
    tick: () => string[];
    timeouts: Array<{ cb: () => void; ms: number; cleared: boolean }>;
    found: LanDevice[];
  } {
    const intervals: Array<() => void> = [];
    const timeouts: Array<{ cb: () => void; ms: number; cleared: boolean }> = [];
    const timers = {
      ...lanTimers,
      setInterval: (cb: () => void) => (intervals.push(cb), intervals.length),
      setTimeout: (cb: () => void, ms: number) => (timeouts.push({ cb, ms, cleared: false }), timeouts.length),
      clearTimeout: (handle: number | undefined) => {
        if (handle !== undefined) {
          timeouts[handle - 1].cleared = true;
        }
      },
    } as never;
    const client = new GoveeLanClient(lanLog, timers);
    setUp(client);
    const found: LanDevice[] = [];
    client.start(
      d => found.push(d),
      () => {},
      30_000,
      "0.0.0.0",
    );
    const tick = (): string[] => {
      const before = scan().sends.length;
      intervals[0]();
      return scan()
        .sends.slice(before)
        .map(sent => sent.address);
    };
    return { client, tick, timeouts, found };
  }

  beforeEach(() => {
    dgramMock.sockets.length = 0;
    osMock.interfaces = osMock.standard();
  });

  it("the mode of the setting: mixed, manual, search — anything else is mixed", () => {
    expect(DISCOVERY_MODES).toEqual(["mixed", "manual", "search"]);
    expect(discoveryModeOf("manual")).toBe("manual");
    expect(discoveryModeOf("search")).toBe("search");
    expect(discoveryModeOf("mixed")).toBe("mixed");
    expect(discoveryModeOf(undefined)).toBe("mixed");
    expect(discoveryModeOf("never")).toBe("mixed");
    expect(discoveryModeOf(1)).toBe("mixed");
  });

  it("a value no setting offers is unknown — the modes, a missing key and an emptied key are not", () => {
    expect(DISCOVERY_MODES.map(unknownDiscoveryMode)).toEqual([false, false, false]);
    // null is a removed key: the fleet's inventory harness empties every setting its fixture does not name that way
    // (resetInstanceNative), and the CI run of 027bf26 ended every start there as a settings error.
    expect(unknownDiscoveryMode(undefined)).toBe(false);
    expect(unknownDiscoveryMode(null)).toBe(false);
    expect(["never", "", "Mixed", 1, ["mixed"]].map(unknownDiscoveryMode)).toEqual([true, true, true, true, true]);
  });

  it("mixed asks today's targets first, then the account's address and the entered one", () => {
    const { client, tick } = started(c => c.setTypedAddress("AA:01", "192.168.1.60"));
    reply("AA:02", "H6076", "192.168.1.79");
    client.rememberAccountAddress("AA:03", "192.168.1.61");
    expect(tick()).toEqual(["239.255.255.250", "192.168.1.255", "192.168.1.79", "192.168.1.61", "192.168.1.60"]);
    client.stop();
  });

  it("manual asks the entered addresses alone — no multicast, no broadcast, no seen or account address", () => {
    const { client, tick } = started(c => {
      c.setDiscovery("manual");
      c.setTypedAddress("AA:01", "192.168.1.60");
    });
    // the scan at start already
    expect(scan().sends.map(sent => [sent.address, sent.port])).toEqual([["192.168.1.60", 4001]]);
    reply("AA:02", "H6076", "192.168.1.79");
    client.rememberAccountAddress("AA:03", "192.168.1.61");
    expect(tick()).toEqual(["192.168.1.60"]);
    client.stop();
  });

  it("manual without an entered address sends nothing at all", () => {
    const { client, tick } = started(c => c.setDiscovery("manual"));
    expect(scan().sends).toEqual([]);
    expect(tick()).toEqual([]);
    client.stop();
  });

  it("search leaves the entered addresses out and asks the account's", () => {
    const { client, tick } = started(c => {
      c.setDiscovery("search");
      c.setTypedAddress("AA:01", "192.168.1.60");
    });
    client.rememberAccountAddress("AA:03", "192.168.1.61");
    expect(tick()).toEqual(["239.255.255.250", "192.168.1.255", "192.168.1.61"]);
    client.stop();
  });

  it("a removed address and a deleted light are asked no more", () => {
    const { client, tick } = started(c => {
      c.setTypedAddress("AA:01", "192.168.1.60");
      c.setTypedAddress("AA:02", "192.168.1.62");
    });
    client.rememberAccountAddress("AA:02", "192.168.1.63");
    client.setTypedAddress("AA:01", null);
    client.forgetDevice("AA:02");
    expect(tick()).toEqual(["239.255.255.250", "192.168.1.255"]);
    expect(client.typedAddressOf("AA:01")).toBeUndefined();
    client.stop();
  });

  it("the report names the mode and every entered and account address", () => {
    const { client } = started(c => c.setTypedAddress("AA:01", "192.168.1.60"));
    client.rememberAccountAddress("AA:03", "192.168.1.61");
    expect(client.getDiagSnapshot()).toMatchObject({
      discovery: "mixed",
      enteredAddresses: ["AA:01:192.168.1.60"],
      accountAddresses: ["AA:03:192.168.1.61"],
    });
    client.stop();
  });

  it("a direct question is one scan datagram to the address; the light that answers from it is the answer", async () => {
    const { client, timeouts, found } = started();
    const before = scan().sends.length;
    const asked = client.probe("192.168.1.70", 3_000);
    expect(
      scan()
        .sends.slice(before)
        .map(sent => [sent.address, sent.port]),
    ).toEqual([["192.168.1.70", 4001]]);
    expect(timeouts.map(t => t.ms)).toEqual([3_000]);
    // another address answering is no answer to it
    reply("AA:09", "H6199", "192.168.1.71");
    reply("AA:BB:CC:DD:EE:FF:00:70", "H6076", "192.168.1.70");
    await expect(asked).resolves.toEqual({
      kind: "answered",
      device: { ip: "192.168.1.70", device: "AA:BB:CC:DD:EE:FF:00:70", sku: "H6076" },
    });
    // its answer went the usual way too, and the wait is over
    expect(found.map(d => d.ip)).toEqual(["192.168.1.71", "192.168.1.70"]);
    expect(timeouts[0].cleared).toBe(true);
    client.stop();
  });

  it("nobody answering in time is silence", async () => {
    const { client, timeouts } = started();
    const asked = client.probe("192.168.1.70", 3_000);
    timeouts[0].cb();
    await expect(asked).resolves.toEqual({ kind: "silent" });
    client.stop();
  });

  it("a question over the address's LAN limit is refused, not sent", async () => {
    const { client, timeouts } = started();
    for (let i = 0; i < 4; i++) {
      void client.probe("192.168.1.70", 3_000);
    }
    const before = scan().sends.length;
    await expect(client.probe("192.168.1.70", 3_000)).resolves.toEqual({ kind: "limit" });
    expect(scan().sends.length).toBe(before);
    expect(timeouts).toHaveLength(4);
    client.stop();
  });

  it("without a listening channel nothing can answer — before the start, and for a question still waiting at the stop", async () => {
    const idle = new GoveeLanClient(lanLog, lanTimers);
    await expect(idle.probe("192.168.1.70", 3_000)).resolves.toEqual({ kind: "notListening" });
    const { client, timeouts } = started();
    const asked = client.probe("192.168.1.70", 3_000);
    client.stop();
    await expect(asked).resolves.toEqual({ kind: "notListening" });
    expect(timeouts[0].cleared).toBe(true);
  });

  it("a stopping adapter gives no timer — the question ends at once and nothing is sent", async () => {
    const client = new GoveeLanClient(lanLog, lanTimers);
    client.start(
      () => {},
      () => {},
      30_000,
      "0.0.0.0",
    );
    const before = scan().sends.length;
    await expect(client.probe("192.168.1.70", 3_000)).resolves.toEqual({ kind: "notListening" });
    expect(scan().sends.length).toBe(before);
    client.stop();
  });

  it("a listening channel that failed after the start hears no answer — the question is not sent", async () => {
    const { client, timeouts } = started();
    const before = scan().sends.length;
    const err = Object.assign(new Error("recv failed"), { code: "EINVAL" });
    listen().handlers.error?.forEach(h => h(err));
    await expect(client.probe("192.168.1.70", 3_000)).resolves.toEqual({ kind: "notListening" });
    expect(scan().sends.length).toBe(before);
    expect(timeouts).toHaveLength(0);
    client.stop();
  });
});

describe("interfaceBroadcasts — the scan's broadcast targets come from the selected interface", () => {
  const nic = osMock.nic as (a: string, m: string, i?: boolean) => never;

  it("a selected address yields only its own network's broadcast", () => {
    const ifaces = { en0: [nic("192.168.1.5", "255.255.255.0")], en1: [nic("10.20.0.3", "255.255.0.0")] };
    expect(interfaceBroadcasts("10.20.0.3", localNets(ifaces))).toEqual(["10.20.255.255"]);
  });

  it("a /23 gets its real broadcast, not the /24 one", () => {
    expect(interfaceBroadcasts("192.168.2.10", localNets({ en0: [nic("192.168.2.10", "255.255.254.0")] }))).toEqual([
      "192.168.3.255",
    ]);
  });

  it("all interfaces: every non-internal IPv4 card, each network once", () => {
    const ifaces = {
      lo0: [nic("127.0.0.1", "255.0.0.0", true)],
      en0: [nic("192.168.1.5", "255.255.255.0"), nic("192.168.1.6", "255.255.255.0")],
      en1: [nic("10.20.0.3", "255.255.0.0")],
      en2: [{ ...(nic("fe80::1", "ffff:ffff:ffff:ffff::") as object), family: "IPv6" } as never],
    };
    expect(interfaceBroadcasts(undefined, localNets(ifaces))).toEqual(["192.168.1.255", "10.20.255.255"]);
  });

  it("a selected address the host no longer has yields none", () => {
    expect(interfaceBroadcasts("192.168.9.9", localNets({ en0: [nic("192.168.1.5", "255.255.255.0")] }))).toEqual([]);
  });

  it("a /31 or /32 has no broadcast", () => {
    const ifaces = { tun0: [nic("10.8.0.2", "255.255.255.255")], p2p: [nic("10.9.0.0", "255.255.255.254")] };
    expect(interfaceBroadcasts(undefined, localNets(ifaces))).toEqual([]);
  });
});

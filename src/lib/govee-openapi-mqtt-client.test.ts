import { vi } from "vitest";

// The event tests run a message through to the capability mapper, which reads
// its datapoint names from adapter-core's I18n — no js-controller in a unit test.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: vi.fn((key: string) => ({ en: key })),
    translate: vi.fn((key: string) => key),
  },
}));

import { GoveeOpenapiMqttClient } from "./govee-openapi-mqtt-client";
import { LAN_STATE_IDS, planCloudCapabilityWrites } from "./capability-mapper";
import type { CloudStateCapability, TimerAdapter } from "./types";
import { mockLog } from "../../test/test-helpers";

/**
 * Lifecycle tests for the OpenAPI-MQTT client (constructor + disconnect) plus
 * the connect/subscribe/reconnect paths inherited from ReconnectingMqttClient.
 *
 * The client calls mqtt.connect() directly (no DI), so the module is mocked
 * with a minimal fake client whose events the test drives by hand.
 */

const mqttMock = vi.hoisted(() => {
  interface FakeClient {
    connected: boolean;
    opts: Record<string, unknown>;
    ended: boolean | null;
    on(ev: string, cb: (...args: unknown[]) => void): FakeClient;
    emit(ev: string, ...args: unknown[]): void;
    subscribe(topic: string, opts: unknown, cb: (e: Error | null) => void): void;
    end(force: boolean): void;
    removeAllListeners(): FakeClient;
    eventNames(): string[];
    listeners(ev: string): Array<(...args: unknown[]) => void>;
    removeListener(ev: string, cb: (...args: unknown[]) => void): FakeClient;
  }
  const clients: FakeClient[] = [];
  let subscribeBehavior: (cb: (e: Error | null) => void) => void = cb => cb(null);
  return {
    connect: (opts: Record<string, unknown> = {}): FakeClient => {
      const handlers: Record<string, ((...args: unknown[]) => void) | undefined> = {};
      const c: FakeClient = {
        connected: false,
        opts,
        ended: null,
        on(ev, cb) {
          handlers[ev] = cb;
          return c;
        },
        emit(ev, ...args) {
          handlers[ev]?.(...args);
        },
        subscribe(_topic, _opts, cb) {
          subscribeBehavior(cb);
        },
        end(force) {
          c.ended = force;
        },
        removeAllListeners() {
          for (const k of Object.keys(handlers)) {
            delete handlers[k];
          }
          return c;
        },
        eventNames: () => Object.keys(handlers).filter(k => handlers[k]),
        listeners: ev => (handlers[ev] ? [handlers[ev]] : []),
        removeListener(ev, cb) {
          if (handlers[ev] === cb) {
            delete handlers[ev];
          }
          return c;
        },
      };
      clients.push(c);
      return c;
    },
    clients,
    setSubscribeBehavior: (fn: (cb: (e: Error | null) => void) => void) => {
      subscribeBehavior = fn;
    },
    reset: () => {
      clients.length = 0;
      subscribeBehavior = cb => cb(null);
    },
  };
});

vi.mock("mqtt", () => ({
  connect: (_url: string, opts: Record<string, unknown>) => mqttMock.connect(opts),
}));

const mockTimers = {
  setInterval: () => undefined,
  clearInterval: () => {},
  setTimeout: () => undefined,
  clearTimeout: () => {},
  delay: () => Promise.resolve(),
};

describe("GoveeOpenapiMqttClient", () => {
  describe("lifecycle without a broker", () => {
    it("starts disconnected, and a disconnect() that never connected is a silent no-op", () => {
      const client = new GoveeOpenapiMqttClient("test-api-key", mockLog, mockTimers);
      expect(client.connected).toBe(false);
      client.disconnect();
      client.disconnect();
      expect(client.connected).toBe(false);
      expect(mqttMock.clients).toHaveLength(0); // nothing was ever opened
    });
  });

  describe("session ID stability", () => {
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

    it("generates a UUID-shaped session id once per instance", () => {
      const client = new GoveeOpenapiMqttClient("test-api-key", mockLog, mockTimers);
      const sid = (client as unknown as { sessionUuid: string }).sessionUuid;
      expect(sid).toMatch(UUID_RE);
    });

    it("keeps the same session id for the lifetime of the instance", () => {
      const client = new GoveeOpenapiMqttClient("test-api-key", mockLog, mockTimers);
      const before = (client as unknown as { sessionUuid: string }).sessionUuid;
      // Simulate adapter activity that previously rotated the id
      client.disconnect();
      const after = (client as unknown as { sessionUuid: string }).sessionUuid;
      expect(after).toBe(before);
    });

    it("uses a different session id per client instance", () => {
      const a = new GoveeOpenapiMqttClient("k", mockLog, mockTimers);
      const b = new GoveeOpenapiMqttClient("k", mockLog, mockTimers);
      const sa = (a as unknown as { sessionUuid: string }).sessionUuid;
      const sb = (b as unknown as { sessionUuid: string }).sessionUuid;
      expect(sa).not.toBe(sb);
    });
  });

  describe("connect / subscribe / reconnect (base scaffolding wiring)", () => {
    function makeCapturingTimers(): { timers: TimerAdapter; scheduled: Array<() => void> } {
      const scheduled: Array<() => void> = [];
      const timers = {
        setInterval: () => undefined,
        clearInterval: () => {},
        setTimeout: (cb: () => void) => {
          scheduled.push(cb);
          return scheduled.length;
        },
        clearTimeout: () => {},
        delay: () => Promise.resolve(),
      } as never;
      return { timers, scheduled };
    }

    beforeEach(() => mqttMock.reset());

    it("subscribes on connect and reports onConnection(true)", () => {
      const t = makeCapturingTimers();
      const client = new GoveeOpenapiMqttClient("key", mockLog, t.timers);
      let connFlag: boolean | null = null;
      client.connect(
        () => {},
        c => {
          connFlag = c;
        },
      );
      mqttMock.clients[0].emit("connect"); // → subscribe (default success) → onConnection(true)
      expect(connFlag).toBe(true);
      client.disconnect();
    });

    it("forces a close and does NOT report connected when subscribe fails", () => {
      mqttMock.setSubscribeBehavior(cb => cb(new Error("policy denied")));
      const t = makeCapturingTimers();
      const client = new GoveeOpenapiMqttClient("key", mockLog, t.timers);
      let connFlag: boolean | null = null;
      client.connect(
        () => {},
        c => {
          connFlag = c;
        },
      );
      const fake = mqttMock.clients[0];
      fake.emit("connect");
      expect(fake.ended).toBe(true); // forced close so the close-handler can reconnect
      expect(connFlag).toBeNull(); // onConnection(true) was NOT called
      client.disconnect();
    });

    it("stops retrying after repeated auth rejections — a bad API key must not loop forever", () => {
      const t = makeCapturingTimers();
      const client = new GoveeOpenapiMqttClient("bad-key", mockLog, t.timers);
      let connFlag: boolean | null = null;
      client.connect(
        () => {},
        c => {
          connFlag = c;
        },
      );
      const fake = mqttMock.clients[0];
      const authErr = Object.assign(new Error("Connection refused: Not authorized"), { code: 5 });

      // Below the cap the client keeps going (a single rejection can be a
      // Govee hiccup) — no forced end, no onConnection(false).
      fake.emit("error", authErr);
      expect(fake.ended).toBeNull();

      // At the cap (5 consecutive auth errors) it gives up: reports the outage
      // and closes for good, so the adapter stops hammering Govee with a key
      // it already rejected.
      for (let i = 0; i < 4; i++) {
        fake.emit("error", authErr);
      }
      expect(connFlag).toBe(false);
      expect(fake.ended).toBe(true);
      client.disconnect();
    });

    it("keeps the backoff counter on a post-CONNACK subscribe failure — no tight relogin loop (M3)", () => {
      mqttMock.setSubscribeBehavior(cb => cb(new Error("policy denied")));
      const t = makeCapturingTimers();
      const client = new GoveeOpenapiMqttClient("key", mockLog, t.timers);
      client.connect(
        () => {},
        () => {},
      );
      // Pretend we have already been backing off (3 prior attempts).
      (client as unknown as { reconnectAttempts: number }).reconnectAttempts = 3;
      mqttMock.clients[0].emit("connect"); // CONNACK → subscribe fails → force close
      // The CONNACK alone must NOT reset the backoff — only a full subscribe
      // success (onSubscribed) does. Otherwise a persistent subscribe failure
      // relogs every ~5-10 s and self-inflicts a Govee rate-limit.
      expect((client as unknown as { reconnectAttempts: number }).reconnectAttempts).toBe(3);
      client.disconnect();
    });

    it("a subscribe failure that went away gets its one 'restored' line, and a new one is said again", () => {
      // The failure stood under a key of its own that nothing ever cleared: no "restored" line, and a second
      // rejection weeks later stayed on debug.
      const t = makeCapturingTimers();
      const loud: string[] = [];
      const log = {
        ...mockLog,
        info: (m: string) => void loud.push(`info ${m}`),
        warn: (m: string) => void loud.push(`warn ${m}`),
      } as ioBroker.Logger;
      const client = new GoveeOpenapiMqttClient("key", log, t.timers);
      client.connect(
        () => {},
        () => {},
      );
      const fake = mqttMock.clients[0];
      const round = (fails: boolean): void => {
        mqttMock.setSubscribeBehavior(cb => cb(fails ? new Error("policy denied") : null));
        fake.emit("connect");
        if (fails) {
          fake.emit("close");
        }
      };
      round(true);
      round(true); // the same failure again: debug
      round(false);
      round(true);
      expect(loud.map(l => /^(\w+ .*?(?:subscribe failed|restored))/.exec(l)?.[1])).toEqual([
        "warn Cloud-events subscribe failed",
        "info Cloud-events connection restored",
        "warn Cloud-events subscribe failed",
      ]);
      client.disconnect();
    });

    it("connects at most once a minute — its declared connection window (api-limits.json), also across a restart", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        mqttMock.reset();
        const t = makeCapturingTimers();
        const lines: string[] = [];
        const log = {
          ...mockLog,
          debug: (m: string) => void lines.push(m),
          warn: (m: string) => void lines.push(m),
        } as ioBroker.Logger;
        const client = new GoveeOpenapiMqttClient("k", log, t.timers);
        client.connect(
          () => {},
          () => {},
        );
        expect(mqttMock.clients).toHaveLength(1);
        // a second connect inside the minute opens nothing and waits for the backoff
        client.connect(
          () => {},
          () => {},
        );
        expect(mqttMock.clients).toHaveLength(1);
        expect(t.scheduled).toHaveLength(1);
        expect(lines.filter(l => /connection failed/.test(l))).toEqual([]); // a full window is no failure
        // the next process remembers the connection
        const next = new GoveeOpenapiMqttClient("k", mockLog, makeCapturingTimers().timers);
        next.rememberLimits(client.limitMemory());
        next.connect(
          () => {},
          () => {},
        );
        expect(mqttMock.clients).toHaveLength(1);
        vi.setSystemTime(Date.now() + 60_000);
        t.scheduled[0]();
        expect(mqttMock.clients).toHaveLength(2);
        client.disconnect();
        next.disconnect();
      } finally {
        vi.useRealTimers();
      }
    });

    it("re-enters connect() when the backoff timer fires after a close", () => {
      const t = makeCapturingTimers();
      const client = new GoveeOpenapiMqttClient("key", mockLog, t.timers);
      client.connect(
        () => {},
        () => {},
      );
      expect(mqttMock.clients).toHaveLength(1);
      mqttMock.clients[0].emit("close"); // → scheduleReconnect → backoff timer armed
      expect(t.scheduled).toHaveLength(1);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 60_000); // the backoff waited for the connection window
      t.scheduled[0](); // fire → base → reconnect() → connect() again
      vi.useRealTimers();
      expect(mqttMock.clients).toHaveLength(2); // second mqtt.connect = reconnect proven
      client.disconnect();
    });

    it("does not re-enter connect() when the timer fires after disconnect()", () => {
      const t = makeCapturingTimers();
      const client = new GoveeOpenapiMqttClient("key", mockLog, t.timers);
      client.connect(
        () => {},
        () => {},
      );
      mqttMock.clients[0].emit("close");
      expect(t.scheduled).toHaveLength(1);
      client.disconnect(); // disposed = true
      t.scheduled[0](); // stale timer fires
      expect(mqttMock.clients).toHaveLength(1); // no second connect — disposed guard held
    });

    it("masks the API key in topic= log lines — the raw key never reaches the log (H1)", () => {
      const apiKey = "3f2a9c10-dead-beef-cafe-0123456789ab";
      const logged: string[] = [];
      const capturingLog = {
        debug: (m: string) => logged.push(String(m)),
        info: (m: string) => logged.push(String(m)),
        warn: (m: string) => logged.push(String(m)),
        error: () => {},
        silly: () => {},
        level: "debug",
      } as unknown as ioBroker.Logger;
      const t = makeCapturingTimers();
      const client = new GoveeOpenapiMqttClient(apiKey, capturingLog, t.timers);
      // Force the INFO "connection restored" path (line ~106) — the default-loglevel leak.
      (client as unknown as { lastErrorCategory: string | null }).lastErrorCategory = "NETWORK";
      client.connect(
        () => {},
        () => {},
      );
      mqttMock.clients[0].emit("connect");
      const all = logged.join("\n");
      expect(all).toContain("Cloud-events connection restored"); // we exercised the info line
      expect(all).not.toContain(apiKey); // the raw key must never appear in any log line
      client.disconnect();
    });
  });

  describe("openBroker — the one way a broker connection is made (3.1.0)", () => {
    beforeEach(() => mqttMock.reset());

    it("a new connect ends the previous socket first and never lets mqtt.js reconnect on its own", () => {
      const client = new GoveeOpenapiMqttClient("key", mockLog, mockTimers);
      client.connect(
        () => {},
        () => {},
      );
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 60_000); // past the connection window
      client.connect(
        () => {},
        () => {},
      );
      vi.useRealTimers();
      expect(mqttMock.clients).toHaveLength(2);
      expect(mqttMock.clients[0].ended).toBe(true);
      expect(mqttMock.clients[1].opts.reconnectPeriod).toBe(0);
      client.disconnect();
    });
  });

  describe("handleMessage (event parsing)", () => {
    function makeClient(): { events: unknown[]; raws: string[]; feed: (obj: unknown) => void } {
      const client = new GoveeOpenapiMqttClient("key", mockLog, mockTimers);
      const events: unknown[] = [];
      const raws: string[] = [];
      (client as any).onEvent = (e: unknown) => events.push(e);
      (client as any).onRaw = (r: string) => raws.push(r);
      const feed = (obj: unknown): void => (client as any).handleMessage(Buffer.from(JSON.stringify(obj)));
      return { events, raws, feed };
    }

    it("a consumer that throws is a handler failure, not a parse error", () => {
      const debugs: string[] = [];
      const log = { ...mockLog, debug: (m: string) => debugs.push(m) } as ioBroker.Logger;
      const client = new GoveeOpenapiMqttClient("key", log, mockTimers);
      (client as any).onEvent = () => {
        throw new Error("boom");
      };
      (client as any).handleMessage(
        Buffer.from(
          JSON.stringify({
            sku: "H5179",
            device: "AA",
            capabilities: [{ type: "t", instance: "i", state: { value: 1 } }],
          }),
        ),
      );
      expect(debugs.some(d => d.includes("event handler failed: boom"))).toBe(true);
      expect(debugs.some(d => d.includes("failed to parse"))).toBe(false);
    });

    it("emits an event with the valid capabilities and forwards raw JSON", () => {
      const { events, raws, feed } = makeClient();
      const msg = {
        sku: "H5179",
        device: "AA:BB",
        capabilities: [{ type: "devices.capabilities.property", instance: "sensorTemperature", state: { value: 23 } }],
      };
      feed(msg);
      expect(events).toEqual([{ sku: "H5179", device: "AA:BB", capabilities: msg.capabilities }]);
      expect(raws).toEqual([JSON.stringify(msg)]);
    });

    // Govee's own examples, verbatim (developer.govee.com/reference/subscribe-device-event,
    // read 2026-09-24): `state` is an ARRAY of {name, value, message?}. Until 2.40.0
    // it went through unchanged and no event ever reached a datapoint (audit H2).
    const H7172_LACK_WATER = {
      sku: "H7172",
      device: "41:DA:D4:AD:FC:46:00:64",
      deviceName: "H7172",
      capabilities: [
        {
          type: "devices.capabilities.event",
          instance: "lackWaterEvent",
          state: [{ name: "lack", value: 1, message: "Lack of Water" }],
        },
      ],
    };
    const h5127 = (name: string, value: number): unknown => ({
      sku: "H5127",
      device: "06:30:60:74:F4:45:B9:DA",
      deviceName: "Presence Sensor",
      capabilities: [{ type: "devices.capabilities.event", instance: "bodyAppearedEvent", state: [{ name, value }] }],
    });
    const writesOf = (event: unknown): unknown =>
      planCloudCapabilityWrites((event as { capabilities: CloudStateCapability[] }).capabilities, false, LAN_STATE_IDS);

    it("normalises Govee's event array to state.value — H7172 water alarm reaches lack_water_event", () => {
      const { events, feed } = makeClient();
      feed(H7172_LACK_WATER);
      expect(events).toHaveLength(1);
      expect((events[0] as { capabilities: CloudStateCapability[] }).capabilities[0].state).toEqual({ value: 1 });
      expect(writesOf(events[0])).toEqual([{ stateId: "lack_water_event", value: true, channel: "events" }]);
    });

    it("H5127 presence 1 = someone there, 2 = absence (homebridge-govee reads it the same way)", () => {
      const { events, feed } = makeClient();
      feed(h5127("Presence", 1));
      feed(h5127("Absence", 2));
      expect(writesOf(events[0])).toEqual([{ stateId: "body_appeared_event", value: true, channel: "events" }]);
      expect(writesOf(events[1])).toEqual([{ stateId: "body_appeared_event", value: false, channel: "events" }]);
    });

    it("an event value it does not declare writes nothing — never guessed into false", () => {
      const { events, feed } = makeClient();
      feed({
        ...H7172_LACK_WATER,
        capabilities: [{ ...H7172_LACK_WATER.capabilities[0], state: [{ name: "x", value: 0 }] }],
      });
      feed(h5127("Unknown", 3));
      expect(writesOf(events[0])).toEqual([]);
      expect(writesOf(events[1])).toEqual([]);
    });

    it("an event array without any value becomes an empty value, not a crash", () => {
      const { events, feed } = makeClient();
      feed({ ...H7172_LACK_WATER, capabilities: [{ ...H7172_LACK_WATER.capabilities[0], state: [{ name: "lack" }] }] });
      expect(writesOf(events[0])).toEqual([]);
    });

    it("drops messages without device info, without/empty/all-malformed capabilities", () => {
      const { events, feed } = makeClient();
      feed({ capabilities: [{ type: "x", instance: "y" }] }); // no sku/device
      feed({ sku: "H5179", device: "AA" }); // no capabilities key
      feed({ sku: "H5179", device: "AA", capabilities: [] }); // empty
      feed({ sku: "H5179", device: "AA", capabilities: [{ type: 1 }, null] }); // all malformed
      expect(events).toHaveLength(0);
    });

    it("forwards raw JSON even when the body is unparseable, and emits no event", () => {
      const client = new GoveeOpenapiMqttClient("key", mockLog, mockTimers);
      const raws: string[] = [];
      let events = 0;
      (client as any).onRaw = (r: string) => raws.push(r);
      (client as any).onEvent = () => events++;
      (client as any).handleMessage(Buffer.from("{ bad json"));
      expect(raws).toEqual(["{ bad json"]);
      expect(events).toBe(0);
    });

    it("drops an oversized message before forwarding raw or parsing (SEC-I2 payload cap)", () => {
      const client = new GoveeOpenapiMqttClient("key", mockLog, mockTimers);
      const raws: string[] = [];
      let events = 0;
      (client as any).onRaw = (r: string) => raws.push(r);
      (client as any).onEvent = () => events++;
      // 64 KB + 1 byte — over the cap. Must be dropped before onRaw + JSON.parse,
      // so (unlike the unparseable case above) the raw is NOT forwarded.
      (client as any).handleMessage(Buffer.alloc(64 * 1024 + 1, 0x61));
      expect(raws).toEqual([]);
      expect(events).toBe(0);
    });
  });
});

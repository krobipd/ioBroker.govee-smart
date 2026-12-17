import { DiagnosticsCollector } from "./diagnostics";
import { LogRing } from "./diagnostics/log-ring";
import { DeviceRegistry } from "./device-registry";
import { HttpError } from "./http-client";
import type { GoveeDevice } from "./types";
import { resolveDeviceReachability } from "./device-manager/lookups";
import { rawAppEntry } from "./govee-api-client";

/** A catalog with no entries — tests that don't care about quirks. */
const emptyRegistry = (): DeviceRegistry => new DeviceRegistry({ data: { devices: {} } });

/** A status push of the H6199 in issue #57 (3.2.1 report, 2026-10-18), as the report carried it — 13 BLE frames. */
const REAL_H6199_STATUS = {
  proType: 2,
  sku: "H6199",
  device: "mac-1",
  softVersion: "1.10.04",
  wifiSoftVersion: "1.00.33",
  cmd: "status",
  type: 0,
  transaction: "y_1792340740999081",
  pactType: 2,
  pactCode: 1,
  state: {
    onOff: 0,
    brightness: 100,
    color: { r: 255, g: 0, b: 0 },
    colorTemInKelvin: 0,
    mode: 21,
    wifiHardVersion: "1.03.00",
    bleHardVersion: "3.02.01",
    result: 1,
  },
  op: {
    command: [
      "qlUAZDIBAAAyAAAAAAAAAAAAAJo=",
      "qgUVAQAAAAAAAAAAAAAAAAAAALs=",
      "qqUBXP8AAFz/AABc/wAAXP8AAA4=",
      "qqUCXP8AAFz/AABc/wAAXP8AAA0=",
      "qqUDXP8AAFz/AABc/wAAXP8AAAw=",
      "qqUEXP8AAFz/AABk/wAAAFxcXMw=",
      "qhEAHg8PAAAAAAAAAAAAAAAAAKU=",
      "qhL/ZAAAgAoAAAAAAAAAAAAAAKk=",
      "qiP/AAAAgAAAAIAAAACAAAAAgHY=",
      "qq4BBGRkZGQAAAAAAAAAAAAAAAE=",
      "qqkABgEQAwEQAwAAAAAAAAAAAAU=",
      "qqkCATIAAAAAAAAAAAAAAAAAADI=",
      "qqkKBgABCgAsAQAAAAAAAAAAACk=",
    ],
  },
};
/** The catalog the constructed modules read — reassigned per suite where quirks matter. */
let registry: DeviceRegistry = emptyRegistry();

function makeDevice(overrides: Partial<GoveeDevice> = {}): GoveeDevice {
  return {
    sku: "H61BE",
    deviceId: "AA:BB:CC:DD:EE:FF:1D:6F",
    name: "Test Light",
    type: "devices.types.light",
    capabilities: [],
    scenes: [],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
    state: { online: true },
    channels: { lan: true, mqtt: true, cloud: true },
    ...overrides,
  };
}

describe("DiagnosticsCollector", () => {
  describe("addLog", () => {
    it("appends entries with timestamp + level + msg", async () => {
      const c = new DiagnosticsCollector(registry);
      c.addLog("dev1", "warn", "First warning");
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0");
      const logs = result.recentLogs as Array<Record<string, unknown>>;
      expect(logs).toHaveLength(1);
      expect(logs[0].level).toBe("warn");
      expect(logs[0].msg).toBe("First warning");
      expect(logs[0].ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it("bounds at 100 entries — newest 100 retained (v2.9.1 raised cap)", async () => {
      const c = new DiagnosticsCollector(registry);
      for (let i = 0; i < 120; i++) {
        c.addLog("dev1", "info", `entry ${i}`);
      }
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0");
      const logs = result.recentLogs as Array<{ msg: string }>;
      expect(logs).toHaveLength(100);
      expect(logs[0].msg).toBe("entry 20");
      expect(logs[99].msg).toBe("entry 119");
    });

    it("ignores empty/non-string deviceId", async () => {
      const c = new DiagnosticsCollector(registry);
      c.addLog("", "info", "msg");
      c.addLog(undefined as never, "info", "msg");
      const result = await c.generate(makeDevice(), "2.0.0");
      expect(result.recentLogs).toEqual([]);
    });

    it("ignores non-string msg without crashing", async () => {
      const c = new DiagnosticsCollector(registry);
      c.addLog("dev1", "info", 42 as never);
      c.addLog("dev1", "info", { obj: 1 } as never);
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0");
      expect(result.recentLogs).toEqual([]);
    });
  });

  describe("addMqttPacket", () => {
    it("captures packets with topic + hex", async () => {
      const c = new DiagnosticsCollector(registry);
      // An account topic in Govee's shape (`GA/` + 32 hex) — a marker keeps
      // the prefix, the account hash never ships (audit M12).
      c.addMqttPacket("dev1", "GA/0123456789abcdef0123456789abcdef", "qqgFAQEEAAAAA=");
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0");
      const packets = result.lastMqttPackets as Array<Record<string, unknown>>;
      expect(packets).toHaveLength(1);
      expect(packets[0].topic).toBe("GA/topic-1");
      expect(packets[0].hex).toBe("qqgFAQEEAAAAA=");
    });

    it("counts the same packet instead of stacking it — the transaction stamp makes no packet another (plan G3)", async () => {
      const c = new DiagnosticsCollector(registry);
      for (let i = 0; i < 60; i++) {
        c.addMqttPacket("dev1", "GA/topic", {
          rawJson: JSON.stringify({ cmd: "status", transaction: `v_${1790000000000 + i}000`, state: { onOff: 1 } }),
        });
      }
      c.addMqttPacket("dev1", "GA/topic", { rawJson: JSON.stringify({ cmd: "online", state: { connected: "true" } }) });
      const packets = (await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0")).lastMqttPackets as Array<{
        kind: string;
        count: number;
      }>;
      expect(packets.map(p => [p.kind, p.count])).toEqual([
        ["status", 60],
        ["online", 1],
      ]);
    });

    it("each kind keeps its own byte budget — a flood of one kind never pushes another out (plan G3)", async () => {
      const c = new DiagnosticsCollector(registry);
      c.addMqttPacket("dev1", "GA/topic", {
        rawJson: JSON.stringify({ cmd: "online", state: { connected: "false" } }),
      });
      for (let i = 0; i < 200; i++) {
        c.addMqttPacket("dev1", "GA/topic", {
          rawJson: JSON.stringify({ cmd: "status", state: { n: i, pad: "x".repeat(500) } }),
        });
      }
      const packets = (await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0")).lastMqttPackets as Array<{
        kind: string;
      }>;
      expect(packets.filter(p => p.kind === "online")).toHaveLength(1);
      const status = packets.filter(p => p.kind === "status");
      expect(status.length).toBeGreaterThan(5);
      expect(status.length).toBeLessThan(200);
    });

    it("a secret in a packet's envelope is redacted when the packet is kept, not only when the report is made", () => {
      const c = new DiagnosticsCollector(registry);
      c.addMqttPacket("dev1", "GA/topic", {
        rawJson: JSON.stringify({ cmd: "status", secretCode: "9f8e7d6c", state: { onOff: 1 } }),
      });
      const kept = JSON.stringify(
        (c as unknown as { get(id: string): { packets: unknown } }).get("dev1").packets,
        (_k, v: unknown) => (v instanceof Map ? [...v.values()] : v),
      );
      expect(kept).not.toContain("9f8e7d6c");
    });

    it("frames without an envelope are a status packet; frames with an envelope of another kind are not", async () => {
      const c = new DiagnosticsCollector(registry);
      c.addMqttPacket("dev1", "GA/topic", "qqgFAQEEAAAAA=");
      c.addMqttPacket("dev1", "GA/topic", { hex: "qqgFAQEEAAAAB=", rawJson: JSON.stringify({ cmd: "multiSync" }) });
      const packets = (await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0")).lastMqttPackets as Array<{
        kind: string;
        hex?: string;
      }>;
      // frames that came with an envelope stand in it (`op.command`), not a second time beside it
      expect(packets.map(p => [p.hex, p.kind])).toEqual([
        ["qqgFAQEEAAAAA=", "status"],
        [undefined, "other"],
      ]);
    });

    it("rejects empty hex strings", async () => {
      const c = new DiagnosticsCollector(registry);
      c.addMqttPacket("dev1", "topic", "");
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0");
      expect(result.lastMqttPackets).toEqual([]);
    });
  });

  describe("recordApiSuccess / recordApiFailure", () => {
    it("stores response history per endpoint with most-recent at the end", async () => {
      const c = new DiagnosticsCollector(registry);
      c.recordApiSuccess("dev1", "/api/state", { code: 200, foo: "bar" });
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0");
      const hist = result.apiHistory as Record<string, unknown[]>;
      const list = hist["/api/state"];
      expect(list).toHaveLength(1);
      const entry = list[0] as Record<string, unknown>;
      expect(entry.body).toEqual({ code: 200, foo: "bar" });
      expect(entry.endpoint).toBe("/api/state");
      expect(entry.ok).toBe(true);
      expect(entry.statusCode).toBe(200);
    });

    it("the same answer again is counted, not stacked (fleet R1, #57)", async () => {
      // The H6199 report of #57: the 2-minute account list returned this entry six times in ten minutes
      // (16:15:49–16:25:49), and the report carried it six times in full.
      const entry = {
        sku: "H6199",
        device: "mac-1",
        deviceName: "name-11",
        deviceExt: { lastDeviceData: { online: false } },
      };
      let now = Date.parse("2026-10-18T16:15:49.014Z");
      vi.useFakeTimers({ now, toFake: ["Date"] });
      try {
        const c = new DiagnosticsCollector(registry);
        for (let i = 0; i < 6; i++) {
          c.recordApiSuccess("dev1", "/device/rest/devices/v1/list", entry);
          now += 120_000;
          vi.setSystemTime(now);
        }
        c.recordApiSuccess("dev1", "/device/rest/devices/v1/list", {
          ...entry,
          deviceExt: { lastDeviceData: { online: true } },
        });
        const list = (
          (await c.generate(makeDevice({ deviceId: "dev1" }), "3.2.1")).apiHistory as Record<string, unknown[]>
        )["/device/rest/devices/v1/list"] as Array<Record<string, unknown>>;
        expect(list).toHaveLength(2);
        expect(list[0]).toMatchObject({
          first: "2026-10-18T16:15:49.014Z",
          ts: "2026-10-18T16:25:49.014Z",
          count: 6,
          body: entry,
        });
        // a different answer is its own entry, the newest last
        expect(list[1].count).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("redacts secretCode and topic from recorded API responses so they never reach the diag export (SEC-ISSUE1)", async () => {
      const c = new DiagnosticsCollector(registry);
      c.recordApiSuccess("dev1", "/device/rest/devices/v1/list", {
        sku: "H5109",
        settings: {
          battery: 100,
          gatewayInfo: { secretCode: "CANARYsecret0=", topic: "GD/c0dec0dec0dec0", bleName: "ihoment_H5042_C0DE" },
        },
      });
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0");
      const json = JSON.stringify(result);
      expect(json).not.toContain("CANARYsecret0="); // gateway secret must be masked
      expect(json).not.toContain("GD/f501fb"); // gateway push topic must be masked
      expect(json).toContain("ihoment_H5042_C0DE"); // non-secret device metadata is kept
      const entry = (result.apiHistory as Record<string, Array<{ body: unknown }>>)["/device/rest/devices/v1/list"][0];
      const gw = (entry.body as { settings: { gatewayInfo: Record<string, unknown> } }).settings.gatewayInfo;
      expect(gw.secretCode).toBe("***");
      expect(gw.bleName).toBe("ihoment_H5042_C0DE");
    });

    // Audit 2026-09-12 (T4): moving the redaction BEHIND the size cap survived
    // all 1638 tests. The cap turns an oversized body into a flat string, and
    // the redaction works on KEYS — it can never reach inside one afterwards.
    // The truncation test below feeds 70 KB without a secret, the test above a
    // secret without truncation; the intersection is the case the order exists
    // for, and the adapter asks the user to publish this report.
    it("masks a secret in an OVERSIZED body too — redaction happens before the cap (SEC-ISSUE1)", async () => {
      const c = new DiagnosticsCollector(registry);
      c.recordApiSuccess("dev1", "/device/rest/devices/v1/list", {
        sku: "H5109",
        settings: {
          gatewayInfo: { secretCode: "CANARYsecret0=", topic: "GD/c0dec0dec0dec0" },
        },
        // pushes the serialised body past MAX_BODY_BYTES (65_536)
        pad: "x".repeat(70_000),
      });
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0");
      const json = JSON.stringify(result);
      expect(json).not.toContain("CANARYsecret0=");
      expect(json).not.toContain("GD/f501fb");
      // and it really is the oversized shape: the body keeps only its size (whole or nothing, fleet R3)
      const entry = (result.apiHistory as Record<string, Array<{ body: unknown }>>)["/device/rest/devices/v1/list"][0];
      expect(entry.body).toEqual({ omittedBytes: expect.any(Number) as number });
    });

    it("keeps multiple slots per endpoint (no overwrite)", async () => {
      const c = new DiagnosticsCollector(registry);
      c.recordApiSuccess("dev1", "/api/state", { v: 1 });
      c.recordApiSuccess("dev1", "/api/state", { v: 2 });
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0");
      const list = (result.apiHistory as Record<string, unknown[]>)["/api/state"] as Array<{ body: unknown }>;
      expect(list).toHaveLength(2);
      expect(list[0].body).toEqual({ v: 1 });
      expect(list[1].body).toEqual({ v: 2 });
    });

    it("evicts oldest entry when endpoint exceeds the per-endpoint cap (v2.9.1 cap=6)", async () => {
      const c = new DiagnosticsCollector(registry);
      for (let i = 1; i <= 8; i++) {
        c.recordApiSuccess("dev1", "/api/state", { v: i });
      }
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0");
      const list = (result.apiHistory as Record<string, unknown[]>)["/api/state"] as Array<{ body: unknown }>;
      // Cap is MAX_RESPONSES_PER_ENDPOINT = 6 — oldest dropped, newest at end.
      expect(list).toHaveLength(6);
      expect(list[0].body).toEqual({ v: 3 });
      expect(list[5].body).toEqual({ v: 8 });
    });

    it("evicts oldest endpoint when more than 24 distinct endpoints are tracked (v2.9.1 cap=24)", async () => {
      const c = new DiagnosticsCollector(registry);
      // 25 distinct endpoints — first should be evicted.
      for (let i = 0; i < 25; i++) {
        c.recordApiSuccess("dev1", `/ep${i}`, { v: i });
      }
      const hist = (await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0")).apiHistory as Record<
        string,
        unknown[]
      >;
      expect(hist["/ep0"]).toBeUndefined();
      expect(hist["/ep24"]).toBeDefined();
    });

    it("keeps only the size of a body over the limit — never a cut body (fleet R3, cap=65536)", async () => {
      const c = new DiagnosticsCollector(registry);
      // Body must exceed MAX_BODY_BYTES (65_536). A cut body could carry half of
      // a personal value the report's placeholders no longer recognise.
      const big = "x".repeat(70_000);
      c.recordApiSuccess("dev1", "/api/big", { huge: big });
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0");
      const list = (result.apiHistory as Record<string, Array<{ body: unknown }>>)["/api/big"];
      expect(list[0].body).toEqual({ omittedBytes: JSON.stringify({ huge: big }).length });
    });

    it("keeps a device's API history under the byte budget — oldest entries anywhere go first, the newest stays", async () => {
      // 24 endpoints × 6 slots × 64 KB is >9 MB per device in theory; a light with
      // a big scene library really sat at a megabyte. Budget: 512 KB per device.
      const c = new DiagnosticsCollector(registry);
      const big = "x".repeat(60_000); // ~60 KB per entry, under the per-body cap
      for (let i = 0; i < 6; i++) {
        c.recordApiSuccess("dev1", "/api/scenes", { i, big });
      }
      for (let i = 0; i < 6; i++) {
        c.recordApiSuccess("dev1", "/api/library", { i, big });
      }
      const hist = (await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0")).apiHistory as Record<
        string,
        Array<{ body: { i: number }; bytes: number }>
      >;
      const all = [...(hist["/api/scenes"] ?? []), ...(hist["/api/library"] ?? [])];
      const total = all.reduce((sum, e) => sum + e.bytes, 0);
      expect(total).toBeLessThanOrEqual(512 * 1024);
      // 12 × ~60 KB = ~720 KB were recorded — the oldest scene entries were evicted
      // first, the newest library entry is always present.
      expect(all.length).toBeLessThan(12);
      expect(hist["/api/library"][hist["/api/library"].length - 1].body.i).toBe(5);
      expect(hist["/api/scenes"]?.[0]?.body.i ?? 6).toBeGreaterThan(0);
    });

    it("an MQTT envelope or LAN payload over its limit keeps only its size — whole or nothing (fleet R3)", async () => {
      const c = new DiagnosticsCollector(registry);
      c.addMqttPacket("dev1", "topic", { rawJson: "y".repeat(20_000), hex: "aa" });
      c.addLanSend("dev1", "10.0.0.5", "ptReal", { command: ["z".repeat(40_000)] });
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0");
      const packet = (result.lastMqttPackets as Array<{ rawJson?: string; hex: string; omittedBytes?: number }>)[0];
      expect(packet.hex).toBe("aa");
      expect(packet.rawJson).toBeUndefined();
      expect(packet.omittedBytes).toBe(20_000);
      const send = (result.lanSends as Array<{ payload: unknown }>)[0];
      expect(send.payload).toEqual({ omittedBytes: JSON.stringify({ command: ["z".repeat(40_000)] }).length });
    });

    it("falls back to String() when body is non-serialisable", async () => {
      const c = new DiagnosticsCollector(registry);
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      c.recordApiSuccess("dev1", "/api/cycle", cyclic);
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0");
      const list = (result.apiHistory as Record<string, Array<{ body: unknown }>>)["/api/cycle"];
      expect(typeof list[0].body).toBe("string");
    });

    it("recordApiFailure captures the error + status code so silent fetch failures become visible", async () => {
      const c = new DiagnosticsCollector(registry);
      c.recordApiFailure("dev1", "/light-effect-libraries", new Error("403 Forbidden"), 403);
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.0.0");
      const list = (result.apiHistory as Record<string, Array<Record<string, unknown>>>)["/light-effect-libraries"];
      expect(list).toHaveLength(1);
      expect(list[0].ok).toBe(false);
      expect(list[0].statusCode).toBe(403);
      expect(list[0].body).toEqual({ error: "403 Forbidden", status: 403 });
    });
  });

  describe("the report names WHY a device shows the reachability it shows", () => {
    it("a LAN light: the LAN reply decides — keys, no sentences", async () => {
      // Tracing one device's reachability cost hours of reading the adapter's
      // source (2026-09-03) because the report carried the value and nothing
      // else. The deciding source and its last evidence answer "why does it show offline". The sentences that stood
      // beside them (every renewer, every silent source — the same for every device of a kind) are gone
      // (krobi 2026-10-20: "ich brauch da keinen dummy text").
      const c = new DiagnosticsCollector(registry);
      const r = (await c.generate(
        makeDevice({ lanIp: "10.0.0.5", lastLanReplyAt: 1_700_000_000_000 }),
        "2.30.0",
      )) as Record<string, { reachabilitySource?: Record<string, unknown> }>;
      expect(r.device.reachabilitySource).toEqual({ decidedBy: "lanReply", lastEvidenceAt: 1_700_000_000_000 });
    });

    it("a light with no address but a recent LAN reply is still LAN-driven — the seven-day memory", async () => {
      // The measured defect (H618A, 2026-09-03): the report tied "LAN decides"
      // to `lanIp`, while the resolver had moved to `lastLanSeenAt` in 2.30.0.
      // `lanIp` is re-discovered by scan, so right after a restart every local
      // light looks address-less — and the report claimed the cloud decided.
      const c = new DiagnosticsCollector(registry);
      const r = (await c.generate(
        makeDevice({ lanIp: undefined, lastLanSeenAt: Date.now() - 60_000, lastLanReplyAt: 1_700_000_000_000 }),
        "2.31.0",
      )) as Record<string, { reachabilitySource?: Record<string, unknown> }>;
      expect(r.device.reachabilitySource).toEqual({ decidedBy: "lanReply", lastEvidenceAt: 1_700_000_000_000 });
    });

    it("a light's own status push is named as such — not as Govee's explicit word (#56/#57, 2026-10-18)", async () => {
      // Both 3.2.1 reports said "Govee reported it explicitly (an `online` capability)" while `cloudReportedOnlineAt`
      // equalled `devicePushAt`: the H605C and the H6199 had pushed their own status over the account broker, a packet
      // that carries no reachability statement at all.
      const at = Date.now() - 1000;
      const c = new DiagnosticsCollector(registry);
      const r = (await c.generate(
        makeDevice({
          lanIp: undefined,
          lastLanSeenAt: undefined,
          state: {
            online: true,
            cloudReportedOnline: true,
            cloudReportedOnlineAt: at,
            cloudReportedBy: "devicePush",
            devicePushAt: at,
          },
        }),
        "3.2.1",
      )) as Record<string, { reachabilitySource?: Record<string, unknown> }>;
      expect(r.device.reachabilitySource).toEqual({
        decidedBy: "cloudReport",
        source: "devicePush",
        lastEvidenceAt: at,
      });
    });

    it("a payload without a word on reachability names who delivered it", async () => {
      const at = Date.now() - 1000;
      const c = new DiagnosticsCollector(registry);
      const r = (await c.generate(
        makeDevice({
          sku: "H5179",
          type: "devices.types.thermometer",
          lanIp: undefined,
          lastLanSeenAt: undefined,
          state: { online: true, cloudLivenessAt: at, cloudLivenessBy: "appList" },
        }),
        "3.2.1",
      )) as Record<string, { reachabilitySource?: Record<string, unknown> }>;
      expect(r.device.reachabilitySource).toEqual({
        decidedBy: "cloudLiveness",
        source: "appList",
        lastEvidenceAt: at,
      });
    });

    it("names the gateway as the deciding source when the gateway is down", async () => {
      // The gateway ceiling arrived in 2.30.0 and the report had no branch for
      // it at all: a sensor grey because its gateway is unplugged was reported
      // as "nothing ever reported", which sends the reader hunting the wrong
      // device entirely.
      const c = new DiagnosticsCollector(registry);
      const r = (await c.generate(
        makeDevice({
          lanIp: undefined,
          lastLanSeenAt: undefined,
          type: "sensor",
          state: { online: false, cloudReportedOnline: true, cloudReportedOnlineAt: Date.now(), gatewayOnline: false },
        }),
        "2.31.0",
      )) as Record<string, { reachabilitySource?: Record<string, unknown> }>;
      expect(r.device.reachabilitySource!.decidedBy).toBe("gatewayDown");
    });

    it("the report never decides for itself — it renders what the resolver answered", async () => {
      // The whole class of defect: a second, hand-written copy of the rule. If
      // the resolver says the cloud decided, the report may not say LAN did,
      // whatever the device's fields look like to a reader of this file.
      const device = makeDevice({
        lanIp: undefined,
        lastLanSeenAt: undefined,
        state: { online: true, cloudReportedOnline: true, cloudReportedOnlineAt: 1_800_000_000_000 },
      });
      const decision = resolveDeviceReachability(device);
      const c = new DiagnosticsCollector(registry);
      const r = (await c.generate(device, "2.31.0")) as Record<
        string,
        { reachabilitySource?: Record<string, unknown> }
      >;
      expect(r.device.reachabilitySource!.lastEvidenceAt).toBe(decision.lastEvidenceAt);
      expect(decision.decidedBy).toBe("cloudReport");
      expect(r.device.reachabilitySource!.decidedBy).toBe(decision.decidedBy);
    });
  });

  describe("the report says HOW the device is driven — the question it exists for", () => {
    it("names the channel and the reason per writable datapoint", async () => {
      // Adding a stranger's model means knowing which datapoint is reached over
      // which channel and why. The report carried the capability list and the
      // object tree — the two ends — but never the routing between them, so
      // "this control does nothing on my model" was unanswerable from a report.
      const c = new DiagnosticsCollector(registry);
      c.setObjectTreeProvider(() =>
        Promise.resolve([
          { id: "control.power", type: "boolean", role: "switch", write: true, val: true, ack: true },
          { id: "control.brightness", type: "number", role: "level.dimmer", write: true, val: 50, ack: true },
          { id: "info.online", type: "boolean", role: "indicator.reachable", write: false, val: true, ack: true },
        ]),
      );
      c.setControlPathProvider((_d, ids) =>
        ids.map(id => ({ stateId: id, command: "power", transport: "lan", reason: "default" })),
      );
      const r = await c.generate(makeDevice({ lanIp: "10.0.0.5" }), "2.29.4", "devices.h61be_1d6f");
      const paths = r.controlPaths as Array<Record<string, unknown>>;
      // Only WRITABLE datapoints — a read-only marker has no control path.
      expect(paths).toHaveLength(2);
      expect(paths[0]).toMatchObject({ transport: "lan", reason: "default" });
      expect(paths.map(p => p.stateId)).not.toContain("info.online");
    });

    it("stays null when nothing resolved it, instead of pretending an empty list", async () => {
      // An empty list would read as "this device has no controls at all" — a
      // wrong statement. Absent means "not determined".
      const c = new DiagnosticsCollector(registry);
      const r = await c.generate(makeDevice(), "2.29.4");
      expect(r.controlPaths).toBeNull();
    });
  });

  describe("account calls reach the report — without any credentials", () => {
    it("records the verdict and Govee's own message, never the credentials", async () => {
      // Two filed issues are exactly this case ("email not registered",
      // "too many logins"). The report used to show a dead push channel and
      // no reason at all.
      const c = new DiagnosticsCollector(registry);
      c.recordAccountCall("/account/rest/account/v2/login", false, 400, "Incorrect user name or password");
      c.recordAccountCall("/app/v1/account/iot/key", true, 200);
      const r = await c.generate(makeDevice(), "2.30.0");
      const calls = r.accountCalls as Array<Record<string, unknown>>;
      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({ ok: false, statusCode: 400 });
      expect(String(calls[0].message)).toContain("Incorrect user name");
      // The whole report must not carry a password field, however Govee answers.
      expect(JSON.stringify(r)).not.toContain('password":');
    });

    it("a repeated rejection keeps the FIRST occurrence — the one that says when it started", async () => {
      // The client retries a rejected login, and the 24 h lockout in issue #39
      // came from that loop. A plain ring buffer would keep ten identical
      // entries and drop the first — losing the only one that dates the start.
      const c = new DiagnosticsCollector(registry);
      for (let i = 0; i < 15; i++) {
        c.recordAccountCall("/account/rest/account/v2/login", false, 400, "Incorrect user name or password");
      }
      c.recordAccountCall("/app/v1/account/iot/key", true, 200);
      const r = await c.generate(makeDevice(), "2.29.4");
      const calls = r.accountCalls as Array<Record<string, unknown>>;
      // Fifteen attempts, two distinct outcomes — not fifteen entries.
      expect(calls).toHaveLength(2);
      expect(calls[0].count).toBe(15);
      expect(calls[0].ts).toBeTruthy();
      expect(calls[0].lastTs).toBeTruthy();
    });

    it("an address echoed back by Govee never reaches the finished report", async () => {
      // Checks the OUTCOME, not the mechanism: the report-wide pass would catch
      // it too, so a test tied to the recorder's own call would pass either way
      // (measured — the mutation probe stayed green until this was rewritten).
      const c = new DiagnosticsCollector(registry);
      c.recordAccountCall("/account/rest/account/v2/login", false, 400, "no account for someone@example.com");
      const r = await c.generate(makeDevice(), "2.30.0");
      const calls = r.accountCalls as Array<Record<string, unknown>>;
      expect(String(calls[0].message)).not.toContain("someone@example.com");
    });
  });

  describe("generate — output shape", () => {
    beforeEach(() => {
      registry = new DeviceRegistry({
        data: {
          devices: {
            H6141: {
              name: "LED Strip",
              type: "light",
              status: "seed",
              quirks: { brokenPlatformApi: true },
            },
          },
        } as never,
      });
    });
    afterEach(() => {
      registry = emptyRegistry();
    });

    it("names where the segment count came from — quirk, push, wizard, learned, capability, nothing", async () => {
      const segmentCap = {
        type: "devices.capabilities.segment_color_setting",
        instance: "segmentedColorRgb",
        parameters: { fields: [{ fieldName: "segment", elementRange: { min: 0, max: 14 } }] },
      } as unknown as GoveeDevice["capabilities"][number];
      const quirked = new DeviceRegistry({
        data: {
          devices: { H6141: { name: "LED Strip", type: "light", status: "seed", quirks: { segmentCount: 10 } } },
        } as never,
      });
      const source = async (c: DiagnosticsCollector, d: GoveeDevice): Promise<unknown> =>
        ((await c.generate(d, "2.40.0")).device as Record<string, unknown>).segmentCountSource;
      expect(await source(new DiagnosticsCollector(quirked), makeDevice({ sku: "H6141", segmentCount: 20 }))).toBe(
        "quirk",
      );
      const plain = new DiagnosticsCollector(emptyRegistry());
      // "cache, MQTT push or wizard" named three candidates and answered nothing; the origin is kept with the count
      expect(await source(plain, makeDevice({ segmentCount: 20, segmentCountOrigin: "push" }))).toBe("push");
      expect(await source(plain, makeDevice({ segmentCount: 20, segmentCountOrigin: "wizard" }))).toBe("wizard");
      // a count learned before the origin was recorded
      expect(await source(plain, makeDevice({ segmentCount: 20 }))).toBe("learned");
      expect(await source(plain, makeDevice({ capabilities: [segmentCap] }))).toBe("cloudCapability");
      expect(await source(plain, makeDevice())).toBe("none");
    });

    it("contains the device sections and the ring buffers — the frame fields are the fleet's", async () => {
      const c = new DiagnosticsCollector(registry);
      const result = await c.generate(makeDevice(), "2.0.0");
      const keys = Object.keys(result).sort();
      expect(keys).toEqual(
        // readMe, adapter, version and time come from the fleet frame (ReportJobs)
        expect.arrayContaining([
          "device",
          "capabilities",
          "scenes",
          "diyScenes",
          "snapshots",
          "sceneLibrary",
          "musicLibrary",
          "diyLibrary",
          "quirks",
          "skuFeatures",
          "state",
          "recentLogs",
          "lastMqttPackets",
          "apiHistory",
        ]),
      );
    });

    it("attaches active quirks for known SKUs", async () => {
      const c = new DiagnosticsCollector(registry);
      const result = await c.generate(makeDevice({ sku: "H6141" }), "2.0.0");
      expect(result.quirks).toEqual({ brokenPlatformApi: true });
    });

    it("returns null quirks for unknown SKU", async () => {
      const c = new DiagnosticsCollector(registry);
      const result = await c.generate(makeDevice({ sku: "H9999" }), "2.0.0");
      expect(result.quirks).toBeNull();
    });

    it("yields empty buffers if no hooks fired", async () => {
      const c = new DiagnosticsCollector(registry);
      const result = await c.generate(makeDevice(), "2.0.0");
      expect(result.recentLogs).toEqual([]);
      expect(result.lastMqttPackets).toEqual([]);
      expect(result.apiHistory).toEqual({});
    });
  });

  // ===========================================================================
  // v2.9.1 diag-coverage wave — at least one regression test per class.
  // Finding classes A-K from the brief `feedback_diag_system_self_service.md`.
  // ===========================================================================

  describe("v2.9.1 Class A — raw Bytes in generate() (TUKEY-Blocker)", () => {
    it("A1 — snapshotBleCmds raw packets exposed per-snapshot", async () => {
      // H61BE n8licht fixture from research-snapshot-ptreal.md Z.69-86.
      // Two cmd-groups: brightness (cmdType 17) + A3 scene-data (cmdType 18).
      // Used as canonical test fixture so the test outlives Govee API drift.
      const N8LICHT_BLE_CMDS: string[][] = [
        ["MwRkAAAAAAAAAAAAAAAAAAAAAFM="],
        ["owABBEACABT/ypEAAQIDBAUGB1Q=", "owEICQoLDA0ODxAREhMBFGQAAdI=", "owIBAgMEBQYHCAkKCwwNDg8QERIToA=="],
      ];
      const c = new DiagnosticsCollector(registry);
      const result = await c.generate(
        makeDevice({
          snapshots: [{ name: "n8licht", value: 2719361 }],
          snapshotBleCmds: [{ name: "n8licht", cmds: N8LICHT_BLE_CMDS }],
        }),
        "2.9.1",
      );
      const snaps = result.snapshots as { count: number; bleCmds: Array<{ name: string; packets: string[][] }> };
      expect(snaps.count).toBe(1);
      expect(snaps.bleCmds).toHaveLength(1);
      // the snapshot name is the user's own — a placeholder in the report (GV-30)
      expect(snaps.bleCmds[0].name).toMatch(/^name-\d+$/);
      expect(snaps.bleCmds[0].packets).toEqual(N8LICHT_BLE_CMDS);
    });

    it("A2 — sceneLibrary surfaces scenceParam + speedInfo.config (not just hasParam)", async () => {
      const c = new DiagnosticsCollector(registry);
      const result = await c.generate(
        makeDevice({
          sceneLibrary: [
            {
              name: "Easter",
              sceneCode: 11217,
              scenceParam: "AyYAAQAKAgH/GQG0Cgo=",
              speedInfo: { supSpeed: true, speedIndex: 1, config: '[{"page":0,"moveIn":[252,253,255]}]' },
            },
          ],
        }),
        "2.9.1",
      );
      const lib = result.sceneLibrary as { entries: Array<Record<string, unknown>> };
      expect(lib.entries[0].scenceParam).toBe("AyYAAQAKAgH/GQG0Cgo=");
      const speedInfo = lib.entries[0].speedInfo as { supSpeed: boolean; config: string };
      expect(speedInfo.supSpeed).toBe(true);
      expect(speedInfo.config).toContain("moveIn");
    });

    it("A4+A5 — diyLibrary and musicLibrary surface scenceParam", async () => {
      const c = new DiagnosticsCollector(registry);
      const result = await c.generate(
        makeDevice({
          diyLibrary: [{ name: "MyDIY", diyCode: 10, scenceParam: "DIY_PARAM_BASE64" }],
          musicLibrary: [{ name: "Spectrum", musicCode: 1, scenceParam: "MUSIC_PARAM_BASE64", mode: 1 }],
        }),
        "2.9.1",
      );
      const diy = result.diyLibrary as { entries: Array<Record<string, unknown>> };
      const music = result.musicLibrary as { entries: Array<Record<string, unknown>> };
      expect(diy.entries[0].scenceParam).toBe("DIY_PARAM_BASE64");
      expect(music.entries[0].scenceParam).toBe("MUSIC_PARAM_BASE64");
    });
  });

  describe("v2.9.1 Class C3 — HttpError.responseBody flows into recordApiFailure", () => {
    it("captures responseBody so the diag JSON shows the body, not just the status", async () => {
      const c = new DiagnosticsCollector(registry);
      const err = new HttpError("HTTP 401", 401, {}, '{"message":"API key invalid"}');
      c.recordApiFailure("dev1", "/router/api/v1/user/devices", err, 401);
      const list = (
        (await c.generate(makeDevice({ deviceId: "dev1" }), "2.9.1")).apiHistory as Record<
          string,
          Array<Record<string, unknown>>
        >
      )["/router/api/v1/user/devices"];
      const body = list[0].body as Record<string, unknown>;
      expect(body.error).toBe("HTTP 401");
      expect(body.status).toBe(401);
      expect(body.responseBody).toBe('{"message":"API key invalid"}');
    });

    it("truncates the responseBody when it would exceed the cap", async () => {
      const c = new DiagnosticsCollector(registry);
      const huge = "x".repeat(80_000);
      const err = new HttpError("HTTP 500", 500, {}, huge);
      c.recordApiFailure("dev1", "/api/oops", err, 500);
      const list = (
        (await c.generate(makeDevice({ deviceId: "dev1" }), "2.9.1")).apiHistory as Record<
          string,
          Array<Record<string, unknown>>
        >
      )["/api/oops"];
      // whole or nothing (fleet R3): only the size of an oversized body stays
      const body = list[0].body as Record<string, unknown>;
      expect(body.responseBody).toBeUndefined();
      expect(body.responseBodyOmittedBytes).toBeGreaterThan(65_536);
    });
  });

  describe("v2.9.1 Class E — LAN UDP send capture", () => {
    it("addLanSend records outgoing ptReal payloads per-device", async () => {
      const c = new DiagnosticsCollector(registry);
      c.addLanSend("dev1", "192.168.1.36", "ptReal", { command: ["pkt1", "pkt2"] }, 572);
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.9.1");
      const sends = result.lanSends as Array<Record<string, unknown>>;
      expect(sends).toHaveLength(1);
      // The destination is pseudonymised — a marker, never the real address —
      // but it stays a stable one, so two sends to the same device remain
      // recognisably the same device.
      expect(sends[0].ip).toBe("address-1");
      expect(JSON.stringify(result)).not.toContain("192.168.1.36");
      expect(sends[0].cmd).toBe("ptReal");
      expect(sends[0].bytes).toBe(572);
      expect((sends[0].payload as Record<string, unknown[]>).command).toEqual(["pkt1", "pkt2"]);
    });

    it("captures error field when the UDP send fails", async () => {
      const c = new DiagnosticsCollector(registry);
      c.addLanSend("dev1", "192.168.1.36", "ptReal", { command: ["pkt1"] }, 0, "EHOSTUNREACH");
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.9.1");
      const sends = result.lanSends as Array<Record<string, unknown>>;
      expect(sends[0].error).toBe("EHOSTUNREACH");
    });

    it("bounds at 30 lan-sends — newest 30 retained", async () => {
      const c = new DiagnosticsCollector(registry);
      for (let i = 0; i < 40; i++) {
        c.addLanSend("dev1", "192.168.1.36", "turn", { value: i }, 50);
      }
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.9.1");
      const sends = result.lanSends as Array<Record<string, unknown>>;
      expect(sends).toHaveLength(30);
    });
  });

  describe("v2.9.1 Class F1 — AWS-IoT MQTT envelope durchgereicht", () => {
    it("a status packet stands once, its frames inside the envelope — repeated, it is counted (#57, plan G3)", async () => {
      // The H6199 status push of issue #57 (3.2.1 report, 2026-10-18), 13 frames: it stood 13 times in that report.
      const frames = REAL_H6199_STATUS.op.command;
      const envelope = JSON.stringify(REAL_H6199_STATUS);
      const c = new DiagnosticsCollector(registry);
      c.addMqttPacket("dev1", "GA/account", { hex: frames.join(" "), rawJson: envelope });
      c.addMqttPacket("dev1", "GA/account", { hex: frames.join(" "), rawJson: envelope });
      const packets = (await c.generate(makeDevice({ deviceId: "dev1" }), "2.9.1")).lastMqttPackets as Array<
        Record<string, unknown>
      >;
      expect(packets).toHaveLength(1);
      expect(packets[0]).toMatchObject({ kind: "status", count: 2, rawJson: envelope });
      expect(packets[0].hex).toBeUndefined();
    });

    it("an envelope over the size limit keeps the packet's frames", async () => {
      const frames = REAL_H6199_STATUS.op.command;
      const envelope = JSON.stringify({ ...REAL_H6199_STATUS, pad: "x".repeat(5000) });
      const c = new DiagnosticsCollector(registry);
      c.addMqttPacket("dev1", "GA/account", { hex: frames.join(" "), rawJson: envelope });
      const packets = (await c.generate(makeDevice({ deviceId: "dev1" }), "2.9.1")).lastMqttPackets as Array<
        Record<string, unknown>
      >;
      expect(packets[0].rawJson).toBeUndefined();
      expect(packets[0].hex).toBe(frames.join(" "));
      expect(packets[0].omittedBytes).toBeGreaterThan(5000);
    });

    it("addMqttPacket accepts rawJson-only (no op.command in MQTT message)", async () => {
      const c = new DiagnosticsCollector(registry);
      const envelope = JSON.stringify({ sku: "H61BE", device: "AA:BB:CC", state: { onOff: 1 } });
      c.addMqttPacket("dev1", "GA/account", { rawJson: envelope });
      const packets = (await c.generate(makeDevice({ deviceId: "dev1" }), "2.9.1")).lastMqttPackets as Array<
        Record<string, unknown>
      >;
      expect(packets[0].hex).toBeUndefined();
      expect(packets[0].rawJson).toBe(envelope);
    });

    it("ignores empty payload-objects (no hex AND no rawJson)", async () => {
      const c = new DiagnosticsCollector(registry);
      c.addMqttPacket("dev1", "GA/account", {});
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.9.1");
      expect(result.lastMqttPackets).toEqual([]);
    });
  });

  describe("v2.9.1 Class G — device-runtime fields in diag.device", () => {
    it("surfaces sceneSpeed, manualMode/manualSegments, lastSeenOnNetwork, lastLanReplyAt, groupMembers", async () => {
      const c = new DiagnosticsCollector(registry);
      const result = await c.generate(
        makeDevice({
          deviceId: "dev1",
          sceneSpeed: 2,
          manualMode: true,
          manualSegments: [0, 1, 3, 5, 7],
          lastSeenOnNetwork: 1700000000000,
          lastLanReplyAt: 1700000001000,
          groupMembers: [{ sku: "H61BE", deviceId: "11:22:33" }],
        }),
        "2.9.1",
      );
      const dev = result.device as Record<string, unknown>;
      expect(dev.sceneSpeed).toBe(2);
      expect(dev.manualMode).toBe(true);
      expect(dev.manualSegments).toEqual([0, 1, 3, 5, 7]);
      expect(dev.lastSeenOnNetwork).toBe(1700000000000);
      expect(dev.lastLanReplyAt).toBe(1700000001000);
      expect(dev.groupMembers).toEqual([{ sku: "H61BE", deviceId: "11:22:33" }]);
    });
  });

  describe("what the report promises about privacy, held against a real account-list entry (issue #50)", () => {
    // The shape of one H1741 entry of Govee's account list exactly as the
    // endpoint answers it (homebridge-govee issue #1278, 2026-05-16): settings
    // and last data as JSON strings, the Wi-Fi function list as JSON inside
    // JSON. Every value that could identify a person or a home is a canary —
    // the test asserts none of them survives anywhere in the finished report.
    const CANARIES = {
      appDeviceNumber: 98765432,
      deviceName: "Canary Lamp",
      ssid: "CANARY Jenny & Mirko",
      matterId: "CAFEBABE0D15EA5E",
      secretCode: "CANARYsecret0000=",
      topic: "GD/canarycanarycanarycanarycanary",
      wifiMac: "5C:E7:53:FC:DE:FA",
      shared: "CANARY-shared-owner",
    };
    const rawEntry = {
      deviceId: CANARIES.appDeviceNumber,
      groupId: 0,
      sku: "H1741",
      device: "20:15:EB:E7:54:95:B2:4D",
      spec: "",
      versionHard: "3.08.01",
      versionSoft: "1.01.09",
      deviceName: CANARIES.deviceName,
      pactType: 1,
      pactCode: 1,
      deviceExt: {
        deviceSettings: JSON.stringify({
          appVersion: "7.4.30",
          address: "EB:E7:54:95:B2:4D",
          supportEnc: true,
          bleName: "Govee_H1741_B24D",
          secretCode: CANARIES.secretCode,
          wifiName: CANARIES.ssid,
          wifiMac: CANARIES.wifiMac,
          matterId: CANARIES.matterId,
          deviceName: CANARIES.deviceName,
          topic: CANARIES.topic,
          wifiFuncList: JSON.stringify({ wifiFuncList: [{ type: 1, subType: [1, 2, 3] }] }),
        }),
        lastDeviceData: JSON.stringify({ online: false, bat: 87 }),
        deviceSplice: "{}",
        extResources: JSON.stringify({ skuUrl: "https://example.invalid/h1741.png", ic: 8 }),
        sharedSettings: JSON.stringify({ nick: CANARIES.shared }),
      },
      share: 0,
      goodsType: 365,
    };

    it("no identifying value of the entry reaches the finished report", async () => {
      const c = new DiagnosticsCollector(registry);
      c.setDeviceNamesProvider(() => [CANARIES.deviceName]);
      const deviceId = "20:15:EB:E7:54:95:B2:4D";
      c.recordApiSuccess(deviceId, "/device/rest/devices/v1/list", rawAppEntry(rawEntry));
      const text = JSON.stringify(
        await c.generate(makeDevice({ sku: "H1741", deviceId, name: CANARIES.deviceName }), "2.39.1"),
      );
      for (const canary of Object.values(CANARIES)) {
        expect(text).not.toContain(String(canary));
      }
      expect(text).not.toContain("20:15:EB:E7:54:95:B2:4D");
    });

    it("an MQTT envelope keeps no identifying value — not even behind the size cap (audit E4, E3, M12)", async () => {
      // A push envelope as the account broker sends it (shape of #13/#49/#50:
      // `lanInfo.addr` is the device's IPv4 as a little-endian number), padded
      // past the 4 KB cap. Capped FIRST, the cut leaves text that no longer
      // parses — and the identifying fields in front of the cut would reach
      // the report without the key-based redaction.
      const accountTopic = "GA/0badc0de0badc0de0badc0de0badc0de";
      const envelope = JSON.stringify({
        topic: accountTopic,
        state: { onOff: 1, wifiName: CANARIES.ssid, secretCode: CANARIES.secretCode, ip: "203.0.113.77" },
        lanInfo: { addr: 3377309888, lastTimeStamp: 1790140381 },
        msg: JSON.stringify({ cmd: "status", padding: "x".repeat(20_000) }),
      });
      const c = new DiagnosticsCollector(registry);
      const deviceId = "20:15:EB:E7:54:95:B2:4D";
      c.addMqttPacket(deviceId, accountTopic, { rawJson: envelope });
      const text = JSON.stringify(await c.generate(makeDevice({ sku: "H1741", deviceId }), "2.40.0"));
      for (const secret of [
        CANARIES.ssid,
        CANARIES.secretCode,
        "203.0.113.77",
        "3377309888",
        "192.168.77.201",
        accountTopic,
      ]) {
        expect(text).not.toContain(secret);
      }
      expect(text).toContain("GA/topic-1");
    });

    it("keeps what a diagnosis needs: every field Govee sent in the last data, and the network as a marker", async () => {
      // The parser keeps five known fields of `lastDeviceData`; a value under any
      // other name — a battery level on a lamp, say — used to be invisible.
      const c = new DiagnosticsCollector(registry);
      const deviceId = "20:15:EB:E7:54:95:B2:4D";
      c.recordApiSuccess(deviceId, "/device/rest/devices/v1/list", rawAppEntry(rawEntry));
      const report = await c.generate(makeDevice({ sku: "H1741", deviceId }), "2.39.1");
      const body = (report.apiHistory as Record<string, Array<{ body: Record<string, any> }>>)[
        "/device/rest/devices/v1/list"
      ][0].body;
      expect(body.deviceExt.lastDeviceData).toEqual({ online: false, bat: 87 });
      expect(body.deviceExt.deviceSettings.wifiName).toBe("wifi-1");
      expect(body.deviceExt.deviceSettings.wifiFuncList).toEqual({ wifiFuncList: [{ type: 1, subType: [1, 2, 3] }] });
      expect(body.deviceExt.deviceSettings.secretCode).toBe("***");
      expect(body.deviceExt.sharedSettings).toBe("***");
      expect(body.deviceId).toBe("app-id-1");
      expect(body.groupId).toBe(0);
    });
  });

  describe("the network name inside a raw MQTT envelope (issue #50)", () => {
    it("never survives into the report — the envelope is text, not an object", async () => {
      const c = new DiagnosticsCollector(registry);
      c.addMqttPacket("dev1", "GA/account", {
        rawJson: '{"msg":{"wifiName":"CANARY-X","matterId":"CANARY-M","deviceId":98765432}}',
      });
      const text = JSON.stringify(await c.generate(makeDevice({ deviceId: "dev1" }), "2.39.1"));
      expect(text).not.toContain("CANARY-X");
      expect(text).not.toContain("CANARY-M");
      expect(text).not.toContain("98765432");
    });
  });

  describe("a group's id is only digits — the report still never shows it (issue #50)", () => {
    it("shortens it in the device section, the object prefix, log lines and API bodies", async () => {
      const c = new DiagnosticsCollector(registry);
      c.setDeviceIdsProvider(() => ["12345678", "AA:BB:CC:DD:EE:FF:1D:6F"]);
      c.addLog("12345678", "info", "group 12345678 fan-out to 1 member");
      c.recordApiSuccess("12345678", "/bff-app/v1/exec-plat/home", { groupId: 12345678, devices: [] });
      c.setRuntimeStateProvider(
        () => ({ lanSeenDeviceIps: [], rateLimiter: null, note: "BaseGroup:12345678" }) as never,
      );
      const report = await c.generate(
        makeDevice({ sku: "BaseGroup", deviceId: "12345678", groupMembers: [] }),
        "2.39.1",
        "groups.12345678",
      );
      const text = JSON.stringify(report);
      expect(text).not.toContain("12345678");
      expect((report.device as Record<string, unknown>).objectPrefix).toBe("groups.group-1");
    });
  });

  describe("fields that used to be missing (issue #50)", () => {
    it("names the broker topic's presence (never the topic), the status request, the reachability refresh and the reaper's counter", async () => {
      const c = new DiagnosticsCollector(registry);
      const dev = (
        await c.generate(
          makeDevice({
            iotTopic: "GD/0123456789abcdef0123456789abcdef",
            lastStatusRequestAt: 1_700_000_000_000,
            lastReachabilityRefreshAt: 1_700_000_100_000,
            librariesCheckedAt: 1_700_000_200_000,
            accountMissCount: 2,
            unconfirmedSince: 1_700_000_300_000,
          }),
          "2.39.1",
        )
      ).device as Record<string, unknown>;
      expect(dev.unconfirmedSince).toBe(1_700_000_300_000); // a failed command left the value unconfirmed (issue #51)
      expect(dev.brokerTopicKnown).toBe(true);
      expect(dev.lastStatusRequestAt).toBe(1_700_000_000_000);
      expect(dev.lastReachabilityRefreshAt).toBe(1_700_000_100_000);
      expect(dev.librariesCheckedAt).toBe(1_700_000_200_000);
      expect(dev.accountMissCount).toBe(2);
    });

    it("says so when no topic is known and nothing was ever asked", async () => {
      const c = new DiagnosticsCollector(registry);
      const dev = (await c.generate(makeDevice(), "2.39.1")).device as Record<string, unknown>;
      expect(dev.brokerTopicKnown).toBe(false);
      expect(dev.lastStatusRequestAt).toBeNull();
      expect(dev.accountMissCount).toBe(0);
    });

    it("carries the adapter's start time in the environment", async () => {
      const c = new DiagnosticsCollector(registry);
      c.setEnvironmentProvider(() => ({ startedAt: "2026-09-22T17:07:30.000Z" }));
      expect((await c.generate(makeDevice(), "2.39.1")).environment).toEqual({ startedAt: "2026-09-22T17:07:30.000Z" });
    });
  });

  describe("an app group in the reachability section", () => {
    it("says it has no reachability of its own instead of 'nothing ever reported'", async () => {
      const c = new DiagnosticsCollector(registry);
      const r = (await c.generate(
        makeDevice({ sku: "BaseGroup", deviceId: "6781280", lanIp: undefined, state: { online: false } }),
        "2.39.1",
      )) as Record<string, { reachabilitySource?: Record<string, unknown> }>;
      expect(r.device.reachabilitySource).toEqual({ decidedBy: "appGroup", lastEvidenceAt: null });
    });
  });

  describe("the broker topic of a device (2.39.0)", () => {
    it("never reaches the export — it is an address, not diagnostic data", async () => {
      const c = new DiagnosticsCollector(registry);
      const device = makeDevice({
        iotTopic: "GD/0123456789abcdef0123456789abcdef",
        lastStatusRequestAt: 1_700_000_000_000,
      });
      const result = await c.generate(device, "2.39.0");
      const text = JSON.stringify(result);
      expect(text).not.toContain("0123456789abcdef0123456789abcdef");
      expect(text).not.toContain("iotTopic");
    });
  });

  describe("Govee's rate-limit headers in the report (2.39.0)", () => {
    it("a success entry carries the headers of its answer, and the runtime state the newest set", async () => {
      const c = new DiagnosticsCollector(registry);
      const rateLimit = {
        endpoint: "/router/api/v1/device/state",
        at: 1_700_000_000_000,
        dayLimit: 10000,
        dayRemaining: 9876,
        minuteLimit: 10,
        minuteRemaining: 7,
        raw: { "x-ratelimit-limit": "10000", "api-ratelimit-remaining": "7" },
      };
      const device = makeDevice();
      c.recordApiSuccess(device.deviceId, "/router/api/v1/device/state", { ok: 1 }, undefined, rateLimit);
      c.recordApiSuccess(device.deviceId, "/router/api/v1/device/scenes", { ok: 1 });
      c.setRuntimeStateProvider(() => ({ cloudRateLimit: rateLimit }));
      const result = await c.generate(device, "2.39.0");
      const history = result.apiHistory as Record<string, Array<Record<string, unknown>>>;
      expect(history["/router/api/v1/device/state"][0].rateLimit).toMatchObject({
        dayLimit: 10000,
        minuteRemaining: 7,
      });
      expect(history["/router/api/v1/device/scenes"][0].rateLimit).toBeUndefined();
      expect((result.runtimeState as Record<string, unknown>).cloudRateLimit).toMatchObject({ dayRemaining: 9876 });
    });
  });

  describe("v2.9.1 Class K — runtime-state provider", () => {
    it("provider returns a snapshot pulled at generate-time", async () => {
      const c = new DiagnosticsCollector(registry);
      c.setRuntimeStateProvider(() => ({
        deviceManagerLastErrorCategory: "TIMEOUT",
        cloudFailure: "TIMEOUT",
        mqttFailure: null,
        rateLimiter: {
          usedToday: 42,
          notDeliveredToday: 0,
          dailyLimit: 9000,
          queueLength: 0,
          windows: [
            { lane: "openapi-device-list/60s", seconds: 60, max: 20, used: 1 },
            { lane: "app-api-libraries/60s", seconds: 60, max: 8, used: 2 },
            {
              lane: "openapi-device-reads/60s/H6172:AA:BB:CC:DD:EE:FF:00:11",
              seconds: 60,
              max: 20,
              used: 1,
            },
            {
              lane: "openapi-device-control/3s/H6172:AA:BB:CC:DD:EE:FF:00:11",
              seconds: 3,
              max: 6,
              used: 1,
            },
          ],
        },
        wizardSession: null,
        lanSeenDeviceIps: ["AA:BB:CC:DD:EE:FF:1D:6F:10.0.0.1"],
      }));
      const result = await c.generate(makeDevice(), "2.9.1");
      const rt = result.runtimeState as Record<string, unknown>;
      expect(rt.deviceManagerLastErrorCategory).toBe("TIMEOUT");
      expect(rt.cloudFailure).toBe("TIMEOUT");
      expect((rt.rateLimiter as Record<string, number>).usedToday).toBe(42);
      // The discovery trace lists every device seen on the network — the one
      // field that carried addresses of devices the report is not even about.
      expect(rt.lanSeenDeviceIps).toEqual([expect.stringMatching(/^mac-\d+:address-\d+$/)]);
      expect(JSON.stringify(result)).not.toContain("10.0.0.1");
      expect(JSON.stringify(result)).not.toContain("AA:BB:CC:DD:EE:FF");
      // The per-device windows of the limiter are named by device id —
      // the names go through the report's placeholders like every other id.
      const windows = (rt.rateLimiter as { windows: Array<{ lane: string }> }).windows;
      expect(windows[2].lane).not.toContain("AA:BB:CC:DD:EE:FF:00:11");
      expect(windows[2].lane).toMatch(/^openapi-device-reads\/60s\/H6172:/);
    });

    it("yields null runtimeState when no provider is wired", async () => {
      const c = new DiagnosticsCollector(registry);
      const result = await c.generate(makeDevice(), "2.9.1");
      expect(result.runtimeState).toBeNull();
    });

    it("cacheSnapshotProvider returns the persisted view; clone-and-cap protects bigger payloads", async () => {
      const c = new DiagnosticsCollector(registry);
      c.setCacheSnapshotProvider((sku, deviceId) => ({
        cachedAt: 1700000000000,
        sceneLibrary: [{ name: "Forest", sceneCode: 212 }],
        snapshotBleCmds: [[["BASE64_OF_PACKET"]]],
        skuFromArg: sku,
        deviceFromArg: deviceId,
      }));
      const result = await c.generate(makeDevice({ sku: "H61BE", deviceId: "dev1" }), "2.9.1");
      const cache = result.cache as Record<string, unknown>;
      expect(cache.skuFromArg).toBe("H61BE");
      expect(cache.deviceFromArg).toBe("dev1");
      expect(cache.cachedAt).toBe(1700000000000);
    });

    it("localSnapshotsProvider returns user-saved snapshot definitions", async () => {
      const c = new DiagnosticsCollector(registry);
      c.setLocalSnapshotsProvider(() => [
        { name: "Morning", power: true, brightness: 60, colorRgb: "#ffaa00", colorTemperature: 0 },
      ]);
      const result = await c.generate(makeDevice({ deviceId: "dev1" }), "2.9.1");
      const snaps = result.localSnapshots as Array<Record<string, unknown>>;
      expect(snaps).toHaveLength(1);
      // a local snapshot's name is the user's own — a placeholder in the report (GV-30)
      expect(snaps[0].name).toMatch(/^name-\d+$/);
      expect(snaps[0].brightness).toBe(60);
    });
  });
});

describe("pruneOrphans — buffers of removed devices are released", () => {
  it("drops every ring buffer of a device that is no longer live and keeps the live ones intact", async () => {
    const c = new DiagnosticsCollector(registry);
    c.addLog("gone", "warn", "old");
    c.addMqttPacket("gone", "GA/t", "aa");
    c.recordApiSuccess("gone", "/api/x", { v: 1 });
    c.addLanSend("gone", "10.0.0.2", "turn", { value: 1 }, 10);
    c.addLog("live", "info", "still here");
    c.recordApiSuccess("live", "/api/x", { v: 2 });

    c.pruneOrphans(new Set(["live"]));

    const goneReport = await c.generate(makeDevice({ deviceId: "gone" }), "2.0.0");
    expect(goneReport.recentLogs).toEqual([]);
    expect(goneReport.lastMqttPackets).toEqual([]);
    expect(goneReport.apiHistory).toEqual({});
    expect(goneReport.lanSends).toEqual([]);
    const liveReport = await c.generate(makeDevice({ deviceId: "live" }), "2.0.0");
    expect(liveReport.recentLogs).toHaveLength(1);
    expect((liveReport.apiHistory as Record<string, unknown[]>)["/api/x"]).toHaveLength(1);
  });

  it("is a no-op when every buffered device is still live", async () => {
    const c = new DiagnosticsCollector(registry);
    c.addLog("a", "info", "x");
    c.pruneOrphans(new Set(["a", "b"]));
    expect((await c.generate(makeDevice({ deviceId: "a" }), "2.0.0")).recentLogs).toHaveLength(1);
  });
});

describe("the adapter log and the LAN replies in the report (plan G1, G2)", () => {
  it("counts a device's LAN scan replies per address instead of one line each", async () => {
    const c = new DiagnosticsCollector(registry);
    for (let n = 0; n < 5; n++) {
      c.recordLanReply("dev1", "10.0.0.7", "H6199");
    }
    c.recordLanReply("dev1", "10.0.0.8", "H6199");
    const report = await c.generate(makeDevice({ deviceId: "dev1" }), "3.2.0");
    const replies = report.lanReplies as Array<{ count: number }>;
    expect(replies.map(r => r.count)).toEqual([5, 1]);
    expect(report.recentLogs).toEqual([]);
  });

  it("carries the adapter's own log at every level — the lines naming this device or none of the others", async () => {
    const ring = new LogRing();
    const c = new DiagnosticsCollector(registry);
    c.setLogRing(ring);
    ring.add("debug", "dev1: status answer");
    ring.add("warn", "dev2: command failed");
    ring.add("info", "adapter ready");
    const { content } = await c.generateReport(makeDevice({ deviceId: "dev1" }), "3.2.0", undefined, {
      mentions: { mine: ["dev1"], others: ["dev2"] },
    });
    expect((content.logs as Array<{ level: string; msg: string }>).map(l => `${l.level} ${l.msg}`)).toEqual([
      "debug dev1: status answer",
      "info adapter ready",
    ]);
  });

  it("a frozen report keeps the log as it stood before the live read", async () => {
    const ring = new LogRing();
    const c = new DiagnosticsCollector(registry);
    c.setLogRing(ring);
    ring.add("info", "before");
    const frozen = c.freeze("dev1");
    ring.add("debug", "during the live read");
    const { content } = await c.generateReport(makeDevice({ deviceId: "dev1" }), "3.2.0", undefined, { frozen });
    expect((content.logs as Array<{ msg: string }>).map(l => l.msg)).toEqual(["before"]);
  });
});

describe("the reachability history in the report (plan G4)", () => {
  it("keeps every change with the deciding source and its evidence, at most 50", async () => {
    const c = new DiagnosticsCollector(registry);
    c.recordReachability("dev1", { online: true, was: null, decidedBy: "lanReply", lastEvidenceAt: 1_790_000_000_000 });
    c.recordReachability("dev1", { online: false, was: true, decidedBy: "noEvidence", lastEvidenceAt: null });
    c.recordReachability("dev1", {
      online: true,
      was: false,
      decidedBy: "cloudReport",
      source: "devicePush",
      lastEvidenceAt: 1_790_000_100_000,
    });
    for (let n = 0; n < 60; n++) {
      c.recordReachability("dev2", {
        online: n % 2 === 0,
        was: n % 2 === 1,
        decidedBy: "cloudReport",
        lastEvidenceAt: null,
      });
    }
    const one = (await c.generate(makeDevice({ deviceId: "dev1" }), "3.2.0")).reachabilityHistory as Array<
      Record<string, unknown>
    >;
    expect(one.map(e => [e.was, e.online, e.decidedBy, e.source])).toEqual([
      [null, true, "lanReply", undefined],
      [true, false, "noEvidence", undefined],
      [false, true, "cloudReport", "devicePush"],
    ]);
    expect(one[0].lastEvidenceAt).toBe(new Date(1_790_000_000_000).toISOString());
    const two = (await c.generate(makeDevice({ deviceId: "dev2" }), "3.2.0")).reachabilityHistory as unknown[];
    expect(two).toHaveLength(50);
  });
});

describe("packets no client could read (plan G5)", () => {
  it("keeps them account-wide in every report — whole, or only the size over the limit", async () => {
    const c = new DiagnosticsCollector(registry);
    c.recordUnreadable("lan", "10.0.0.9", "{not json", "not JSON");
    c.recordUnreadable("account-broker", "GA/0badc0de0badc0de0badc0de0badc0de", "x".repeat(5_000), "not JSON");
    const report = await c.generate(makeDevice({ deviceId: "dev1" }), "3.2.0");
    const packets = report.unreadablePackets as Array<Record<string, unknown>>;
    expect(packets[0]).toMatchObject({ source: "lan", from: "address-1", raw: "{not json", reason: "not JSON" });
    expect(packets[1]).toMatchObject({ source: "account-broker", omittedBytes: 5_000 });
    expect(packets[1].raw).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain("0badc0de0badc0de");
  });
});

describe("the report's new sections stay bounded and redacted", () => {
  it("an unreadable packet that is JSON loses its secrets before it is kept", async () => {
    const c = new DiagnosticsCollector(registry);
    c.recordUnreadable(
      "account-broker",
      "GA/x",
      JSON.stringify({ secretCode: "CANARYsecret0=", note: 1 }),
      "no sku or device",
    );
    const text = JSON.stringify(await c.generate(makeDevice({ deviceId: "dev1" }), "3.2.0"));
    expect(text).not.toContain("CANARYsecret0=");
  });

  it("a device answering from ever new addresses keeps only its latest eight", async () => {
    const c = new DiagnosticsCollector(registry);
    for (let n = 1; n <= 20; n++) {
      c.recordLanReply("dev1", `10.0.0.${n}`, "H6199");
    }
    const replies = (await c.generate(makeDevice({ deviceId: "dev1" }), "3.2.0")).lanReplies as unknown[];
    expect(replies).toHaveLength(8);
  });

  it("forgets the LAN replies and the reachability history of a removed device", async () => {
    const c = new DiagnosticsCollector(registry);
    c.recordLanReply("gone", "10.0.0.1", "H6199");
    c.recordReachability("gone", { online: true, was: null, decidedBy: "lanReply", lastEvidenceAt: null });
    c.pruneOrphans(new Set(["dev1"]));
    const report = await c.generate(makeDevice({ deviceId: "gone" }), "3.2.0");
    expect(report.lanReplies).toEqual([]);
    expect(report.reachabilityHistory).toEqual([]);
  });
});

describe("recordCommandAnswer — which command a packet on the Govee account answers (plan 2026-12-16, phase 1)", () => {
  const ID = "AA:BB:CC:DD:EE:FF:00:57";
  const results = async (c: DiagnosticsCollector): Promise<Array<Record<string, unknown>>> =>
    (await c.generate(makeDevice({ deviceId: ID }), "3.3.0")).commandResults as Array<Record<string, unknown>>;
  const send = (c: DiagnosticsCollector, stateId: string, value: unknown, transaction: string): void =>
    c.recordCommandResult(ID, { stateId, value, transport: "Account broker", ok: true, transaction });

  it("a `turn` is answered with `status` under its own transaction — named, timed, with its result code", async () => {
    const c = new DiagnosticsCollector(registry);
    send(c, "power", true, "v_1790071124009001");
    const sentAt = Date.parse((await results(c))[0].ts as string);
    c.recordCommandAnswer(
      ID,
      { sku: "H6199", device: ID, cmd: "status", transaction: "v_1790071124009001", state: { onOff: 1, result: 1 } },
      sentAt + 903,
    );
    expect((await results(c))[0].answer).toEqual({ afterMs: 903, cmd: "status", result: 1, matchedBy: "transaction" });
  });

  it("an answer under the id of our own status request carries the last colour command's value — matched by content (#56/#57)", async () => {
    const c = new DiagnosticsCollector(registry);
    send(c, "colorRgb", "#ff0000", "v_1790071124009001");
    send(c, "brightness", 40, "v_1790071124009002");
    const sentAt = Date.parse((await results(c))[1].ts as string);
    c.recordCommandAnswer(
      ID,
      {
        sku: "H6199",
        device: ID,
        cmd: "status",
        transaction: "v_1790071126009003",
        state: { onOff: 1, brightness: 40, color: { r: 255, g: 0, b: 0 }, colorTemInKelvin: 0 },
      },
      sentAt + 2100,
    );
    const [color, brightness] = await results(c);
    // the newest open command whose value the packet shows
    expect(brightness.answer).toEqual({ afterMs: 2100, cmd: "status", matchedBy: "content" });
    expect(color.answer).toBeUndefined();
  });

  it("an answer to a pure status request answers no command, and a late one by content answers nothing", async () => {
    const c = new DiagnosticsCollector(registry);
    const push = {
      sku: "H6199",
      device: ID,
      cmd: "status",
      transaction: "v_1790071124009009",
      state: { onOff: 1, brightness: 40 },
    };
    // no command open: nothing to note, nothing created
    c.recordCommandAnswer(ID, push, Date.now());
    expect(await results(c)).toEqual([]);
    send(c, "brightness", 40, "v_1790071124009010");
    const sentAt = Date.parse((await results(c))[0].ts as string);
    c.recordCommandAnswer(ID, push, sentAt + 31_000);
    expect((await results(c))[0].answer).toBeUndefined();
    // its own transaction still names it, however late
    c.recordCommandAnswer(ID, { ...push, transaction: "v_1790071124009010" }, sentAt + 31_000);
    expect((await results(c))[0].answer).toEqual({ afterMs: 31_000, cmd: "status", matchedBy: "transaction" });
  });

  it("a command over another way, or one that failed, waits for no answer", async () => {
    const c = new DiagnosticsCollector(registry);
    c.recordCommandResult(ID, { stateId: "power", value: true, transport: "LAN", ok: true });
    c.recordCommandResult(ID, {
      stateId: "power",
      value: true,
      transport: "Account broker",
      ok: false,
      error: "x",
      transaction: "v_1790071124009011",
    });
    c.recordCommandAnswer(
      ID,
      { sku: "H6199", device: ID, cmd: "status", transaction: "v_1790071124009011", state: { onOff: 1 } },
      Date.now(),
    );
    expect((await results(c)).map(e => e.answer)).toEqual([undefined, undefined]);
  });
});

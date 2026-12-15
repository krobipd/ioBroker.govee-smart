import { vi } from "vitest";

// the connection test words its error in the system language (fleet D14) — adapter-core's I18n exits outside a
// js-controller, so the key and its argument stand in for the translation
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: key }),
    translate: (key: string, ...args: (string | number)[]) => (args.length > 0 ? `${key}:${args.join(",")}` : key),
  },
}));

import { MessageRouter, type MessageRouterHost } from "./message-router";
import { classifyLoginResponse, type GoveeMqttClient } from "./govee-mqtt-client";
import { mockLog } from "../../test/test-helpers";

interface FakeProbeOpts {
  /** When set, simulate a successful login + connected state. */
  connected?: boolean;
  /**
   * Failure the client would classify from a failed login/connect. Models the
   * REAL contract: connect() resolves on every failure path — the outcome is
   * only readable via getLastError() (H2). A fake that throws from connect()
   * would test dead code.
   */
  lastError?: { category: string; message: string; reason?: string; retryAt?: number };
  /** When set, lastError surfaces only on the SECOND getLastError() read — models a broker-stage failure that lands during the edge-wait. */
  lateError?: boolean;
  /** Throw this from probe.requestVerificationCode. */
  requestError?: Error;
  /** Called whenever probe.disconnect() runs — lets a test assert disposal. */
  onDisconnect?: () => void;
  /** Every code the router hands the probe. */
  sentCodes?: string[];
  /** The login spends the code it sent (Govee accepted it). */
  spendsCode?: boolean;
}

function makeProbe(opts: FakeProbeOpts): GoveeMqttClient {
  let lastErrorReads = 0;
  let onConsumed: (() => void) | undefined;
  const probe = {
    setVerificationCode: (code: string) => opts.sentCodes?.push(code),
    setOnVerificationConsumed: (cb: () => void) => {
      onConsumed = cb;
    },
    enableProbeMode: () => {},
    disconnect: () => opts.onDisconnect?.(),
    getLastError: () => {
      if (!opts.lastError) {
        return null;
      }
      lastErrorReads++;
      if (opts.lateError && lastErrorReads === 1) {
        return null;
      }
      return opts.lastError;
    },
    requestVerificationCode: (): Promise<void> => {
      if (opts.requestError) {
        return Promise.reject(opts.requestError);
      }
      return Promise.resolve();
    },
    connect: (_onStatus: unknown, onConnection: (connected: boolean) => void): Promise<void> => {
      // The real client resolves connect() after the login + cert handshake and
      // only issues the MQTT connect — the "connected" edge (onConnection(true))
      // arrives asynchronously AFTER this resolves, via the mqtt "connect" event
      // → subscribe. Model that timing so a probe that reads `connected`
      // synchronously right after connect() sees false (the M2 bug). connect()
      // NEVER throws — failures land in getLastError() (H2).
      if (opts.spendsCode) {
        onConsumed?.();
      }
      if (opts.connected) {
        setTimeout(() => onConnection(true), 0);
      }
      return Promise.resolve();
    },
  } as unknown as GoveeMqttClient;
  return probe;
}

interface RecordedResponse {
  obj: ioBroker.Message;
  data: unknown;
}

function makeHost(opts: {
  email?: string;
  password?: string;
  wizardResponse?: Record<string, unknown>;
  probe?: GoveeMqttClient;
  devices?: Array<{ value: string; label: string; model: string; online: boolean; segments: number }>;
  diagnosticsAnswer?: unknown;
  diagnosticsCalls?: unknown[];
  savedCode?: string;
  spentCodes?: string[];
  markedCodes?: string[];
}): { host: MessageRouterHost; responses: RecordedResponse[] } {
  const responses: RecordedResponse[] = [];
  const host: MessageRouterHost = {
    log: mockLog,
    getConfig: () => ({
      goveeEmail: opts.email ?? "user@example.com",
      goveePassword: opts.password ?? "password",
      mqttVerificationCode: opts.savedCode ?? "",
    }),
    sendResponse: (obj, data) => responses.push({ obj, data }),
    usableVerificationCode: code => (opts.spentCodes?.includes(code.trim()) ? "" : code.trim()),
    markVerificationCodeUsed: code => opts.markedCodes?.push(code),
    createMqttProbeClient: (_email: string, _password: string) => opts.probe ?? makeProbe({ connected: false }),
    getDeviceList: () => opts.devices ?? [],
    handleDiagnostics: payload => {
      opts.diagnosticsCalls?.push(payload);
      return Promise.resolve(opts.diagnosticsAnswer ?? { devices: [] });
    },
    runWizardStep: () => Promise.resolve(opts.wizardResponse ?? { ok: true }),
    setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms) as unknown as ioBroker.Timeout,
    clearTimeout: handle => globalThis.clearTimeout(handle as unknown as ReturnType<typeof globalThis.setTimeout>),
  };
  return { host, responses };
}

function makeMessage(command: string, message?: unknown): ioBroker.Message {
  return {
    command,
    message: message as never,
    from: "system.adapter.test.0",
    callback: { id: 1 } as unknown as ioBroker.Message["callback"],
    _id: 1,
  };
}

describe("MessageRouter", () => {
  describe("segmentWizard", () => {
    it("forwards action+device payload to runWizardStep and returns the result", async () => {
      const { host, responses } = makeHost({
        wizardResponse: { progress: "Segment 1", active: true },
      });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("segmentWizard", { action: "start", device: "H6160:AA:01" }));
      await new Promise(r => setTimeout(r, 0));
      expect(responses).toHaveLength(1);
      expect(responses[0].data).toEqual({ progress: "Segment 1", active: true });
    });

    it("handles missing payload gracefully (defaults action='', device='')", async () => {
      const { host, responses } = makeHost({ wizardResponse: { error: "no action" } });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("segmentWizard"));
      await new Promise(r => setTimeout(r, 0));
      expect(responses[0].data).toEqual({ error: "no action" });
    });

    it("forwards the apply action with its indices payload to runWizardStep", async () => {
      const calls: Array<{ action: string; device: string; payload?: unknown }> = [];
      const { host, responses } = makeHost({ wizardResponse: { applied: true } });
      host.runWizardStep = (action, device, payload) => {
        calls.push({ action, device, payload });
        return Promise.resolve({ applied: true });
      };
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("segmentWizard", { action: "apply", device: "H6160:AA:01", indices: [0, 1, 2, 4] }));
      await new Promise(r => setTimeout(r, 0));
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual({
        action: "apply",
        device: "H6160:AA:01",
        payload: { indices: [0, 1, 2, 4] },
      });
      expect(responses[0].data).toEqual({ applied: true });
    });
  });

  describe("mqttAuth — test action", () => {
    // fleet suite D3/D14 (round 124): the connection test answers `result` while the counterpart is there and `error`
    // in the system language while it is not; the card keeps reading `status`
    it("answers result beside the status when the login connects", async () => {
      const { host, responses } = makeHost({ probe: makeProbe({ connected: true }) });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      expect(responses[0].data).toEqual({ status: "ok", result: "ok" });
    });

    it("answers error in the system language beside the status when the login fails", async () => {
      const { host, responses } = makeHost({
        probe: makeProbe({ lastError: { category: "NETWORK", message: "connect ECONNREFUSED" } }),
      });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      const data = responses[0].data as { status: string; error?: string; result?: unknown };
      expect(data.status).toBe("loginFailed");
      expect(data.result).toBeUndefined();
      expect(data.error).toBe("connectionTestFailed:connect ECONNREFUSED");
    });

    it("a throttled test answers neither result nor error — it measured nothing", async () => {
      const { host, responses } = makeHost({ probe: makeProbe({ connected: true }) });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      expect(responses[1].data).toEqual({ status: "throttled" });
    });

    it("a password of spaces only is no password — the card asks for credentials, no login is tried", async () => {
      const created: string[] = [];
      const { host, responses } = makeHost({ probe: makeProbe({ connected: true }) });
      const create = host.createMqttProbeClient;
      host.createMqttProbeClient = (email, password) => {
        created.push(email);
        return create(email, password);
      };
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test", email: "user@example.com", password: "   " }));
      await new Promise(r => setTimeout(r, 10));
      expect((responses[0].data as { status: string }).status).toBe("needCredentials");
      expect(created).toEqual([]);
    });

    it("returns success message when probe connects", async () => {
      const { host, responses } = makeHost({ probe: makeProbe({ connected: true }) });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      expect(responses).toHaveLength(1);
      expect(responses[0].data).toMatchObject({ status: "ok" });
    });

    it("reports 'MQTT not up' when login succeeds but the connect edge never arrives (M2 timeout)", async () => {
      // connected:false → connect() resolves, onConnection(true) never fires →
      // the bounded probe timeout decides. Short timeout injected for the test.
      const { host, responses } = makeHost({ probe: makeProbe({ connected: false }) });
      const router = new MessageRouter(host, 20);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 60));
      expect(responses).toHaveLength(1);
      expect(responses[0].data).toMatchObject({ status: "mqttNotUp" });
    });

    it("disposes the probe on the timeout path — no socket leak (M2)", async () => {
      let disconnects = 0;
      const probe = makeProbe({ connected: false, onDisconnect: () => (disconnects += 1) });
      const { host } = makeHost({ probe });
      const router = new MessageRouter(host, 20);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 60));
      expect(disconnects).toBe(1);
    });

    it("disposes the probe on the error path too — no socket leak (M2)", async () => {
      let disconnects = 0;
      const probe = makeProbe({
        lastError: { category: "AUTH", message: "Login failed: bad" },
        onDisconnect: () => (disconnects += 1),
      });
      const { host } = makeHost({ probe });
      const router = new MessageRouter(host, 20);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 30));
      expect(disconnects).toBe(1);
    });

    it("returns 2FA hint on Verification required error", async () => {
      const probe = makeProbe({
        lastError: {
          category: "VERIFICATION_PENDING",
          message: "Verification required by Govee — request a code via Adapter settings (status 454)",
        },
      });
      const { host, responses } = makeHost({ probe });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      expect(responses[0].data).toMatchObject({ status: "verifyRequired" });
    });

    it("returns invalid-code hint on Verification code invalid", async () => {
      const probe = makeProbe({
        lastError: { category: "VERIFICATION_FAILED", message: "Verification code invalid or expired (status 455)" },
      });
      const { host, responses } = makeHost({ probe });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      expect(responses[0].data).toMatchObject({ status: "codeInvalid" });
    });

    it("returns email-not-registered on matching error", async () => {
      const probe = makeProbe({
        // The verdict the real client records for Govee's 451 answer.
        lastError: classifyLoginResponse({ status: 451, message: "email not registered" }, false),
      });
      const { host, responses } = makeHost({ probe });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      expect(responses[0].data).toMatchObject({ status: "emailNotRegistered" });
    });

    it("returns rate-limit hint", async () => {
      const probe = makeProbe({
        lastError: { category: "RATE_LIMIT", message: "Rate limited by Govee: too many requests (status 429)" },
      });
      const { host, responses } = makeHost({ probe });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      expect(responses[0].data).toMatchObject({ status: "rateLimited" });
    });

    it("returns account-locked hint", async () => {
      const probe = makeProbe({
        lastError: classifyLoginResponse({ status: 400, message: "abnormal login" }, false),
      });
      const { host, responses } = makeHost({ probe });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      // The status names the case — the generic fallback would quote Govee's sentence instead.
      expect(responses[0].data).toMatchObject({ status: "accountLocked" });
    });

    it("an account whose login window is full answers with the adapter's own pause and the time — nothing was sent", async () => {
      const probe = makeProbe({
        lastError: {
          category: "RATE_LIMIT",
          message: "login window full until 2026-10-01T20:15:00.000Z",
          reason: "loginWindowFull",
          retryAt: 1_790_000_000_000,
        },
      });
      const { host, responses } = makeHost({ probe });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      // Its own case with the time as a number — the card words it in the admin's language and the
      // viewer's clock (audit DRY-13; until 3.1.0 a server-locale sentence under "throttled").
      expect(responses[0].data).toMatchObject({ status: "loginWindowFull", retryAt: 1_790_000_000_000 });
    });

    it("a sentence that only LOOKS like a sub-case is not read as one", async () => {
      const probe = makeProbe({
        lastError: { category: "AUTH", message: "Login failed: email not registered (status 401)" },
      });
      const { host, responses } = makeHost({ probe });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      const r = responses[0].data as { status: string };
      expect(r.status).toBe("passwordRejected");
    });

    it("H2 regression: wrong password reports 'rejected' immediately — NOT 'login ok, MQTT not up' after the timeout", async () => {
      // The real client never rejects from connect(); before H2 the router
      // classified in a catch that could never fire and answered
      // mqttAuthLoginNoMqtt after burning the full probe timeout.
      const probe = makeProbe({
        lastError: { category: "AUTH", message: "Login failed: wrong password (status 401)" },
      });
      const { host, responses } = makeHost({ probe });
      const router = new MessageRouter(host, 5000);
      const t0 = Date.now();
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      expect(responses[0].data).toMatchObject({ status: "passwordRejected" });
      // Classified synchronously after connect() — no 5s edge-wait burned.
      expect(Date.now() - t0).toBeLessThan(1000);
    });

    it("H2: broker-stage failure during the edge-wait beats the generic 'MQTT not up' answer", async () => {
      const probe = makeProbe({
        lastError: { category: "UNKNOWN", message: "Govee login rejected: policy mismatch" },
        lateError: true,
      });
      const { host, responses } = makeHost({ probe });
      const router = new MessageRouter(host, 20);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 60));
      expect(responses[0].data).toMatchObject({
        status: "loginFailed",
        reason: "Govee login rejected: policy mismatch",
      });
    });

    it("rejects when email or password missing", async () => {
      const { host, responses } = makeHost({ email: "", password: "" });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      expect(responses[0].data).toMatchObject({ status: "needCredentials" });
    });

    it("throttles a rapid second test within the 30s window (SEC-I1)", async () => {
      const { host, responses } = makeHost({ probe: makeProbe({ connected: true }) });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      expect(responses).toHaveLength(2);
      expect(responses[1].data).toEqual({ status: "throttled" });
    });

    it("returns a machine-readable status alongside the result — 'ok' on success", async () => {
      const { host, responses } = makeHost({ probe: makeProbe({ connected: true }) });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      const r = responses[0].data as { status: string };
      expect(r.status).toBe("ok");
    });

    it("returns status 'verifyRequired' on a 454 (the card opens the 2FA field)", async () => {
      const probe = makeProbe({
        lastError: { category: "VERIFICATION_PENDING", message: "Verification required by Govee (status 454)" },
      });
      const { host, responses } = makeHost({ probe });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      const r = responses[0].data as { status: string };
      expect(r.status).toBe("verifyRequired");
    });

    it("uses the LIVE credentials from the payload (not the saved config) so a test needs no save first", async () => {
      const seen: Array<{ email: string; password: string }> = [];
      const { host } = makeHost({ email: "saved@x.com", password: "savedpw" });
      host.createMqttProbeClient = (email, password) => {
        seen.push({ email, password });
        return makeProbe({ connected: true });
      };
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test", email: "live@x.com", password: "livepw" }));
      await new Promise(r => setTimeout(r, 10));
      expect(seen).toEqual([{ email: "live@x.com", password: "livepw" }]);
    });

    // The settings field keeps a code after use (round 170): the test must not replay a spent one.
    it("a spent code from the card or the settings is not sent, a fresh one is", async () => {
      const sentCodes: string[] = [];
      const { host } = makeHost({ savedCode: "111111", spentCodes: ["111111", "222222"] });
      host.createMqttProbeClient = () => makeProbe({ connected: true, sentCodes });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test" }));
      await new Promise(r => setTimeout(r, 10));
      expect(sentCodes).toEqual([""]);
      const again = new MessageRouter(host);
      again.onMessage(makeMessage("mqttAuth", { action: "test", code: " 222222 " }));
      await new Promise(r => setTimeout(r, 10));
      const fresh = new MessageRouter(host);
      fresh.onMessage(makeMessage("mqttAuth", { action: "test", code: " 333333 " }));
      await new Promise(r => setTimeout(r, 10));
      expect(sentCodes).toEqual(["", "", "333333"]);
    });

    it("a code the test's login spends is remembered, so the live client does not replay it after save", async () => {
      const markedCodes: string[] = [];
      const { host } = makeHost({ markedCodes });
      host.createMqttProbeClient = () => makeProbe({ connected: true, spendsCode: true });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "test", code: "444444" }));
      await new Promise(r => setTimeout(r, 10));
      expect(markedCodes).toEqual(["444444"]);
    });
  });

  describe("mqttAuth — requestCode action", () => {
    it("succeeds and returns confirmation message", async () => {
      const { host, responses } = makeHost({ probe: makeProbe({ connected: true }) });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "requestCode" }));
      await new Promise(r => setTimeout(r, 10));
      expect(responses[0].data).toEqual({ status: "codeSent" });
    });

    it("throttles double-click within 30s window", async () => {
      const { host, responses } = makeHost({ probe: makeProbe({ connected: true }) });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "requestCode" }));
      await new Promise(r => setTimeout(r, 10));
      router.onMessage(makeMessage("mqttAuth", { action: "requestCode" }));
      await new Promise(r => setTimeout(r, 10));
      expect(responses).toHaveLength(2);
      expect(responses[1].data).toEqual({ status: "throttled" });
    });

    it("surfaces Govee rejection on requestVerificationCode error", async () => {
      const probe = makeProbe({ requestError: new Error("Govee rejected") });
      const { host, responses } = makeHost({ probe });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "requestCode" }));
      await new Promise(r => setTimeout(r, 10));
      expect(responses[0].data).toEqual({ status: "codeRejected", reason: "Govee rejected" });
    });
  });

  describe("unknown commands", () => {
    it("ignores commands with no command field", () => {
      const { host, responses } = makeHost({});
      const router = new MessageRouter(host);
      router.onMessage({ command: "" } as ioBroker.Message);
      expect(responses).toHaveLength(0);
    });

    it("leaves the device manager's dm:* messages to dm-utils — a second answer would race its own", async () => {
      const { host, responses } = makeHost({});
      const router = new MessageRouter(host);
      for (const command of ["dm:instanceInfo", "dm:loadDevices", "dm:deviceAction", "dm:somethingNew"]) {
        router.onMessage(makeMessage(command));
      }
      await new Promise(r => setTimeout(r, 0));
      expect(responses).toHaveLength(0);
      // Only the prefix is the device manager's: a command that merely contains it is still answered.
      router.onMessage(makeMessage("xdm:loadDevices"));
      await new Promise(r => setTimeout(r, 0));
      expect(responses[0].data).toEqual({ error: "Unknown command 'xdm:loadDevices'" });
    });

    it("returns 'Unknown action' for unknown mqttAuth action", async () => {
      const { host, responses } = makeHost({ probe: makeProbe({ connected: true }) });
      const router = new MessageRouter(host);
      router.onMessage(makeMessage("mqttAuth", { action: "weirdAction" }));
      await new Promise(r => setTimeout(r, 10));
      expect(responses[0].data).toEqual({ status: "unknownAction" });
    });
  });
});

describe("onMessage crash boundaries", () => {
  it("a throwing sub-handler is answered with an error and warned about (inner boundary)", async () => {
    const warns: string[] = [];
    const { host, responses } = makeHost({});
    host.log = { ...mockLog, warn: (m: string) => warns.push(m) };
    host.runWizardStep = () => Promise.reject(new Error("wizard exploded"));
    const router = new MessageRouter(host);
    router.onMessage(makeMessage("segmentWizard", { action: "start", device: "H6160:AA:01" }));
    await new Promise(r => setTimeout(r, 0));
    expect(responses).toHaveLength(1);
    expect(responses[0].data).toEqual({ error: "wizard exploded" });
    expect(warns).toEqual(["onMessage failed for segmentWizard: wizard exploded"]);
  });

  it("a crash while answering is caught by the outer boundary — never an unhandled rejection (outer boundary)", async () => {
    const warns: string[] = [];
    const { host, responses } = makeHost({
      devices: [{ value: "H6160:AA:01", label: "Strip", model: "H6160", online: true, segments: 10 }],
    });
    host.log = { ...mockLog, warn: (m: string) => warns.push(m) };
    // The first sendResponse (the success answer) blows up — the ioBroker
    // socket is gone; the second (the outer error answer) must still go out.
    const original = host.sendResponse;
    let calls = 0;
    host.sendResponse = (obj, data) => {
      calls += 1;
      // The success answer AND the inner error answer both fail; only the
      // outer boundary's answer gets through.
      if (calls <= 2) {
        throw new Error("socket gone");
      }
      original(obj, data);
    };
    const router = new MessageRouter(host);
    router.onMessage(makeMessage("diagnostics", { action: "list" }));
    await new Promise(r => setTimeout(r, 0));
    expect(warns).toEqual([
      "onMessage failed for diagnostics: socket gone",
      "onMessage handler crashed for diagnostics: socket gone",
    ]);
    expect(responses).toEqual([expect.objectContaining({ data: { error: "socket gone" } })]);
  });
});

describe("diagnostics command — the fleet's report jobs", () => {
  it("hands every diagnostics message to the report jobs and answers with what they say", async () => {
    const calls: unknown[] = [];
    const { host, responses } = makeHost({ diagnosticsCalls: calls, diagnosticsAnswer: { job: "H61BE:AA:BB#1" } });
    const router = new MessageRouter(host);
    router.onMessage({
      command: "diagnostics",
      message: { action: "start", device: "H61BE:AA:BB" },
      from: "x",
      callback: {},
    } as never);
    await new Promise(r => setTimeout(r, 0));
    expect(calls).toEqual([{ action: "start", device: "H61BE:AA:BB" }]);
    expect(responses[0].data).toEqual({ job: "H61BE:AA:BB#1" });
  });
});

describe("segmentWizard list — the wizard's own device list", () => {
  it("lists every real device with what the wizard filters on: reachability and segments", async () => {
    const { host, responses } = makeHost({
      devices: [
        { value: "H61BE:AA:BB", label: "Strip (H61BE)", model: "H61BE", online: false, segments: 15 },
        { value: "H5179:CC:DD", label: "Sensor (H5179)", model: "H5179", online: true, segments: 0 },
      ],
    });
    const router = new MessageRouter(host);
    router.onMessage({ command: "segmentWizard", message: { action: "list" }, from: "x", callback: {} } as never);
    await new Promise(r => setTimeout(r, 0));
    const devices = (responses[0].data as { devices: Array<Record<string, unknown>> }).devices;
    expect(devices).toHaveLength(2);
    expect(devices[0]).toMatchObject({ value: "H61BE:AA:BB", online: false, segments: 15 });
  });
});

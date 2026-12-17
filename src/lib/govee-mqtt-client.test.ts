import { GoveeMqttClient, LoginWindow, classifyLoginResponse } from "./govee-mqtt-client";
import { brokerLimitsOf } from "./reconnecting-mqtt-client";
import { type HttpRequestOptions, type HttpResult, type HttpsRequestFn } from "./http-client";
import { mockLog, mockTimers } from "../../test/test-helpers";
import type { TimerAdapter } from "./types";

/** An account broker host as the IoT key names one — it fits the declared AWS IoT pattern. */
const ENDPOINT = "a1b2c3d4e5f6g7-ats.iot.eu-central-1.amazonaws.com";

/**
 * Let the clock pass the broker's connection window before the next connect — two connections a minute
 * (api-limits.json): a test that reconnects at once would otherwise meet a full window. Needs `vi.useFakeTimers` on Date.
 */
function afterConnectWindow(): void {
  vi.setSystemTime(Date.now() + 31_000);
}

/**
 * Timer mock that does NOT fire immediately — important for connect() tests,
 * otherwise scheduleReconnect → setTimeout → immediate callback → another
 * connect → infinite loop. Here just queue, never call.
 */
const noopTimers = {
  setInterval: () => undefined,
  clearInterval: () => undefined,
  setTimeout: () => undefined,
  clearTimeout: () => undefined,
  delay: () => Promise.resolve(),
} as never;

interface FakeHttpsRequest {
  fn: HttpsRequestFn;
  calls: HttpRequestOptions[];
}

function isHttpResult(x: unknown): x is HttpResult<unknown> {
  return typeof x === "object" && x !== null && "statusCode" in x && "value" in x;
}

function makeFakeHttps(respond: (call: HttpRequestOptions, idx: number) => unknown): FakeHttpsRequest {
  const calls: HttpRequestOptions[] = [];
  const fn: HttpsRequestFn = <T>(options: HttpRequestOptions): Promise<HttpResult<T>> => {
    calls.push(options);
    const result = respond(options, calls.length - 1);
    if (result instanceof Error) {
      return Promise.reject(result);
    }
    if (isHttpResult(result)) {
      return Promise.resolve(result as HttpResult<T>);
    }
    return Promise.resolve({ value: result as T, statusCode: 200 });
  };
  return { fn, calls };
}

describe("GoveeMqttClient", () => {
  describe("getFailureReason", () => {
    it("should return null initially when not connected and no error has occurred", () => {
      const client = new GoveeMqttClient("user@example.com", "password", mockLog, mockTimers);
      expect(client.getFailureReason()).toBeNull();
    });
  });

  describe("getFailureKey", () => {
    it("is null before any error and names the case as a key after one — never a sentence (diagnostics report)", async () => {
      const fresh = new GoveeMqttClient("user@example.com", "password", mockLog, mockTimers);
      expect(fresh.getFailureKey()).toBeNull();
      const fake = makeFakeHttps(() => ({ status: 455, message: "verification code invalid" }));
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, noopTimers, fake.fn);
      await client.connect(
        () => {},
        () => {},
      );
      expect(client.getFailureKey()).toBe("VERIFICATION_FAILED");
    });

    it("names a stopped and a paused login before the error's category", () => {
      const client = new GoveeMqttClient("user@example.com", "password", mockLog, mockTimers);
      const inner = client as unknown as { authFailCount: number; loginPausedUntil: number; lastErrorCategory: string };
      inner.lastErrorCategory = "AUTH";
      inner.loginPausedUntil = Date.now() + 60_000;
      expect(client.getFailureKey()).toBe("loginPaused");
      inner.authFailCount = 99;
      expect(client.getFailureKey()).toBe("loginsStopped");
    });
  });

  describe("token getter", () => {
    it("should return empty string before login", () => {
      const client = new GoveeMqttClient("user@example.com", "password", mockLog, mockTimers);
      expect(client.token).toBe("");
    });
  });

  describe("connected getter", () => {
    it("should return false before connect", () => {
      const client = new GoveeMqttClient("user@example.com", "password", mockLog, mockTimers);
      expect(client.connected).toBe(false);
    });
  });

  describe("setVerificationCode", () => {
    it("sends the trimmed code in the login body — and no code field at all while it is blank", async () => {
      const fake = makeFakeHttps(() => new Error("stop after the login POST"));
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, noopTimers, fake.fn);
      client.setVerificationCode("  123456  ");
      await client.connect(
        () => {},
        () => {},
      );
      expect((fake.calls[0].body as { code?: string }).code).toBe("123456");
      client.setVerificationCode("   ");
      await client.connect(
        () => {},
        () => {},
      );
      expect((fake.calls[1].body as { code?: string }).code).toBeUndefined();
    });
  });

  describe("setOnVerificationConsumed / setOnVerificationFailed", () => {
    it("a null callback only switches the notification off — the login outcome itself is unchanged", async () => {
      const fake = makeFakeHttps(() => ({ status: 455, message: "verification code invalid" }));
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, noopTimers, fake.fn);
      client.setOnVerificationFailed(() => {
        throw new Error("a cleared callback must never fire");
      });
      client.setOnVerificationFailed(null);
      client.setOnVerificationConsumed(null);
      await client.connect(
        () => {},
        () => {},
      );
      expect(client.getFailureReason()).toBe("verification code rejected — request a fresh code");
    });
  });

  describe("disconnect", () => {
    it("should be safe to call when never connected", () => {
      const client = new GoveeMqttClient("user@example.com", "password", mockLog, mockTimers);
      expect(() => client.disconnect()).not.toThrow();
      expect(() => client.disconnect()).not.toThrow();
    });
  });

  describe("requestVerificationCode", () => {
    it("should POST to /verification with email + type=8", async () => {
      const fake = makeFakeHttps(() => ({}));
      const client = new GoveeMqttClient("test@example.com", "secret", mockLog, mockTimers, fake.fn);
      await client.requestVerificationCode();
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0].method).toBe("POST");
      expect(fake.calls[0].url).toContain("/account/rest/account/v1/verification");
      const body = fake.calls[0].body as { type: number; email: string };
      expect(body.type).toBe(8);
      expect(body.email).toBe("test@example.com");
    });

    it("should set Govee headers (User-Agent + clientId etc.)", async () => {
      const fake = makeFakeHttps(() => ({}));
      const client = new GoveeMqttClient("test@example.com", "secret", mockLog, mockTimers, fake.fn);
      await client.requestVerificationCode();
      const headers = fake.calls[0].headers;
      expect(headers["User-Agent"]).toMatch(/GoveeHome/);
      expect(typeof headers.clientId).toBe("string");
      expect(typeof headers.appVersion).toBe("string");
    });

    it("should propagate errors", async () => {
      const fake = makeFakeHttps(() => new Error("HTTP 500"));
      const client = new GoveeMqttClient("test@example.com", "secret", mockLog, mockTimers, fake.fn);
      try {
        await client.requestVerificationCode();
        throw new Error("expected throw");
      } catch (e) {
        expect((e as Error).message).toBe("HTTP 500");
      }
    });
  });

  describe("connect — login error paths", () => {
    it("should silently return on 454 (verification pending) without code, fire onVerificationFailed('pending')", async () => {
      const fake = makeFakeHttps(() => ({ status: 454, message: "verification required" }));
      const client = new GoveeMqttClient("test@example.com", "secret", mockLog, noopTimers, fake.fn);
      let verificationFailedReason: string | null = null;
      client.setOnVerificationFailed(reason => {
        verificationFailedReason = reason;
      });
      let connectionCalls = 0;
      let lastConnectedFlag: boolean | null = null;
      await client.connect(
        () => {},
        connected => {
          connectionCalls++;
          lastConnectedFlag = connected;
        },
      );
      expect(verificationFailedReason).toBe("pending");
      expect(connectionCalls).toBeGreaterThan(0);
      expect(lastConnectedFlag).toBe(false);
      expect(client.getFailureReason()).toBe("Govee asked for verification — request a code in adapter settings");
    });

    it("should silently return on 455 (verification failed) and fire onVerificationFailed('failed')", async () => {
      const fake = makeFakeHttps(() => ({ status: 455, message: "verification code invalid" }));
      const client = new GoveeMqttClient("test@example.com", "secret", mockLog, noopTimers, fake.fn);
      let verificationFailedReason: string | null = null;
      client.setOnVerificationFailed(reason => {
        verificationFailedReason = reason;
      });
      await client.connect(
        () => {},
        () => {},
      );
      expect(verificationFailedReason).toBe("failed");
      expect(client.getFailureReason()).toBe("verification code rejected — request a fresh code");
    });

    it("should treat 454 with verification code submitted as VERIFICATION_FAILED (code expired)", async () => {
      const fake = makeFakeHttps(() => ({ status: 454, message: "verification required" }));
      const client = new GoveeMqttClient("test@example.com", "secret", mockLog, noopTimers, fake.fn);
      client.setVerificationCode("123456");
      let verificationFailedReason: string | null = null;
      client.setOnVerificationFailed(reason => {
        verificationFailedReason = reason;
      });
      await client.connect(
        () => {},
        () => {},
      );
      // Status 454 + code-was-sent → "Verification code invalid or expired" → classifyError → VERIFICATION_FAILED
      expect(verificationFailedReason).toBe("failed");
      expect(client.getFailureReason()).toBe("verification code rejected — request a fresh code");
    });

    it("should set AUTH failure reason on 401", async () => {
      const fake = makeFakeHttps(() => ({ status: 401, message: "wrong password" }));
      const client = new GoveeMqttClient("test@example.com", "secret", mockLog, noopTimers, fake.fn);
      await client.connect(
        () => {},
        () => {},
      );
      expect(client.getFailureReason()).toBe("login failed (will retry)");
    });

    it("should report 'login rejected — check email/password' after 3 consecutive AUTH failures", async () => {
      const fake = makeFakeHttps(() => ({ status: 401, message: "wrong password" }));
      const client = new GoveeMqttClient("test@example.com", "secret", mockLog, noopTimers, fake.fn);
      let authFailedFired = 0;
      client.setOnAuthFailed(() => authFailedFired++);
      // 3× connect → authFailCount erreicht MAX_AUTH_FAILURES
      await client.connect(
        () => {},
        () => {},
      );
      await client.connect(
        () => {},
        () => {},
      );
      await client.connect(
        () => {},
        () => {},
      );
      expect(client.getFailureReason()).toBe("login rejected — check email/password");
      // The actionable "check email/password" problem must be surfaced once the
      // credentials are rejected for good (not on transient/verification fails).
      expect(authFailedFired).toBeGreaterThan(0);
    });

    it("should set RATE_LIMIT failure reason on 429", async () => {
      const fake = makeFakeHttps(() => ({ status: 429, message: "too many requests" }));
      const client = new GoveeMqttClient("test@example.com", "secret", mockLog, noopTimers, fake.fn);
      await client.connect(
        () => {},
        () => {},
      );
      expect(client.getFailureReason()).toBe("rate-limited by Govee — will retry");
    });

    it("should set NETWORK failure reason on ECONNREFUSED", async () => {
      const err: Error & { code?: string } = new Error("ECONNREFUSED");
      err.code = "ECONNREFUSED";
      const fake = makeFakeHttps(() => err);
      const client = new GoveeMqttClient("test@example.com", "secret", mockLog, noopTimers, fake.fn);
      await client.connect(
        () => {},
        () => {},
      );
      expect(client.getFailureReason()).toBe("cannot reach Govee servers — will retry");
    });

    describe("login rejections as Govee really sends them (audit 2026-09-11)", () => {
      // Every body below is a capture or a documented Govee answer:
      //  451 — issue #36 log 2026-07-23 (verbatim)
      //  454 — issue #8 log 2026-04-27: status 454 with an EMPTY message
      //  400 "Incorrect password", 400 "The app version is too low…", 429 text —
      //      the error-code map of four projects (2026-04-27)
      async function connectWith(body: Record<string, unknown>): Promise<{ reason: string | null; warns: string[] }> {
        const warns: string[] = [];
        const log: ioBroker.Logger = { ...mockLog, warn: (m: string) => void warns.push(m) };
        const fake = makeFakeHttps(() => body);
        const client = new GoveeMqttClient("test@example.com", "secret", log, noopTimers, fake.fn);
        await client.connect(
          () => {},
          () => {},
        );
        return { reason: client.getFailureReason(), warns };
      }

      it("451 'This email hasn't been registered yet.' is a credential failure (issue #36)", async () => {
        const r = await connectWith({ status: 451, message: "This email hasn't been registered yet." });
        expect(r.reason).toBe("login failed (will retry)");
        expect(r.warns.join("\n")).toContain("Login failed: email not registered (status 451)");
      });

      it("454 with an empty message asks for a verification code (issue #8)", async () => {
        const r = await connectWith({ status: 454, message: "" });
        expect(r.reason).toBe("Govee asked for verification — request a code in adapter settings");
      });

      it("400 'Incorrect password' is caught by the text, not the status", async () => {
        const r = await connectWith({ status: 400, message: "Incorrect password" });
        expect(r.reason).toBe("login failed (will retry)");
        expect(r.warns.join("\n")).toContain("Login failed: Incorrect password (status 400)");
      });

      it("400 'app version too low' is rejected without a credential hint", async () => {
        const r = await connectWith({
          status: 400,
          message: "The app version is too low, please upgrade the version!",
        });
        expect(r.reason).toBe("login rejected — see earlier log");
        expect(r.warns.join("\n")).toContain(
          "Govee login rejected: The app version is too low, please upgrade the version! (status 400)",
        );
      });

      it("429 with Govee's quota text is a rate limit", async () => {
        const r = await connectWith({
          status: 429,
          message: "rate limited! the limit is 10000 requests every 24 hours",
        });
        expect(r.reason).toBe("rate-limited by Govee — will retry");
      });
    });

    it("should fire onVerificationConsumed when login succeeds with a code", async () => {
      // Login succeeds (returns client object) — so we get past the 454 branch.
      // getIotKey is the second call and FAILS with network — so mqtt.connect
      // never comes into play, but onVerificationConsumed already fired before the getIotKey call.
      let callIdx = 0;
      const fake = makeFakeHttps((_opts, _idx) => {
        if (callIdx++ === 0) {
          return {
            client: {
              accountId: "acc-123",
              topic: "GA/account/topic-xyz",
              token: "bearer-token-abc",
              token_expire_cycle: 3600,
            },
          };
        }
        return new Error("network");
      });
      const client = new GoveeMqttClient("test@example.com", "secret", mockLog, noopTimers, fake.fn);
      client.setVerificationCode("123456");
      let consumedFired = false;
      client.setOnVerificationConsumed(() => {
        consumedFired = true;
      });
      await client.connect(
        () => {},
        () => {},
      );
      expect(consumedFired).toBe(true);
      expect(client.token).toBe("bearer-token-abc");
    });

    it("should set lastErrorCategory back to null after VERIFICATION_PENDING when next login succeeds", async () => {
      // First: 454-PENDING set
      let callIdx = 0;
      const fake = makeFakeHttps((_opts, _idx) => {
        const i = callIdx++;
        if (i === 0) {
          return { status: 454, message: "verification required" };
        }
        // Next calls: successful login + getIotKey fail
        if (i === 1) {
          return {
            client: {
              accountId: "acc-1",
              topic: "GA/topic-1",
              token: "tok-1",
              token_expire_cycle: 3600,
            },
          };
        }
        return new Error("network");
      });
      const client = new GoveeMqttClient("test@example.com", "secret", mockLog, noopTimers, fake.fn);
      await client.connect(
        () => {},
        () => {},
      );
      expect(client.getFailureReason()).toMatch(/verification/i);
      // Login works now — the getIotKey fail produces a NETWORK category (or UNKNOWN)
      await client.connect(
        () => {},
        () => {},
      );
      // login was successful; the iot-key call failed → category != VERIFICATION_PENDING
      expect(client.getFailureReason()).not.toBe("Govee asked for verification — request a code in adapter settings");
    });
  });

  describe("connect — login success + iot-key path", () => {
    it("should set bearer token after successful login", async () => {
      let callIdx = 0;
      const fake = makeFakeHttps((_opts, _idx) => {
        const i = callIdx++;
        if (i === 0) {
          // Login OK
          return {
            client: {
              accountId: "acc-x",
              topic: "GA/topic-x",
              token: "fresh-bearer",
              token_expire_cycle: 3600,
            },
          };
        }
        // getIotKey fails → connect bails before mqtt.connect, but token is already set
        return new Error("network down");
      });
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, noopTimers, fake.fn);
      await client.connect(
        () => {},
        () => {},
      );
      expect(client.token).toBe("fresh-bearer");
    });

    it("should fire onToken callback when login provides a token", async () => {
      let callIdx = 0;
      const fake = makeFakeHttps((_opts, _idx) => {
        if (callIdx++ === 0) {
          return {
            client: {
              accountId: "acc-1",
              topic: "GA/topic-1",
              token: "tok-CB",
              token_expire_cycle: 3600,
            },
          };
        }
        return new Error("network");
      });
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, noopTimers, fake.fn);
      let capturedToken: string | null = null;
      await client.connect(
        () => {},
        () => {},
        token => {
          capturedToken = token;
        },
      );
      expect(capturedToken).toBe("tok-CB");
    });

    it("should call getIotKey with Bearer token after login", async () => {
      let callIdx = 0;
      const fake = makeFakeHttps((_opts, _idx) => {
        const i = callIdx++;
        if (i === 0) {
          return {
            client: {
              accountId: "acc-BR",
              topic: "GA/topic-BR",
              token: "tok-BR",
              token_expire_cycle: 3600,
            },
          };
        }
        return new Error("net-fail-after-iotkey-headers-checked");
      });
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, noopTimers, fake.fn);
      await client.connect(
        () => {},
        () => {},
      );
      // 2 calls: 1) login, 2) getIotKey with Bearer
      expect(fake.calls.length).toBeGreaterThanOrEqual(2);
      expect(fake.calls[1].method).toBe("GET");
      expect(fake.calls[1].url).toContain("/app/v1/account/iot/key");
      expect(fake.calls[1].headers.Authorization).toBe("Bearer tok-BR");
    });

    it("should throw 'IoT key response missing endpoint' when iotKey response is malformed", async () => {
      let callIdx = 0;
      const fake = makeFakeHttps((_opts, _idx) => {
        const i = callIdx++;
        if (i === 0) {
          return {
            client: {
              accountId: "acc-IK",
              topic: "GA/topic-IK",
              token: "tok-IK",
              token_expire_cycle: 3600,
            },
          };
        }
        // iotKey response without data.endpoint
        return { data: {} };
      });
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, noopTimers, fake.fn);
      let lastConnFlag: boolean | null = null;
      await client.connect(
        () => {},
        connected => {
          lastConnFlag = connected;
        },
      );
      // Connect bails — connection callback is invoked with false, and the
      // probe-readable error names the malformed response.
      expect(lastConnFlag).toBe(false);
      expect(client.getLastError()?.message).toContain("IoT key response missing endpoint");
    });
  });

  describe("requestStatus — the status request over the account broker (2.39.0, issue #47)", () => {
    // Measured 2026-09-22 on krobi's account: a publish of this exact payload
    // on the device's `settings.topic` (already `GD/…`) is answered within a
    // second as an ordinary `status` packet carrying the request's `v_`
    // transaction; an unplugged device stays silent. govee2mqtt sends the same.
    function connectedClient(timers: TimerAdapter = noopTimers): {
      client: GoveeMqttClient;
      published: Array<{ topic: string; payload: string; opts: unknown }>;
      sends: (cmd: string) => void;
    } {
      const published: Array<{ topic: string; payload: string; opts: unknown }> = [];
      const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
      const fakeMqtt = {
        on: (ev: string, cb: (...args: unknown[]) => void) => {
          (handlers[ev] ??= []).push(cb);
          return fakeMqtt;
        },
        subscribe: (_t: string, _o: unknown, cb: (e: Error | null) => void) => cb(null),
        publish: (topic: string, payload: string, opts: unknown, cb?: (e?: Error) => void) => {
          published.push({ topic, payload, opts });
          cb?.();
        },
        end: () => undefined,
        removeAllListeners: () => undefined,
        eventNames: () => [],
        listeners: () => [],
        removeListener: () => undefined,
      };
      const client = new GoveeMqttClient(
        "u@example.com",
        "pw",
        mockLog,
        timers,
        makeFakeHttps(() => ({})).fn,
        (() => fakeMqtt) as never,
      );
      (client as unknown as { extractCertsFromP12: () => unknown }).extractCertsFromP12 = () => ({
        key: "k",
        cert: "c",
        ca: "a",
      });
      client.setPersistedCredentials({
        bearerToken: "tok",
        iotEndpoint: ENDPOINT,
        p12Cert: "AAA=",
        p12Pass: "x",
        accountId: "acc",
        accountTopic: "GA/topic",
        tokenExpiresAt: Date.now() + 60 * 60 * 1000,
      });
      // mqtt.js tells every packet it writes — CONNECT, SUBSCRIBE, PINGREQ, PUBLISH
      const sends = (cmd: string): void => (handlers.packetsend ?? []).forEach(cb => cb({ cmd }));
      return { client, published, sends };
    }

    it("publishes govee2mqtt's payload plus the account topic homebridge-govee adds, on the device topic, QoS 0", async () => {
      const { client, published } = connectedClient();
      await client.connect(
        () => {},
        () => {},
      );
      (client as unknown as { client: { connected: boolean } }).client.connected = true;
      expect(client.requestStatus("GD/0123456789abcdef0123456789abcdef", 1790071124009)).toBe(true);
      expect(published).toHaveLength(1);
      expect(published[0].topic).toBe("GD/0123456789abcdef0123456789abcdef");
      expect(published[0].payload).toBe(
        '{"msg":{"cmd":"status","cmdVersion":2,"transaction":"v_1790071124009001","type":0,"accountTopic":"GA/topic"}}',
      );
      expect(published[0].opts).toEqual({ qos: 0 });
    });

    it("publishes cmdVersion 1 when the catalog says so — H6121 answers only that version (homebridge-govee device-capabilities.js)", async () => {
      const { client, published } = connectedClient();
      await client.connect(
        () => {},
        () => {},
      );
      (client as unknown as { client: { connected: boolean } }).client.connected = true;
      expect(client.requestStatus("GD/0123456789abcdef0123456789abcdef", 1790071124009, 1)).toBe(true);
      expect(published[0].payload).toBe(
        '{"msg":{"cmd":"status","cmdVersion":1,"transaction":"v_1790071124009001","type":0,"accountTopic":"GA/topic"}}',
      );
    });

    it("every message carries its own transaction — two of the same millisecond differ, commands and requests count on one number", async () => {
      const { client, published } = connectedClient();
      await client.connect(
        () => {},
        () => {},
      );
      (client as unknown as { client: { connected: boolean } }).client.connected = true;
      const at = 1790071124009;
      client.requestStatus("GD/x", at);
      client.publishCommand("GD/x", "turn", { val: 1 }, at);
      client.requestStatus("GD/x", at);
      const transactions = published.map(
        p => (JSON.parse(p.payload) as { msg: { transaction: string } }).msg.transaction,
      );
      expect(transactions).toEqual(["v_1790071124009001", "v_1790071124009002", "v_1790071124009003"]);
      // the running number wraps after 999 and stays three digits
      (client as unknown as { transactionCount: number }).transactionCount = 998;
      client.requestStatus("GD/x", at);
      client.requestStatus("GD/x", at);
      expect(
        published.slice(3).map(p => (JSON.parse(p.payload) as { msg: { transaction: string } }).msg.transaction),
      ).toEqual(["v_1790071124009999", "v_1790071124009001"]);
    });

    it("sends nothing and says so while the broker is not connected", async () => {
      const { client, published } = connectedClient();
      expect(client.requestStatus("GD/x", Date.now())).toBe(false); // no socket yet
      await client.connect(
        () => {},
        () => {},
      );
      // A socket that exists but is not (or no longer) connected: a publish
      // would be queued by mqtt.js and go out at some later reconnect — a
      // status request from the past. Nothing is sent.
      (client as unknown as { client: { connected: boolean } }).client.connected = false;
      expect(client.requestStatus("GD/x", Date.now())).toBe(false);
      expect(published).toHaveLength(0);
    });

    it("a light command goes out as the Govee app sends it — cmdVersion 0, type 1, QoS 0, with the account topic (K18, #64)", async () => {
      const { client, published } = connectedClient();
      await client.connect(
        () => {},
        () => {},
      );
      (client as unknown as { client: { connected: boolean } }).client.connected = true;
      expect(client.publishCommand("GD/0123456789abcdef0123456789abcdef", "turn", { val: 1 }, 1790071124009)).toBe(
        "v_1790071124009001",
      );
      expect(published).toEqual([
        {
          topic: "GD/0123456789abcdef0123456789abcdef",
          // The account topic is in every command the Govee app sends (govee2mqtt #105, an Android capture) and in
          // homebridge-govee's (lib/connection/aws.js); an older device ignores a command without it (#64).
          payload:
            '{"msg":{"cmd":"turn","data":{"val":1},"cmdVersion":0,"transaction":"v_1790071124009001","type":1,"accountTopic":"GA/topic"}}',
          opts: { qos: 0 },
        },
      ]);
    });

    it("a command the broker socket refuses is named on debug; a clean publish says nothing", async () => {
      const { client } = connectedClient();
      await client.connect(
        () => {},
        () => {},
      );
      const inner = (client as unknown as { client: { connected: boolean; publish: unknown } }).client;
      inner.connected = true;
      const debug = vi.spyOn(mockLog, "debug");
      try {
        inner.publish = (_t: string, _p: string, _o: unknown, cb: (e?: Error) => void) => cb();
        client.publishCommand("GD/0123456789abcdef0123456789abcdef", "turn", { val: 1 });
        expect(debug.mock.calls.filter(([m]) => /MQTT command turn/.test(String(m)))).toEqual([]);
        inner.publish = (_t: string, _p: string, _o: unknown, cb: (e?: Error) => void) =>
          cb(new Error("socket closed"));
        client.publishCommand("GD/0123456789abcdef0123456789abcdef", "turn", { val: 0 });
        expect(
          debug.mock.calls.filter(([m]) => /MQTT command turn to GD\/012… failed: socket closed/.test(String(m))),
        ).toHaveLength(1);
      } finally {
        debug.mockRestore();
      }
    });

    it("commands and status requests share the broker's write window with its CONNECT, SUBSCRIBE and pings (GV-08)", async () => {
      const { client, published, sends } = connectedClient();
      await client.connect(
        () => {},
        () => {},
      );
      (client as unknown as { client: { connected: boolean } }).client.connected = true;
      const max = brokerLimitsOf(ENDPOINT).writes.limits[0].max;
      sends("connect");
      sends("subscribe");
      for (let i = 0; i < max - 3; i++) {
        expect(client.publishCommand("GD/x", "turn", { val: i % 2 })).toMatch(/^v_\d{16}$/);
        sends("publish"); // a publish counts where it is sent — mqtt.js telling it changes nothing
      }
      expect(client.requestStatus("GD/x")).toBe(true);
      // the next one would go over — not sent, so the router takes the Cloud and the status request is retried later
      expect(client.publishCommand("GD/x", "turn", { val: 1 })).toBe(false);
      expect(client.requestStatus("GD/x")).toBe(false);
      expect(published).toHaveLength(max - 2);
    });

    it("the broker's windows outlive a restart — a client that remembers refuses what the window holds", async () => {
      const max = brokerLimitsOf(ENDPOINT).writes.limits[0].max;
      const first = connectedClient();
      await first.client.connect(
        () => {},
        () => {},
      );
      (first.client as unknown as { client: { connected: boolean } }).client.connected = true;
      // the CONNECT holds one place of the window from the moment the client is made — mqtt.js writes it there
      for (let i = 0; i < max - 1; i++) {
        expect(first.client.publishCommand("GD/x", "turn", { val: i % 2 })).toMatch(/^v_\d{16}$/);
      }
      expect(first.client.publishCommand("GD/x", "turn", { val: 1 })).toBe(false);
      const memory = first.client.limitMemory();
      const second = connectedClient();
      second.client.rememberLimits(memory);
      await second.client.connect(
        () => {},
        () => {},
      );
      // the window has no room for the CONNECT either — the next process waits for it before it opens the broker
      expect((second.client as unknown as { client: unknown }).client).toBeNull();
      // … and its backoff comes back for it
      const armed: number[] = [];
      const third = connectedClient({
        setInterval: () => undefined,
        clearInterval: () => undefined,
        setTimeout: (_cb: () => void, ms: number) => {
          armed.push(ms);
          return armed.length as unknown as ioBroker.Timeout;
        },
        clearTimeout: () => undefined,
        delay: () => Promise.resolve(),
      });
      third.client.rememberLimits(memory);
      await third.client.connect(
        () => {},
        () => {},
      );
      expect((third.client as unknown as { reconnectTimer: unknown }).reconnectTimer).toBeDefined();
      expect(second.client.publishCommand("GD/x", "turn", { val: 1 })).toBe(false);
      expect(second.published).toHaveLength(0);
    });

    it("a light command is not sent while the broker is not connected", async () => {
      const { client, published } = connectedClient();
      expect(client.publishCommand("GD/x", "turn", { val: 1 })).toBe(false);
      await client.connect(
        () => {},
        () => {},
      );
      (client as unknown as { client: { connected: boolean } }).client.connected = false;
      expect(client.publishCommand("GD/x", "turn", { val: 0 })).toBe(false);
      expect(published).toHaveLength(0);
    });
  });

  describe("setPersistedCredentials — tryPersistedReuse skip-login behaviour", () => {
    it("falls back to a fresh login when the persisted p12 is broken even if the token TTL is valid (L25)", async () => {
      let httpCalls = 0;
      const fake = makeFakeHttps(() => {
        httpCalls++;
        return {};
      });
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, noopTimers, fake.fn);
      // TTL 1h in the future BUT an invalid p12 — extractCertsFromP12 throws, so
      // tryPersistedReuse fails and a fresh login must happen (httpCalls > 0).
      client.setPersistedCredentials({
        bearerToken: "stale-tok",
        iotEndpoint: ENDPOINT,
        p12Cert: "AAA=", // invalid → readPkcs12 throws
        p12Pass: "x",
        accountId: "acc-stale",
        accountTopic: "GA/topic-stale",
        tokenExpiresAt: Date.now() + 60 * 60 * 1000,
      });
      await client.connect(
        () => {},
        () => {},
      );
      expect(httpCalls).toBeGreaterThan(0);
    });

    it("actually skips the fresh login (no HTTP) when persisted creds are valid + inside TTL (L25)", async () => {
      let httpCalls = 0;
      const fake = makeFakeHttps(() => {
        httpCalls++;
        return {};
      });
      const fakeMqtt = {
        on: () => fakeMqtt,
        subscribe: (_t: string, _o: unknown, cb: (e: Error | null) => void) => cb(null),
        end: () => undefined,
        removeAllListeners: () => undefined,
        eventNames: () => [],
        listeners: () => [],
        removeListener: () => undefined,
      };
      const client = new GoveeMqttClient(
        "u@example.com",
        "pw",
        mockLog,
        noopTimers,
        fake.fn,
        (() => fakeMqtt) as never,
      );
      // Valid p12 (bypass the P12 parse) + valid TTL → tryPersistedReuse succeeds → the
      // MQTT socket is opened from the cache with NO login/getIotKey HTTP.
      (client as unknown as { extractCertsFromP12: () => unknown }).extractCertsFromP12 = () => ({
        key: "k",
        cert: "c",
        ca: "a",
      });
      client.setPersistedCredentials({
        bearerToken: "tok",
        iotEndpoint: ENDPOINT,
        p12Cert: "AAA=",
        p12Pass: "x",
        accountId: "acc",
        accountTopic: "GA/topic",
        tokenExpiresAt: Date.now() + 60 * 60 * 1000,
      });
      await client.connect(
        () => {},
        () => {},
      );
      expect(httpCalls).toBe(0); // persisted reuse skipped the fresh login entirely
      client.disconnect();
    });

    it("should NOT skip login when persisted token is already expired", async () => {
      let httpCalls = 0;
      const fake = makeFakeHttps(() => {
        httpCalls++;
        return new Error("network");
      });
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, noopTimers, fake.fn);
      // Make the cert VALID so the expiry check is the only thing that can send
      // this through a fresh login — with a broken p12 the test passed even
      // without the TTL guard (reusing an expired token is a 401 storm).
      (client as unknown as { extractCertsFromP12: () => unknown }).extractCertsFromP12 = () => ({
        key: "k",
        cert: "c",
        ca: "a",
      });
      client.setPersistedCredentials({
        bearerToken: "expired-tok",
        iotEndpoint: ENDPOINT,
        p12Cert: "AAA=",
        p12Pass: "x",
        accountId: "acc-exp",
        accountTopic: "GA/topic-exp",
        tokenExpiresAt: Date.now() - 1000, // expired 1s ago
      });
      await client.connect(
        () => {},
        () => {},
      );
      // expired → tryPersistedReuse returns false → fresh login happens
      expect(httpCalls).toBeGreaterThan(0);
    });

    it("setPersistedCredentials(null) drops the cached bundle — the next connect does a fresh login", async () => {
      let httpCalls = 0;
      const fake = makeFakeHttps(() => {
        httpCalls++;
        return new Error("stop after login");
      });
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, noopTimers, fake.fn, (() => ({
        on: () => undefined,
        subscribe: () => undefined,
        end: () => undefined,
        removeAllListeners: () => undefined,
        eventNames: () => [],
        listeners: () => [],
        removeListener: () => undefined,
      })) as never);
      (client as unknown as { extractCertsFromP12: () => unknown }).extractCertsFromP12 = () => ({
        key: "k",
        cert: "c",
        ca: "a",
      });
      client.setPersistedCredentials({
        bearerToken: "tok",
        iotEndpoint: ENDPOINT,
        p12Cert: "AAA=",
        p12Pass: "x",
        accountId: "acc",
        accountTopic: "GA/topic",
        tokenExpiresAt: Date.now() + 60 * 60 * 1000,
      });
      client.setPersistedCredentials(null);
      await client.connect(
        () => {},
        () => {},
      );
      expect(httpCalls).toBe(1); // no cached reuse — a real /login went out
      client.disconnect();
    });
  });

  describe("connect — login response validation", () => {
    it("should treat missing accountId in successful login as failure", async () => {
      const fake = makeFakeHttps(() => ({
        client: {
          // accountId missing
          topic: "GA/account/topic-xyz",
          token: "bearer",
          token_expire_cycle: 3600,
        },
      }));
      const client = new GoveeMqttClient("test@example.com", "secret", mockLog, noopTimers, fake.fn);
      let lastConnectedFlag: boolean | null = null;
      await client.connect(
        () => {},
        connected => {
          lastConnectedFlag = connected;
        },
      );
      expect(lastConnectedFlag).toBe(false);
    });

    it("should treat missing topic in successful login as failure", async () => {
      const fake = makeFakeHttps(() => ({
        client: {
          accountId: "acc",
          // topic missing
          token: "bearer",
          token_expire_cycle: 3600,
        },
      }));
      const client = new GoveeMqttClient("test@example.com", "secret", mockLog, noopTimers, fake.fn);
      let lastConnectedFlag: boolean | null = null;
      await client.connect(
        () => {},
        connected => {
          lastConnectedFlag = connected;
        },
      );
      expect(lastConnectedFlag).toBe(false);
    });
  });

  // The existing suite uses noopTimers (never fires), so the reconnect path
  // inherited from ReconnectingMqttClient was untested. These drive a real
  // backoff timer to prove the cross-cutting wire: connect() catch →
  // scheduleReconnect() → base timer → reconnect() → connect() again.
  describe("reconnect cycle (base scaffolding wiring)", () => {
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

    it("arms a backoff timer after a failed login and re-enters connect() when it fires", async () => {
      const fake = makeFakeHttps(() => new Error("network boom")); // login rejects
      const t = makeCapturingTimers();
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, t.timers, fake.fn);
      await client.connect(
        () => {},
        () => {},
      );
      expect(fake.calls.length).toBe(1); // first login attempt
      expect(t.scheduled.length).toBe(1); // backoff timer armed by the base

      t.scheduled[0](); // fire it → base → reconnect() → connect()
      await new Promise(r => setTimeout(r, 10)); // let the async re-login run
      expect(fake.calls.length).toBe(2); // second login attempt = reconnect proven
      client.disconnect();
    });

    it("does not re-enter connect() when the timer fires after disconnect()", async () => {
      const fake = makeFakeHttps(() => new Error("network boom"));
      const t = makeCapturingTimers();
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, t.timers, fake.fn);
      await client.connect(
        () => {},
        () => {},
      );
      expect(t.scheduled.length).toBe(1);

      client.disconnect(); // disposed = true
      t.scheduled[0](); // stale timer fires
      await new Promise(r => setTimeout(r, 10));
      expect(fake.calls.length).toBe(1); // no second login — disposed guard held
    });
  });

  // The connect→subscribe happy path was previously unreachable in tests (the
  // the P12 parse gates it). Drive login + getIotKey to success, bypass
  // the P12 parse, and inject a fake mqtt client so the connect handler runs —
  // proving the M3 backoff-reset timing symmetrically with the openapi client.
  describe("connect → subscribe backoff timing (M3)", () => {
    function driveToConnected(subscribeErr: Error | null): {
      client: GoveeMqttClient;
      emitConnect: () => void;
      isEnded: () => boolean;
    } {
      const fake = makeFakeHttps((_opts, idx) =>
        idx === 0
          ? { client: { accountId: "acc", topic: "GA/acc/topic", token: "bearer", token_expire_cycle: 3600 } }
          : { data: { endpoint: ENDPOINT, p12: "AAAA", p12Pass: "pw" } },
      );
      const handlers: Record<string, Array<(...a: unknown[]) => void>> = {};
      let ended = false;
      const fakeMqtt = {
        on(ev: string, cb: (...a: unknown[]) => void) {
          (handlers[ev] ??= []).push(cb);
          return fakeMqtt;
        },
        subscribe(_t: string, _o: unknown, cb: (e: Error | null) => void) {
          cb(subscribeErr);
        },
        end() {
          ended = true;
        },
        removeAllListeners() {
          for (const k of Object.keys(handlers)) {
            delete handlers[k];
          }
        },
        eventNames: () => Object.keys(handlers),
        listeners: (ev: string) => handlers[ev] ?? [],
        removeListener(ev: string, cb: (...a: unknown[]) => void) {
          handlers[ev] = (handlers[ev] ?? []).filter(h => h !== cb);
        },
      };
      const client = new GoveeMqttClient(
        "u@example.com",
        "pw",
        mockLog,
        noopTimers,
        fake.fn,
        (() => fakeMqtt) as never,
      );
      // Bypass the PKCS12 parse — not what this test exercises.
      (client as unknown as { extractCertsFromP12: () => unknown }).extractCertsFromP12 = () => ({
        key: "k",
        cert: "c",
        ca: "a",
      });
      return { client, emitConnect: () => (handlers.connect ?? []).forEach(h => h()), isEnded: () => ended };
    }

    it("keeps the backoff counter on a post-CONNACK subscribe failure — no tight relogin loop (M3)", async () => {
      const h = driveToConnected(new Error("policy denied"));
      await h.client.connect(
        () => {},
        () => {},
      );
      // Pretend we have already been backing off (3 prior attempts).
      (h.client as unknown as { reconnectAttempts: number }).reconnectAttempts = 3;
      h.emitConnect(); // CONNACK → subscribe fails → force close
      // The CONNACK alone must NOT reset the backoff — only a full subscribe
      // success does. Otherwise a persistent subscribe failure relogs every
      // ~5-10 s and self-inflicts a Govee rate-limit / account lock.
      expect((h.client as unknown as { reconnectAttempts: number }).reconnectAttempts).toBe(3);
      expect(h.isEnded()).toBe(true); // forced close so the close-handler can reconnect
      h.client.disconnect();
    });

    it("resets the backoff and reports connected only after a successful subscribe (M3)", async () => {
      const h = driveToConnected(null); // subscribe succeeds
      let connFlag: boolean | null = null;
      await h.client.connect(
        () => {},
        c => {
          connFlag = c;
        },
      );
      (h.client as unknown as { reconnectAttempts: number }).reconnectAttempts = 3;
      h.emitConnect(); // CONNACK → subscribe OK → onSubscribed resets + onConnection(true)
      expect((h.client as unknown as { reconnectAttempts: number }).reconnectAttempts).toBe(0);
      expect(connFlag).toBe(true);
      h.client.disconnect();
    });

    it("does not open a TLS socket when the adapter unloads mid-login (L12)", async () => {
      let mqttConnectCalls = 0;
      let disposeOnLogin: (() => void) | null = null;
      const fake = makeFakeHttps((_opts, idx) => {
        if (idx === 0) {
          disposeOnLogin?.(); // adapter unloaded while login was resolving
          return { client: { accountId: "acc", topic: "GA/acc/topic", token: "bearer", token_expire_cycle: 3600 } };
        }
        return { data: { endpoint: ENDPOINT, p12: "AAAA", p12Pass: "pw" } };
      });
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, noopTimers, fake.fn, () => {
        mqttConnectCalls += 1;
        return { on: () => undefined, subscribe: () => undefined, end: () => undefined } as never;
      });
      (client as unknown as { extractCertsFromP12: () => unknown }).extractCertsFromP12 = () => ({
        key: "k",
        cert: "c",
        ca: "a",
      });
      disposeOnLogin = () => client.disconnect();
      await client.connect(
        () => {},
        () => {},
      );
      expect(mqttConnectCalls).toBe(0); // disposed guard bailed before the socket opened
    });
  });

  // Issue #39: an account got 24h-locked by Govee after the adapter fired ~20
  // account logins. Root cause: only AUTH capped the reconnect loop — every
  // other Govee-reaching rejection (rate-limit, account-locked, unexpected)
  // reset the counter and relooped forever. These prove the cap now covers
  // ALL Govee-reaching rejections, while true network failures keep retrying.
  describe("login-storm guard (issue #39)", () => {
    // Counts scheduleReconnect() calls but returns undefined, so `reconnectTimer`
    // stays falsy and never trips the "already armed" guard — otherwise a second
    // connect() in the same tick would no-op instead of re-arming.
    function makeCountingTimers(): { timers: TimerAdapter; count: () => number } {
      let count = 0;
      const timers = {
        setInterval: () => undefined,
        clearInterval: () => {},
        setTimeout: () => {
          count += 1;
          return undefined;
        },
        clearTimeout: () => {},
        delay: () => Promise.resolve(),
      } as never;
      return { timers, count: () => count };
    }
    const exhausted = (c: GoveeMqttClient): boolean =>
      (c as unknown as { reconnectExhausted(): boolean }).reconnectExhausted();
    const failCount = (c: GoveeMqttClient): number => (c as unknown as { authFailCount: number }).authFailCount;

    it("stops reconnecting + fires onLoginBlocked (not onAuthFailed) after 3 rate-limit (429) rejections", async () => {
      const fake = makeFakeHttps(() => ({ status: 429, message: "too many requests" }));
      const t = makeCountingTimers();
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, t.timers, fake.fn);
      let blocked = 0;
      let authFailed = 0;
      client.setOnLoginBlocked(() => blocked++);
      client.setOnAuthFailed(() => authFailed++);
      for (let i = 0; i < 3; i++) {
        await client.connect(
          () => {},
          () => {},
        );
      }
      expect(fake.calls.length).toBe(3); // three real login POSTs went out …
      expect(t.count()).toBe(2); // … the first two armed a reconnect; the 3rd stopped
      expect(exhausted(client)).toBe(true); // reconnect loop halted for good
      expect(blocked).toBe(1); // rate-limit is NOT a bad-credentials problem
      expect(authFailed).toBe(0);
      expect(client.getFailureReason()).toMatch(/retries stopped/i);
      client.disconnect();
    });

    it("stops reconnecting + fires onLoginBlocked after 3 account-locked rejections", async () => {
      // No status field → classifies as UNKNOWN (locked wording, not a 401/403).
      const fake = makeFakeHttps(() => ({ message: "account abnormal — try again later" }));
      const t = makeCountingTimers();
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, t.timers, fake.fn);
      let blocked = 0;
      client.setOnLoginBlocked(() => blocked++);
      for (let i = 0; i < 3; i++) {
        await client.connect(
          () => {},
          () => {},
        );
      }
      expect(t.count()).toBe(2);
      expect(exhausted(client)).toBe(true);
      expect(blocked).toBe(1);
      expect(client.getFailureReason()).toMatch(/retries stopped/i);
      client.disconnect();
    });

    it("keeps retrying on pure network failures — they never reached Govee, so they must not cap", async () => {
      const netErr: Error & { code?: string } = new Error("ECONNREFUSED");
      netErr.code = "ECONNREFUSED";
      const fake = makeFakeHttps(() => netErr);
      const t = makeCountingTimers();
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, t.timers, fake.fn);
      let blocked = 0;
      client.setOnLoginBlocked(() => blocked++);
      for (let i = 0; i < 5; i++) {
        await client.connect(
          () => {},
          () => {},
        );
      }
      expect(t.count()).toBe(5); // every attempt re-armed a reconnect — no cap
      expect(failCount(client)).toBe(0); // network never counts toward the cap
      expect(exhausted(client)).toBe(false); // still allowed to retry
      expect(blocked).toBe(0);
      expect(client.getFailureReason()).toBe("cannot reach Govee servers — will retry");
      client.disconnect();
    });

    it("does not let a network blip between rejections reset the cap (alternating pattern)", async () => {
      const netErr: Error & { code?: string } = new Error("ECONNRESET");
      netErr.code = "ECONNRESET";
      // 429, net, 429, net, 429 → the three 429s must reach the cap even though
      // a network failure sits between each; the counter resets only on success.
      const responses: unknown[] = [
        { status: 429, message: "too many requests" },
        netErr,
        { status: 429, message: "too many requests" },
        netErr,
        { status: 429, message: "too many requests" },
      ];
      const fake = makeFakeHttps((_opts, idx) => responses[idx]);
      const t = makeCountingTimers();
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, t.timers, fake.fn);
      let blocked = 0;
      client.setOnLoginBlocked(() => blocked++);
      for (let i = 0; i < 5; i++) {
        await client.connect(
          () => {},
          () => {},
        );
      }
      expect(failCount(client)).toBe(3); // the three 429s counted; the two network blips did not
      expect(blocked).toBe(1); // the 3rd 429 hit the cap despite the interleaved network errors
      expect(exhausted(client)).toBe(true);
      client.disconnect();
    });

    it("routes bad credentials to onAuthFailed, never to onLoginBlocked", async () => {
      const fake = makeFakeHttps(() => ({ status: 401, message: "wrong password" }));
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, noopTimers, fake.fn);
      let blocked = 0;
      let authFailed = 0;
      client.setOnLoginBlocked(() => blocked++);
      client.setOnAuthFailed(() => authFailed++);
      for (let i = 0; i < 3; i++) {
        await client.connect(
          () => {},
          () => {},
        );
      }
      expect(authFailed).toBe(1);
      expect(blocked).toBe(0);
      expect(client.getFailureReason()).toBe("login rejected — check email/password");
    });

    it("proactive bearer refresh does not fire a login while disconnected (no cap bypass)", async () => {
      const fake = makeFakeHttps(() => ({
        client: { accountId: "a", topic: "GA/t", token: "x", token_expire_cycle: 3600 },
      }));
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, noopTimers, fake.fn);
      // Not connected → the refresh must bail before issuing any /login POST.
      await (client as unknown as { refreshBearerSilently: () => Promise<void> }).refreshBearerSilently();
      expect(fake.calls.length).toBe(0);
    });
  });

  describe("handleMessage (status push parsing)", () => {
    function makeClient(): {
      statuses: unknown[];
      packets: Array<{ device: string; topic: string; payload: unknown }>;
      feed: (obj: unknown, topic?: string) => void;
    } {
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, mockTimers);
      const statuses: unknown[] = [];
      const packets: Array<{ device: string; topic: string; payload: unknown }> = [];
      (client as any).onStatus = (s: unknown) => statuses.push(s);
      (client as any).onPacket = (device: string, topic: string, payload: unknown) =>
        packets.push({ device, topic, payload });
      const feed = (obj: unknown, topic = "GA/acct"): void =>
        (client as any).handleMessage(Buffer.from(JSON.stringify(obj)), topic);
      return { statuses, packets, feed };
    }

    it("emits a status update with validated sku/device/state/op", () => {
      const { statuses, feed } = makeClient();
      feed({ sku: "H61BE", device: "AA:BB", state: { onOff: 1 }, op: { command: [] } });
      expect(statuses).toEqual([{ sku: "H61BE", device: "AA:BB", state: { onOff: 1 }, op: { command: [] } }]);
    });

    it("forwards the packet's transaction stamp — it dates the packet itself, not its arrival", () => {
      const { statuses, feed } = makeClient();
      feed({ sku: "H600D", device: "AA:BB", cmd: "status", transaction: "x_1788603714892008", state: { onOff: 0 } });
      expect(statuses).toEqual([
        {
          sku: "H600D",
          device: "AA:BB",
          cmd: "status",
          state: { onOff: 0 },
          op: undefined,
          transaction: "x_1788603714892008",
        },
      ]);
    });

    it("drops a transaction that is not a string (API boundary)", () => {
      const { statuses, feed } = makeClient();
      feed({ sku: "H600D", device: "AA:BB", cmd: "status", transaction: 42, state: { onOff: 0 } });
      expect((statuses[0] as { transaction?: unknown }).transaction).toBeUndefined();
    });

    it("reads the light's address the account knows — lanInfo.addr, a little-endian number beside op (#13, #42)", () => {
      const { statuses, feed } = makeClient();
      // as recorded in the issue #13 report (H6199, 2026-05-13): 10.2.1.36
      feed({
        sku: "H6199",
        device: "AA:BB",
        cmd: "status",
        op: { command: [] },
        lanInfo: { addr: 604045834, lastTimeStamp: 1778704148 },
      });
      // a report's placeholder, a missing block and a block of the wrong form carry no address
      feed({ sku: "H6199", device: "AA:BB", lanInfo: { addr: "address-local-15", lastTimeStamp: 1791045650 } });
      feed({ sku: "H6199", device: "AA:BB" });
      feed({ sku: "H6199", device: "AA:BB", lanInfo: "10.2.1.36" });
      expect(statuses.map(s => (s as { lanAddress?: string }).lanAddress)).toEqual([
        "10.2.1.36",
        undefined,
        undefined,
        undefined,
      ]);
      expect(statuses.slice(1).every(s => !Object.prototype.hasOwnProperty.call(s, "lanAddress"))).toBe(true);
    });

    it("drops an oversized message before parsing it (SEC-I2)", () => {
      const { statuses, feed } = makeClient();
      // A valid-looking status, padded past the 64 KB guard.
      feed({ sku: "H61BE", device: "AA:BB", state: { onOff: 1 }, op: { command: [] }, _pad: "x".repeat(70 * 1024) });
      expect(statuses).toHaveLength(0); // dropped before JSON.parse — no status update
    });

    it("forwards a packet once, its op.command frames beside the raw envelope — not once per frame", () => {
      // Until 3.2.1 a packet with 13 frames reached the report 13 times, each copy with the whole envelope (#57).
      const { packets, feed } = makeClient();
      const msg = { sku: "H61BE", device: "AA:BB", op: { command: ["aa01", "bb02"] } };
      feed(msg, "GA/topic");
      expect(packets).toEqual([
        { device: "AA:BB", topic: "GA/topic", payload: { hex: "aa01 bb02", rawJson: JSON.stringify(msg) } },
      ]);
    });

    it("forwards a state-only push (no op.command) as one raw-envelope packet", () => {
      const { packets, feed } = makeClient();
      const msg = { sku: "H61BE", device: "AA:BB", state: { brightness: 50 } };
      feed(msg);
      expect(packets).toEqual([{ device: "AA:BB", topic: "GA/acct", payload: { rawJson: JSON.stringify(msg) } }]);
    });

    it("ignores messages without sku/device and invalid JSON", () => {
      const client = new GoveeMqttClient("u@example.com", "pw", mockLog, mockTimers);
      let fired = 0;
      (client as any).onStatus = () => fired++;
      (client as any).onPacket = () => fired++;
      (client as any).handleMessage(Buffer.from(JSON.stringify({ state: { onOff: 1 } })), "t"); // no sku/device
      (client as any).handleMessage(Buffer.from("{ bad"), "t"); // invalid JSON
      expect(fired).toBe(0);
    });
  });

  // The mqtt.js event handlers installed after a successful login were never
  // driven: message → status callback, close → reconnect, error → classified,
  // plus the proactive bearer refresh timer. A fake broker emits them here.
  describe("broker event wiring + bearer refresh", () => {
    function liveClient(
      log: ioBroker.Logger = mockLog,
      tokenCycle: unknown = 3600,
      accountId = "acc",
      declineLaterLogins = false,
      declineBody: Record<string, unknown> = { status: 400, message: "declined" },
    ): {
      client: GoveeMqttClient;
      fake: FakeHttpsRequest;
      fakeMqtt: { connected: boolean };
      emit: (ev: string, ...args: unknown[]) => void;
      scheduled: Array<{ cb: () => void; ms: number }>;
      ends: () => number;
    } {
      // Every login succeeds; the first call is the login of connect(), the
      // IoT key follows it. A later login (refresh/reconnect) answers with a
      // client too, only the very first IoT call differs from a plain login.
      let loginCount = 0;
      const fake = makeFakeHttps(opts =>
        opts.url.includes("/login") && declineLaterLogins && ++loginCount > 1
          ? declineBody
          : opts.url.includes("/login")
            ? {
                client: {
                  accountId,
                  topic: `GA/${accountId}/topic`,
                  token: "bearer",
                  token_expire_cycle: tokenCycle,
                },
              }
            : { data: { endpoint: ENDPOINT, p12: "AAAA", p12Pass: "pw" } },
      );
      let endCount = 0;
      const handlers: Record<string, Array<(...a: unknown[]) => void>> = {};
      const fakeMqtt = {
        connected: false,
        on(ev: string, cb: (...a: unknown[]) => void) {
          (handlers[ev] ??= []).push(cb);
          return fakeMqtt;
        },
        subscribe(_t: string, _o: unknown, cb: (e: Error | null) => void) {
          cb(null);
        },
        end() {
          endCount += 1;
          fakeMqtt.connected = false;
        },
        removeAllListeners() {
          for (const k of Object.keys(handlers)) {
            delete handlers[k];
          }
        },
        eventNames: () => Object.keys(handlers),
        listeners: (ev: string) => handlers[ev] ?? [],
        removeListener(ev: string, cb: (...a: unknown[]) => void) {
          handlers[ev] = (handlers[ev] ?? []).filter(h => h !== cb);
        },
      };
      const scheduled: Array<{ cb: () => void; ms: number }> = [];
      const timers = {
        setInterval: () => undefined,
        clearInterval: () => {},
        setTimeout: (cb: () => void, ms: number) => {
          scheduled.push({ cb, ms });
          return scheduled.length;
        },
        clearTimeout: () => {},
        delay: () => Promise.resolve(),
      } as never;
      const client = new GoveeMqttClient("u@example.com", "pw", log, timers, fake.fn, (() => fakeMqtt) as never);
      (client as unknown as { extractCertsFromP12: () => unknown }).extractCertsFromP12 = () => ({
        key: "k",
        cert: "c",
        ca: "a",
      });
      return {
        client,
        fake,
        fakeMqtt,
        emit: (ev, ...args) => (handlers[ev] ?? []).forEach(h => h(...args)),
        scheduled,
        ends: () => endCount,
      };
    }

    it("a broker message reaches the status callback as a parsed update", async () => {
      const h = liveClient();
      const statuses: unknown[] = [];
      await h.client.connect(
        s => statuses.push(s),
        () => {},
      );
      h.emit("connect");
      h.emit(
        "message",
        "GA/acc/topic",
        Buffer.from(JSON.stringify({ sku: "H61BE", device: "AA:BB", state: { onOff: 1 } })),
      );
      expect(statuses).toEqual([{ sku: "H61BE", device: "AA:BB", state: { onOff: 1 } }]);
      h.client.disconnect();
    });

    it("a broker close reports disconnected and arms the reconnect backoff", async () => {
      const h = liveClient();
      const flags: boolean[] = [];
      await h.client.connect(
        () => {},
        c => flags.push(c),
      );
      h.emit("connect");
      const armedBefore = h.scheduled.length;
      h.emit("close");
      expect(flags).toEqual([true, false]);
      expect(h.scheduled.length).toBe(armedBefore + 1); // one backoff timer
      expect(h.client.getFailureReason()).toBe("cannot reach Govee servers — will retry");
      h.client.disconnect();
    });

    it("a broker error event is classified for the probe / failure reason without a disconnect", async () => {
      const h = liveClient();
      await h.client.connect(
        () => {},
        () => {},
      );
      h.emit("connect");
      h.fakeMqtt.connected = false; // getLastError only answers while not connected
      h.emit("error", Object.assign(new Error("Connection refused: Not authorized"), { code: 5 }));
      expect(h.client.getLastError()?.category).toBe("AUTH");
      h.client.disconnect();
    });

    it("the proactive bearer refresh fires a silent re-login 5 minutes before expiry while connected", async () => {
      const h = liveClient();
      await h.client.connect(
        () => {},
        () => {},
      );
      h.emit("connect");
      // token_expire_cycle 3600 s → refresh armed at 55 min.
      const refresh = h.scheduled.find(s => s.ms > 3_000_000 && s.ms <= 3_300_000);
      expect(refresh, "refresh timer must be armed after a login").toBeDefined();
      const callsBefore = h.fake.calls.length;
      h.fakeMqtt.connected = true;
      refresh!.cb();
      await new Promise(r => setTimeout(r, 10));
      // A silent re-login, then the IoT key for the refreshed bundle.
      expect(h.fake.calls.slice(callsBefore).map(c => c.url.includes("/login"))).toEqual([true, false]);
      expect(h.client.token).toBe("bearer");
      h.client.disconnect();
    });

    // Audit 2026-09-24 H1: the #39 cap counted only rejected logins. Every
    // reconnect after the startup bundle expired — and every reconnect of a
    // first installation — was a full login, without any limit (govee2mqtt
    // #702: an account locked for 24 h by ~6 successful logins per hour).
    it("a reconnect after a fresh login reuses the bundle in memory — no second login", async () => {
      const h = liveClient();
      const tokens: string[] = [];
      await h.client.connect(
        () => {},
        () => {},
        t => tokens.push(t),
      );
      h.emit("connect");
      const logins = (): number => h.fake.calls.filter(c => c.url.includes("/login")).length;
      expect(logins()).toBe(1);
      h.emit("close");
      h.scheduled.at(-1)!.cb(); // the backoff timer fires
      await new Promise(r => setTimeout(r, 10));
      expect(logins()).toBe(1);
      expect(tokens).toEqual(["bearer"]); // the reuse hands over the same bearer — dependents stay quiet
      h.client.disconnect();
    });

    it("a network close before CONNACK keeps the bundle; three in a row or a certificate rejection retire it", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const h = liveClient();
      await h.client.connect(
        () => {},
        () => {},
      );
      h.emit("connect");
      const logins = (): number => h.fake.calls.filter(c => c.url.includes("/login")).length;
      h.emit("close");
      for (let i = 0; i < 3; i++) {
        afterConnectWindow();
        h.scheduled.at(-1)!.cb(); // reuse attempt
        await new Promise(r => setTimeout(r, 5));
        expect(logins(), `reuse attempt ${i + 1} must not log in`).toBe(1);
        h.emit("close"); // closed before any CONNACK — a network failure
      }
      afterConnectWindow();
      h.scheduled.at(-1)!.cb(); // bundle retired after three → fresh login
      await new Promise(r => setTimeout(r, 5));
      expect(logins()).toBe(2);
      // A certificate rejection retires it at once.
      h.emit("connect");
      h.emit("close");
      afterConnectWindow();
      h.scheduled.at(-1)!.cb(); // reuse attempt …
      await new Promise(r => setTimeout(r, 5));
      h.emit("error", Object.assign(new Error("Connection refused: Not authorized"), { code: 5 }));
      h.emit("close"); // … rejected by the broker
      afterConnectWindow();
      h.scheduled.at(-1)!.cb();
      await new Promise(r => setTimeout(r, 5));
      expect(logins()).toBe(3);
      h.client.disconnect();
      vi.useRealTimers();
    });

    it("caps SUCCESSFUL logins per hour — a broker that keeps refusing the certificate cannot loop the login", async () => {
      const warns: string[] = [];
      vi.useFakeTimers({ toFake: ["Date"] });
      const h = liveClient({ ...mockLog, warn: (m: string) => void warns.push(m) });
      await h.client.connect(
        () => {},
        () => {},
      );
      const logins = (): number => h.fake.calls.filter(c => c.url.includes("/login")).length;
      for (let i = 0; i < 12; i++) {
        h.emit("error", Object.assign(new Error("Connection refused: Not authorized"), { code: 5 }));
        h.emit("close");
        afterConnectWindow();
        h.scheduled.at(-1)!.cb();
        await new Promise(r => setTimeout(r, 5));
      }
      expect(logins()).toBe(3);
      expect(h.client.getFailureReason()).toContain("too many logins");
      expect(warns.filter(w => w.includes("pausing logins"))).toHaveLength(1);
      // The pause is one timer to the end of the window, not a tight loop.
      expect(h.scheduled.at(-1)!.ms).toBeGreaterThan(50 * 60 * 1000);
      h.client.disconnect();
      vi.useRealTimers();
    });

    it("a declined silent refresh is scheduled again instead of letting the bearer expire", async () => {
      const h = liveClient(mockLog, 3600, "acc", true);
      await h.client.connect(
        () => {},
        () => {},
      );
      h.emit("connect");
      h.fakeMqtt.connected = true;
      const refresh = h.scheduled.find(s => s.ms > 3_000_000 && s.ms <= 3_300_000)!;
      const before = h.scheduled.length;
      refresh.cb(); // the fake answers the login with a non-client body → declined
      await new Promise(r => setTimeout(r, 10));
      const retry = h.scheduled.slice(before).find(s => s.ms === 5 * 60 * 1000);
      expect(retry, "a declined refresh must arm a retry").toBeDefined();
      h.client.disconnect();
    });

    it("every rejected silent refresh counts on the #39 cap — the third stops it and tells the user (3.1.0)", async () => {
      const warns: string[] = [];
      const log = { ...mockLog, warn: (m: string) => warns.push(m) } as ioBroker.Logger;
      const h = liveClient(log, 3600, "acc", true, { status: 401, message: "wrong password" });
      // An open window: this test is about the reject cap, not the login window.
      h.client.useLoginWindow({ waitMs: () => 0, note: () => {} } as unknown as LoginWindow);
      let authFailed = 0;
      h.client.setOnAuthFailed(() => authFailed++);
      await h.client.connect(
        () => {},
        () => {},
      );
      h.emit("connect"); // subscribed → cap counter at 0
      h.fakeMqtt.connected = true;
      const logins = (): number => h.fake.calls.filter(c => c.url.includes("/login")).length;
      for (let i = 0; i < 3; i++) {
        h.client.requestBearerRefresh();
        await new Promise(r => setTimeout(r, 10));
      }
      expect(logins()).toBe(4);
      expect(authFailed).toBe(1);
      // ONE warning for the rejection, the repeats go to debug.
      expect(warns.filter(w => w.includes("MQTT bearer refresh rejected: Login failed: wrong password"))).toHaveLength(
        1,
      );
      h.client.requestBearerRefresh();
      await new Promise(r => setTimeout(r, 10));
      expect(logins(), "after the cap no refresh reaches Govee's login").toBe(4);
      h.client.disconnect();
    });

    it("a refresh Govee answers with 454 asks for the code and does not try again by itself", async () => {
      const h = liveClient(mockLog, 3600, "acc", true, { status: 454, message: "" });
      const reasons: string[] = [];
      h.client.setOnVerificationFailed(r => reasons.push(r));
      await h.client.connect(
        () => {},
        () => {},
      );
      h.emit("connect");
      h.fakeMqtt.connected = true;
      const before = h.scheduled.length;
      h.client.requestBearerRefresh();
      await new Promise(r => setTimeout(r, 10));
      expect(reasons).toEqual(["pending"]);
      expect(h.scheduled.slice(before).some(t => t.ms === 5 * 60 * 1000)).toBe(false);
      h.client.disconnect();
    });

    it("a bundle reused inside its last five minutes still gets a refresh", async () => {
      const h = liveClient();
      h.client.setPersistedCredentials({
        bearerToken: "b",
        iotEndpoint: ENDPOINT,
        p12Cert: "AAA=",
        p12Pass: "x",
        accountId: "acc",
        accountTopic: "GA/acc/topic",
        tokenExpiresAt: Date.now() + 2 * 60 * 1000,
      });
      await h.client.connect(
        () => {},
        () => {},
      );
      expect(h.fake.calls).toHaveLength(0); // reused, no login
      expect(h.scheduled.some(s => s.ms >= 60_000 && s.ms <= 90_000)).toBe(true);
      h.client.disconnect();
    });

    it("a token lifetime too large for a timer, or not a number, never throws and is bounded", async () => {
      for (const cycle of [1e10, "soon", -5]) {
        const h = liveClient(undefined, cycle);
        await expect(
          h.client.connect(
            () => {},
            () => {},
          ),
        ).resolves.toBeUndefined();
        const refresh = h.scheduled.at(-1)!;
        expect(refresh.ms).toBeLessThanOrEqual(7 * 24 * 60 * 60 * 1000);
        expect(h.client.getFailureReason()).toBeNull(); // no failure recorded
        h.client.disconnect();
      }
    });

    it("ends the previous broker client before a reconnect replaces it — on the reuse and on the login path", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const h = liveClient();
      await h.client.connect(
        () => {},
        () => {},
      );
      let endsBefore = h.ends();
      afterConnectWindow();
      await h.client.connect(
        () => {},
        () => {},
      ); // reuse path (bundle in memory)
      expect(h.ends()).toBe(endsBefore + 1);
      h.client.setPersistedCredentials(null);
      endsBefore = h.ends();
      afterConnectWindow();
      await h.client.connect(
        () => {},
        () => {},
      ); // fresh login path
      expect(h.ends()).toBe(endsBefore + 1);
      h.client.disconnect();
      vi.useRealTimers();
    });

    it("reads sku/device from `state` when the envelope carries none (govee2mqtt iot.rs)", async () => {
      const h = liveClient();
      const statuses: Array<{ sku: string; device: string }> = [];
      await h.client.connect(
        s => statuses.push(s),
        () => {},
      );
      h.emit(
        "message",
        "GA/acc/topic",
        Buffer.from(JSON.stringify({ state: { sku: "H6199", device: "AA:CC", onOff: 1 } })),
      );
      expect(statuses[0]).toMatchObject({ sku: "H6199", device: "AA:CC" });
      h.client.disconnect();
    });

    it("a throwing status handler is not a parse error — and the packet still reaches the report", async () => {
      const debugs: string[] = [];
      const h = liveClient({ ...mockLog, debug: (m: string) => void debugs.push(m) });
      const packets: string[] = [];
      h.client.setPacketHook(dev => packets.push(dev));
      await h.client.connect(
        () => {
          throw new Error("handler broke");
        },
        () => {},
      );
      h.emit("message", "GA/acc/topic", Buffer.from(JSON.stringify({ sku: "H61BE", device: "AA:BB", state: {} })));
      expect(packets).toEqual(["AA:BB"]);
      expect(debugs.some(d => d.includes("Failed to parse"))).toBe(false);
      expect(debugs.some(d => d.includes("status handler failed: handler broke"))).toBe(true);
      h.client.disconnect();
    });

    it("keeps the account id and the account topic out of every log line", async () => {
      const lines: string[] = [];
      const collect = (m: string): void => void lines.push(m);
      const h = liveClient({ ...mockLog, debug: collect, info: collect, warn: collect }, 3600, "12345678901");
      await h.client.connect(
        () => {},
        () => {},
      );
      h.emit("connect");
      h.emit("close");
      h.scheduled.at(-1)!.cb();
      await new Promise(r => setTimeout(r, 5));
      h.emit("connect");
      const all = lines.join("\n");
      expect(all).toContain("MQTT connected");
      expect(all).not.toContain("12345678901");
      h.client.disconnect();
    });

    it("requestBearerRefresh logs in again even while the broker is down (App API answered 401)", async () => {
      const h = liveClient();
      await h.client.connect(
        () => {},
        () => {},
      );
      const logins = (): number => h.fake.calls.filter(c => c.url.includes("/login")).length;
      h.client.requestBearerRefresh();
      await new Promise(r => setTimeout(r, 10));
      expect(logins()).toBe(2);
      h.client.disconnect();
    });

    it("a refresh respects the login window, and a second trigger while one runs does not log in twice", async () => {
      const h = liveClient();
      await h.client.connect(
        () => {},
        () => {},
      );
      const logins = (): number => h.fake.calls.filter(c => c.url.includes("/login")).length;
      h.client.requestBearerRefresh();
      h.client.requestBearerRefresh(); // still running → ignored
      await new Promise(r => setTimeout(r, 10));
      expect(logins()).toBe(2);
      h.client.requestBearerRefresh();
      await new Promise(r => setTimeout(r, 10));
      expect(logins()).toBe(3); // window full now (3 per hour)
      const before = h.scheduled.length;
      h.client.requestBearerRefresh();
      await new Promise(r => setTimeout(r, 10));
      expect(logins()).toBe(3);
      expect(h.scheduled.slice(before).some(t => t.ms > 50 * 60 * 1000)).toBe(true); // retried when the window has room
      h.client.disconnect();
    });

    it("a refresh whose IoT-key call fails keeps the certificate and stores the NEW bearer", async () => {
      const bundles: Array<{ bearerToken: string; iotEndpoint: string }> = [];
      let iotCalls = 0;
      const h = liveClient();
      h.client.setOnCredentialsRefresh(b => bundles.push(b));
      await h.client.connect(
        () => {},
        () => {},
      );
      // From here on the IoT key fails.
      (h.client as unknown as { httpsRequestImpl: unknown }).httpsRequestImpl = (opts: { url: string }) => {
        if (!opts.url.includes("/login")) {
          iotCalls += 1;
          return Promise.reject(new Error("iot key down"));
        }
        return Promise.resolve({
          value: { client: { accountId: "acc", topic: "GA/acc/topic", token: "fresh", token_expire_cycle: 3600 } },
          statusCode: 200,
        });
      };
      h.client.requestBearerRefresh();
      await new Promise(r => setTimeout(r, 10));
      expect(iotCalls).toBe(1);
      expect(bundles.at(-1)).toMatchObject({ bearerToken: "fresh", iotEndpoint: ENDPOINT });
      h.client.disconnect();
    });

    it("a refresh that finishes after the adapter stopped arms no new timer", async () => {
      const h = liveClient(mockLog, 3600, "acc", true); // the refresh login is declined → would re-arm
      await h.client.connect(
        () => {},
        () => {},
      );
      h.client.requestBearerRefresh();
      h.client.disconnect();
      const before = h.scheduled.length;
      await new Promise(r => setTimeout(r, 10));
      expect(h.scheduled.length).toBe(before);
    });

    it("hands a packet's BLE frames to the report once — and nothing that is not a frame", async () => {
      const h = liveClient();
      const frames: Array<string | undefined> = [];
      h.client.setPacketHook((_dev, _topic, payload) => frames.push(payload.hex));
      await h.client.connect(
        () => {},
        () => {},
      );
      h.emit(
        "message",
        "GA/acc/topic",
        Buffer.from(JSON.stringify({ sku: "H6076", device: "AA:BB", op: { command: ["qqUB", 7, "", null, "qqUC"] } })),
      );
      expect(frames).toEqual(["qqUB qqUC"]);
      h.client.disconnect();
    });

    it("no silent refresh after the #39 reject cap or after the adapter stopped — both would reach Govee's login", async () => {
      const h = liveClient();
      await h.client.connect(
        () => {},
        () => {},
      );
      const logins = (): number => h.fake.calls.filter(c => c.url.includes("/login")).length;
      (h.client as unknown as { authFailCount: number }).authFailCount = 3; // cap reached
      h.client.requestBearerRefresh();
      await new Promise(r => setTimeout(r, 10));
      expect(logins()).toBe(1);
      (h.client as unknown as { authFailCount: number }).authFailCount = 0;
      h.client.disconnect();
      h.client.requestBearerRefresh();
      await new Promise(r => setTimeout(r, 10));
      expect(logins()).toBe(1);
    });
  });
});

describe("classifyLoginResponse — Govee's numeric answer, read in ONE place", () => {
  it.each([
    [{ status: 455, message: "" }, false, "VERIFICATION_FAILED", undefined],
    [{ status: 454, message: "" }, true, "VERIFICATION_FAILED", undefined],
    [{ status: 454, message: "" }, false, "VERIFICATION_PENDING", undefined],
    [{ status: 429, message: "" }, false, "RATE_LIMIT", undefined],
    [{ status: 400, message: "Too frequent requests" }, false, "RATE_LIMIT", undefined],
    [{ status: 451, message: "" }, false, "AUTH", "emailNotRegistered"],
    [{ status: 400, message: "Email is not registered" }, false, "AUTH", "emailNotRegistered"],
    [{ status: 401, message: "" }, false, "AUTH", undefined],
    [{ status: 400, message: "wrong password" }, false, "AUTH", undefined],
    [{ status: 400, message: "account abnormal" }, false, "UNKNOWN", "accountLocked"],
    [{ status: 500, message: "maintenance" }, false, "UNKNOWN", undefined],
    [{ status: "x", message: 42 }, false, "UNKNOWN", undefined],
  ])("%j (code sent: %s) → %s / %s", (resp, codeWasSent, category, reason) => {
    const v = classifyLoginResponse(resp as never, codeWasSent);
    expect(v.category).toBe(category);
    expect(v.reason).toBe(reason);
  });

  it("a Govee message that reads like a sub-case never changes the category of a numeric answer", () => {
    // 454 wins over a text that looks like a rate limit
    expect(classifyLoginResponse({ status: 454, message: "too many requests" }, false).category).toBe(
      "VERIFICATION_PENDING",
    );
  });
});

describe("LoginWindow — one per account, shared by the live client and the probe (3.1.0)", () => {
  it("a probe on a full window sends no login and reports the adapter's own pause with the time", async () => {
    const window = new LoginWindow();
    const now = Date.now();
    window.note(now);
    window.note(now);
    window.note(now);
    const fake = makeFakeHttps(() => ({ client: { accountId: "a", topic: "GA/a", token: "t" } }));
    const probe = new GoveeMqttClient("u@example.com", "pw", mockLog, noopTimers, fake.fn);
    probe.enableProbeMode();
    probe.useLoginWindow(window);
    await probe.connect(
      () => {},
      () => {},
    );
    expect(fake.calls).toHaveLength(0);
    const err = probe.getLastError();
    expect(err?.category).toBe("RATE_LIMIT");
    expect(err?.reason).toBe("loginWindowFull");
    // The time travels as a number — the card formats it for the viewer (audit DRY-13).
    expect(err?.retryAt).toBeGreaterThan(Date.now());
    probe.disconnect();
  });

  it("a window counts logins for an hour and then has room again", () => {
    const window = new LoginWindow();
    window.note(0);
    window.note(1000);
    window.note(2000);
    expect(window.waitMs(3000)).toBe(60 * 60 * 1000 - 3000);
    expect(window.waitMs(60 * 60 * 1000)).toBe(0);
  });
});

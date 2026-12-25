// The limit of the account login (api-limits.json, GV-08) end to end: the real account client, the real call gate and
// the real memory file; only the request itself is played.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallGate } from "./call-gate";
import { ACCOUNT_LOGIN, GoveeMqttClient } from "./govee-mqtt-client";
import { deriveGoveeClientId } from "./govee-constants";
import type * as httpClient from "./http-client";
import { httpsRequest } from "./http-client";
import { LIMIT_MEMORY_FILE, loadLimitMemory, saveLimitMemory } from "./limit-memory";
import type { TimerAdapter } from "./types";
import { mockLog } from "../../test/test-helpers";

vi.mock("./http-client", async importOriginal => ({
  ...(await importOriginal<typeof httpClient>()),
  httpsRequest: vi.fn(),
}));

const HOUR = 3_600_000;
const MAIL = "user@example.com";
const request = vi.mocked(httpsRequest);
const logins = (): number => request.mock.calls.filter(([o]) => o.url.endsWith("/account/v2/login")).length;

/** Govee's answer to a wrong password — it reached Govee and leaves no session behind. */
const rejected = (): Promise<never> =>
  Promise.resolve({ value: { status: 401, message: "wrong password" }, statusCode: 200 } as never);
/** The error http-client.ts raises for a request that never left this host. */
const neverSent = (): Promise<never> =>
  Promise.reject(
    Object.assign(new Error("getaddrinfo ENOTFOUND app2.govee.com"), { code: "ENOTFOUND", neverSent: true }),
  );
/** A request that went out and got no answer. */
const timedOut = (): Promise<never> =>
  Promise.reject(Object.assign(new Error("Timeout after 15000ms"), { code: "ETIMEDOUT" }));

// One process of the instance: its gate, with what the previous process left in the data folder.
function processOf(dataDir: string): { gate: CallGate; waited: number[]; stop: () => Promise<void> } {
  const waited: number[] = [];
  const gate = new CallGate(ms => {
    waited.push(ms);
    vi.setSystemTime(Date.now() + ms);
    return Promise.resolve();
  });
  gate.remember(loadLimitMemory(dataDir).gate ?? {});
  return {
    gate,
    waited,
    stop: () => {
      gate.close();
      return saveLimitMemory(dataDir, { gate: gate.memory() });
    },
  };
}

// One "Test login" of the connection card — the client logs in once and tells what came of it.
async function testLogin(gate: CallGate, email = MAIL): Promise<ReturnType<GoveeMqttClient["getLastError"]>> {
  const timers = {
    setInterval: () => undefined,
    clearInterval: () => undefined,
    setTimeout: () => undefined,
    clearTimeout: () => undefined,
    delay: () => Promise.resolve(),
  } as unknown as TimerAdapter;
  const client = new GoveeMqttClient(email, "pw", mockLog, timers, gate.https());
  client.enableProbeMode();
  client.setLoginWait(account => gate.waitMs(ACCOUNT_LOGIN, "app2.govee.com", account));
  await client.connect(
    () => undefined,
    () => undefined,
  );
  const error = client.getLastError();
  client.disconnect();
  return error;
}

describe("the account login keeps its declared limit: 3 an hour and account", () => {
  let dataDir: string;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_790_000_000_000 });
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "govee-login-limit-"));
    request.mockReset();
  });
  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it("three logins, a restart: the fourth does not go out within the hour, and says from when it works again", async () => {
    request.mockImplementation(rejected);
    const start = Date.now();
    const before = processOf(dataDir);
    for (let i = 0; i < 3; i++) {
      expect((await testLogin(before.gate))?.category).toBe("AUTH");
    }
    expect(logins()).toBe(3);
    await before.stop();

    vi.setSystemTime(start + 10_000);
    const after = processOf(dataDir);
    expect(await testLogin(after.gate)).toMatchObject({
      category: "RATE_LIMIT",
      reason: "loginWindowFull",
      retryAt: start + HOUR,
    });
    vi.setSystemTime(start + HOUR - 1);
    expect((await testLogin(after.gate))?.reason).toBe("loginWindowFull");
    expect(logins()).toBe(3);
    expect(after.waited, "nothing waits silently at the gate").toEqual([]);

    vi.setSystemTime(start + HOUR);
    expect((await testLogin(after.gate))?.category).toBe("AUTH");
    expect(logins()).toBe(4);
  });

  it("three logins that never reached Govee cost nothing — the next goes out at once", async () => {
    request.mockImplementation(neverSent);
    const { gate, waited } = processOf(dataDir);
    for (let i = 0; i < 3; i++) {
      expect((await testLogin(gate))?.category).toBe("NETWORK");
    }
    request.mockImplementation(rejected);
    expect((await testLogin(gate))?.category).toBe("AUTH");
    expect(logins()).toBe(4);
    expect(waited).toEqual([]);
  });

  it("a login that went out and got no answer counts", async () => {
    request.mockImplementation(timedOut);
    const { gate } = processOf(dataDir);
    for (let i = 0; i < 3; i++) {
      expect((await testLogin(gate))?.category).toBe("TIMEOUT");
    }
    expect((await testLogin(gate))?.reason).toBe("loginWindowFull");
    expect(logins()).toBe(3);
  });

  it("two accounts keep a window each, and the file names neither e-mail", async () => {
    const other = "Second.User@example.com";
    request.mockImplementation(rejected);
    const { gate, waited, stop } = processOf(dataDir);
    for (let i = 0; i < 3; i++) {
      await testLogin(gate);
    }
    expect((await testLogin(gate))?.reason).toBe("loginWindowFull");
    expect((await testLogin(gate, other))?.category).toBe("AUTH");
    expect(logins()).toBe(4);
    expect(waited).toEqual([]);

    await stop();
    const file = fs.readFileSync(path.join(dataDir, LIMIT_MEMORY_FILE), "utf8");
    expect(file.toLowerCase()).not.toContain("example.com");
    const lanes = Object.keys(loadLimitMemory(dataDir).gate ?? {}).filter(key => key.startsWith(ACCOUNT_LOGIN.name));
    expect(lanes.sort()).toEqual(
      [MAIL, other].map(mail => `${ACCOUNT_LOGIN.name}|0|account ${deriveGoveeClientId(mail)}`).sort(),
    );
  });
});

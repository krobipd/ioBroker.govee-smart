/* global describe, it, before, after */
"use strict";
// Generates the adapter's complete object inventory from fixtures and proves that
// an update reaches every object of an existing installation.
//
// Suite 1 "object inventory": start the adapter in the throwaway js-controller,
//   drive it with fixtures covering EVERY device type the adapter supports
//   (feedFixtures), then dump every <adapter>.0.* object to
//   test/objects.inventory.json in the ioBroker object-structure bot's format.
// Suite 2 "upgrade from the previous release" (only when INVENTORY_PREVIOUS is
//   set — pre-release.py exports the last tag's inventory): seed the previous
//   objects BEFORE start, start, feed, then assert that every object carries the
//   current common (every field) and object type, and that removed objects are gone.
// Suite "counterpart gone and back" (round 87): cut every counterpart, hold, bring it
//   back — the adapter shows it in OUTAGE_SHOWN, deletes and writes no object, changes
//   no other value (round 96), and logs nothing above debug.
// Suite "a name that is the adapter's own" (round 87): a device named `info` (feedReservedNames)
//   leaves `info` and everything below it as a fresh installation has it.
// Suites "chosen network address" / "missing network address" (round 87, only with a
//   `type: "ip"` field): the chosen address is the only one used and strangers get no
//   answer; a missing one falls back to every address with exactly one warning.
// Suite "diagnostics report" (round 97, only with a report): every device's report asked for the way the admin
//   card asks — no datapoint, no value and no file for a report, and no live read of an unconnected device.
//
// govee-smart: the fixtures are a fake Govee cloud (OpenAPI REST + the internal app API,
// test/fixtures/inventory/govee-cloud.json — an account holding EVERY device kind the adapter
// supports, not just the maintainer's own) and a fake LAN light answering real UDP on loopback.
// The adapter reaches the fake cloud through test/inventory-https-hook.cjs (every Govee host is a
// constant in the clients; the hook, loaded into the adapter process, routes them to loopback).
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert");
const dgram = require("node:dgram");
const http = require("node:http");
const tls = require("node:tls");
const crypto = require("node:crypto");
const { tests } = require("@iobroker/testing");
// Round 165: every wait of this file through the master's one helper — each is its own line in the D06 protocol
const { waitWindow } = require("./fleet-suites.js");
// Round 165: the hook waitForAdapterWork through the master's measurement — every call, this file's suites' and the
// master's, is one "work-wait" line of the D06 protocol with its seconds
const { workWaitOf } = require("./fleet-suites.js");
// Round 165: the run's records through the master's one reader (readCalls) — D06 per suite sees which suite reads an
// earlier one's
const { recordLines } = require("./fleet-suites.js");

const ADAPTER_DIR = path.join(__dirname, "..");
const ADAPTER = require(path.join(ADAPTER_DIR, "io-package.json")).common.name;
const NS = `${ADAPTER}.0.`;
// An object is written at most three times in one start: created, its name refreshed, enriched once after
// discovery. More is churn — every write goes to the database and to every subscriber (round 60, measured
// 2026-09-28 over the fleet: 1-3 everywhere, 251 for an object whose stored key flipped on every resync).
const MAX_OBJECT_WRITES = 3;
const INVENTORY = path.join(__dirname, "objects.inventory.json");
// Value dumps for the readable-values judge (`iobroker-adapter-checks values`, gate D08 + CI job): the states
// after the fixture run, and the objects once more from a run in a second system language. Generated, not
// committed (.gitignore) — timestamps and counters would make a golden file drift on every run.
const STATES_INVENTORY = path.join(__dirname, "states.inventory.json");
const OBJECTS_SECOND_LANGUAGE = path.join(__dirname, "objects.inventory.de.json");
const FIRST_LANGUAGE = "en";
const SECOND_LANGUAGE = "de";
const VOLATILE = ["ts", "from", "user", "acl"];
// Key order carries no meaning in an ioBroker object: extendObject keeps the key order an existing
// object already has, while adapter-core's I18n.getTranslatedObject builds its own — the same eleven
// texts in another order are the same name. Arrays keep their order.
const canonical = v =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map(k => [k, x[k]]),
        )
      : x,
  );
// How long the upgrade suite keeps watching after its verdict: a write in that window means the wait ended before
// the adapter did (round 61, measured 2026-09-29 over the fleet: none in 10 s at HEAD; parcelapp's old wait judged
// 5 ms before the first of 187 writes).
const SETTLE_MS = 10000;
const INSTANCE_OBJECTS = new Set(
  (require(path.join(ADAPTER_DIR, "io-package.json")).instanceObjects ?? []).map(o => `${NS}${o._id}`),
);
// Round 62: every adapter start loads test/resource-probe.js (fleet master) FIRST; at its exit it records what the
// adapter or one of its libraries left open after onUnload, and the run fails on any of it (the after() at the end).
const RESOURCE_PROBE = path.join(__dirname, "resource-probe.js");
// Round 165: inside the run folder of werkbank-run.py, cleared with the run — a run ended from outside never reaches the
// after() below (measured 2026-10-31: 33 probe folders of four adapters in the temp); the CI throws its runner away
const RESOURCE_DIR = fs.mkdtempSync(
  path.join(process.env.KROBI_RUN_DIR || require("node:os").tmpdir(), `${ADAPTER}-resources-`),
);
// Round 62: the adapter's read-only states (`common.write: false`) — only the adapter writes them, so it compares them
// in memory; a database read of one in the quiet window after the verdict is a finding, and so is a single read of one at
// any time (Round 77) — the start fills the memory with one bulk getStatesAsync.
const READ_ONLY = new Set();
/**
 * The environment of every adapter start: the resource probe first, then the adapter's fixture hooks (FIXTURE_HOOKS,
 * round 113), its pacing hooks (PACING_HOOKS, round 123) unless the installation is one the limit tests judge, then the
 * fleet hooks of this start — NETWORK_HOOK always last. countThisInstallation (right after clearInstanceData in the three
 * limit suites, and in the press installations of test/fleet-suites.js) marks such an installation: `<time>.counted` next
 * to its `<time>.install`.
 *
 * @param {...string} hooks the fleet hooks of this start (none, or NETWORK_HOOK)
 */
// Round 123: true while a suite runs whose installation the limit tests judge (`a restart right after the start`,
// `one counterpart hangs`, `one counterpart hangs mid-run` — countThisInstallation, their after() ends it; round 171: the
// press installations of test/fleet-suites.js, stopCounting ends them).
let counting = false;
function adapterEnv(...hooks) {
  // round 123: a judged installation runs at the adapter's own pace (no PACING_HOOKS) and tells the fixture hooks so
  // (INVENTORY_COUNTED: a fixture hook may serve a smaller account there); every other suite keeps both
  return {
    NODE_OPTIONS: [RESOURCE_PROBE, ...FIXTURE_HOOKS, ...(counting ? [] : PACING_HOOKS), ...hooks]
      .map(file => `--require ${file}`)
      .join(" "),
    RESOURCE_PROBE_DIR: RESOURCE_DIR,
    RESOURCE_PROBE_NS: NS,
    ...(counting ? { INVENTORY_COUNTED: "1" } : {}),
  };
}
function countThisInstallation() {
  counting = true;
  fs.writeFileSync(path.join(RESOURCE_DIR, `${Date.now()}.counted`), "");
}
function stopCounting() {
  counting = false;
}
// govee-smart: the https hook routes every Govee host to the fake cloud on this port. The harness hands the
// mocha process's environment to the adapter process (`env: { ...process.env, ...env }`, @iobroker/testing 6.2.2).
const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "inventory", "govee-cloud.json"), "utf8"));
const FIXTURE_PORT = 18099;
process.env.GOVEE_FIXTURE_PORT = String(FIXTURE_PORT);
// govee-smart: both MQTT brokers — Govee's Cloud-events broker and the account's AWS IoT endpoint from the IoT-key
// answer — are the fixture broker on this port (the https hook routes their hosts here). Its certificate names both
// hosts and is issued by the fixture's own CA, which the hook hands to the clients: certificate and host name are still
// checked, against the fixture.
const FIXTURE_MQTT_PORT = 18883;
const ACCOUNT_TOPIC = "GA/fixture-account"; // the topic the account's devices report on
const FIXTURE_IOT_ENDPOINT = "a1fixture2govee-ats.iot.eu-central-1.amazonaws.com";
const FIXTURE_TLS = makeFixtureTls();
process.env.GOVEE_FIXTURE_MQTT_PORT = String(FIXTURE_MQTT_PORT);
process.env.GOVEE_FIXTURE_MQTT_CA = FIXTURE_TLS.caFile;
const LAN_LISTEN_PORT = 4002; // where the adapter listens for device replies
const LAN_COMMAND_PORT = 4003; // where devices listen for adapter commands
const LAN_SCAN_PORT = 4001; // where devices answer the adapter's discovery scan
const LAN_DEVICE = { sku: "H6172", device: "AA:BB:CC:DD:EE:FF:00:01" };

// Round 87 (krobi 2026-10-02 23:26): the suite "counterpart gone and back" cuts every counterpart with
// test/network-hook.js (fleet master), the LAST hook of its starts; the switch is on while OUTAGE_FLAG exists.
const NETWORK_HOOK = path.join(__dirname, "network-hook.js");
const OUTAGE_FLAG = path.join(RESOURCE_DIR, "outage");
// How long the adapter may take to show the outage, and to show the return.
const OUTAGE_DEADLINE_MS = 300000;
// Once the adapter shows the outage, every counterpart stays gone at least this long and at least as long again as the
// adapter took to show it — several of its own cycles, so a deletion after N missed cycles falls inside the window.
const OUTAGE_HOLD_MS = 30000;
// Round 100 (krobi 2026-10-07 10:12: one device never blocks another): while HANG_FLAG names a host, the network hook lets
// that one counterpart hang — it takes nothing and answers nothing. How long the other counterparts may take to be reached.
const HANG_FLAG = path.join(RESOURCE_DIR, "hang");
// Round 104 (GV-28): how long a start with a taken port may take to stop with an error or to talk to something else.
const TAKEN_WINDOW_MS = 60000;
const HANG_DEADLINE_MS = 120000;
// Round 107 (W100-5): how long the adapter talks to its counterparts undisturbed before one of them begins to hang — long
// enough for its own rhythm to show (a cadence seen only in the start burst is no rhythm).
const HANG_WARMUP_MS = 90000;
// Round 113 (the limits count each installation on its own — two quick starts of one installation still count together):
// how long the suite "a restart right after the start" waits at most for the restarted process to fall quiet.
const RESTART_QUIET_DEADLINE_MS = 120000;
// Round 100 (krobi 2026-10-07 10:14: API limits are defined in the adapter and checked): the one place the adapter defines
// the limits of every counterpart it calls — it imports the file itself, and the suite counts every call against it.
const API_LIMITS = path.join(ADAPTER_DIR, "src", "lib", "api-limits.json");
// Round 101 (krobi 2026-10-07 15:54, GV-13 as the fleet rule: never `ack: true` unless the device confirmed): how long
// after the last command the suite waits — no counterpart answers in that time, so no command may be confirmed.
const COMMAND_WINDOW_MS = 30000;
// Round 87 (krobi 2026-10-03 00:27, 11:38): the address the user picks in the instance settings (jsonConfig `type: "ip"`)
// is the only one the adapter listens, sends and connects on — the cloud included; one the host does not carry falls back
// to every address with exactly one warning. ADDRESS_KEY is the native key of that field, undefined where the adapter
// offers no choice; CHOSEN_ADDRESS is 127.0.0.1 — every machine carries it and no adapter takes it by itself, and a chosen
// address the host carries is the only one, loopback included (round 182; until then the first non-internal IPv4, which
// an adapter without a choice takes too); LAN_ADDRESS the first non-internal IPv4 of this machine — in a suite without a
// chosen address where a fixture reaches the adapter like a device of the network, in the suite "chosen network address"
// where a client of another network asks from; MISSING_ADDRESS one no machine carries (TEST-NET-1, RFC 5737).
const ADDRESS_KEY = (() => {
  const file = path.join(ADAPTER_DIR, "admin", "jsonConfig.json");
  const find = node => {
    for (const [key, value] of Object.entries(node?.items ?? {})) {
      if (value?.type === "ip") {
        return key;
      }
      const inner = find(value);
      if (inner) {
        return inner;
      }
    }
    return undefined;
  };
  return fs.existsSync(file) ? find(JSON.parse(fs.readFileSync(file, "utf8"))) : undefined;
})();
const CHOSEN_ADDRESS = "127.0.0.1";
const LAN_ADDRESS = Object.values(require("node:os").networkInterfaces())
  .flatMap(list => list ?? [])
  .find(i => i.family === "IPv4" && !i.internal)?.address;
const MISSING_ADDRESS = "192.0.2.1";
// every address this host carries — an address chosen among them is the only one the adapter listens on
const HOST_ADDRESSES = new Set(
  Object.values(require("node:os").networkInterfaces())
    .flatMap(list => list ?? [])
    .map(i => i.address),
);
// Round 97 (krobi 2026-10-06 19:07–19:14, page "Diagnosebericht — Flottenstandard"): an adapter with a diagnostics
// report carries the fleet master src/lib/diagnostics/report-jobs.ts; the card asks every REPORT_POLL_MS whether a
// started report is done, and gives up after REPORT_DEADLINE_MS.
const DIAGNOSTICS_REPORT = fs.existsSync(path.join(ADAPTER_DIR, "src", "lib", "diagnostics", "report-jobs.ts"));
const REPORT_POLL_MS = 2000;
const REPORT_DEADLINE_MS = 180000;

/**
 * @typedef {object} WriteWatch what watchObjectWrites returns
 * @property {Map<string, number>} writes the adapter's object writes per id in this start
 * @property {Map<string, number>} peak the most writes of one id in one start
 * @property {string[]} unchanged the ids the adapter rewrote without a change
 * @property {string[]} deleted the ids deleted
 * @property {Array<[string, number]>} times every object write of the adapter with its time
 * @property {string[]} unchangedStates the states the adapter rewrote without a change
 * @property {Map<string, string>} firstStates the first value the adapter wrote to each state in this suite (round 189)
 * @property {() => void} newStart begins the per-start counts again (playControllerRestarts)
 */

/**
 * Every object write of the adapter in this suite, and which of them changed nothing (round 61). An unchanged
 * rewrite still goes to the database and to every subscriber — the adapter writes only what differs. The FIRST
 * write of an `instanceObjects` entry is js-controller's own (`_createInstancesObjects` extends every entry before
 * `onReady`, 7.2.2) and not the adapter's choice. Called as the suite's first await, so the start is watched from
 * its first write; the known content comes from the database, a seed included.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function watchObjectWrites(harness) {
  /** @type {WriteWatch} */
  const watch = {
    writes: new Map(),
    peak: new Map(),
    unchanged: [],
    deleted: [],
    times: [],
    unchangedStates: [],
    // Round 189 (R189-32): kept over a restart — the first write of the suite is what a move carried
    firstStates: new Map(),
    // Round 64: a restart the harness plays (playControllerRestarts) is a new start — the per-start counts begin again,
    // the known object content stays (it is the database's).
    newStart: () => {
      watch.writes.clear();
      states.clear();
    },
  };
  const known = new Map();
  const roles = new Map();
  const states = new Map();
  const content = obj => {
    const { ts, from, user, ...rest } = obj;
    return canonical(rest);
  };
  harness.on("objectChange", (id, obj) => {
    if (!id.startsWith(NS)) {
      return;
    }
    if (!obj) {
      watch.deleted.push(id);
      known.delete(id);
      roles.delete(id);
      return;
    }
    roles.set(id, obj.common?.role);
    if (obj.type === "state" && obj.common?.write === false) {
      READ_ONLY.add(id);
    } else {
      READ_ONLY.delete(id);
    }
    const now = content(obj);
    if (obj.from === `system.adapter.${ADAPTER}.0`) {
      const n = (watch.writes.get(id) ?? 0) + 1;
      watch.writes.set(id, n);
      watch.peak.set(id, Math.max(watch.peak.get(id) ?? 0, n));
      watch.times.push([id, Date.now()]);
      if (known.get(id) === now && !(n === 1 && INSTANCE_OBJECTS.has(id))) {
        watch.unchanged.push(id);
      }
    }
    known.set(id, now);
  });
  // Round 62: an indicator state (`indicator.*`) is written only on a change (read-only: compared in memory,
  // writable: setStateChangedAsync) — a write that changes nothing is a finding. Compared is what js-controller
  // 7.2.2 compares in setStateChangedAsync: val strictly, ack, q, c; an object value always counts as changed.
  // Round 104 (krobi 2026-09-29: adapters waste no resources, GV-05): every state, not only `indicator.*`.
  // Round 174 (a responder's report of 2026-11-12): a write of another — the user choosing the value that stands, with
  // ack false — changes what the database holds, and the adapter's confirmation after it is a change, as
  // setStateChangedAsync judges it. It moves the compared state of an id the adapter wrote in this start and is never
  // a finding itself; an id the adapter has not written yet stays without one (a seed, a value from before the restart).
  harness.on("stateChange", (id, state) => {
    if (!id.startsWith(NS) || !state) {
      return;
    }
    const now =
      state.val !== null && typeof state.val === "object" ? null : canonical([state.val, state.ack, state.q, state.c]);
    if (state.from !== `system.adapter.${ADAPTER}.0`) {
      if (states.has(id)) {
        states.set(id, now);
      }
      return;
    }
    if (!watch.firstStates.has(id)) {
      watch.firstStates.set(id, canonical([state.val, state.ack, state.ts, state.lc, state.q]));
    }
    if (now !== null && states.get(id) === now) {
      watch.unchangedStates.push(id);
    }
    states.set(id, now);
  });
  const list = await harness.objects.getObjectListAsync({ startkey: NS, endkey: `${NS}香` });
  for (const row of list.rows) {
    if (row.value) {
      known.set(row.id, content(row.value));
      roles.set(row.id, row.value.common?.role);
      if (row.value.type === "state" && row.value.common?.write === false) {
        READ_ONLY.add(row.id);
      }
    }
  }
  return watch;
}

/** Envelope of the OpenAPI device LIST (`/user/devices`): `data`. */
function ok(payload) {
  return JSON.stringify({ code: 200, message: "success", data: payload });
}

/**
 * Envelope of the per-device OpenAPI answers (`/device/state`, `/device/scenes`,
 * `/device/diy-scenes`): `payload`, with `msg` instead of `message` — measured
 * on three captures (issue #47). The adapter parsed `data` for the state read
 * until 2.35.0 and never received a value; this fixture had copied the mistake.
 */
function okPayload(payload) {
  return JSON.stringify({ requestId: "fixture", msg: "success", code: 200, payload });
}

/**
 * A temperature inside the range the capability declares for it — a kettle starts at 40 °C, and a
 * reading below that is refused by js-controller with a warning.
 *
 * @param {{ parameters?: { fields?: Array<{ fieldName?: string, range?: { min: number, max: number } }> } }} cap the declared capability
 * @param {number} preferred the reading wanted
 */
function withinDeclared(cap, preferred) {
  const range = cap.parameters?.fields?.find(f => f && f.fieldName === "temperature")?.range;
  return range ? Math.min(range.max, Math.max(range.min, preferred)) : preferred;
}

/**
 * A value the capability declares — its first option. A value outside the list is something Govee never
 * sends; the adapter drops it, and the inventory would show no value where a real account has one.
 *
 * @param {{ parameters?: { options?: Array<{ value: unknown }> } }} cap the declared capability
 * @param {unknown} fallback the reading for a capability without an option list
 */
function firstDeclared(cap, fallback) {
  const options = cap.parameters?.options;
  return Array.isArray(options) && options.length > 0 ? options[0].value : fallback;
}

/**
 * Fleet suite D6 (`one device gone while the channel lives`), INVENTORY_DROP_DEVICE=1: the H61A8 is unplugged. It reports
 * nothing any more and Govee answers `online: false` for it; it stays in the account list (a list without it means
 * removed from the account, and govee removes that tree on purpose). It belongs to no app group: a group is reachable
 * only while every member is (krobi 2026-10-22), so an unplugged member rightly takes its group along — the outage suite
 * shows that (`membersUnreachable` in OUTAGE_SHOWN).
 */
const DROPPED_DEVICE = "AA:BB:CC:DD:EE:FF:00:0F";
const isDropped = device => process.env.INVENTORY_DROP_DEVICE === "1" && device === DROPPED_DEVICE;

/**
 * A recorded Cloud answer as Govee gives it for an unplugged device.
 *
 * @param {{ capabilities: any[] }} answer the recorded `/device/state` answer
 */
function unplugged(answer) {
  return {
    ...answer,
    capabilities: answer.capabilities.map(c => (c.instance === "online" ? { ...c, state: { value: false } } : c)),
  };
}

/**
 * The device state read. Returns the reachability Govee reports plus a reading
 * per capability kind, so the synthetic sensor/appliance datapoints are created
 * the same way a real account creates them.
 *
 * @param {string} device Govee device id from the query
 */
function stateFor(device) {
  const entry = FIXTURE.devices.find(d => d.device === device);
  /** @type {Array<{ type: string, instance: string, state: { value: unknown } }>} */
  const caps = [{ type: "devices.capabilities.online", instance: "online", state: { value: true } }];
  for (const c of entry ? entry.capabilities : []) {
    if (c.type === "devices.capabilities.online") continue;
    const value =
      c.instance === "colorRgb"
        ? 16711680
        : c.instance === "colorTemperatureK"
          ? 4000
          : c.instance === "powerSwitch"
            ? 1
            : c.instance === "sensorTemperature"
              ? 21.5
              : c.instance === "sensorHumidity"
                ? 45
                : c.instance === "battery"
                  ? 88
                  : c.instance === "airQuality"
                    ? 12
                    : c.instance === "filterLifeTime"
                      ? 76
                      : c.instance === "targetTemperature"
                        ? { temperature: withinDeclared(c, 22) }
                        : c.instance === "workMode"
                          ? { workMode: 1, modeValue: 1 }
                          : firstDeclared(c, 50);
    caps.push({ type: c.type, instance: c.instance, state: { value } });
  }
  return caps;
}

/**
 * What the lights report themselves over the account: `op.command` carries the brightness and colour of every segment
 * (frames `aa a5`). Five are recorded reports of the light itself. The H66A1's frames are those of a H66A0, the model
 * Govee's app treats as the same one (goodsType 327, 14 segments): no recording of a H66A1 showing a colour exists.
 * The broker sends only the frames, not `state`: the values under `control` come from the Cloud answer, which was
 * recorded at another moment than the report. Two reports change the tree Govee's device list gives: the H1310 has a
 * ninth segment, the H607C has 13 instead of 15. The H7073 reports no segments but its laser and aurora (frames `ac`).
 *
 * @type {{ cmd: string, sku: string, device: string, state?: object, op: { command: string[] } }[]}
 */
const REPORTS = [
  require("./fixtures/inventory/govee-h1310-status.json"),
  require("./fixtures/inventory/govee-h6199-status.json"),
  require("./fixtures/inventory/govee-h61a8-status.json"),
  require("./fixtures/inventory/govee-h607c-status.json"),
  require("./fixtures/inventory/govee-h7073-status.json"),
  {
    ...require("./fixtures/inventory/govee-h66a0-status.json"),
    sku: "H66A1",
    device: "AA:BB:CC:DD:EE:FF:00:14",
    cmd: "status",
  },
];

/** Values that stand once every report has arrived: the first and the last segment of each light, the projector's laser. */
const REPORTED_VALUES = {
  "devices.h1310-0013.segments.0.brightness": 32,
  "devices.h1310-0013.segments.8.brightness": 100,
  "devices.h6199-0002.segments.0.brightness": 92,
  "devices.h6199-0002.segments.14.brightness": 100,
  "devices.h61a8-000f.segments.0.brightness": 100,
  "devices.h61a8-000f.segments.14.brightness": 100,
  "devices.h607c-0015.segments.0.brightness": 100,
  "devices.h607c-0015.segments.12.brightness": 100,
  "devices.h66a1-0014.segments.0.brightness": 70,
  "devices.h66a1-0014.segments.13.brightness": 100,
  "devices.h7073-0091.laser.brightness": 57,
};

/**
 * A light's recorded Cloud answer with the values of its own report. The H6199's answer was recorded while it showed a
 * colour, its report minutes later in colour-temperature mode, where Govee's answers carry `colorRgb: 0`.
 *
 * @param {{ capabilities: any[] }} answer the recorded `/device/state` answer
 * @param {{ onOff: number, brightness: number, colorTemInKelvin: number }} state `state` of the light's own report
 */
function withReported(answer, state) {
  const values = {
    powerSwitch: state.onOff,
    brightness: state.brightness,
    colorRgb: 0,
    colorTemperatureK: state.colorTemInKelvin,
  };
  return {
    ...answer,
    capabilities: answer.capabilities.map(c =>
      c.instance in values ? { ...c, state: { value: values[c.instance] } } : c,
    ),
  };
}

// Every path is written out: scripts/inventory-suites.mjs follows only a require it can name (round 165).
const CAPTURED_LIGHTS = [
  {
    scenes: require("./fixtures/inventory/govee-h7073-scenes.json"),
    diyScenes: require("./fixtures/inventory/govee-h7073-diy-scenes.json"),
    state: require("./fixtures/inventory/govee-h7073-state.json"),
  },
  {
    scenes: require("./fixtures/inventory/govee-h61a8-scenes.json"),
    diyScenes: require("./fixtures/inventory/govee-h61a8-diy-scenes.json"),
    state: require("./fixtures/inventory/govee-h61a8-state.json"),
  },
  {
    scenes: require("./fixtures/inventory/govee-h6199-scenes.json"),
    diyScenes: require("./fixtures/inventory/govee-h6199-diy-scenes.json"),
    state: withReported(
      require("./fixtures/inventory/govee-h6199-state.json"),
      require("./fixtures/inventory/govee-h6199-status.json").state,
    ),
  },
];
const CAPTURED = Object.fromEntries([
  ...CAPTURED_LIGHTS.map(light => [light.scenes.device, light]),
  // H5140 (audit N15): Govee's own example state answer, so `sensor.co2` is built
  // from a documented reading.
  ["AA:BB:CC:DD:EE:FF:00:16", { state: require("./fixtures/inventory/govee-h5140-state.json") }],
  // Real Govee state answers (issues and diagnostics), each in Govee's form, so every number with a unit comes
  // from a recording (test/unit-values.json).
  ["AA:BB:CC:DD:EE:FF:00:13", { state: require("./fixtures/inventory/govee-h1310-state.json") }],
  ["AA:BB:CC:DD:EE:FF:00:15", { state: require("./fixtures/inventory/govee-h607c-state.json") }],
  ["AA:BB:CC:DD:EE:FF:00:14", { state: require("./fixtures/inventory/govee-h66a1-state.json") }],
  ["AA:BB:CC:DD:EE:FF:00:10", { state: require("./fixtures/inventory/govee-h7127-state.json") }],
  ["AA:BB:CC:DD:EE:FF:00:09", { state: require("./fixtures/inventory/govee-h7121-state.json") }],
  ["AA:BB:CC:DD:EE:FF:00:06", { state: require("./fixtures/inventory/govee-h7130-state.json") }],
  ["AA:BB:CC:DD:EE:FF:00:12", { state: require("./fixtures/inventory/govee-h7131-state.json") }],
  ["AA:BB:CC:DD:EE:FF:00:07", { state: require("./fixtures/inventory/govee-h7141-state.json") }],
  ["AA:BB:CC:DD:EE:FF:00:0C", { state: require("./fixtures/inventory/govee-h7161-state.json") }],
  ["AA:BB:CC:DD:EE:FF:00:03", { state: require("./fixtures/inventory/govee-h5179-state.json") }],
]);

/** The LAN light's devStatus answer — a real one in Govee's LAN form. */
const LAN_DEV_STATUS = require("./fixtures/inventory/govee-h6172-lan-devstatus.json");

/** The H6199's own scene library in wire form — the scenes with speedInfo build `scenes.scene_speed`. */
const SCENE_LIBRARIES = { H6199: require("./fixtures/inventory/govee-h6199-scene-library.json") };

/**
 * The account list. First the entry of the gateway-backed H5109, in Govee's wire form
 * (settings and last data as JSON strings, as every raw capture since 2.39.1
 * shows them). Values from issue #31 (the export's list entry of 2026-07-05),
 * every identifying value replaced by a canary: the fixture's device id, the
 * gateway's secret, topic, BLE name and addresses. Its last data report `online: false` from 2026-07-05, so
 * devices.h5109-0005.info.online stays false in every run — no fresh reading, no reachability; intended.
 *
 * The H5179 is set to °F in the app and measures (homebridge-govee #1269: `tem: 3050` beside 86.9 °F). The H7131 is
 * set to °F and has only its settings (`fahOpen`, lasswellt #131): Govee's list also calls every appliance
 * `online: false` in `lastDeviceData`, which would turn the reachability its state answer gives. That field is left out.
 */
const APP_LIST = require("./fixtures/inventory/govee-app-list.json");

/** Scenes + snapshots for a light, from the separate scenes endpoint (hand-built lights only). */
function scenesFor() {
  return {
    capabilities: [
      {
        type: "devices.capabilities.dynamic_scene",
        instance: "lightScene",
        parameters: {
          options: [
            { name: "Sunrise", value: { id: 1, paramId: 11 } },
            { name: "Aurora", value: { id: 2, paramId: 12 } },
          ],
        },
      },
      {
        type: "devices.capabilities.dynamic_scene",
        instance: "snapshot",
        parameters: { options: [{ name: "Movie night", value: { id: 7, paramId: 71 } }] },
      },
    ],
  };
}

/**
 * A fake Govee cloud (OpenAPI REST + the internal app API) on loopback. Every
 * object the adapter can create for a cloud device comes from these responses.
 */
function startFakeCloud() {
  const server = http.createServer((req, res) => {
    const url = req.url || "";
    let body = "";
    req.on("data", c => (body += c));
    req.on("end", () => {
      const reply = (payload, status = 200) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(payload);
      };
      let parsed = {};
      try {
        parsed = body ? JSON.parse(body) : {};
      } catch {
        /* the adapter only ever sends JSON; a parse failure is a fixture bug */
      }
      if (url.includes("/router/api/v1/user/devices")) {
        // fleet suite D22 (`a renamed device keeps its name`): INVENTORY_RENAME=1 — the first device renamed in the app
        reply(
          ok(
            process.env.INVENTORY_RENAME === "1"
              ? FIXTURE.devices.map((d, i) => (i === 0 ? { ...d, deviceName: `${d.deviceName} Renamed` } : d))
              : FIXTURE.devices,
          ),
        );
      } else if (url.includes("/router/api/v1/device/state")) {
        const device = parsed.payload?.device;
        const captured = CAPTURED[device];
        const answer = captured?.state ?? { sku: parsed.payload?.sku, device, capabilities: stateFor(device) };
        reply(okPayload(isDropped(device) ? unplugged(answer) : answer));
      } else if (url.includes("/router/api/v1/device/diy-scenes")) {
        const captured = CAPTURED[parsed.payload?.device];
        reply(okPayload(captured?.diyScenes ?? scenesFor()));
      } else if (url.includes("/router/api/v1/device/scenes")) {
        const captured = CAPTURED[parsed.payload?.device];
        reply(okPayload(captured?.scenes ?? scenesFor()));
      } else if (url.includes("/router/api/v1/device/control")) {
        // The control answer is NOT wrapped in `data` — measured on 12 captures (issue #47).
        reply(
          JSON.stringify({
            requestId: "fixture",
            msg: "success",
            code: 200,
            capability: { ...(parsed.payload?.capability ?? {}), state: { status: "success" } },
          }),
        );
      } else if (url.includes("/lookup")) {
        // The App-Store lookup the adapter uses to learn the current Govee
        // app version. Pinned here so the inventory does not change with
        // whatever Apple happens to answer.
        reply(JSON.stringify({ resultCount: 1, results: [{ version: "7.6.20" }] }));
      } else if (url.includes("/account/rest/account/v2/login") && process.env.INVENTORY_REJECT_LOGIN === "1") {
        // fleet suite D11 (`a rejected login shows no connection`): INVENTORY_REJECT_LOGIN=1 — Govee's answer to a wrong
        // password (error-code map of four projects, 2026-04-27)
        reply(JSON.stringify({ status: 400, message: "Incorrect password" }));
      } else if (url.includes("/account/rest/account/v2/login")) {
        // The account login. `client` present = success; accountId and topic are
        // validated by the client (H11), the token is what the group read needs.
        reply(
          JSON.stringify({
            status: 200,
            message: "success",
            client: {
              token: "fixture-bearer-token",
              accountId: "1000001",
              topic: ACCOUNT_TOPIC,
              token_expire_cycle: 3600,
            },
          }),
        );
      } else if (url.includes("/app/v1/account/iot/key")) {
        // The account's AWS IoT endpoint and its client certificate as Govee hands them out (base64 PKCS#12 with
        // its password) — the endpoint goes to the fixture broker through the https hook.
        reply(
          JSON.stringify({
            status: 200,
            message: "success",
            data: { endpoint: FIXTURE_IOT_ENDPOINT, p12: FIXTURE_TLS.p12, p12Pass: FIXTURE_TLS.p12Pass },
          }),
        );
      } else if (url.includes("/bff-app/v1/exec-plat/home")) {
        // The account's home view: which devices belong to which app group.
        // Only the group the device list carries (BaseGroup 9900001) and the
        // two members it has there.
        reply(
          JSON.stringify({
            status: 200,
            message: "success",
            data: {
              components: [
                {
                  groups: [
                    {
                      gId: 9900001,
                      name: "Group Ground Floor",
                      devices: [
                        { sku: "H6172", device: "AA:BB:CC:DD:EE:FF:00:01" },
                        { sku: "H6199", device: "AA:BB:CC:DD:EE:FF:00:02" },
                      ],
                    },
                  ],
                },
              ],
            },
          }),
        );
      } else if (url.includes("/device/rest/devices/v1/list")) {
        // The App-API device list: the gateway-backed H5109 — its battery and gateway reach the tree only through
        // this list (audit N15) —, the H5179's measured temperature and the unit two devices are set to.
        reply(JSON.stringify({ status: 200, message: "ok", devices: APP_LIST }));
      } else if (url.includes("/appsku/v1/light-effect-libraries")) {
        const sku = new URL(url, "http://fixture").searchParams.get("sku") ?? "";
        reply(JSON.stringify(SCENE_LIBRARIES[sku] ?? { status: 200, message: "ok", data: {} }));
      } else if (url.includes("/appsku/v1/") || url.includes("/bff-app/v1/")) {
        // Scene / music / DIY libraries and snapshots are public app-API
        // reads. Empty but well-formed: the adapter must build its tree
        // without them, and an installation with no account gets nothing
        // else either.
        reply(JSON.stringify({ status: 200, message: "ok", data: {} }));
      } else {
        reply(JSON.stringify({ status: 404, message: `no fixture route for ${url}` }), 404);
      }
    });
  });
  return new Promise(resolve => server.listen(FIXTURE_PORT, "127.0.0.1", () => resolve(server)));
}

/**
 * A fake Govee light on the local network. Answers the adapter's `devStatus`
 * on 4003 and its discovery scan on 4001 the way a real strip does, and
 * announces itself to the adapter's listen port, so the LAN-driven half of the
 * object tree (info.ip, the LAN default control states) is built by the same
 * code path a real strip drives.
 */
function startFakeLanDevice() {
  const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
  const scanSock = dgram.createSocket({ type: "udp4", reuseAddr: true });
  const send = payload => {
    const buf = Buffer.from(JSON.stringify(payload));
    sock.send(buf, 0, buf.length, LAN_LISTEN_PORT, "127.0.0.1");
  };
  const scanReply = () => ({
    msg: {
      cmd: "scan",
      data: {
        ip: "127.0.0.1",
        device: LAN_DEVICE.device,
        sku: LAN_DEVICE.sku,
        bleVersionHard: "1.00.01",
        wifiVersionSoft: "1.02.14",
      },
    },
  });
  // A real light answers every scan that reaches it (Govee LAN API: request scan → response to port 4002)
  scanSock.on("message", msg => {
    try {
      if (JSON.parse(msg.toString()).msg?.cmd === "scan") {
        send(scanReply());
      }
    } catch {
      // not a scan
    }
  });
  sock.on("message", msg => {
    let cmd;
    try {
      cmd = JSON.parse(msg.toString()).msg?.cmd;
    } catch {
      return;
    }
    if (cmd === "devStatus") {
      send(LAN_DEV_STATUS);
    }
  });
  return new Promise(resolve => {
    scanSock.bind(LAN_SCAN_PORT, "127.0.0.1", () => {
      sock.bind(LAN_COMMAND_PORT, "127.0.0.1", () => {
        resolve({
          socket: sock,
          scanSocket: scanSock,
          announce: () => send(scanReply()),
        });
      });
    });
  });
}

/**
 * The fixture's own CA, the broker certificate it issues for both broker hosts, and the account's client certificate as
 * the PKCS#12 Govee's IoT-key answer carries. Made once per run; the CA goes to a file the https hook reads.
 */
function makeFixtureTls() {
  const forge = require("node-forge");
  const { pki } = forge;
  const issue = (cn, keys, issuer, extensions) => {
    const cert = pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = String(Date.now());
    cert.validity.notBefore = new Date(Date.now() - 86400000);
    cert.validity.notAfter = new Date(Date.now() + 365 * 86400000);
    cert.setSubject([{ name: "commonName", value: cn }]);
    cert.setIssuer(issuer ? issuer.cert.subject.attributes : [{ name: "commonName", value: cn }]);
    cert.setExtensions(extensions);
    cert.sign(issuer ? issuer.keys.privateKey : keys.privateKey, forge.md.sha256.create());
    return cert;
  };
  const caKeys = pki.rsa.generateKeyPair(2048);
  const ca = {
    keys: caKeys,
    cert: issue("govee-smart inventory fixture CA", caKeys, null, [
      { name: "basicConstraints", cA: true },
      { name: "keyUsage", keyCertSign: true, cRLSign: true },
    ]),
  };
  const serverKeys = pki.rsa.generateKeyPair(2048);
  const server = issue("mqtt.openapi.govee.com", serverKeys, ca, [
    {
      name: "subjectAltName",
      altNames: [
        { type: 2, value: "mqtt.openapi.govee.com" },
        { type: 2, value: FIXTURE_IOT_ENDPOINT },
      ],
    },
  ]);
  const clientKeys = pki.rsa.generateKeyPair(2048);
  const client = issue("govee-smart inventory account", clientKeys, ca, []);
  const p12Pass = "fixture-p12";
  const p12 = forge.pkcs12.toPkcs12Asn1(clientKeys.privateKey, [client], p12Pass, { algorithm: "3des" });
  // inside RESOURCE_DIR: removed with it by the root after() and with the run folder of werkbank-run.py
  const dir = fs.mkdtempSync(path.join(RESOURCE_DIR, "tls-"));
  const caFile = path.join(dir, "ca.pem");
  fs.writeFileSync(caFile, pki.certificateToPem(ca.cert));
  return {
    dir,
    caFile,
    serverKey: pki.privateKeyToPem(serverKeys.privateKey),
    serverCert: pki.certificateToPem(server),
    p12: forge.util.encode64(forge.asn1.toDer(p12).getBytes()),
    p12Pass,
  };
}

/** While it exists, every connection that listens on the account topic gets the lights' own reports, once per content. */
const REPORT_FLAG = path.join(RESOURCE_DIR, "report");

/** Ask for the reports of every light (REPORTS) — each call is a new request. */
function askForReports() {
  fs.writeFileSync(REPORT_FLAG, String(process.hrtime.bigint()));
}

/**
 * Send the lights' own reports over one connection whenever a feed asked for them. The connection looks for the request
 * itself: nothing lives longer than it, so no suite leaves the next one a listener.
 *
 * @param {import("node:tls").TLSSocket} socket the connection that subscribed to the account topic
 * @param {(packet: object) => unknown} send writes one MQTT packet to it
 */
function sendReportsOnRequest(socket, send) {
  let answered = "";
  const look = setInterval(() => {
    const request = fs.existsSync(REPORT_FLAG) ? fs.readFileSync(REPORT_FLAG, "utf8") : "";
    if (request === "" || request === answered) {
      return;
    }
    answered = request;
    for (const { state, ...frames } of REPORTS) {
      if (!isDropped(frames.device)) {
        const payload = JSON.stringify(frames);
        send({ cmd: "publish", topic: ACCOUNT_TOPIC, payload, qos: 0, dup: false, retain: false });
      }
    }
  }, 200);
  socket.on("close", () => clearInterval(look));
}

/**
 * The fixture broker for both MQTT counterparts: it accepts every login, grants every subscription and takes every
 * publish. A device report goes out only when a feed asks for it (`askForReports`), never as the answer to a command — a
 * command over it stays unconfirmed (K18).
 *
 * @returns {Promise<void>} once it listens
 */
function startFakeBroker() {
  const mqttPacket = require("mqtt-packet");
  const server = tls.createServer({ key: FIXTURE_TLS.serverKey, cert: FIXTURE_TLS.serverCert }, socket => {
    socket.on("error", () => socket.destroy());
    const parser = mqttPacket.parser({ protocolVersion: 4 });
    const send = packet => socket.writable && socket.write(mqttPacket.generate(packet));
    parser.on("packet", packet => {
      if (packet.cmd === "connect") {
        send({ cmd: "connack", returnCode: 0, sessionPresent: false });
      } else if (packet.cmd === "subscribe") {
        send({ cmd: "suback", messageId: packet.messageId, granted: packet.subscriptions.map(s => s.qos) });
        if (packet.subscriptions.some(s => s.topic === ACCOUNT_TOPIC)) {
          sendReportsOnRequest(socket, send);
        }
      } else if (packet.cmd === "unsubscribe") {
        send({ cmd: "unsuback", messageId: packet.messageId });
      } else if (packet.cmd === "publish" && packet.qos === 1) {
        send({ cmd: "puback", messageId: packet.messageId });
      } else if (packet.cmd === "pingreq") {
        send({ cmd: "pingresp" });
      } else if (packet.cmd === "disconnect") {
        socket.end();
      }
    });
    parser.on("error", () => socket.destroy());
    socket.on("data", chunk => parser.parse(chunk));
  });
  return new Promise(resolve => server.listen(FIXTURE_MQTT_PORT, "127.0.0.1", () => resolve(undefined)));
}

/**
 * The fake cloud, the fake LAN light and the fake brokers — up before the first start, for every suite of the run; they
 * end with the test process (`mocha --exit`), their TLS files with RESOURCE_DIR.
 */
const FIXTURE_SERVERS = Promise.all([startFakeCloud(), startFakeLanDevice(), startFakeBroker()]);

/**
 * Adapter-specific: make the adapter create every object it can create.
 * A catalog-driven adapter needs nothing here (its objects appear at start).
 * A device/API-driven adapter feeds fixtures for EVERY device type here — a fake
 * device/cloud endpoint on localhost, MQTT messages, or a message via sendTo —
 * never only the maintainer's own devices.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function feedFixtures(harness) {
  const [, lan] = await FIXTURE_SERVERS;
  // An address of this host chosen in the settings: the adapter listens only there, and the light on loopback never
  // reaches it (suite "chosen network address"); an address the host does not carry falls back to every address.
  const native = (await harness.objects.getObjectAsync(`system.adapter.${ADAPTER}.0`))?.native ?? {};
  const bound = ADDRESS_KEY ? native[ADDRESS_KEY] : undefined;
  if (typeof bound === "string" && bound !== "127.0.0.1" && HOST_ADDRESSES.has(bound)) {
    return;
  }
  // The LAN scan runs every 30 s; announcing until the adapter asks the light for its status makes the first answer land
  // whenever the adapter's listen socket came up. A new process asks right after it found the light (claimLanStatusRequest:
  // no status read yet). A stopped adapter gets nothing (announcing on would reach the next suite's adapter before that
  // suite's feed listens), and one that stays stopped ends the feed. In the upgrade suite the adapter removes a setting of
  // the previous release and the host starts it again: the feed goes on with that second start, or it would never hear
  // the lights' reports and keep the segments Govee's device list gives.
  const goneForGood = async () =>
    harness.didAdapterStop() &&
    !(await waitWindow(
      "the host starts the stopped adapter again",
      RESTART_DELAY_MS + 2000,
      () => !harness.didAdapterStop(),
      250,
    ));
  let asked = false;
  const ask = msg => {
    try {
      asked = asked || JSON.parse(msg.toString()).msg?.cmd === "devStatus";
    } catch {
      // not a command
    }
  };
  const found = async () => {
    if (asked || (await goneForGood())) {
      return true;
    }
    lan.announce();
    return false;
  };
  lan.socket.on("message", ask);
  try {
    if (!(await waitWindow("the adapter finds the LAN light", 12000, found, 1000))) {
      throw new Error("the adapter did not ask the LAN light for its status within 12 s of announcing it");
    }
  } finally {
    lan.socket.off("message", ask);
  }
  // The lights report themselves until their segments stand in the tree: the report that corrects the number of segments
  // only rebuilds the tree, the next one fills it.
  let missing = [];
  const reported = async () => {
    if (await goneForGood()) {
      return true;
    }
    askForReports();
    missing = [];
    for (const [id, val] of Object.entries(REPORTED_VALUES)) {
      const state = await harness.states.getStateAsync(`${NS}${id}`);
      if (state?.val !== val) {
        missing.push(`${id} = ${JSON.stringify(state?.val)}, want ${val}`);
      }
    }
    return missing.length === 0;
  };
  try {
    if (!(await waitWindow("the lights report their segments", 60000, reported, 1000))) {
      throw new Error(`the lights' own reports did not reach the tree within 60 s:\n${missing.join("\n")}`);
    }
  } finally {
    fs.rmSync(REPORT_FLAG, { force: true });
  }
}

/**
 * Adapter-specific: wait until the adapter has really DONE its work on top of the SEEDED tree.
 * Suite 2 only — suite 1 needs nothing beyond feedFixtures. Name it after the adapter's own cycle
 * (parcelapp: `waitForCompletedPoll`); what matters is the criterion, not the name.
 *
 * Suite 2 seeds the previous release's OBJECTS before the start, so a wait that looks for objects
 * — which is exactly what feedFixtures does in suite 1 — is satisfied on its first look, and the
 * assertions run before the adapter has written anything. Suite 1 has the same blind spot wherever
 * ALL objects come from `instanceObjects`: js-controller creates them before `ready` fires, so an
 * object wait proves nothing about the adapter; there suite 1 also waits for a value the adapter
 * itself writes (for example `info.connection`, acknowledged). Measured public-holidays 2026-09-25:
 * with the ready handler never registered, suite 1 stayed green on the object wait alone. Measured parcelapp
 * 2026-09-07 (its first upgrade run): the assertion fired 13 ms after `onReady`, and the adapter's
 * only poll attempt hit the fixture server AFTER `after()` had already closed it. The suite then
 * reported "desc still undefined" for the three datapoints whose description was new — which reads
 * exactly like an adapter that fails to reach existing objects, while in truth nothing had run yet.
 * A catalog adapter, whose feedFixtures is `void harness`, has NO wait here at all.
 *
 * The seed uses `setObjectAsync` — objects only, never a VALUE. State values are therefore the one
 * signal it cannot fake.
 *
 * ⚠️ Cover EVERY object area the suites check, and wait there for the value the cycle writes LAST.
 * The wait ends as soon as every id below has a state; whatever the cycle writes after the last waited
 * id is checked unwaited. Measured on parcelapp 2026-09-25 (CI run 36123917452): the wait watched
 * `.carrier` (written early, per package), `updateSummary` wrote the three `summary.*` values a few
 * milliseconds after the check, and the suite reported "desc still …" only there — green locally,
 * red in CI. A value counts as written once its state exists (`""` included where the adapter really
 * writes it — the seed never writes values).
 *
 * ⚠️ Pick ids the adapter writes UNCONDITIONALLY on every cycle. A value behind a condition hangs
 * the wait until the deadline: parcelapp's `lastUpdated` writes only when the tracking data really
 * changed, and `info.connection` is no substitute either — it flips right after the API call and
 * before the per-device states are written.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
const waitForAdapterWork = workWaitOf(async function (harness) {
  // govee-smart, one signal per area — each written only after that area's cycle ran on THIS start (the seed
  // writes objects, never values): the device rollup (`info.devicesTotal`, first written by the 20-second
  // round after every device's marker was re-evaluated — its value is the number of device trees), the
  // app group's member list (the account's group list, one round trip after the device list) and the
  // gateway-backed sensor's battery (the App API list, the last source to answer).
  const committed = fs.existsSync(INVENTORY) ? JSON.parse(fs.readFileSync(INVENTORY, "utf8")) : {};
  // from the fixture, not from the committed inventory: a device the fixture gained is not in that yet
  const trees = FIXTURE.devices.filter(d => d.sku !== "BaseGroup").length;
  const wanted = Object.keys(committed).filter(
    id => /\.groups\.[^.]+\.info\.members$/.test(id) || /\.devices\.[^.]+\.sensor\.battery$/.test(id),
  );
  let missing = [];
  const written = async () => {
    missing = [];
    for (const id of wanted) {
      const state = await harness.states.getState(id);
      if (!state || state.val === undefined || state.val === null) missing.push(id);
    }
    const total = await harness.states.getState(`${NS}info.devicesTotal`);
    if (!total || total.val !== trees) missing.push(`${NS}info.devicesTotal = ${trees}`);
    return missing.length === 0;
  };
  if (!(await waitWindow("a completed cycle", 120000, written, 250))) {
    throw new Error(`no completed cycle — ${missing.length} signal(s) missing, e.g. ${missing.slice(0, 5).join(", ")}`);
  }
  // Then the tree must be at REST: a scene answer that lands late fills `common.states` of an object that
  // already exists, so the check reads content, not a count — five equal reads a second apart.
  let previous = "";
  let stable = 0;
  const atRest = async () => {
    const rows = (await harness.objects.getObjectList({ startkey: NS, endkey: `${NS}香` })).rows;
    const signature = rows
      .map(r => `${r.id}:${Object.keys(r.value?.common?.states ?? {}).length}`)
      .sort()
      .join("|");
    stable = signature === previous ? stable + 1 : 0;
    previous = signature;
    return stable >= 5;
  };
  if (!(await waitWindow("the object tree at rest", 120000, atRest, 1000))) {
    throw new Error(`object tree never settled — still changing after 120 s (${previous.split("|").length} objects)`);
  }
});

/**
 * Adapter-specific config the fixtures need. The values go in as PLAIN TEXT: the instance object declares
 * `encryptedNative: ["apiKey", …]`, and @iobroker/testing 6 encrypts those fields itself when the config is written
 * (encrypting them here as well hands the adapter a double-encrypted key — the cloud never answers).
 */
const FIXTURE_NATIVE = {
  // A real Govee key is a strict UUID — the adapter refuses anything else
  // outright (the v2.11.0 encryption-migration detector), so a made-up string
  // never reaches the cloud client.
  apiKey: "12345678-1234-4321-8765-123456789abc",
  // Account credentials since 2026-09-12: the group SUBTREE needs them. Group
  // members are resolved through the App API, which runs on the bearer token of
  // the account login — without it `loadGroupMembers` returns before the first
  // request and `groups.*.info.members`, `membersUnreachable` and the
  // intersection controls existed in no inventory, so no gate ever judged them.
  // The fixture logs in against the fake cloud below; the IoT-key answer that
  // follows carries the endpoint and client certificate, and the account broker
  // connects to the fixture broker (FIXTURE_MQTT_PORT).
  goveeEmail: "fixture@example.com",
  goveePassword: "fixture-password",
  port: 4002,
  bind: "0.0.0.0",
};
/**
 * Round 113 (krobi 2026-10-14 11:28, every copy improvised its own hook names before): adapter-specific — the `--require`
 * hooks that route the adapter to its fixtures inside its own process (a host, a device address or `fetch` sent to the
 * fixture; a DNS answer), each `path.join(__dirname, "<file>")`. adapterEnv puts them into EVERY start; no suite names
 * a hook of its own. govee-smart: the https hook routes every Govee host to the fake cloud and both MQTT brokers to the
 * fixture broker.
 */
const FIXTURE_HOOKS = [path.join(__dirname, "inventory-https-hook.cjs")];
/**
 * Round 123 (homeconnect 2026-10-15: the fetch hook widened the request budget in every start, so the limit suites judged
 * a limiter that was switched off): adapter-specific — the `--require` hooks that change only the adapter's own pace (a
 * budget widened so a thousand fixture calls take seconds, not twenty minutes), each `path.join(__dirname, "<file>")`.
 * adapterEnv drops them from the installations the limit tests judge (countThisInstallation); the limit tests then judge
 * only those. B02 holds a fixture hook that sets an environment variable `src/` reads: it belongs here. govee-smart: the
 * pacing hook widens every limit of src/lib/api-limits.json as the adapter loads it — with Govee's own minute windows the
 * scene and library answers of most fixture lights would arrive minutes after the start, and the inventory is a picture of
 * the finished tree (krobi-Go 2026-09-22).
 */
const PACING_HOOKS = [path.join(__dirname, "inventory-pacing-hook.cjs")];
/**
 * Round 113: adapter-specific — the instance's native for one start: FIXTURE_NATIVE, or what this run computes (fixture
 * servers on ports chosen now, a device table built from them), plus what a suite asks for in `extra` (the chosen
 * address, an adapter's own knob). Every suite sets its native through this, nothing else.
 *
 * @param {Record<string, unknown>} [extra] what this suite sets on top
 * @returns {Promise<Record<string, unknown>>} the native for resetInstanceNative
 */
async function fixtureNative(extra = {}) {
  return { ...FIXTURE_NATIVE, ...extra };
}

/**
 * Round 189 (R189-33): adapter-specific like fixtureNative — the native the PREVIOUS release stored for the fixture
 * setup, in the form that release wrote it (its keys and value types: a key this release renames under its old name,
 * a key this release adds left out), so the upgrade suite starts on the settings of an existing installation and this
 * release's settings move (`migrateNativeKeys`, master native-key-migration.ts) runs on them. resetInstanceNative nulls
 * every key it does not name. Where the release moves no setting it is the fixture native; where it moves one, B02
 * (`audit_inventory_plays_the_host`) refuses that default.
 *
 * @returns {Promise<Record<string, unknown>>} the native for the upgrade suite's resetInstanceNative
 */
async function previousNative() {
  // govee-smart: 3.2.1 stored the experimental switch (GV-25 took it out in 3.3.0, the start drops it); the search mode
  // and the two deletion options came with 3.3.0
  return fixtureNative({ experimentalQuirks: false });
}
/**
 * Round 66 (reported by dl-manager): every datapoint of the previous release this release moves under a new id —
 * previous full id → current full id (adapter-specific like FIXTURE_NATIVE, may be computed). The recording is the
 * user's and goes on with the moved datapoint (krobi 2026-09-02); the upgrade suite checks that it arrived there.
 */
// 3.3.0 (krobi 2026-10-27): a device's trust tier moved from `diag.tier` to `info.tier` — the same datapoint, the
// `diag` channel is gone.
const MOVES = (() => {
  const previousFile = process.env.INVENTORY_PREVIOUS;
  if (!previousFile || !fs.existsSync(previousFile)) {
    return {};
  }
  const ids = Object.keys(JSON.parse(fs.readFileSync(previousFile, "utf8")));
  return Object.fromEntries(
    ids.filter(id => id.endsWith(".diag.tier")).map(id => [id, id.replace(/\.diag\.tier$/, ".info.tier")]),
  );
})();
/**
 * Round 87: adapter-specific like FIXTURE_NATIVE — the states that show an outage of EVERY counterpart, each with the
 * value it takes then (ids without the namespace, e.g. `{ "info.connection": false }` plus each device's reachability).
 * The return is shown once each has its value from before the cut again. Keep the fixture's cycles short through
 * FIXTURE_NATIVE: the outage holds for several of them. Round 96: these are the ONLY states whose value may change while
 * the counterpart is gone — every state that shows the outage belongs here (each device's reachability, a rollup such as
 * `devicesOnline`, a cloud flag); every other value stays as it was.
 */
// govee-smart: the adapter's connection, the Cloud, both brokers, the groups' Cloud flag, every device the fixture shows
// reachable and the rollups that count them. The LAN light goes with its reply freshness (90 s); every other device has
// no Cloud path left once neither the Cloud, the account broker nor the account list answers (GV-16, markCloudPaths).
// The one the fixture shows unreachable before the cut (h5109-0005) and `devicesAllOnline` (already false) do not change.
const OUTAGE_SHOWN = {
  "info.connection": false,
  "info.cloudConnected": false,
  "info.mqttConnected": false,
  "info.openapiMqttConnected": false,
  "info.devicesOnline": 0,
  "groups.info.online": false,
  "groups.basegroup-0001.info.online": false,
  "groups.basegroup-0001.info.membersUnreachable": "h6172-0001, h6199-0002",
  "devices.h1310-0013.info.online": false,
  "devices.h5042-0004.info.online": false,
  "devices.h5080-000d.info.online": false,
  "devices.h5080-ccddeeff0011000d.info.online": false,
  "devices.h5085-000e.info.online": false,
  "devices.h5140-0016.info.online": false,
  "devices.h5179-0003.info.online": false,
  "devices.h607c-0015.info.online": false,
  "devices.h6172-0001.info.online": false,
  "devices.h6199-0002.info.online": false,
  "devices.h61a8-000f.info.online": false,
  "devices.h66a1-0014.info.online": false,
  "devices.h7073-0091.info.online": false,
  "devices.h7102-0008.info.online": false,
  "devices.h7121-0009.info.online": false,
  "devices.h7127-0010.info.online": false,
  "devices.h7130-0006.info.online": false,
  "devices.h7131-0012.info.online": false,
  "devices.h7141-0007.info.online": false,
  "devices.h7143-0011.info.online": false,
  "devices.h7161-000c.info.online": false,
  "devices.h7171-000a.info.online": false,
  "devices.h7172-000b.info.online": false,
};

/**
 * Round 104: adapter-specific like FIXTURE_NATIVE — for an adapter with a diagnostics report, every value the fixtures
 * give that is the user's own and must never stand in a report in plain text: the names a user gives (DB-05, krobi
 * 2026-10-06 15:20: replace the input names a user sets, 17:21: the newer decision holds), account names, tokens and
 * serial numbers (DB-04, krobi 2026-09-22 19:42: the report keeps the privacy it promises). Each value stands in a fixture
 * file under test/ (B02 checks it), so the list cannot name something the run never sees.
 */
// govee-smart: every device and group name of the fixture account (test/fixtures/inventory/govee-cloud.json).
const REPORT_PERSONAL = [
  "Air Purifier Attic",
  "Air Purifier Bedroom",
  "Aroma Diffuser Bath",
  "Battery Sensor Cellar",
  "Bulb Hall Cloud Only",
  "Button Desk",
  "CO2 Monitor Office",
  "Ceiling Fan Light Kitchen",
  "Fan Study",
  "Floor Lamp Hall",
  "Gateway Hallway",
  "Group Ground Floor",
  "Heater Office",
  "Humidifier Bedroom",
  "Humidifier Nursery",
  "Ice Maker Bar",
  "Kettle Kitchen",
  "Neon Garden",
  "Socket Balcony",
  "Socket Balcony 2",
  "Space Heater Study",
  "Star Projector Nursery",
  "Strip Living Room",
  "TV Backlight Living Room",
  "Thermo Bedroom",
];

/**
 * Round 104: adapter-specific like FIXTURE_NATIVE — the writable states (ids below the namespace) that are the adapter's
 * own setting and never go to a counterpart, so `ack: true` right away is right for them. Every other writable state
 * stays unconfirmed while no counterpart answers (krobi 2026-10-07 15:54: never `ack: true` unless the device confirmed).
 * B02 checks each id is a writable state of the inventory.
 */
// govee-smart: the manual segment layout and the local snapshot store live in the adapter — saving and deleting a
// local snapshot reads and writes the device object, never the light; the scene speed is kept for the next scene
// and sends nothing itself (state-change-router `sceneSpeed`).
const LOCAL_STATES = [
  "devices.h1310-0013.segments.manual_list",
  "devices.h1310-0013.segments.manual_mode",
  "devices.h1310-0013.snapshots.snapshot_delete",
  "devices.h1310-0013.snapshots.snapshot_save",
  "devices.h607c-0015.segments.manual_list",
  "devices.h607c-0015.segments.manual_mode",
  "devices.h607c-0015.snapshots.snapshot_delete",
  "devices.h607c-0015.snapshots.snapshot_save",
  "devices.h6172-0001.segments.manual_list",
  "devices.h6172-0001.segments.manual_mode",
  "devices.h6172-0001.snapshots.snapshot_delete",
  "devices.h6172-0001.snapshots.snapshot_save",
  "devices.h6199-0002.scenes.scene_speed",
  "devices.h6199-0002.segments.manual_list",
  "devices.h6199-0002.segments.manual_mode",
  "devices.h6199-0002.snapshots.snapshot_delete",
  "devices.h6199-0002.snapshots.snapshot_save",
  "devices.h61a8-000f.segments.manual_list",
  "devices.h61a8-000f.segments.manual_mode",
  "devices.h61a8-000f.snapshots.snapshot_delete",
  "devices.h61a8-000f.snapshots.snapshot_save",
  "devices.h66a1-0014.segments.manual_list",
  "devices.h66a1-0014.segments.manual_mode",
  "devices.h66a1-0014.snapshots.snapshot_delete",
  "devices.h66a1-0014.snapshots.snapshot_save",
  "devices.h7073-0091.snapshots.snapshot_delete",
  "devices.h7073-0091.snapshots.snapshot_save",
];
/**
 * Round 107 (krobi 2026-10-08 09:31, an exception to the fleet rule for one adapter: "in this particular case a small
 * exception"): adapter-specific like LOCAL_STATES — the writable states (ids below the namespace, `*` for one
 * segment) whose protocol has no answer from the device at all, so a command that went out without waiting for an answer
 * may be confirmed. Only what krobi granted: B02 checks every pattern against `commandConfirmation.sendOnly.states` in the
 * adapter's decision register (gate A14) and that it matches a writable state of the inventory; without that grant the
 * list stays empty.
 */
// govee-smart: krobi 2026-10-08 09:31 and 18:42 (register `commandConfirmation.sendOnly`) — over LAN Govee reports power,
// brightness, colour and colour temperature only; these go out as UDP (ptReal) and nothing answers them there. With a
// Govee account a light's own report confirms what it has carried before (GV-13), never the send.
const SEND_CONFIRMED = [
  "devices.*.scenes.light_scene",
  "devices.*.scenes.diy_scene",
  "devices.*.snapshots.snapshot_cloud",
  "devices.*.snapshots.snapshot_local",
  "devices.*.segments.*.color",
  "devices.*.segments.*.brightness",
  "devices.*.segments.command",
  "devices.*.music.music_mode",
  "devices.*.music.music_sensitivity",
  "devices.*.music.music_auto_color",
  "devices.*.control.gradient_toggle",
];
/**
 * Round 87 (krobi 2026-10-03 00:04: "KEIN adapter jemals darf info schreiben"): adapter-specific like feedFixtures —
 * make the adapter meet a device, account or entry whose name is `info`, and wherever the adapter builds an id from
 * something a device or service reports (a model, a type, a host), one that reports `info` there; the same way
 * feedFixtures feeds, and wait until the adapter has handled it. The suite "a name that is the adapter's own" then
 * checks that `info` and everything below it are still the adapter's own objects. Required wherever the manifest declares
 * an `info` object.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function feedReservedNames(harness) {
  // govee-smart: a device's id is `<model>-<last 4 of its id>` and its name goes only into common.name — the cloud list
  // brings one light NAMED `info` and one whose MODEL is `info`. The sync button reads the list again; once both have a
  // tree they leave the list, and the next sync removes them, so the rest of the run sees the fixture account as it is.
  const light = FIXTURE.devices.find(d => d.sku === "H6199");
  const reserved = [
    { ...light, device: "AA:BB:CC:DD:EE:FF:1F:01", deviceName: "info" },
    { ...light, sku: "info", device: "AA:BB:CC:DD:EE:FF:1F:02", deviceName: "Reserved model" },
  ];
  const trees = async () => {
    const objects = await dumpObjects(harness);
    return reserved.filter(d => hasTree(objects, d)).length;
  };
  // one press is one read of the list; a device leaves only after two reads in a row without it (the reconcile's
  // debounce, DEFAULT_EVICT_THRESHOLD) — so the button is pressed again until the trees are as wanted
  const sync = async want => {
    const left = async () => {
      if ((await trees()) === want) {
        return true;
      }
      await harness.states.setStateAsync(`${NS}info.manualSyncDevices`, { val: true, ack: false });
      return false;
    };
    if (!(await waitWindow(`the sync leaves ${want} reserved device tree(s)`, 120000, left, 3000))) {
      throw new Error(`the sync did not leave ${want} reserved device tree(s)`);
    }
  };
  FIXTURE.devices.push(...reserved);
  try {
    await sync(reserved.length);
  } finally {
    FIXTURE.devices.splice(FIXTURE.devices.length - reserved.length, reserved.length);
  }
  await sync(0);
}

/**
 * Whether a device object below `devices.` names this fixture device in its `native` — by what the
 * device IS, not by a copy of the id rule: since 3.0.0 an id depends on which ids are taken (two
 * devices of one SKU ending alike), so a rule copied here would drift from the adapter.
 *
 * @param {Record<string, any>} objects Dumped objects
 * @param {{sku: string, device: string}} entry Fixture device
 */
function hasTree(objects, entry) {
  return Object.entries(objects).some(
    ([id, obj]) =>
      id.startsWith(`${NS}devices.`) &&
      obj.type === "device" &&
      obj.native?.sku === entry.sku &&
      obj.native?.deviceId === entry.device,
  );
}

async function dumpObjects(harness) {
  // The range starts at "<adapter>.0." — the instance root object itself is not part of the tree.
  const list = await harness.objects.getObjectList({ startkey: NS, endkey: `${NS}香` });
  const out = {};
  for (const row of list.rows.sort((a, b) => a.id.localeCompare(b.id))) {
    const obj = { ...row.value };
    for (const key of VOLATILE) delete obj[key];
    if (obj.native) obj.native = maskEncrypted(obj.native);
    out[row.id] = obj;
  }
  return out;
}

/**
 * Round 173: a copy of an object's native with ENCRYPTED_MARKER in place of every non-empty string under a key of
 * ENCRYPTED_NATIVE, at any depth (a field of a row in a list too) — what dumpObjects writes into the inventory.
 *
 * @param {unknown} value a native, or a part of it
 * @returns {unknown} the copy
 */
function maskEncrypted(value) {
  if (Array.isArray(value)) return value.map(maskEncrypted);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [
      key,
      ENCRYPTED_NATIVE.includes(key) && typeof v === "string" && v !== "" ? ENCRYPTED_MARKER : maskEncrypted(v),
    ]),
  );
}

/**
 * Set the throwaway controller's system language — what the adapter reads from `system.config`.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {string} language an ioBroker language code
 */
async function setSystemLanguage(harness, language) {
  const config = await harness.objects.getObject("system.config");
  config.common.language = language;
  await harness.objects.setObject("system.config", config);
}

/**
 * Dump the value of every state of the instance: `{ "<id>": { val, ack } }`, sorted. The states client has no
 * `getKeysAsync` — `getKeys`/`getStates` (like `getObject`/`setObject`) return a promise without a callback.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function dumpStates(harness) {
  const keys = (await harness.states.getKeys(`${NS}*`)).sort();
  const values = await harness.states.getStates(keys);
  const out = {};
  keys.forEach((key, i) => {
    if (values[i]) out[key] = { val: values[i].val, ack: values[i].ack };
  });
  return out;
}

/**
 * The throwaway js-controller keeps its instance object between runs, and changeAdapterConfig only
 * EXTENDS native — a key that an older version of this adapter wrote would survive and trigger the
 * start-up key migration and with it a host restart (played since round 64) in every suite. Null every key the
 * fixture does not know, then apply the fixture (null is the post-migration state of a renamed key).
 * changeAdapterConfig encrypts the `encryptedNative` keys, but merges with alcalzone-shared `extend` (round 66, reported
 * by dl-manager): a list goes element-wise into the one already there (the old tail stays, an empty list resets
 * nothing), and under a new key it becomes an object with numeric keys. Every key but an encrypted one goes in again
 * as a whole.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {Record<string, unknown>} native the instance's native for this start (from fixtureNative)
 */
async function resetInstanceNative(harness, native) {
  const id = `system.adapter.${ADAPTER}.0`;
  const instance = await harness.objects.getObjectAsync(id);
  const stale = {};
  for (const key of Object.keys(instance?.native ?? {})) {
    if (!Object.hasOwn(native, key)) stale[key] = null;
  }
  await harness.changeAdapterConfig(ADAPTER, { native: { ...stale, ...native } });
  const written = await harness.objects.getObjectAsync(id);
  for (const [key, value] of Object.entries(native)) {
    if (!written.encryptedNative?.includes(key)) written.native[key] = value;
  }
  await harness.objects.setObjectAsync(id, written);
}

/**
 * The harness fields `@iobroker/testing` keeps private: the test installation folder and the exit marker. Every use
 * fails loudly when a version drops one (clearInstanceData, restartAsTheHost).
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @returns {{ testDir: string, _adapterExit: unknown }} the same harness
 */
const internals = harness => /** @type {any} */ (harness);

/**
 * Round 71 (reported by dl-manager): @iobroker/testing clears only the database and the log directory before a suite;
 * the instance's data folder (`utils.getAbsoluteInstanceDataDir`, `iobroker-data/<adapter>.0` under the test directory)
 * survives every suite and every run. A file the fresh-install suite wrote was still there when the upgrade suite
 * started, and hid the move of the seeded previous objects into that file — the suite stayed green without the move
 * ever running. A fresh installation has no data folder, so each suite starts without one; the second start of
 * `playControllerRestarts` keeps it, as a real host does. Round 113: it marks the new installation (`<time>.install`) —
 * the declared limits count each installation on its own (two fresh installations a minute apart cannot share a budget).
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
function clearInstanceData(harness) {
  if (typeof internals(harness).testDir !== "string") {
    throw new Error("the harness no longer carries testDir — clearInstanceData cannot find the instance data folder");
  }
  fs.rmSync(path.join(internals(harness).testDir, "iobroker-data", `${ADAPTER}.0`), { recursive: true, force: true });
  fs.writeFileSync(path.join(RESOURCE_DIR, `${Date.now()}.install`), "");
}

/**
 * js-controller 7.2.2 restarts an instance on EVERY change of its instance object while it runs (controller main.ts,
 * objects `change` handler: `stopInstance`, then `startInstance` after `stopTimeout` + 2.5 s) — whoever wrote it, the
 * adapter's own settings migration or device table included. The harness has no host; this plays it (round 64): the
 * adapter's first own write while it runs stops it and starts it once more with the same hooks, so what the adapter did
 * after that write in the same start is cut off here as it is on a real host. An own write after that restart is a
 * finding: on a host the instance would restart again, for good. Only the adapter's own writes count (round 66): the
 * suite's resetInstanceNative writes before the start, but on a slow runner its event arrived after the start and
 * stopped a start midway. Each step has a deadline: a harness call that never settles is logged the moment it misses it,
 * and fails the suite in its own words where `await restarts.done` is the open wait (the upgrade suite's order).
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {WriteWatch | null} watch the suite's write watcher (watchObjectWrites), null in a suite without one
 * @param {...string} hooks the test hooks the suite starts the adapter with (as for adapterEnv)
 */
function playControllerRestarts(harness, watch, ...hooks) {
  const restarts = { count: 0, again: /** @type {number[]} */ ([]), done: Promise.resolve() };
  harness.on("objectChange", (id, obj) => {
    if (
      id !== `system.adapter.${ADAPTER}.0` ||
      obj?.from !== `system.adapter.${ADAPTER}.0` ||
      !harness.isAdapterRunning()
    ) {
      return;
    }
    if (restarts.count > 0) {
      restarts.again.push(Date.now());
      return;
    }
    restarts.count++;
    restarts.done = restartAsTheHost(harness, watch, "after it changed its instance object", ...hooks);
    // Awaited by the suite later — a wait before that (feedFixtures) fails first on an adapter that hangs in its stop,
    // so a missed deadline is logged the moment it happens (and never counts as an unhandled rejection).
    restarts.done.catch(err => console.error(`restart play failed: ${err.message}`));
  });
  return restarts;
}

/**
 * Round 66: the promise's value, or an error naming what hung once the deadline has passed.
 *
 * @param {Promise<unknown> | undefined} promise the harness call
 * @param {number} ms the deadline
 * @param {string} what what did not happen, in the failure message
 */
async function withinDeadline(promise, ms, what) {
  let timer;
  const expired = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} (deadline ${ms} ms)`)), ms);
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Round 64, a helper since round 113: stop the running adapter and start it again as the host does after a change of its
 * instance object — the data folder stays, `alive` false, the start after RESTART_DELAY_MS. playControllerRestarts plays it
 * on the adapter's own write; the suite "a restart right after the start" plays it on purpose.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {WriteWatch | null} watch what watchObjectWrites returned, null in a suite without one (the form B02 demands)
 * @param {string} why when the restart comes, in the stop's failure message
 * @param {...string} hooks the test hooks of the start (as for adapterEnv)
 */
async function restartAsTheHost(harness, watch, why, ...hooks) {
  await withinDeadline(harness.stopAdapter(), STOP_DEADLINE_MS, `the adapter did not stop ${why}`);
  watch?.newStart();
  // What the host does when the process exits: `alive` false (a start that still sees it true ends with
  // ADAPTER_ALREADY_RUNNING, exit code 7), then the start after stopTimeout + 2.5 s.
  await harness.states.setState(`system.adapter.${ADAPTER}.0.alive`, {
    val: false,
    ack: true,
    from: "system.host.testing",
  });
  await waitWindow("the host's restart delay", RESTART_DELAY_MS);
  // @iobroker/testing refuses a second start of one harness ("already been used"); the host starts the same
  // instance again — reset the exit marker, and fail loudly should the harness no longer keep it there.
  internals(harness)._adapterExit = undefined;
  assert.ok(!harness.didAdapterStop(), "@iobroker/testing changed its exit marker — the restart play needs a new form");
  await withinDeadline(
    harness.startAdapterAndWait(false, adapterEnv(...hooks)),
    START_DEADLINE_MS,
    "the adapter did not come back after the restart",
  );
}

/**
 * Round 113: wait until no call was counted for SETTLE_MS since `since` — the restarted process has done its start's work
 * (its state values exist from the first start, so waitForAdapterWork would end at once) — at most
 * RESTART_QUIET_DEADLINE_MS (an adapter with a steady poll never falls quiet).
 *
 * @param {number} since the moment of the restart
 */
async function waitForQuietCalls(since) {
  const quiet = () => Date.now() - (readCalls(since).at(-1)?.t ?? since) >= SETTLE_MS;
  await waitWindow("the calls fall quiet", RESTART_QUIET_DEADLINE_MS, quiet, 250);
}

/** Round 64: the host's wait before it starts a stopped instance again (controller main.ts, `stopTimeout || 500` + 2.5 s). */
const RESTART_DELAY_MS = (require(path.join(ADAPTER_DIR, "io-package.json")).common.stopTimeout || 500) + 2500;
/**
 * Round 66: the restart's deadlines — stopTimeout, the 500 ms the adapter gives pending writes, and the exit; then a start
 * as the harness waits for it (`alive` true). Both together stay far below the suites' before() timeout.
 */
const STOP_DEADLINE_MS = RESTART_DELAY_MS + 2500;
const START_DEADLINE_MS = 30000;
/** Round 64: the recording marker every seeded state carries in `common.custom`, naming the id it was seeded under. */
const RECORDING = "inventory-recording.0";

/** Round 177: where seedPrevious puts the aliases a user made — outside the adapter's namespace, as in an installation. */
const ALIAS_ROOT = "alias.0.inventory";

/**
 * Round 177 (krobi 2026-11-12 20:02–20:06, a fleet decision for every adapter whose datapoints move: "yes, aliases move
 * along"): the aliases a user made on the previous release's states — a plain and a split one (read and write) on every
 * state the release moves (MOVES), a plain one on the first state that stays. Each names the target it is seeded with
 * and the one it points at after the upgrade: a moved id its MOVES target, every other id itself.
 *
 * @param {Record<string, ioBroker.Object>} previous the previous release's inventory
 * @returns {{ id: string, origin: string, seeded: unknown, expected: unknown }[]} the aliases, each with its state
 */
function userAliases(previous) {
  const states = Object.keys(previous).filter(id => previous[id].type === "state");
  const stays = states.find(id => !(id in MOVES));
  return [
    ...states
      .filter(id => id in MOVES)
      .flatMap((id, n) => [
        { id: `${ALIAS_ROOT}.plain.${n}`, origin: id, seeded: id, expected: MOVES[id] },
        {
          id: `${ALIAS_ROOT}.split.${n}`,
          origin: id,
          seeded: { read: id, write: id },
          expected: { read: MOVES[id], write: MOVES[id] },
        },
      ]),
    ...(stays ? [{ id: `${ALIAS_ROOT}.stays`, origin: stays, seeded: stays, expected: stays }] : []),
  ];
}

/** Round 189 (R189-32): when seedPrevious wrote the previous states' values — in the past, so a fresh write shows. */
const SEEDED_TS = Date.UTC(2026, 0, 1);

/** Round 189: the value each previous state held after seedPrevious (canonical val, ack, ts, lc, q), read back. */
const SEEDED_VALUES = new Map();

/**
 * Round 189 (R189-32): the value seedPrevious gives a previous state — its default, else one of its value type — with
 * a time, a last change and a quality of its own, as an installation holds it.
 *
 * @param {ioBroker.Object} obj the state object of the previous release
 * @returns {ioBroker.SettableState} the value to seed
 */
function seededValue(obj) {
  /** @type {Record<string, any>} */
  const common = obj.common ?? {};
  /** @type {Record<string, ioBroker.StateValue>} */
  const typed = { number: common.min ?? 0, boolean: false, string: "" };
  return {
    val: common.def !== undefined ? common.def : (typed[common.type ?? ""] ?? null),
    ack: true,
    ts: SEEDED_TS,
    lc: SEEDED_TS - 60000,
    q: 0x40,
  };
}

/**
 * Seed the previous release's objects before the start. Every state carries a recording marker (round 64): what hangs
 * on a datapoint is the user's — it goes on with the SAME datapoint (its id, or the one id a move gives it), never onto
 * a new datapoint, and never decides what the adapter creates, keeps or deletes (that shows up as a leftover or a
 * missing object against the committed inventory). Round 177: every object carries a name a user gave it in the old
 * installation — the name is the adapter's (krobi 2026-09-02, "a user has nothing to stir in the adapter's datapoints"),
 * so "every current object carries the current texts and roles" is red where the user's name stays after the start.
 * An object the release moves (MOVES) keeps the name of the old release: the move may read what the old release kept
 * in that name alone (a paired client's device type, measured in the round 177 lab run), and its new object carries
 * the current texts or is red there.
 * Round 177: the user's aliases on those states (userAliases) are there too, before the start.
 * Round 189 (R189-32): every state holds a value (seededValue; what it holds is read back into SEEDED_VALUES), and the
 * first state the release moves stands bare under its new id already — a move that stopped after it wrote its first new
 * datapoint, before the recording, the value and the delete; the start completes it.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {Record<string, ioBroker.Object>} previous the previous release's inventory
 */
async function seedPrevious(harness, previous) {
  const stopped = Object.keys(MOVES)
    .sort()
    .find(id => previous[id]?.type === "state");
  const states = Object.keys(previous).filter(id => previous[id].type === "state");
  // round 157 (inventory-template audit V31): the objects are independent — written together, not one after the other
  await Promise.all([
    ...Object.entries(previous).map(([id, obj]) => {
      const named = id in MOVES ? obj.common : { ...obj.common, name: "renamed by a user" };
      const common =
        obj.type === "state"
          ? { ...named, custom: { ...obj.common?.custom, [RECORDING]: { enabled: true, origin: id } } }
          : named;
      return harness.objects.setObjectAsync(id, { ...obj, common });
    }),
    ...userAliases(previous).map(({ id, origin, seeded }) =>
      harness.objects.setObjectAsync(id, {
        type: "state",
        common: {
          name: "alias of a user",
          type: previous[origin].common?.type,
          role: previous[origin].common?.role,
          read: true,
          write: true,
          alias: { id: seeded },
        },
        native: {},
      }),
    ),
    ...states.map(id => harness.states.setStateAsync(id, seededValue(previous[id]))),
    ...(stopped
      ? [
          harness.objects.setObjectAsync(MOVES[stopped], {
            type: "state",
            common: { ...previous[stopped].common, custom: undefined },
            native: {},
          }),
        ]
      : []),
  ]);
  await Promise.all(
    states.map(async id => {
      const state = await harness.states.getStateAsync(id);
      SEEDED_VALUES.set(id, canonical([state?.val, state?.ack, state?.ts, state?.lc, state?.q]));
    }),
  );
}

/** Round 67: the text a dump puts where the adapter stored a secret encrypted with its installation's secret. */
const ENCRYPTED_MARKER = "<encrypted with the installation secret>";

/**
 * Round 173: adapter-specific like FIXTURE_NATIVE — the native fields the adapter stores encrypted with its installation's
 * secret (encrypt(); a test writes that form with harness.encryptValue()). Their cipher differs from controller to controller; dumpObjects writes
 * ENCRYPTED_MARKER in their place (maskEncrypted). Empty where the adapter encrypts nothing. What goes into a file in
 * the instance data folder instead says CLAUDE_PATTERNS.md, section native „Wohin“.
 *
 * @type {string[]}
 */
const ENCRYPTED_NATIVE = [];

/**
 * Round 67 (reported by dl-manager): adapter-specific like feedFixtures. The previous release's dump carries
 * ENCRYPTED_MARKER wherever the adapter stored a secret encrypted with its installation's secret — no other controller
 * can read that cipher. Put a working secret back into every such seeded object, the fixture's value in the form the
 * adapter stores it (encrypted like the adapter does, e.g. with encryptPassword), so the upgrade starts on objects the
 * adapter can use. Empty where the dump masks nothing.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function restoreMaskedSecrets(harness) {}

/** @typedef {{ name: unknown, value: unknown }} SceneOption a scene as the adapter keeps it */

/**
 * The options of a scenes-endpoint capability as the adapter keeps them: named, with an object or number value.
 *
 * @param {Array<{name?: unknown, value?: unknown}> | undefined} options the capability's options
 * @returns {SceneOption[]} the options the adapter keeps
 */
function sceneOptions(options) {
  return (Array.isArray(options) ? options : [])
    .filter(o => o && typeof o.name === "string" && o.value != null && ["object", "number"].includes(typeof o.value))
    .map(o => ({ name: o.name, value: o.value }));
}

/**
 * A scene library answer in the form 3.2.1 caches it (`fetchSceneLibrary`): one entry per light effect with a code,
 * variants named `<scene>-<variant>`; the code is the effect's own before the scene's, only a number > 0
 * (`libraryCode`), the parameter only a non-empty text (`libraryParam`).
 *
 * @param {object | undefined} answer the light-effect-libraries answer of the fake cloud
 */
function cachedSceneLibrary(answer) {
  const codeOf = (effect, scene) => {
    const own = effect?.sceneCode;
    const code = own !== undefined && own !== null ? own : scene.sceneCode;
    return typeof code === "number" && Number.isFinite(code) && code > 0 ? code : 0;
  };
  const library = [];
  for (const category of answer?.data?.categories ?? []) {
    for (const scene of category.scenes ?? []) {
      if (typeof scene?.sceneName !== "string" || !scene.sceneName) continue;
      const effects = Array.isArray(scene.lightEffects) ? scene.lightEffects : [];
      if (effects.length === 0) {
        const sceneCode = codeOf(undefined, scene);
        if (sceneCode > 0) library.push({ name: scene.sceneName, sceneCode });
        continue;
      }
      for (const effect of effects) {
        const sceneCode = codeOf(effect, scene);
        if (sceneCode <= 0) continue;
        const entry = {
          name: effects.length > 1 && effect.scenceName ? `${scene.sceneName}-${effect.scenceName}` : scene.sceneName,
          sceneCode,
        };
        if (typeof effect.scenceParam === "string" && effect.scenceParam) entry.scenceParam = effect.scenceParam;
        if (effect.speedInfo?.supSpeed) {
          entry.speedInfo = {
            supSpeed: true,
            speedIndex: effect.speedInfo.speedIndex ?? 0,
            config: effect.speedInfo.config ?? "",
          };
        }
        library.push(entry);
      }
    }
  }
  return library;
}

/**
 * The SKU-cache entry the previous release (3.2.1) kept for one fixture device after a start against the fake cloud
 * (`goveeDeviceToCached`: the device without `RUNTIME_ONLY_KEYS`): capabilities from the device list; for a light (the
 * app group included) scenes, DIY scenes and snapshots from the scenes endpoints, the scene library, the empty SKU
 * features and — the account token is there — one packet entry per snapshot without commands (the fake cloud's
 * snapshot answer is empty, 3.2.1 remembers that too); the online stamp where the state answer reports the device
 * online; the LAN-seen stamp for the fake LAN light (its status stamps are runtime-only since 3.1.0); the gateway the
 * account list names. No `pushReports` and no segment count from a report: the previous release's fixture broker never
 * reported a device, and its inventory holds the tree of the device list alone.
 *
 * @param {object} device a FIXTURE device
 * @param {number} now the seed time
 */
function previousCacheEntry(device, now) {
  const light = device.type === "devices.types.light";
  /**
   * @type {{ scenes: SceneOption[], diyScenes: SceneOption[], snapshots: SceneOption[],
   *   sceneLibrary: Array<{ name: unknown, sceneCode: number }>, skuFeatures: Record<string, unknown> | null,
   *   [key: string]: unknown }}
   */
  const entry = {
    sku: device.sku,
    deviceId: device.device,
    name: device.deviceName,
    type: device.type,
    capabilities: device.capabilities,
    scenes: [],
    diyScenes: [],
    snapshots: [],
    sceneLibrary: [],
    musicLibrary: [],
    diyLibrary: [],
    skuFeatures: null,
  };
  if (light) {
    const captured = CAPTURED[device.device];
    const answer = captured?.scenes ?? scenesFor();
    const of = instance => sceneOptions(answer.capabilities.find(c => c.instance === instance)?.parameters?.options);
    entry.scenes = of("lightScene");
    entry.diyScenes = of("diyScene");
    if (entry.diyScenes.length === 0) {
      entry.diyScenes = (captured?.diyScenes ?? scenesFor()).capabilities.flatMap(c =>
        sceneOptions(c.parameters?.options),
      );
    }
    entry.snapshots = of("snapshot");
    if (entry.snapshots.length === 0) {
      const own = device.capabilities.find(
        c => c.type === "devices.capabilities.dynamic_scene" && c.instance === "snapshot",
      );
      entry.snapshots = sceneOptions(own?.parameters?.options);
    }
    entry.sceneLibrary = cachedSceneLibrary(SCENE_LIBRARIES[device.sku]);
    if (entry.snapshots.length > 0) {
      entry.snapshotBleCmds = entry.snapshots.map(s => ({ name: s.name, cmds: [] }));
    }
    entry.skuFeatures = {};
    entry.librariesCheckedAt = now;
    entry.scenesChecked = true;
  }
  const state =
    device.sku === "BaseGroup" ? [] : (CAPTURED[device.device]?.state.capabilities ?? stateFor(device.device));
  if (state.find(c => c.instance === "online")?.state?.value === true) {
    entry.lastSeenOnNetwork = now;
  }
  if (device.device === LAN_DEVICE.device) {
    entry.lastLanSeenAt = now;
  }
  const listed = APP_LIST.find(a => a.device === device.device);
  const gatewayInfo = listed && JSON.parse(listed.deviceExt.deviceSettings).gatewayInfo;
  if (gatewayInfo) {
    entry.gateway = gatewayInfo.bleName ? `${gatewayInfo.sku} (${gatewayInfo.bleName})` : gatewayInfo.sku;
    entry.gatewayDeviceId = gatewayInfo.device;
  }
  entry.cachedAt = now;
  return entry;
}

/**
 * Round 75 (reported by dl-manager): adapter-specific like feedFixtures. The previous release's dump carries objects
 * only; what that release kept in the instance data folder is not in it, and clearInstanceData has just emptied the
 * folder. 3.2.1 holds two things there after a start against this fixture, built here from its code
 * (`git show v3.2.1:src/…`; a lab run of the old tag is refused, Werkbank round 148): one SKU-cache file per fixture
 * device (`cache/<sku>_<id>.json`, `sku-cache.ts` + `device-manager/cache.ts`) and the account session
 * `mqtt-credentials.json` (`handlers/cloud-creds-handler.ts` `persistCreds`) — the fixture's login succeeds and its
 * IoT-key answer carries the client certificate. Stamped with the seed time so pruning, the 7-day memories and the
 * token lifetime judge them as fresh.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {object} previous the previous release's dump
 */
async function seedInstanceData(harness, previous) {
  const dataDir = path.join(internals(harness).testDir, "iobroker-data", `${ADAPTER}.0`);
  const cacheDir = path.join(dataDir, "cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const now = Date.now();
  for (const device of FIXTURE.devices) {
    const key = `${device.sku}_${device.device.replace(/:/g, "")}`.toLowerCase();
    fs.writeFileSync(path.join(cacheDir, `${key}.json`), JSON.stringify(previousCacheEntry(device, now), null, 2));
  }
  const config = await harness.objects.getObject("system.config");
  const secret = config?.native?.secret;
  if (typeof secret !== "string" || !secret) {
    throw new Error("system.config carries no secret — the credentials file cannot be encrypted like the adapter does");
  }
  fs.writeFileSync(path.join(dataDir, "mqtt-credentials.json"), previousCredentials(secret, now), { mode: 0o600 });
}

/**
 * The account session 3.2.1 kept after the fixture login (`persistCreds`): the client id derived from the address
 * (`deriveGoveeClientId`, UUIDv5 over the NIL namespace), token, certificate and its password encrypted with the
 * installation secret the way js-controller's `encrypt` does (`$/aes-192-cbc:<iv>:<cipher>` for a 48-hex secret), the
 * endpoint and account fields as the login and IoT-key answers carry them, the expiry from `token_expire_cycle`.
 *
 * @param {string} secret the installation secret of the throwaway controller
 * @param {number} now the seed time
 */
function previousCredentials(secret, now) {
  const encrypt = value => {
    if (!/^[0-9a-f]{48}$/.test(secret)) {
      let out = "";
      for (let i = 0; i < value.length; i++) {
        out += String.fromCharCode(secret[i % secret.length].charCodeAt(0) ^ value.charCodeAt(i));
      }
      return out;
    }
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv("aes-192-cbc", Buffer.from(secret, "hex"), iv);
    return `$/aes-192-cbc:${iv.toString("hex")}:${Buffer.concat([cipher.update(value), cipher.final()]).toString("hex")}`;
  };
  const hash = crypto
    .createHash("sha1")
    .update(Buffer.alloc(16))
    .update(FIXTURE_NATIVE.goveeEmail.trim().toLowerCase(), "utf8")
    .digest()
    .subarray(0, 16);
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  return JSON.stringify({
    accountKey: hash.toString("hex"),
    bearerToken: encrypt("fixture-bearer-token"),
    iotEndpoint: FIXTURE_IOT_ENDPOINT,
    p12Cert: encrypt(FIXTURE_TLS.p12),
    p12Pass: encrypt(FIXTURE_TLS.p12Pass),
    accountId: "1000001",
    accountTopic: "GA/fixture-account",
    tokenExpiresAt: now + 3600 * 1000,
  });
}

/**
 * Round 171 (reported by yamaha): adapter-specific like feedFixtures. Since round 170 a configured installation holds
 * its devices as own objects, not in the instance native (CLAUDE_PATTERNS.md § native „Wohin“) — the fixture native
 * alone starts an adapter without devices, or on the migration path of an older release. Write here the objects the
 * fixture setup holds before its first start (the device objects in the form this release stores them, e.g. with
 * harness.objects.setObjectAsync), so every fresh suite starts where a configured installation stands. Called right
 * after resetInstanceNative before every fresh start — never in the upgrade suite (seedPrevious lays its state) and
 * never on a running installation. Empty where the adapter's configuration is its native. govee-smart: empty — its
 * configuration is the native; the device objects come from the cloud list and the LAN scan.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function seedInstanceObjects(harness) {}

/**
 * Round 67: the objects of the namespace that still carry ENCRYPTED_MARKER — read raw from the database, never through
 * dumpObjects (an adapter's dump masks again). Checked right after the restore, before the start: later the adapter may
 * have rewritten or deleted the object, and a clean result would prove nothing about the seeded one.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function maskedSecretsLeft(harness) {
  const list = await harness.objects.getObjectList({ startkey: NS, endkey: `${NS}香` });
  return list.rows.filter(row => JSON.stringify(row.value).includes(ENCRYPTED_MARKER)).map(row => row.id);
}

/**
 * Round 87: wait until every state named (ids without the namespace) holds the wanted value.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {Record<string, unknown>} wanted id → value
 * @param {string} what what did not happen, in the failure message
 */
async function waitForStates(harness, wanted, what) {
  let wrong = [];
  const held = async () => {
    wrong = [];
    for (const [id, val] of Object.entries(wanted)) {
      const state = await harness.states.getStateAsync(`${NS}${id}`);
      if (state?.val !== val) {
        wrong.push(`${id} = ${JSON.stringify(state?.val)}, want ${JSON.stringify(val)}`);
      }
    }
    return wrong.length === 0;
  };
  if (!(await waitWindow(`the wanted states, else ${what}`, OUTAGE_DEADLINE_MS, held, 250))) {
    throw new Error(`${what} (deadline ${OUTAGE_DEADLINE_MS} ms):\n${wrong.join("\n")}`);
  }
}

/**
 * Round 87 (krobi 2026-10-02 23:26: no datapoint is deleted or emptied because a device is gone — the adapter shows
 * whether it is reachable): cut every counterpart, hold, bring it back. Returns when each phase began and the adapter's
 * own log lines of the outage and of the return. Round 96 (krobi 2026-10-06 17:55–17:56: nothing is reset either —
 * a value is a datapoint's content): it also returns every value of the namespace from before the cut, each state's
 * `def`, and every value the adapter wrote from the cut until the end of the return (`[id, value, time]`; a deleted or
 * expired state as `null`), and `back`, when the counterparts came back.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {{ deleted: string[] }} watch the suite's write watcher (watchObjectWrites)
 */
async function playOutage(harness, watch) {
  assert.ok(Object.keys(OUTAGE_SHOWN).length > 0, "OUTAGE_SHOWN names no state — nothing would show the outage");
  /** @type {Record<string, unknown>} */
  const before = {};
  for (const [id, val] of Object.entries(OUTAGE_SHOWN)) {
    before[id] = (await harness.states.getStateAsync(`${NS}${id}`))?.val;
    assert.notStrictEqual(before[id], val, `${id} already shows the outage before the cut`);
  }
  const values = new Map();
  const defs = new Map();
  const list = await harness.objects.getObjectListAsync({ startkey: NS, endkey: `${NS}香` });
  for (const row of list.rows) {
    if (row.value?.type === "state") {
      values.set(row.id, canonical((await harness.states.getStateAsync(row.id))?.val ?? null));
      defs.set(row.id, canonical(row.value.common?.def ?? null));
    }
  }
  const writes = [];
  const record = (id, state) => {
    if (id.startsWith(NS) && (!state || state.from === `system.adapter.${ADAPTER}.0`)) {
      writes.push([id, state ? canonical(state.val ?? null) : null, Date.now()]);
    }
  };
  harness.on("stateChange", record);
  const outage = {
    cut: Date.now(),
    deleted: watch.deleted.length,
    line: harness.getLogs().length,
    values,
    defs,
    writes,
    back: 0,
  };
  fs.writeFileSync(OUTAGE_FLAG, "");
  try {
    await waitForStates(harness, OUTAGE_SHOWN, "the adapter did not show the outage");
    const shown = Date.now();
    // round 157 (inventory-template audit V33): each phase says how long it took — the suite's minutes were not to be told
    // apart in a log before
    console.log(`      outage shown after ${Math.round((shown - outage.cut) / 1000)} s`);
    await waitWindow("the outage holds", Math.max(OUTAGE_HOLD_MS, shown - outage.cut));
  } finally {
    // A cut that stays on after a failed wait would cut every later suite of the run too.
    outage.back = Date.now();
    fs.rmSync(OUTAGE_FLAG, { force: true });
  }
  try {
    await waitForStates(harness, before, "the adapter did not show the return");
    console.log(`      return shown after ${Math.round((Date.now() - outage.back) / 1000)} s`);
    await waitWindow("settles after the return", SETTLE_MS);
  } finally {
    harness.removeListener("stateChange", record);
  }
  outage.lines = harness
    .getLogs()
    .slice(outage.line)
    .filter(l => l.from === `${ADAPTER}.0`);
  return outage;
}

/**
 * Round 100: every call the network hook counted (`<pid>.calls`) at or after `from` (ms; 0: the whole run), oldest
 * first. Round 165: through the master's recordLines — a read of what an earlier suite left is noted there, and D06 runs
 * the suites before this one with it; one that reads only its own calls runs alone.
 *
 * @param {number} [from] the earliest call of interest (ms)
 */
function readCalls(from = 0) {
  const answered = new Map(recordLines(RESOURCE_DIR, ".answered", from).map(a => [`${a.pid} ${a.n}`, a.t]));
  return recordLines(RESOURCE_DIR, ".calls", from)
    .filter(c => c.t >= from)
    .map(c => (answered.has(`${c.pid} ${c.n}`) ? { ...c, answered: answered.get(`${c.pid} ${c.n}`) } : c))
    .sort((a, b) => a.t - b.t);
}

/** Round 100: one channel to a counterpart — the kind of call, the host and the port. */
function channel(c) {
  return `${c.kind} ${c.host}:${c.port}`;
}

/**
 * Round 100 (krobi 2026-10-07 10:12: one device never blocks another): the counterpart the adapter reached first in the
 * starts before this suite hangs from the start of the next one — it takes the connection and never answers. The verdict
 * compares with `hang-idle`, the moment the adapter has no attempt at it open any more: a start loop that awaits the hung
 * device reaches the others only after that. A queue shared by every device AFTER their first contact is not seen here
 * (round 100, yamaha copy with one planted MusicCast queue: green) — the suite "one counterpart hangs mid-run" sees it
 * (round 107, playHangMidRun). Returns it
 * and every channel of the OTHER counterparts in those starts (a device reached over one channel can still wait on the hung
 * one over another); `hung` is null where there are fewer than two channels — the rule does not apply there. Round 113
 * (govee inv4): `usual` holds, per channel, the earliest it was reached in those starts, counted from its process's first
 * call — a channel whose first contact always comes later than the moment the adapter gives up on the hung one cannot
 * show a wait, and is not judged.
 */
function startHang() {
  const calls = readCalls().filter(c => !c.kind.startsWith("hang-"));
  const opened = new Map();
  /** @type {Record<string, number>} */
  const usual = {};
  for (const c of calls) {
    opened.set(c.pid, opened.get(c.pid) ?? c.t);
    usual[channel(c)] = Math.min(usual[channel(c)] ?? Infinity, c.t - opened.get(c.pid));
  }
  const hosts = [...new Set(calls.map(c => c.host))];
  if (hosts.length >= 2) {
    fs.writeFileSync(HANG_FLAG, hosts[0]);
    const others = [...new Set(calls.filter(c => c.host !== hosts[0]).map(channel))];
    return { hung: hosts[0], others, usual, since: Date.now() };
  }
  // Round 104: every counterpart on one host (fixtures on 127.0.0.1) — one CHANNEL hangs, the hook takes `<host> <port>`
  const ports = [...new Set(calls.map(c => `${c.host} ${c.port}`))];
  if (ports.length < 2) {
    return { hung: null, others: [], usual, since: Date.now() };
  }
  fs.writeFileSync(HANG_FLAG, ports[0]);
  const others = [...new Set(calls.filter(c => `${c.host} ${c.port}` !== ports[0]).map(channel))];
  return { hung: ports[0], others, usual, since: Date.now() };
}

/**
 * Round 100: wait until every other counterpart was reached, at most HANG_DEADLINE_MS, then let the hung one go. Returns
 * every call since the start; feedFixtures runs alongside, because it may wait for the hung counterpart too.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {{ hung: string | null, others: string[], usual: Record<string, number>, since: number }} hang what startHang chose
 */
async function playHang(harness, hang, restarts) {
  let fed = Promise.resolve();
  let played;
  try {
    if (hang.hung === null) {
      return { ...hang, calls: [] };
    }
    fed = feedFixtures(harness).then(
      () => undefined,
      err => err,
    );
    let calls = [];
    const reached = async () => {
      // A restart the host plays ends the process, and its hung connections close as if it gave up: only the process
      // started last is judged, its deadline counting from its own first call (a restart costs it nothing).
      await restarts.done;
      const all = readCalls(hang.since);
      const pid = [...new Set(all.map(c => c.pid))].at(-1);
      calls = all.filter(c => c.pid === pid);
      return (
        hang.others.every(k => calls.some(c => !c.kind.startsWith("hang-") && channel(c) === k)) ||
        Date.now() > (calls[0]?.t ?? hang.since) + HANG_DEADLINE_MS
      );
    };
    await waitWindow("every other counterpart reached while one hangs", Infinity, reached, 500);
    played = { ...hang, calls };
  } finally {
    fs.rmSync(HANG_FLAG, { force: true });
  }
  // Round 157 (inventory-template audit V18): feedFixtures may wait on the hung counterpart — released, it ends before the
  // next suite starts (at most START_DEADLINE_MS); left running it fed into the next suite's fresh database
  await waitWindow("the feed ends", START_DEADLINE_MS, fed);
  return played;
}

/**
 * Round 113 (govee inv4: an app-version check called once at the start was chosen and never hung): the counterpart that
 * hangs mid-run is the one this process talked to last over a request or a connection, among those it reached at least
 * twice in the warm-up — a single contact never comes again. One that only gets datagrams never waits on an answer; a
 * host hangs as a whole where the requests go to two hosts or more, else one channel. Returns the word for the hang file
 * (null where none qualifies) and every channel of the others.
 *
 * @param {{ kind: string, host: string, port: number, t: number }[]} seen the warm-up's calls of one process, oldest first
 */
function midRunHang(seen) {
  const asked = seen.filter(c => c.kind !== "udp");
  const byHost = new Set(asked.map(c => c.host)).size >= 2;
  const wordOf = c => (byHost ? c.host : `${c.host} ${c.port}`);
  const count = new Map();
  for (const c of asked) {
    count.set(wordOf(c), (count.get(wordOf(c)) ?? 0) + 1);
  }
  const last = asked.filter(c => count.get(wordOf(c)) >= 2).at(-1);
  const word = last === undefined ? null : wordOf(last);
  const others = word === null ? [] : [...new Set(seen.filter(c => wordOf(c) !== word).map(channel))];
  return { word, others };
}

/**
 * Round 107 (W100-5, krobi 2026-10-07 10:12: one device never blocks another): the adapter first runs undisturbed for
 * HANG_WARMUP_MS (a restart the host plays starts the warm-up again), then the counterpart it talks to (midRunHang, round
 * 113) begins to hang while the adapter already talks to it — an open connection goes silent, every new contact
 * hangs — until HANG_DEADLINE_MS have passed. Returns the hung counterpart and every channel of the others, the calls of
 * that one process from the start of its warm-up, and the end.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {{ done: Promise<void> }} restarts the host play of the suite
 */
async function playHangMidRun(harness, restarts) {
  const since = Date.now();
  const fed = feedFixtures(harness).then(
    () => undefined,
    err => err,
  );
  let pid;
  let warm = since;
  const warmedUp = async () => {
    await restarts.done;
    const calls = readCalls(since);
    const last = [...new Set(calls.map(c => c.pid))].at(-1);
    if (last !== pid) {
      pid = last;
      warm = calls.find(c => c.pid === pid)?.t ?? Date.now();
    }
    return Date.now() >= warm + HANG_WARMUP_MS;
  };
  // the warm-up counts from the first call of the process started last — the cap moves with it, so it is warmedUp's
  await waitWindow("the warm-up before the hang", Infinity, warmedUp, 500);
  const seen = readCalls(warm).filter(c => c.pid === pid && !c.kind.startsWith("hang-"));
  const { word, others } = midRunHang(seen);
  if (word === null) {
    console.log(
      "      no counterpart was reached twice over a request or a connection in the warm-up — nothing hangs mid-run",
    );
  }
  const hang = { hung: others.length > 0 ? word : null, others, since: Date.now() };
  if (hang.hung !== null) {
    fs.writeFileSync(HANG_FLAG, hang.hung);
  }
  let played;
  try {
    if (hang.hung !== null) {
      await waitWindow("one counterpart hangs mid-run", hang.since + HANG_DEADLINE_MS - Date.now());
    }
    played = { ...hang, pid, end: Date.now(), calls: readCalls(warm).filter(c => c.pid === pid) };
  } finally {
    fs.rmSync(HANG_FLAG, { force: true });
  }
  // Round 157 (V18): as in playHang — the feed ends before the next suite, at most START_DEADLINE_MS
  await waitWindow("the feed ends", START_DEADLINE_MS, fed);
  return played;
}

/**
 * Round 100 (krobi 2026-10-07 10:14): the limits the adapter defines — `counterparts[]`, each with `name`, `match`
 * (`host`, `port`, `kind`: http, tcp, tcp-write or udp — every field given must fit; `tcp` a raw connection the adapter
 * opens itself, `tcp-write` every write on it, round 104 — a corked batch once, round 172; round 171: an http client's, a
 * fetch's or a WebSocket's request
 * counts once, as `http`; `network: "private"`, `method`, `pathPattern`, `bodyPattern`) and
 * `limits[]` (`max` calls in `seconds` or, round 171, `concurrent: true` for calls open at once; `per` account, host or
 * device; and the `source`: a link to the documentation, a measurement with its date, or the adapter's own cap).
 */
function apiLimits() {
  assert.ok(
    fs.existsSync(API_LIMITS),
    "src/lib/api-limits.json is missing — the adapter defines no limit for the counterparts it calls",
  );
  return JSON.parse(fs.readFileSync(API_LIMITS, "utf8")).counterparts;
}

// Round 100: whether a counted call belongs to a declared counterpart — round 171: the one rule of test/fleet-suites.js
// (host, hostPattern, network, port, kind, method, pathPattern, bodyPattern), which also judges every limit. Round 172
// (govee 2026-11-08): a test that fits calls reads them through its limitCalls, which joins each HTTP call's body —
// readCalls() carries none, and a counterpart declared by its bodyPattern was never reached
const { fits, limitCalls } = require("./fleet-suites.js");

/**
 * Round 101 (krobi 2026-10-07 15:54): a value the adapter can be told for a writable state — another entry of `states`,
 * the other boolean (a button: a press), a number inside min/max other than now, another colour, the current text.
 * Round 133 (govee CI 39408072351): every writable state gets one — D10 demands that each reaches the adapter's stateChange,
 * and null left 36 govee states without a command (an empty text, a list holding only the current key, min = max); then
 * the same key or number again, a colour or "command" for an empty text, the current value or an empty JSON otherwise.
 *
 * @param {Record<string, any>} common the state's common
 * @param {any} now its value now
 */
function commandValue(common, now) {
  if (common.states && typeof common.states === "object") {
    const keys = Array.isArray(common.states) ? common.states.map(String) : Object.keys(common.states);
    if (keys.length > 0) {
      const next = keys.find(k => k !== String(now)) ?? keys[0];
      return common.type === "number" ? Number(next) : common.type === "boolean" ? next === "true" : next;
    }
  }
  if (common.type === "boolean") {
    return String(common.role ?? "").startsWith("button") ? true : now !== true;
  }
  if (common.type === "number") {
    const min = typeof common.min === "number" ? common.min : 0;
    const max = typeof common.max === "number" ? common.max : min + 100;
    const step = typeof common.step === "number" && common.step > 0 ? common.step : 1;
    return now === min ? Math.min(max, min + step) : min;
  }
  if (common.type === "string") {
    if (typeof now === "string" && /^#[0-9a-f]{6}$/i.test(now)) {
      return now.toLowerCase() === "#123456" ? "#654321" : "#123456";
    }
    if (typeof now === "string" && now !== "") {
      return now;
    }
    return String(common.role ?? "").includes("color") ? "#123456" : "command";
  }
  if (now !== null && now !== undefined) {
    return now;
  }
  return common.type === "array" ? "[]" : common.type === "json" || common.type === "object" ? "{}" : "command";
}

/**
 * Round 157 (inventory-template audit V21): the moment the adapter gave up the last hung attempt a command opened (its
 * `hang-start` carries the command as its cause, network hook) — 0 when no command hung, null while one is still open.
 *
 * @param {number} since the first command
 */
function commandGaveUp(since) {
  const open = new Map();
  let last = 0;
  for (const c of readCalls(since)) {
    const key = `${c.host} ${c.port}`;
    if (c.kind === "hang-start") {
      open.set(key, [...(open.get(key) ?? []), c.cause !== undefined]);
    } else if (c.kind === "hang-end" && open.get(key)?.length && open.get(key).shift()) {
      last = c.t;
    }
  }
  return [...open.values()].some(list => list.includes(true)) ? null : last;
}

/**
 * Round 101 (krobi 2026-10-07 15:54, GV-13 as the fleet rule for every adapter that talks to devices: never set ack true
 * unless the device confirmed it): every counterpart hangs and nothing reaches the adapter any more (the
 * network hook with `*` in HANG_FLAG), then every writable state of the adapter gets one command (commandValue), and the
 * suite waits COMMAND_WINDOW_MS — since round 157 at least, and until every hung attempt of a command was given up plus
 * SETTLE_MS (commandGaveUp). Returns the commands, every `ack: true` the adapter wrote on them, and every call the
 * hook counted with a command as its cause — the calls a command made, awaited or not.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function playCommands(harness) {
  const list = await harness.objects.getObjectListAsync({ startkey: NS, endkey: `${NS}香` });
  const writable = list.rows.map(r => r.value).filter(o => o?.type === "state" && o.common?.write !== false);
  const run = {
    /** @type {Array<{ id: string, val: unknown, t: number, sole: boolean }>} */
    writes: [],
    /** @type {Array<[string, number]>} */
    acks: [],
    since: Date.now(),
  };
  const acknowledged = (id, state) => {
    if (id.startsWith(NS) && state?.ack === true && state.from === `system.adapter.${ADAPTER}.0`) {
      run.acks.push([id, state.ts]);
    }
  };
  fs.writeFileSync(HANG_FLAG, "*");
  harness.on("stateChange", acknowledged);
  try {
    for (const obj of writable) {
      const now = (await harness.states.getStateAsync(obj._id))?.val ?? null;
      const val = commandValue(obj.common, now);
      if (val !== null) {
        // round 134: a list whose only entry is the current one offers no command; D10 still hands the
        // write to stateChange, the confirmation leaves it out (until round 133 it got no write at all)
        const list = obj.common.states;
        const sole =
          typeof list === "object" && list !== null && Object.keys(list).length > 0 && String(val) === String(now);
        run.writes.push({ id: obj._id, val, t: Date.now(), sole });
        await harness.states.setStateAsync(obj._id, { val, ack: false });
      }
    }
    await waitWindow("commands nobody answers", COMMAND_WINDOW_MS);
    // Round 157 (inventory-template audit V21): an adapter that confirms a command once its own timeout ran out did it
    // unseen whenever that timeout is longer than the window — it stays open until every hung attempt of a command was
    // given up and SETTLE_MS after it, at most HANG_DEADLINE_MS from the first command (a call that never ends is D21's)
    const settledAfterGivingUp = () => {
      const gaveUp = commandGaveUp(run.since);
      return gaveUp !== null && Date.now() >= gaveUp + SETTLE_MS;
    };
    await waitWindow(
      "every hung command given up",
      run.since + HANG_DEADLINE_MS - Date.now(),
      settledAfterGivingUp,
      500,
    );
    console.log(`      commands watched ${Math.round((Date.now() - run.since) / 1000)} s`);
  } finally {
    harness.removeListener("stateChange", acknowledged);
    fs.rmSync(HANG_FLAG, { force: true });
  }
  run.calls = readCalls(run.since).filter(c => c.cause !== undefined && !c.kind.startsWith("hang-"));
  return run;
}

/**
 * Round 107: a command to a state SEND_CONFIRMED grants may be confirmed once it went out — at least one call in its own
 * context, and every one of them a kind that waits for no answer (a UDP datagram, a write on a connection already open).
 * A request that waits (HTTP, fetch, a new connection) never gets its answer while everything hangs, so such a command
 * stays unconfirmed even for a granted state (krobi 09:31 / 09:39: sent without error, or the cloud's "success").
 *
 * @param {{ calls: { kind: string, cause?: string }[] }} command
 * @param {string} id
 */
function sentWithoutAnswer(command, id) {
  const rel = id.slice(NS.length).split(".");
  const granted = SEND_CONFIRMED.some(p => {
    const parts = p.split(".");
    return parts.length === rel.length && parts.every((s, i) => s === "*" || s === rel[i]);
  });
  const caused = command.calls.filter(c => c.cause === id);
  return granted && caused.length > 0 && caused.every(c => c.kind === "udp" || c.kind === "tcp-write");
}

/** Round 87: the network records (`<pid>.net`, test/network-hook.js) present now — a suite reads only the ones after. */
function networkFiles() {
  return new Set(fs.readdirSync(RESOURCE_DIR).filter(f => f.endsWith(".net")));
}

/**
 * Round 97: one `diagnostics` message to the adapter and its answer, as the admin card sends it.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {{ action: string, [key: string]: unknown }} message the message
 */
function askDiagnostics(harness, message) {
  const answer = new Promise(resolve => harness.sendTo(`${ADAPTER}.0`, "diagnostics", message, resolve));
  return withinDeadline(answer, REPORT_DEADLINE_MS, `no answer to the diagnostics message ${message.action}`);
}

/**
 * Round 97 (DB-01: a report is made and downloaded, never stored by the adapter): every file in the instance's data
 * folder and in the file store of its namespace, with size and modification time.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
function instanceFiles(harness) {
  const files = {};
  const walk = dir => {
    for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(file);
      } else {
        const stat = fs.statSync(file);
        files[path.relative(internals(harness).testDir, file)] = `${stat.size} ${stat.mtimeMs}`;
      }
    }
  };
  const data = path.join(internals(harness).testDir, "iobroker-data");
  walk(path.join(data, `${ADAPTER}.0`));
  walk(path.join(data, "files", `${ADAPTER}.0`));
  return files;
}

/**
 * Round 97 (krobi 2026-10-06, DB-01 to DB-13): ask for every device's report the way the admin card does — `list`, then
 * `start` and `result` every REPORT_POLL_MS until it is done — first with every counterpart there, then with every
 * counterpart gone (the outage switch, until OUTAGE_SHOWN shows it). Round 104 (krobi 2026-10-07 20:53, every fleet rule
 * complete and checked in the gate): between the two, every connected device's report once more while every
 * counterpart is silent (the hang file `*`) — a live read that really asks the device gets no answer then, one that
 * makes its answer up still says `read` (DB-02); the reports of one round run side by side in the adapter (the jobs keep
 * their state per device). Returns the devices and reports of the three rounds, the files, state keys, values and deletions before
 * and after, the window of the reports, and every value the adapter wrote while it made them.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {{ deleted: string[] }} watch the suite's write watcher (watchObjectWrites)
 */
async function playReports(harness, watch) {
  await harness.enableSendTo();
  // The jobs of one round run side by side in the adapter; the messages go one at a time — the harness keeps one
  // answer slot per message, two at once get each other's answer (measured round 104, yamaha copy: eight starts at once,
  // eight answers naming the first device).
  const fetchReports = async devices => {
    const jobs = [];
    for (const device of devices) {
      const started = await askDiagnostics(harness, { action: "start", device });
      assert.ok(
        typeof started?.job === "string",
        `start of the report for ${device} answered ${JSON.stringify(started)}`,
      );
      jobs.push({ device, job: started.job, deadline: Date.now() + REPORT_DEADLINE_MS });
    }
    const done = [];
    const finished = async () => {
      for (const job of [...jobs]) {
        const answer = await askDiagnostics(harness, { action: "result", job: job.job });
        if (!answer?.pending) {
          done.push({ device: job.device, answer });
          jobs.splice(jobs.indexOf(job), 1);
        } else {
          assert.ok(
            Date.now() < job.deadline,
            `the report for ${job.device} was not done (deadline ${REPORT_DEADLINE_MS} ms)`,
          );
        }
      }
      return jobs.length === 0;
    };
    // past the last deadline every job still pending fails its assert — the cap itself never ends the wait
    await waitWindow(
      "every report done",
      Math.max(0, ...jobs.map(job => job.deadline)) - Date.now() + REPORT_POLL_MS,
      finished,
      REPORT_POLL_MS,
    );
    return done;
  };
  const run = {
    files: instanceFiles(harness),
    keys: new Set(await harness.states.getKeys(`${NS}*`)),
    values: await dumpStates(harness),
    deleted: watch.deleted.length,
    start: Date.now(),
    writes: [],
    onlineWrites: [],
  };
  const recordInto = list => (id, state) => {
    if (id.startsWith(NS) && (!state || state.from === `system.adapter.${ADAPTER}.0`)) {
      list.push(id);
    }
  };
  const online = recordInto(run.onlineWrites);
  harness.on("stateChange", online);
  try {
    run.devices = (await askDiagnostics(harness, { action: "list" }))?.devices ?? [];
    run.reports = await fetchReports(run.devices.map(device => device.value));
  } finally {
    harness.removeListener("stateChange", online);
  }
  run.valuesAfterOnline = await dumpStates(harness);
  // past the gap a finished report keeps before the same device's next one
  await waitWindow("the gap before the next report", REPORT_POLL_MS);
  fs.writeFileSync(HANG_FLAG, "*");
  try {
    run.silent = await fetchReports(run.devices.filter(d => d.connected).map(device => device.value));
  } finally {
    fs.rmSync(HANG_FLAG, { force: true });
  }
  // back to what showed the connection before the silence, before the outage round begins
  const before = Object.fromEntries(Object.keys(OUTAGE_SHOWN).map(id => [id, run.values[`${NS}${id}`]?.val]));
  await waitForStates(harness, before, "the adapter did not come back after the silent counterparts");
  const record = recordInto(run.writes);
  fs.writeFileSync(OUTAGE_FLAG, "");
  try {
    await waitForStates(harness, OUTAGE_SHOWN, "the adapter did not show the outage");
    // past the gap a finished report keeps before the same device's next one
    await waitWindow("the gap before the next report", REPORT_POLL_MS);
    harness.on("stateChange", record);
    run.offlineDevices = (await askDiagnostics(harness, { action: "list" }))?.devices ?? [];
    run.offline = await fetchReports(run.offlineDevices.map(device => device.value));
  } finally {
    harness.removeListener("stateChange", record);
    run.end = Date.now();
    fs.rmSync(OUTAGE_FLAG, { force: true });
  }
  run.filesAfter = instanceFiles(harness);
  run.keysAfter = await harness.states.getKeys(`${NS}*`);
  return run;
}

/**
 * Round 87: what the adapter's processes since `seen` listened, bound, joined, sent and connected — a test hook's own
 * entries (`hook`) left out.
 *
 * @param {Set<string>} seen the record files before the suite's start (networkFiles)
 */
function networkUse(seen) {
  return fs
    .readdirSync(RESOURCE_DIR)
    .filter(f => f.endsWith(".net") && !seen.has(f))
    .flatMap(f =>
      fs
        .readFileSync(path.join(RESOURCE_DIR, f), "utf8")
        .split("\n")
        .filter(Boolean)
        .map(l => JSON.parse(l)),
    )
    .filter(r => !r.hook);
}

/**
 * Round 104 (krobi 2026-10-03 12:01, GV-28, his answer for every listener: fakeroku only warns because every Roku has a
 * port of its own; when the adapter cannot communicate at all, that is a fatal error): the ports another program may
 * hold before the adapter starts — every `primary` port of fleet.json
 * `listenPorts` and the first device's port of a `perDevice` entry, at the value the fixture gives it — and every other
 * port the adapter declares (`secondary`, the other devices), each a path it can still talk on. `shared` ports (SSDP)
 * are no path of their own, and an answer that came in on one is none either (`shared`, round 173). `declared` holds
 * every port fleet.json names, at its fixture value (F6, round 104).
 */
function listenPortPlan() {
  const file = path.join(ADAPTER_DIR, "fleet.json");
  const fleet = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const native = { ...require(path.join(ADAPTER_DIR, "io-package.json")).native, ...FIXTURE_NATIVE };
  const taken = [];
  const others = [];
  const shared = [];
  const declared = new Set();
  for (const entry of fleet.listenPorts ?? []) {
    if (entry.role === "perDevice") {
      const [list, key] = String(entry.key).split("[].");
      const ports = (Array.isArray(native[list]) ? native[list] : []).map(d => Number(d?.[key])).filter(n => n > 0);
      taken.push(...ports.slice(0, 1).map(port => ({ protocol: entry.protocol, port })));
      others.push(...ports.slice(1));
      ports.forEach(port => declared.add(port));
    } else {
      const port = Number(entry.fixed ?? native[entry.key]);
      if (port > 0) {
        declared.add(port);
        if (entry.role === "primary") {
          taken.push({ protocol: entry.protocol, port });
        } else if (entry.role === "secondary") {
          others.push(port);
        } else if (entry.role === "shared") {
          shared.push(port);
        }
      }
    }
  }
  return { taken, others, shared, declared, address: native.bind || "0.0.0.0" };
}

/**
 * Round 104: hold each port the way another program would — a TCP server, an exclusive UDP socket — on the address the
 * adapter binds. Round 148 (fakeroku, measured on macOS): a holder on 0.0.0.0 leaves `::` free, and an adapter that binds
 * "all addresses" without a host listens dual-stack there — so "all" is held dual-stack on `::`; a connection to the holder
 * is dropped at once, so closing it never waits on a client.
 *
 * @param {{ protocol: string, port: number }[]} ports the ports
 * @param {string} address the address
 */
async function takePorts(ports, address) {
  const held = [];
  const all = address === "0.0.0.0";
  for (const { protocol, port } of ports) {
    const holder =
      protocol === "udp"
        ? require("node:dgram").createSocket({ type: all ? "udp6" : "udp4", reuseAddr: false })
        : require("node:net").createServer(socket => socket.destroy());
    await new Promise((resolve, reject) => {
      holder.once("error", reject);
      if (protocol === "udp") {
        /** @type {import("node:dgram").Socket} */ (holder).bind(
          { port, address: all ? "::" : address, exclusive: true },
          () => resolve(undefined),
        );
      } else {
        /** @type {import("node:net").Server} */ (holder).listen(port, all ? "::" : address, () => resolve(undefined));
      }
    });
    held.push(holder);
  }
  return held;
}

/**
 * Round 148 (fakeroku; measured with mocha 2026-10-27): release the held ports within a second at most — a suite's after()
 * that fails or hangs makes mocha skip the harness's own teardown registered behind it, and the adapter process outlives
 * the run with its ports and the database lock.
 *
 * @param {Array<{ close: (cb: () => void) => void }>} held the holders of takePorts
 */
function releasePorts(held) {
  const closed = Promise.all(
    held.map(h => /** @type {Promise<void>} */ (new Promise(resolve => h.close(() => resolve())))),
  );
  return waitWindow("the held ports close", 1000, closed);
}

/** Round 104 (DB-01): every file the adapter process wrote (`<pid>.files`, test/network-hook.js), with its time. */
function fileWrites() {
  return fs
    .readdirSync(RESOURCE_DIR)
    .filter(f => f.endsWith(".files"))
    .flatMap(f =>
      fs
        .readFileSync(path.join(RESOURCE_DIR, f), "utf8")
        .split("\n")
        .filter(Boolean)
        .map(l => JSON.parse(l)),
    );
}

/**
 * Round 104: every answer a counterpart sent (`<pid>.answers`, test/network-hook.js) from `from` until `until`, with the
 * adapter's own port it came in on (`local`). Round 174: with `own` ports, a process counts only until something came in
 * on one of them — what the adapter asks a counterpart because a client asked the adapter over its own port is no path
 * of its own once another program holds that port. A request that reached an http server of the adapter (kind
 * `asked`) marks that place and is never returned: the adapter serves it, no counterpart answered with it.
 */
function readAnswers(from, until = Infinity, own = new Set()) {
  return fs
    .readdirSync(RESOURCE_DIR)
    .filter(f => f.endsWith(".answers"))
    .flatMap(f => {
      const all = fs
        .readFileSync(path.join(RESOURCE_DIR, f), "utf8")
        .split("\n")
        .filter(Boolean)
        .map(l => JSON.parse(l));
      const asked = all.findIndex(a => own.has(a.local));
      return (asked < 0 ? all : all.slice(0, asked)).filter(a => a.kind !== "asked");
    })
    .filter(a => a.t >= from && a.t < until);
}

/**
 * Round 87: every place the adapter used another address than `address` — a server on another address, a connection
 * from another source, a UDP socket on every address that joins no group on `address`, a group joined elsewhere, a
 * datagram that leaves from another address or, for multicast, through another interface.
 *
 * @param {object[]} use the records (networkUse)
 * @param {string} address the chosen address
 */
function offTheAddress(use, address) {
  const wrong = [];
  const sockets = new Map();
  for (const r of use) {
    if (r.kind === "listen" && r.host !== address) {
      wrong.push(`listens on ${r.host}:${r.port}`);
    }
    if (r.kind === "connect" && r.localAddress !== address) {
      wrong.push(`connects to ${r.host}:${r.port} from ${r.localAddress ?? "any address"}`);
    }
    // round 104: a fetch a fixture answers opens no socket — without a dispatcher of its own it is bound to nothing
    if (r.kind === "fetch" && !r.bound) {
      wrong.push(`fetches ${r.host}:${r.port} without a dispatcher on the chosen address`);
    }
    if (r.kind === "join" && r.iface !== address) {
      wrong.push(`joins ${r.group} on ${r.iface ?? "the default interface"}`);
    }
    if (r.id !== undefined) {
      const s = sockets.get(r.id) ?? { joins: 0, egress: [], sends: [] };
      if (r.kind === "bind") s.bind = r;
      if (r.kind === "join") s.joins++;
      if (r.kind === "egress") s.egress.push(r.iface);
      if (r.kind === "send") s.sends.push(r);
      sockets.set(r.id, s);
    }
  }
  for (const s of sockets.values()) {
    const bound = s.bind?.address;
    if (s.bind && bound !== address && s.joins === 0) {
      wrong.push(`UDP socket on ${bound}:${s.bind.port}`);
    }
    for (const t of s.sends) {
      const multicast = /^2(2[4-9]|3\d)\./.test(t.host);
      if (multicast ? !s.egress.includes(address) : bound !== address) {
        wrong.push(
          `sends to ${t.host}:${t.port} from ${multicast ? (s.egress.at(-1) ?? "the default interface") : (bound ?? "any address")}`,
        );
      }
    }
  }
  return [...new Set(wrong)];
}

/**
 * Round 87 (krobi 2026-10-02 23:52, F-05 of fakeroku as the fleet rule): a client from another network gets no answer —
 * every server and UDP port the adapter opened on `address` is asked once from LAN_ADDRESS (round 182: the chosen
 * address is 127.0.0.1, the machine's address in another network asks). A TCP reply counts unless it is an HTTP status of
 * 400 or above; any UDP reply counts. Round 183 (R183-5): a TCP port that sends no byte on plain text, or a TLS alert, is
 * asked again inside the TLS handshake without a certificate check — a TLS listener (the HTTPS option of the master
 * secure-webserver.ts) answers only there.
 *
 * @param {object[]} use the records (networkUse)
 * @param {string} address the chosen address
 */
async function askFromAnotherNetwork(use, address) {
  const answered = [];
  const asked = new Set();
  for (const r of use) {
    if (r.kind === "listen" && !asked.has(`tcp ${r.port}`)) {
      asked.add(`tcp ${r.port}`);
      const ask = secure =>
        new Promise(resolve => {
          let data = "";
          const where = { host: address, port: r.port, localAddress: LAN_ADDRESS };
          const socket = secure
            ? require("node:tls").connect({ ...where, rejectUnauthorized: false })
            : require("node:net").connect(where);
          const wait = setTimeout(() => socket.destroy(), 1500);
          socket.on(secure ? "secureConnect" : "connect", () => socket.write("GET / HTTP/1.0\r\n\r\n"));
          socket.on("data", d => (data += d));
          socket.on("error", () => {});
          socket.on("close", () => {
            clearTimeout(wait);
            resolve(data);
          });
        });
      const plain = await ask(false);
      const reply = plain && !plain.startsWith("\u0015\u0003") ? plain : await ask(true);
      const status = /^HTTP\/\d(?:\.\d)? (\d{3})/.exec(reply);
      if (reply && !(status && Number(status[1]) >= 400)) {
        answered.push(`TCP ${address}:${r.port} answered a client from ${LAN_ADDRESS}`);
      }
    }
    if (r.kind === "bind" && r.port && !asked.has(`udp ${r.port}`)) {
      asked.add(`udp ${r.port}`);
      const reply = await new Promise(resolve => {
        const socket = require("node:dgram").createSocket("udp4");
        const wait = setTimeout(() => {
          socket.close();
          resolve(false);
        }, 1500);
        socket.on("message", () => {
          clearTimeout(wait);
          socket.close();
          resolve(true);
        });
        socket.bind(0, LAN_ADDRESS, () =>
          socket.send(
            'M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: ssdp:all\r\n\r\n',
            r.port,
            address,
          ),
        );
      });
      if (reply) {
        answered.push(`UDP ${address}:${r.port} answered a sender from ${LAN_ADDRESS}`);
      }
    }
  }
  return answered;
}

tests.integration(ADAPTER_DIR, {
  controllerVersion: "stable",
  defineAdditionalTests({ suite: harnessSuite }) {
    // Round 165: the template's own suites write their suites, tests, starts and stops into d06-events.jsonl like the
    // fleet suites (lab run 2026-10-31: without it 103 s of a 222 s D06 left events); B02 audit_inventory_suites_keyed.
    // The contract of D06 per suite (pre-release.py runs only the suites whose key moved): suiteState names every
    // binding of this file a function writes, as plain values; restoreState sets each of them again — the master hands
    // a suite after a left-out one the state the whole run gives it (READ_ONLY gathers over every suite, the root
    // after() judges with it). scripts/inventory-suites.mjs refuses a binding neither names: D06 then runs whole.
    // govee-smart: the fake cloud's device list — feedReservedNames lists two devices for its sync and takes them back.
    const suite = require("./fleet-suites.js").withProtocol(harnessSuite, {
      RESOURCE_DIR,
      suiteState: () => ({
        counting,
        READ_ONLY: [...READ_ONLY],
        SEEDED_VALUES: [...SEEDED_VALUES],
        FIXTURE_DEVICES: JSON.parse(JSON.stringify(FIXTURE.devices)),
      }),
      restoreState: state => {
        counting = state.counting;
        READ_ONLY.clear();
        state.READ_ONLY.forEach(id => READ_ONLY.add(id));
        SEEDED_VALUES.clear();
        state.SEEDED_VALUES.forEach(([id, held]) => SEEDED_VALUES.set(id, held));
        FIXTURE.devices.splice(0, FIXTURE.devices.length, ...state.FIXTURE_DEVICES);
      },
    });
    suite("object inventory", getHarness => {
      let harness;
      let watch;
      let restarts;
      let seen;
      before(async function () {
        this.timeout(120000);
        harness = getHarness();
        clearInstanceData(harness);
        watch = await watchObjectWrites(harness);
        await resetInstanceNative(harness, await fixtureNative());
        await seedInstanceObjects(harness);
        await setSystemLanguage(harness, FIRST_LANGUAGE);
        seen = networkFiles();
        restarts = playControllerRestarts(harness, watch, NETWORK_HOOK);
        await harness.startAdapterAndWait(false, adapterEnv(NETWORK_HOOK));
        await feedFixtures(harness);
        await restarts.done;
        await waitForAdapterWork(harness);
      });

      // Round 104 (krobi 2026-09-15 09:12: every listener, fixed ports included, F6): every port the adapter asks for
      // while it runs stands in fleet.json `listenPorts` — the package check reads the source, this the running process.
      it("listens only on the ports it declares", function () {
        const { declared } = listenPortPlan();
        const undeclared = [
          ...new Set(
            networkUse(seen)
              .filter(r => (r.kind === "listen" || r.kind === "bind") && r.asked > 0 && !declared.has(r.asked))
              .map(r => `${r.kind} ${r.asked}`),
          ),
        ];
        assert.deepStrictEqual(
          undeclared,
          [],
          `ports the adapter takes that fleet.json listenPorts does not declare:\n${undeclared.join("\n")}`,
        );
      });

      it("writes test/objects.inventory.json", async function () {
        this.timeout(30000);
        const objects = await dumpObjects(harness);
        assert.ok(Object.keys(objects).length > 0, "no objects created — fixtures did not reach the adapter");
        // govee-smart: "not empty" passed on a run with 26 objects instead of 262 (the cloud never answered) —
        // every fixture device must have reached the tree. The pseudo-devices Govee lists get none.
        const missing = FIXTURE.devices
          .filter(d => d.sku !== "SameModeGroup" && d.sku !== "BaseGroup")
          .filter(d => !hasTree(objects, d))
          .map(d => `${d.sku} ${d.device}`);
        assert.deepStrictEqual(missing, [], `fixture devices missing from the object tree: ${missing.join(", ")}`);
        fs.writeFileSync(INVENTORY, `${JSON.stringify(objects, null, 2)}\n`);
      });

      it("writes test/states.inventory.json", async function () {
        this.timeout(30000);
        const states = await dumpStates(harness);
        assert.ok(Object.keys(states).length > 0, "no states written — fixtures did not reach the adapter");
        fs.writeFileSync(STATES_INVENTORY, `${JSON.stringify(states, null, 2)}\n`);
      });

      it("writes no object more than MAX_OBJECT_WRITES times", function () {
        const churn = [...watch.peak].filter(([, n]) => n > MAX_OBJECT_WRITES).map(([id, n]) => `${id} ×${n}`);
        assert.deepStrictEqual(churn, [], `objects written more than ${MAX_OBJECT_WRITES} times in one start`);
      });

      it("rewrites no object unchanged", function () {
        const idle = [...new Set(watch.unchanged)];
        assert.deepStrictEqual(idle, [], `objects written without a change:\n${idle.join("\n")}`);
      });

      it("rewrites no state unchanged", function () {
        const idle = [...new Set(watch.unchangedStates)];
        assert.deepStrictEqual(idle, [], `states written without a change:\n${idle.join("\n")}`);
      });

      it("restarts at most once for its own instance object", function () {
        assert.deepStrictEqual(restarts.again, [], "the instance object changed again after the restart it caused");
      });
    });

    // The same run once more in a second system language: a label that stays the same in both was never
    // translated. A suite of its own — the harness starts an adapter only once per suite (a second
    // startAdapterAndWait in the same suite never resolves), and every suite gets a fresh database.
    suite("second system language", getHarness => {
      let harness;
      let restarts;
      before(async function () {
        this.timeout(120000);
        harness = getHarness();
        clearInstanceData(harness);
        await resetInstanceNative(harness, await fixtureNative());
        await seedInstanceObjects(harness);
        await setSystemLanguage(harness, SECOND_LANGUAGE);
        restarts = playControllerRestarts(harness, null);
        await harness.startAdapterAndWait(false, adapterEnv());
        await feedFixtures(harness);
        await restarts.done;
        await waitForAdapterWork(harness);
      });

      it("restarts at most once for its own instance object", function () {
        assert.deepStrictEqual(restarts.again, [], "the instance object changed again after the restart it caused");
      });

      it("writes test/objects.inventory.de.json", async function () {
        this.timeout(30000);
        const objects = await dumpObjects(harness);
        assert.ok(Object.keys(objects).length > 0, "no objects created — fixtures did not reach the adapter");
        fs.writeFileSync(OBJECTS_SECOND_LANGUAGE, `${JSON.stringify(objects, null, 2)}\n`);
      });
    });

    // Round 87 (krobi 2026-10-02 23:26): every counterpart gone — a power cut, every network path of the adapter
    // process fails — and back. The adapter shows it in OUTAGE_SHOWN and does nothing else: no object is deleted or
    // written, and the log stays quiet (krobi 2026-10-03: an outage is a state, for a device and a cloud alike).
    suite("counterpart gone and back", getHarness => {
      let harness;
      let watch;
      let restarts;
      let outage;
      before(async function () {
        // round 157 (inventory-template audit V28): show + hold + return (each up to OUTAGE_DEADLINE_MS), SETTLE_MS and
        // the start before them — with 120 s the mocha timeout could take the place of the suite's own message
        this.timeout(3 * OUTAGE_DEADLINE_MS + SETTLE_MS + 240000);
        harness = getHarness();
        clearInstanceData(harness);
        watch = await watchObjectWrites(harness);
        await resetInstanceNative(harness, await fixtureNative());
        await seedInstanceObjects(harness);
        await setSystemLanguage(harness, FIRST_LANGUAGE);
        restarts = playControllerRestarts(harness, watch, NETWORK_HOOK);
        await harness.startAdapterAndWait(false, adapterEnv(NETWORK_HOOK));
        await feedFixtures(harness);
        await restarts.done;
        await waitForAdapterWork(harness);
        outage = await playOutage(harness, watch);
      });
      // Mocha may give up on before() while playOutage still waits — the next suite must not start cut.
      after(() => fs.rmSync(OUTAGE_FLAG, { force: true }));

      it("cuts every network path of the adapter", function () {
        const markers = fs.readdirSync(RESOURCE_DIR).filter(f => f.endsWith(".outage"));
        assert.ok(
          markers.length > 0,
          "the outage switch never went on in an adapter process — a start without NETWORK_HOOK as its last hook",
        );
        const replaced = markers.flatMap(f => JSON.parse(fs.readFileSync(path.join(RESOURCE_DIR, f), "utf8")).replaced);
        assert.deepStrictEqual(
          replaced,
          [],
          `patches of the outage switch a later hook replaced:\n${replaced.join("\n")}`,
        );
      });

      // Round 104 (krobi 2026-10-06 17:55, F1/GV-04): an outage shows only on reachability — OUTAGE_SHOWN may name
      // no other state, or a value reset by the outage would hide behind it
      it("shows the outage only on states that tell reachability", async function () {
        const roles = [
          "indicator.connected",
          "indicator.reachable",
          "indicator.alive",
          "indicator.maintenance.unreach",
        ];
        const other = [];
        for (const id of Object.keys(OUTAGE_SHOWN)) {
          const obj = await harness.objects.getObjectAsync(`${NS}${id}`);
          const role = String(obj?.common?.role ?? "");
          if (
            !roles.some(r => role === r || role.startsWith(`${r}.`)) &&
            !/(online|connect|reach|alive)/i.test(id.split(".").at(-1) ?? "")
          ) {
            other.push(`${id} (role ${role || "none"})`);
          }
        }
        assert.deepStrictEqual(
          other,
          [],
          `OUTAGE_SHOWN names states that do not tell reachability:\n${other.join("\n")}`,
        );
      });

      it("deletes no object while its counterpart is gone", function () {
        const lost = [...new Set(watch.deleted.slice(outage.deleted))];
        assert.deepStrictEqual(lost, [], `objects deleted during the outage or the return:\n${lost.join("\n")}`);
      });

      it("writes no object while its counterpart is gone", function () {
        const written = [...new Set(watch.times.filter(([, t]) => t >= outage.cut).map(([id]) => id))];
        assert.deepStrictEqual(written, [], `objects written during the outage or the return:\n${written.join("\n")}`);
      });

      // Round 96 (krobi 2026-10-06 17:55–17:56): while the counterpart is gone no value changes but the ones that
      // show the outage; at the return fresh values are fine, a value emptied or set back to its default is not.
      // A thing the source itself reports as removed (a delivered parcel, a system taken out of the server) is not
      // an outage — this suite never plays that.
      it("keeps every value while its counterpart is gone", function () {
        const shown = new Set(Object.keys(OUTAGE_SHOWN).map(id => `${NS}${id}`));
        const empty = new Set([null, canonical(null), canonical("")]);
        const reset = outage.writes
          .filter(([id, val]) => !shown.has(id) && val !== outage.values.get(id))
          .filter(([id, val, t]) => t < outage.back || empty.has(val) || val === outage.defs.get(id))
          .map(
            ([id, val]) => `${id} = ${val === null ? "(deleted)" : val}, before ${outage.values.get(id) ?? "(none)"}`,
          );
        assert.deepStrictEqual(
          [...new Set(reset)],
          [],
          `values changed during the outage or reset at the return:\n${[...new Set(reset)].join("\n")}`,
        );
      });

      it("logs nothing above debug while its counterpart is gone", function () {
        const loud = outage.lines
          .filter(l => !["debug", "silly"].includes(l.level))
          .map(l => `${l.level}: ${l.message}`);
        assert.deepStrictEqual(loud, [], `log lines above debug during the outage or the return:\n${loud.join("\n")}`);
      });

      it("restarts at most once for its own instance object", function () {
        assert.deepStrictEqual(restarts.again, [], "the instance object changed again after the restart it caused");
      });
    });

    // Round 113 (the limits count each installation on its own, rule 9 of the tool: what was blocked stays blocked): the
    // instance restarts right after its first start, the data folder kept as a host keeps it. An adapter that fetches
    // everything again on every start calls its account twice within a minute — the limit judgement of
    // test/fleet-suites.js (round 171, over the whole run) judges this installation with both processes.
    suite("a restart right after the start", getHarness => {
      let harness;
      let watch;
      let restarts;
      let pids;
      before(async function () {
        this.timeout(
          120000 + STOP_DEADLINE_MS + RESTART_DELAY_MS + START_DEADLINE_MS + RESTART_QUIET_DEADLINE_MS + 60000,
        );
        harness = getHarness();
        clearInstanceData(harness);
        countThisInstallation();
        watch = await watchObjectWrites(harness);
        await resetInstanceNative(harness, await fixtureNative());
        await seedInstanceObjects(harness);
        await setSystemLanguage(harness, FIRST_LANGUAGE);
        const since = Date.now();
        restarts = playControllerRestarts(harness, watch, NETWORK_HOOK);
        await harness.startAdapterAndWait(false, adapterEnv(NETWORK_HOOK));
        await feedFixtures(harness);
        await restarts.done;
        await waitForAdapterWork(harness);
        const again = Date.now();
        await restartAsTheHost(harness, watch, "right after the start", NETWORK_HOOK);
        await feedFixtures(harness);
        await waitForQuietCalls(again);
        pids = new Set(readCalls(since).map(c => c.pid));
      });
      after(() => {
        counting = false;
      });

      it("comes up again in the same installation", function () {
        assert.ok(
          pids.size >= 2,
          `${pids.size} counted process(es) after the restart — the limit test would judge one start only`,
        );
      });
    });

    // Round 100 (krobi 2026-10-07 10:12/10:14): one counterpart hangs from the start — the adapter reaches every other one
    // before it gives up on the hung one, so one device never blocks another. Every call of this run and the one before
    // goes to a counterpart the adapter declares in src/lib/api-limits.json; its limits test/fleet-suites.js judges over
    // the whole run and presses (round 171).
    suite("one counterpart hangs", getHarness => {
      let harness;
      let watch;
      let restarts;
      let hang;
      before(async function () {
        this.timeout(HANG_DEADLINE_MS + STOP_DEADLINE_MS + RESTART_DELAY_MS + START_DEADLINE_MS + 120000);
        harness = getHarness();
        clearInstanceData(harness);
        countThisInstallation();
        watch = await watchObjectWrites(harness);
        await resetInstanceNative(harness, await fixtureNative());
        await seedInstanceObjects(harness);
        await setSystemLanguage(harness, FIRST_LANGUAGE);
        restarts = playControllerRestarts(harness, watch, NETWORK_HOOK);
        hang = startHang();
        await harness.startAdapterAndWait(false, adapterEnv(NETWORK_HOOK));
        hang = await playHang(harness, hang, restarts);
      });
      after(() => {
        counting = false;
      });
      // Mocha may give up on before() while playHang still waits — the next suite must not start with a hung counterpart.
      after(() => fs.rmSync(HANG_FLAG, { force: true }));

      it("reaches every other counterpart before it gives up on a hung one", function () {
        // a host hangs as a whole, or one channel `<host> <port>` (round 104) — its idle line names the port then
        const hungIs = c =>
          hang.hung.includes(" ") ? `${c.host} ${c.port}` === hang.hung : c.host === hang.hung && c.port === undefined;
        assert.ok(
          hang.hung === null ||
            hang.calls.some(
              c => c.kind === "hang-start" && (c.host === hang.hung || `${c.host} ${c.port}` === hang.hung),
            ),
          `${hang.hung} never hung — a pooled connection or a hook below answered for it`,
        );
        const end = hang.calls.find(c => c.kind === "hang-idle" && hungIs(c))?.t ?? Infinity;
        // round 113 (govee inv4): a channel first reached in the starts before only after the moment this process
        // gave up on the hung one (counted from its first line) cannot show a wait — it is judged where it came earlier
        const gaveUp = end - (hang.calls[0]?.t ?? end);
        const judged = hang.others.filter(k => hang.usual[k] < gaveUp);
        if (hang.hung !== null && judged.length === 0) {
          console.log(
            `      no other counterpart came before ${hang.hung} was given up in the starts before — this run measured nothing`,
          );
        }
        const late = judged.filter(
          k => !(hang.calls.find(c => !c.kind.startsWith("hang-") && channel(c) === k)?.t < end),
        );
        assert.deepStrictEqual(
          late,
          [],
          `reached only after the adapter gave up on the hung ${hang.hung}, or never:\n${late.join("\n")}`,
        );
      });

      it("restarts at most once for its own instance object", function () {
        assert.deepStrictEqual(restarts.again, [], "the instance object changed again after the restart it caused");
      });

      it("calls only counterparts it declares", function () {
        const declared = apiLimits();
        const unknown = [
          ...new Set(
            limitCalls(RESOURCE_DIR, readCalls(), false)
              .filter(c => !declared.some(d => fits(c, d.match)))
              .map(c => `${c.kind} ${c.host}:${c.port}`),
          ),
        ];
        assert.deepStrictEqual(
          unknown,
          [],
          `calls to counterparts src/lib/api-limits.json does not declare:\n${unknown.join("\n")}`,
        );
      });
    });

    // Round 107 (W100-5): the same rule while the adapter already runs — a device that answered and then stops answering
    // never delays the others. A queue every device shares after its first contact is red here; the suite above, where
    // the device hangs from the start, cannot see it (measured round 100 on a yamaha copy).
    suite("one counterpart hangs mid-run", getHarness => {
      let harness;
      let watch;
      let restarts;
      let hang;
      before(async function () {
        this.timeout(
          HANG_WARMUP_MS + HANG_DEADLINE_MS + STOP_DEADLINE_MS + RESTART_DELAY_MS + START_DEADLINE_MS + 120000,
        );
        harness = getHarness();
        clearInstanceData(harness);
        countThisInstallation();
        watch = await watchObjectWrites(harness);
        await resetInstanceNative(harness, await fixtureNative());
        await seedInstanceObjects(harness);
        await setSystemLanguage(harness, FIRST_LANGUAGE);
        restarts = playControllerRestarts(harness, watch, NETWORK_HOOK);
        await harness.startAdapterAndWait(false, adapterEnv(NETWORK_HOOK));
        hang = await playHangMidRun(harness, restarts);
      });
      after(() => {
        counting = false;
      });
      // Mocha may give up on before() while playHangMidRun still waits — the next suite must not start with a hung counterpart.
      after(() => fs.rmSync(HANG_FLAG, { force: true }));

      it("keeps every other counterpart in its rhythm while one hangs mid-run", function () {
        if (hang.hung === null) {
          return;
        }
        const starts = c => c.kind === "hang-start" && (c.host === hang.hung || `${c.host} ${c.port}` === hang.hung);
        assert.ok(
          hang.calls.some(starts),
          `${hang.hung} never hung — a pooled connection or a hook below answered for it`,
        );
        // each attempt the adapter keeps open at the hung counterpart, from its hang-start to its own hang-end (a
        // request it gives up after its timeout is one wait, a connection that went silent another); one still
        // open ends at the deadline
        const waits = [];
        const open = new Map();
        for (const c of hang.calls) {
          const key = `${c.host} ${c.port}`;
          if (starts(c)) {
            open.set(key, [...(open.get(key) ?? []), c.t]);
          } else if (c.kind === "hang-end" && open.get(key)?.length) {
            waits.push([open.get(key).shift(), c.t]);
          }
        }
        for (const left of open.values()) {
          waits.push(...left.map(s => [s, hang.end]));
        }
        // a channel is judged by the rhythm it showed itself: its largest gap between calls before the wait (fewer
        // than two calls, or quiet for longer than that gap already, shows none) — it was due during the wait when
        // its last call plus that gap fell inside it, and then its next call must come inside it too
        const judged = [];
        const late = [];
        for (const k of hang.others) {
          const times = hang.calls.filter(c => !c.kind.startsWith("hang-") && channel(c) === k).map(c => c.t);
          for (const [s, e] of waits) {
            const before = times.filter(t => t < s);
            if (before.length < 2) {
              continue;
            }
            const gap = Math.max(...before.slice(1).map((t, i) => t - before[i]));
            const last = before[before.length - 1];
            if (s - last > gap || last + gap >= e) {
              continue;
            }
            judged.push(k);
            if (!(times.find(t => t >= s) < e)) {
              late.push(`${k}: due ${last + gap - s} ms into a wait of ${e - s} ms, reached only after it`);
              break;
            }
          }
        }
        if (judged.length === 0) {
          console.log(`      no other counterpart was due while ${hang.hung} hung — this run measured nothing`);
        }
        assert.deepStrictEqual(late, [], `waited for the hung ${hang.hung}:\n${late.join("\n")}`);
      });
    });

    // Round 104 (krobi 2026-10-03 12:01, GV-28 for every listener: an adapter that cannot communicate has a fatal
    // error): another program holds the adapter's own port before it starts. With no other path —
    // nothing answers, no other declared port is open — the adapter stops with an error; with one it runs on.
    if (listenPortPlan().taken.length > 0) {
      suite("a taken port", getHarness => {
        let harness;
        let held = [];
        let verdict;
        before(async function () {
          this.timeout(TAKEN_WINDOW_MS + 120000);
          harness = getHarness();
          clearInstanceData(harness);
          await resetInstanceNative(harness, await fixtureNative());
          await seedInstanceObjects(harness);
          const plan = listenPortPlan();
          held = await takePorts(plan.taken, plan.address);
          const seen = networkFiles();
          const since = Date.now();
          await harness.startAdapter(adapterEnv(NETWORK_HOOK));
          const fed = feedFixtures(harness).then(
            () => undefined,
            err => err,
          );
          // it stops — or the whole window shows it runs on
          await waitWindow("a taken port", since + TAKEN_WINDOW_MS - Date.now(), () => harness.didAdapterStop(), 500);
          await waitWindow("the feed ends", 1000, fed);
          const taken = new Set(plan.taken.map(p => p.port));
          // round 173: an answer that came in on a shared port (SSDP) is no path either — the port is none
          const shared = new Set(plan.shared);
          const via = answers => [
            ...new Set(
              answers
                .filter(a => !taken.has(a.local) && !shared.has(a.local))
                .map(a => `${a.kind} ${a.host}:${a.port} answers`),
            ),
          ];
          const open = networkUse(seen)
            .filter(r => (r.kind === "listen" || r.kind === "bind") && plan.others.includes(r.port))
            .map(r => `listens on ${r.port}`);
          // the suites before this one ran with the port free: what answered there on another port is a path too —
          // an adapter that stops at once never gets to show it here. Round 174: of each start there only what
          // answered before anything came in on a taken port — a request the adapter makes because a client
          // asked it something over that port has no way left once another program holds the port
          verdict = {
            plan,
            stopped: harness.didAdapterStop(),
            exit: harness.adapterExit,
            paths: [...open, ...via(readAnswers(since))],
            before: via(readAnswers(0, since, taken)),
            errors: harness.getLogs().filter(l => l.level === "error" && l.from === `${ADAPTER}.0`),
          };
        });
        after(() => releasePorts(held));

        it("stops with an error when it can talk to nothing, and runs on when it can", function () {
          const ports = verdict.plan.taken.map(p => `${p.protocol} ${p.port}`).join(", ");
          if (verdict.stopped) {
            assert.strictEqual(
              verdict.exit,
              6,
              `stopped with exit code ${verdict.exit} while ${ports} was taken — a start that cannot open its port ends with 6, the code js-controller tries again (start-failure standard)`,
            );
            assert.strictEqual(
              verdict.errors.length,
              1,
              `stopped with ${verdict.errors.length} error lines while ${ports} was taken — exactly one names what failed, the user reads the log, not the exit code`,
            );
            assert.deepStrictEqual(
              [...verdict.paths, ...verdict.before],
              [],
              `stopped although it still had a path while ${ports} was taken`,
            );
          } else {
            assert.ok(
              verdict.paths.length > 0,
              `runs on ${TAKEN_WINDOW_MS} ms after a start with ${ports} taken, and nothing answered and no other port of it is open — it talks to nothing, that is a fatal error`,
            );
          }
        });
      });
    }

    // Round 101 (krobi 2026-10-07 15:54, GV-13 as the fleet rule): no counterpart answers, every writable state gets
    // one command — a command that reached a counterpart stays unconfirmed (`ack: false`), and where the adapter has
    // writable states at least one command reaches a counterpart (otherwise the suite judged nothing).
    suite("a command nobody answers stays unconfirmed", getHarness => {
      let harness;
      let watch;
      let restarts;
      let command;
      before(async function () {
        this.timeout(
          HANG_DEADLINE_MS +
            SETTLE_MS +
            OUTAGE_DEADLINE_MS +
            STOP_DEADLINE_MS +
            RESTART_DELAY_MS +
            START_DEADLINE_MS +
            120000,
        );
        harness = getHarness();
        clearInstanceData(harness);
        watch = await watchObjectWrites(harness);
        await resetInstanceNative(harness, await fixtureNative());
        await seedInstanceObjects(harness);
        await setSystemLanguage(harness, FIRST_LANGUAGE);
        restarts = playControllerRestarts(harness, watch, NETWORK_HOOK);
        await harness.startAdapterAndWait(false, adapterEnv(NETWORK_HOOK));
        await feedFixtures(harness);
        await restarts.done;
        await waitForAdapterWork(harness);
        command = await playCommands(harness);
      });
      // Mocha may give up on before() while playCommands still waits — the next suite must not start silenced.
      after(() => fs.rmSync(HANG_FLAG, { force: true }));

      it("confirms no command no counterpart answered", function () {
        // round 104: every writable state is judged, not only the ones whose call carried the command as its cause
        // (a queue started before the command loses it — yamaha 11 of 436); nothing answers, so no `ack: true` but
        // for a state LOCAL_STATES names as the adapter's own setting, and (round 107) for a state SEND_CONFIRMED
        // grants whose command went out without waiting for an answer; (round 134) a write that offers no other
        // entry of its list and reached no counterpart is no command
        const local = new Set(LOCAL_STATES.map(id => `${NS}${id}`));
        const idle = w => w.sole && !command.calls.some(c => c.cause === w.id);
        const confirmed = command.writes
          .filter(w => !idle(w) && !local.has(w.id) && !sentWithoutAnswer(command, w.id))
          .filter(w => command.acks.some(([id, ts]) => id === w.id && ts >= w.t))
          .map(w => `${w.id} = ${JSON.stringify(w.val)}`);
        assert.deepStrictEqual(
          confirmed,
          [],
          `acknowledged although no counterpart answered:\n${confirmed.join("\n")}`,
        );
      });

      // Round 171 (hueemu 2026-11-07): only a write that is a command asks for a call — the adapter's own settings and
      // a list offering only its current entry reach no counterpart
      it("reaches a counterpart with its commands", function () {
        const local = new Set(LOCAL_STATES.map(id => `${NS}${id}`));
        const commands = command.writes.filter(w => !local.has(w.id) && !w.sole);
        assert.ok(
          commands.length === 0 || command.calls.length > 0,
          `none of ${commands.length} commands reached a counterpart in its own context — a queue that started before the command, or no device command at all: the suite judged nothing`,
        );
      });

      // Round 138: a state LOCAL_STATES names as the adapter's own setting reaches no counterpart when written —
      // otherwise it is a command and the list took it out of the verdict above
      it("treats no local state as a command", function () {
        const local = new Set(LOCAL_STATES.map(id => `${NS}${id}`));
        const sent = [...new Set(command.calls.filter(c => local.has(c.cause)).map(c => c.cause))];
        assert.deepStrictEqual(
          sent,
          [],
          `LOCAL_STATES names states whose write reached a counterpart — commands, not the adapter's own settings:\n${sent.join("\n")}`,
        );
      });

      // Round 107 (K18, govee): a limit is proven only where the run reaches its counterpart — every counterpart
      // src/lib/api-limits.json declares is called at least once in this run (every suite so far, the commands of this
      // one last); one that only credentials or a protocol the fixtures lack would reach needs its fixture
      it("reaches every counterpart it declares", function () {
        const calls = limitCalls(RESOURCE_DIR, readCalls(), false);
        const unreached = apiLimits()
          .filter(d => !calls.some(c => fits(c, d.match)))
          .map(d => d.name);
        assert.deepStrictEqual(
          unreached,
          [],
          `counterparts src/lib/api-limits.json declares that the run never reached — their limits are unproven:\n${unreached.join("\n")}`,
        );
      });

      it("restarts at most once for its own instance object", function () {
        assert.deepStrictEqual(restarts.again, [], "the instance object changed again after the restart it caused");
      });
    });

    // Round 87 (krobi 2026-10-03 00:04): a device, account or entry named `info` never takes the place of the adapter's
    // own `info` channel — `info` and everything below it stay exactly what a fresh installation has.
    suite("a name that is the adapter's own", getHarness => {
      let harness;
      let watch;
      let restarts;
      let live;
      before(async function () {
        this.timeout(180000);
        harness = getHarness();
        clearInstanceData(harness);
        watch = await watchObjectWrites(harness);
        await resetInstanceNative(harness, await fixtureNative());
        await seedInstanceObjects(harness);
        await setSystemLanguage(harness, FIRST_LANGUAGE);
        restarts = playControllerRestarts(harness, watch);
        await harness.startAdapterAndWait(false, adapterEnv());
        await feedFixtures(harness);
        await feedReservedNames(harness);
        await restarts.done;
        await waitForAdapterWork(harness);
        live = await dumpObjects(harness);
      });

      it("keeps its own info channel", function () {
        const current = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
        const own = id => id === `${NS}info` || id.startsWith(`${NS}info.`);
        const ids = [...new Set([...Object.keys(current), ...Object.keys(live)])].filter(own);
        const taken = ids.filter(id => canonical(live[id] ?? null) !== canonical(current[id] ?? null));
        const gone = [...new Set(watch.deleted)].filter(own);
        assert.deepStrictEqual(
          [...taken, ...gone],
          [],
          `objects below info that differ from a fresh installation or were deleted:\n${[...taken, ...gone].join("\n")}`,
        );
      });

      it("restarts at most once for its own instance object", function () {
        assert.deepStrictEqual(restarts.again, [], "the instance object changed again after the restart it caused");
      });
    });

    // Round 87 (krobi 2026-10-03 00:27/00:28, 11:38): with an address chosen, the adapter listens, sends and connects
    // there and nowhere else — the cloud included — and a client from another network gets no answer.
    if (ADDRESS_KEY) {
      suite("chosen network address", getHarness => {
        let harness;
        let restarts;
        let use;
        let strangers;
        before(async function () {
          this.timeout(180000);
          assert.ok(
            LAN_ADDRESS,
            "this machine carries no non-internal IPv4 address a client of another network asks from",
          );
          harness = getHarness();
          clearInstanceData(harness);
          const seen = networkFiles();
          await resetInstanceNative(harness, await fixtureNative({ [ADDRESS_KEY]: CHOSEN_ADDRESS }));
          await seedInstanceObjects(harness);
          restarts = playControllerRestarts(harness, null, NETWORK_HOOK);
          await harness.startAdapterAndWait(false, adapterEnv(NETWORK_HOOK));
          await feedFixtures(harness);
          await restarts.done;
          await waitForAdapterWork(harness);
          use = networkUse(seen);
          strangers = await askFromAnotherNetwork(use, /** @type {string} */ (CHOSEN_ADDRESS));
        });

        it("uses only the chosen address", function () {
          assert.ok(
            use.length > 0,
            "the network hook recorded nothing — a start without NETWORK_HOOK as its last hook",
          );
          const wrong = offTheAddress(use, /** @type {string} */ (CHOSEN_ADDRESS));
          assert.deepStrictEqual(wrong, [], `network use off ${CHOSEN_ADDRESS}:\n${wrong.join("\n")}`);
        });

        it("answers no client from another network", function () {
          assert.deepStrictEqual(strangers, [], `answers to another network:\n${strangers.join("\n")}`);
        });

        it("restarts at most once for its own instance object", function () {
          assert.deepStrictEqual(restarts.again, [], "the instance object changed again after the restart it caused");
        });
      });

      // Round 87 (krobi 2026-10-02 23:52, F-06 of fakeroku as the fleet rule): an address the host does not carry —
      // the adapter falls back to every address, keeps working, and says so in exactly one warning.
      suite("missing network address", getHarness => {
        let harness;
        let restarts;
        let lines;
        before(async function () {
          this.timeout(180000);
          harness = getHarness();
          clearInstanceData(harness);
          await resetInstanceNative(harness, await fixtureNative({ [ADDRESS_KEY]: MISSING_ADDRESS }));
          await seedInstanceObjects(harness);
          restarts = playControllerRestarts(harness, null, NETWORK_HOOK);
          await harness.startAdapterAndWait(false, adapterEnv(NETWORK_HOOK));
          // The fixtures reach the adapter on every address — that it keeps working. No waitForAdapterWork: a
          // missing address may keep the adapter's state short of green (fakeroku F-06: yellow until changed).
          await feedFixtures(harness);
          await restarts.done;
          // Round 157 (inventory-template audit V24): the warning may come after the fixtures — wait for it (at most
          // START_DEADLINE_MS), then SETTLE_MS for a second one; read at once, a warning a moment later turned it red
          const naming = () =>
            harness.getLogs().filter(l => l.from === `${ADAPTER}.0` && l.message.includes(MISSING_ADDRESS));
          const warned = () => naming().some(l => l.level === "warn" || l.level === "error");
          await waitWindow("the warning of a missing address", START_DEADLINE_MS, warned, 250);
          await waitWindow("a second warning", SETTLE_MS);
          lines = naming();
        });

        it("falls back to every address and warns once", function () {
          const said = lines
            .filter(l => l.level === "warn" || l.level === "error")
            .map(l => `${l.level}: ${l.message}`);
          assert.deepStrictEqual(
            said.length === 1 && said[0].startsWith("warn: "),
            true,
            `lines naming ${MISSING_ADDRESS}:\n${said.join("\n")}`,
          );
        });

        it("restarts at most once for its own instance object", function () {
          assert.deepStrictEqual(restarts.again, [], "the instance object changed again after the restart it caused");
        });
      });
    }

    // Round 97 (krobi 2026-10-06 19:07–19:14): the diagnostics report of every device, asked for like the admin card,
    // with every counterpart there and with every counterpart gone. A report adds no datapoint ("db-10 NIEMALS!"),
    // writes no value and no file (DB-01) — and an unconnected device is listed as such and not read live (DB-03).
    if (DIAGNOSTICS_REPORT) {
      suite("diagnostics report", getHarness => {
        let harness;
        let watch;
        let restarts;
        let reports;
        before(async function () {
          // round 157 (V28): three report rounds (each up to REPORT_DEADLINE_MS), the return after the silence and the
          // outage shown again (each up to OUTAGE_DEADLINE_MS), and the start before them
          this.timeout(3 * REPORT_DEADLINE_MS + 2 * OUTAGE_DEADLINE_MS + 240000);
          harness = getHarness();
          clearInstanceData(harness);
          watch = await watchObjectWrites(harness);
          await resetInstanceNative(harness, await fixtureNative());
          await seedInstanceObjects(harness);
          await setSystemLanguage(harness, FIRST_LANGUAGE);
          restarts = playControllerRestarts(harness, watch, NETWORK_HOOK);
          await harness.startAdapterAndWait(false, adapterEnv(NETWORK_HOOK));
          await feedFixtures(harness);
          await restarts.done;
          await waitForAdapterWork(harness);
          reports = await playReports(harness, watch);
        });
        // Mocha may give up on before() while playReports still waits — the next suite must not start cut.
        after(() => fs.rmSync(OUTAGE_FLAG, { force: true }));

        it("hands over a report for every device", function () {
          assert.ok(reports.devices.length > 0, "the adapter lists no device — feedFixtures gives it none");
          const quote = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const version = quote(require(path.join(ADAPTER_DIR, "io-package.json")).common.version);
          // DB-12 (krobi 2026-10-06 19:07, one file name for every adapter): the device part is the device id the card
          // lists — or, where the id falls back to a name, an address or a whole serial, the placeholder the content uses
          // for it (DB-04, round 105: the file goes out as the attachment of a public issue)
          const named = new RegExp(`^${ADAPTER}_([A-Za-z0-9_-]+)_v${version}_\\d{4}-\\d{2}-\\d{2}_\\d{6}\\.json$`);
          const ownName = (device, answer) => {
            const part = named.exec(answer?.fileName ?? "")?.[1];
            if (part === undefined) {
              return false;
            }
            // a placeholder has the core's form `<kind>-<n>` (placeholders.ts) and stands in the content too; the id
            // may keep its own parts around it (a second device of a model: `wx-010-serial-1`, measured by yamaha)
            const own = device.replace(/[^a-z0-9-]+/gi, "_");
            const placed = (part.match(/[a-z]+-\d+/g) ?? []).filter(t => !own.includes(t));
            const rest = placed.reduce((text, t) => text.replace(t, ""), part);
            return (
              part === own ||
              (placed.length > 0 && placed.every(t => (answer?.content ?? "").includes(t)) && own.includes(rest))
            );
          };
          const wrong = [...reports.reports, ...reports.silent, ...reports.offline]
            .filter(
              ({ device, answer }) =>
                !ownName(device, answer) || JSON.parse(answer.content).adapter !== `iobroker.${ADAPTER}`,
            )
            .map(({ device, answer }) => `${device}: ${JSON.stringify(answer).slice(0, 300)}`);
          assert.deepStrictEqual(
            wrong,
            [],
            `no report, or not named <adapter>_<device-id>_v<version>_<date>_<time>.json:\n${wrong.join("\n")}`,
          );
        });

        it("reads every connected device live and makes no answer up", function () {
          // DB-02 (krobi 2026-10-05 22:47 for yamaha, 2026-10-06 13:40 for govee): a connected device is read live
          const unread = reports.reports
            .filter(({ device }) => reports.devices.find(d => d.value === device)?.connected)
            .filter(({ answer }) => JSON.parse(answer?.content ?? "{}").liveRead !== "read")
            .map(({ device, answer }) => `${device}: ${JSON.parse(answer?.content ?? "{}").liveRead}`);
          assert.deepStrictEqual(unread, [], `connected devices the report did not read live:\n${unread.join("\n")}`);
          assert.ok(reports.silent.length > 0, "no connected device — the live read was never played");
          const madeUp = reports.silent
            .filter(({ answer }) => JSON.parse(answer?.content ?? "{}").liveRead === "read")
            .map(({ device }) => device);
          assert.deepStrictEqual(
            madeUp,
            [],
            `reports that say the device was read while no counterpart answered:\n${madeUp.join("\n")}`,
          );
        });

        it("lists an unconnected device as such and does not read it live", function () {
          const listed = reports.offlineDevices.filter(d => d.connected !== false).map(d => d.value);
          assert.deepStrictEqual(
            listed,
            [],
            `listed as connected while every counterpart is gone:\n${listed.join("\n")}`,
          );
          const read = reports.offline
            .filter(({ answer }) => JSON.parse(answer?.content ?? "{}").connected !== false)
            .map(({ device }) => device);
          assert.deepStrictEqual(read, [], `reports that do not say the device was not connected:\n${read.join("\n")}`);
          // DB-03 (krobi 2026-10-06 13:02: every device is listed and reported, online and offline): every device stays listed
          const listedThen = reports.devices.map(d => d.value).sort();
          const listedNow = reports.offlineDevices.map(d => d.value).sort();
          assert.deepStrictEqual(
            listedNow,
            listedThen,
            "the card does not list every device while every counterpart is gone",
          );
        });

        it("adds no datapoint and writes no value for a report", function () {
          const written = [
            ...new Set(watch.times.filter(([, t]) => t >= reports.start && t <= reports.end).map(([id]) => id)),
          ];
          const added = reports.keysAfter.filter(id => !reports.keys.has(id));
          const lost = [...new Set(watch.deleted.slice(reports.deleted))];
          const shown = new Set(Object.keys(OUTAGE_SHOWN).map(id => `${NS}${id}`));
          const values = [...new Set(reports.writes.filter(id => !shown.has(id)))];
          // DB-02, the read changes nothing in the adapter: a value the live read changes while the counterparts answer as before
          const same = id =>
            JSON.stringify(reports.values[id]?.val) === JSON.stringify(reports.valuesAfterOnline[id]?.val);
          const changed = [...new Set(reports.onlineWrites)].filter(id => !same(id));
          const all = [
            ...written.map(id => `object ${id}`),
            ...added.map(id => `state ${id}`),
            ...lost.map(id => `deleted ${id}`),
            ...values.map(id => `value ${id}`),
            ...changed.map(id => `changed ${id}`),
          ];
          assert.deepStrictEqual(all, [], `the reports added, wrote or deleted:\n${all.join("\n")}`);
        });

        it("writes no file for a report", function () {
          // round 171 (homeconnect 2026-11-07): a file the adapter process writes while no report is made too is its own
          // record — a hand-over of its request times that a kill or a crash must not lose fell into the window
          const writes = fileWrites();
          const outside = writes.filter(w => w.t < reports.start || w.t > reports.end).map(w => w.path);
          const own = f => outside.some(p => p === f || p.endsWith(`${path.sep}${f}`));
          const files = [...new Set([...Object.keys(reports.files), ...Object.keys(reports.filesAfter)])];
          const changed = files.filter(f => reports.files[f] !== reports.filesAfter[f] && !own(f));
          // round 104: anywhere — the network hook notes every file the adapter process writes (os.tmpdir too)
          const anywhere = [
            ...new Set(writes.filter(w => w.t >= reports.start && w.t <= reports.end && !own(w.path)).map(w => w.path)),
          ];
          const all = [...changed, ...anywhere.filter(f => !changed.includes(f))];
          assert.deepStrictEqual(all, [], `files the reports wrote, changed or removed:\n${all.join("\n")}`);
        });

        it("shows no address, hardware id or mail address in plain text", function () {
          const forms = [
            /(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\w.])/,
            /(?<![0-9A-Fa-f:-])[0-9A-Fa-f]{2}(?:[:-][0-9A-Fa-f]{2}){5}(?![0-9A-Fa-f:-])/,
            /(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b/,
          ];
          // round 104: IPv6 too — two colons in a row or at least four groups, one group with two hex digits
          // (measured on 24 reports of the yamaha copy: no time, date or id matched)
          const v6 = text =>
            (text.match(/(?<![\w:.])[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}(?![\w:.])/g) ?? []).filter(
              m => (m.includes("::") || m.split(":").length >= 4) && /[0-9A-Fa-f]{2}/.test(m),
            );
          // round 105: the file name too — its device part is never pseudonymised by anyone but the adapter
          const part = answer => (answer?.fileName ?? "").replace(/_v[^_]*_\d{4}-\d{2}-\d{2}_\d{6}\.json$/, "");
          const dashed =
            /(?<!\d)(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)[._-]){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?!\d)/;
          const plain = [...reports.reports, ...reports.silent, ...reports.offline].flatMap(({ device, answer }) => [
            ...forms.filter(f => f.test(answer?.content ?? "")).map(f => `${device}: ${f}`),
            ...v6(answer?.content ?? "").map(m => `${device}: ${m}`),
            ...(dashed.test(part(answer)) ? [`${device}: file name ${answer.fileName}`] : []),
          ]);
          assert.deepStrictEqual(
            plain,
            [],
            `reports that show an address, a hardware id or a mail address in plain text (DB-04):\n${plain.join("\n")}`,
          );
        });

        it("shows no name, account or key of the user in plain text", function () {
          assert.ok(
            REPORT_PERSONAL.length > 0,
            "REPORT_PERSONAL names no value — list the fixtures' names, accounts, tokens and serials a user owns (DB-04, DB-05)",
          );
          // round 105: the file name too, in the spelling a file name takes (Küche → kueche, k_che)
          const slug = v =>
            v
              .toLowerCase()
              .replace(/ä/g, "ae")
              .replace(/ö/g, "oe")
              .replace(/ü/g, "ue")
              .replace(/ß/g, "ss")
              .normalize("NFKD")
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-+|-+$/g, "");
          const loose = v =>
            v
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-+|-+$/g, "");
          const part = answer =>
            slug(
              (answer?.fileName ?? "").replace(`${ADAPTER}_`, "").replace(/_v[^_]*_\d{4}-\d{2}-\d{2}_\d{6}\.json$/, ""),
            );
          const inName = (answer, v) => [slug(v), loose(v)].some(s => s !== "" && part(answer).includes(s));
          const plain = [...reports.reports, ...reports.silent, ...reports.offline].flatMap(({ device, answer }) =>
            REPORT_PERSONAL.filter(v => (answer?.content ?? "").includes(v) || inName(answer, v)).map(
              v => `${device}: ${v}`,
            ),
          );
          assert.deepStrictEqual(
            plain,
            [],
            `reports that show the user's own values in plain text (DB-04, DB-05):\n${plain.join("\n")}`,
          );
        });

        it("carries the object tree, the environment and log lines in every report", function () {
          // DB-03 (krobi 2026-10-06 13:03): a report holds the object tree, the environment and log lines, also for
          // a device that is not connected; the master's ReportContent names them the same in every adapter (round 129)
          const filled = v =>
            Array.isArray(v) ? v.length > 0 : v !== null && typeof v === "object" && Object.keys(v).length > 0;
          const missing = [...reports.reports, ...reports.silent, ...reports.offline].flatMap(({ device, answer }) => {
            const report = JSON.parse(answer?.content ?? "{}");
            return ["environment", "objectTree", "logs"]
              .filter(part => !filled(report[part]))
              .map(part => `${device}: ${part}`);
          });
          assert.deepStrictEqual(
            missing,
            [],
            `reports without their object tree, environment or log lines (DB-03):\n${missing.join("\n")}`,
          );
        });

        it("holds every block once", function () {
          // krobi 2026-10-20 00:46 for every adapter with a report, no content twice (DB-14): a block the file holds
          // twice stands at its second place as a pointer to the first — the master's onceEach writes it
          const twice = [...reports.reports, ...reports.silent, ...reports.offline].flatMap(({ device, answer }) => {
            const seen = new Map();
            const found = [];
            const walk = (node, pointer) => {
              if (node === null || typeof node !== "object") {
                return;
              }
              // a pointer onceEach wrote is no block: a block the file repeats twice leaves two equal pointers
              // to its first place (round 132, govee 2026-10-20)
              const keys = Object.keys(node);
              if (keys.length === 1 && keys[0] === "sameAs" && typeof node.sameAs === "string") {
                return;
              }
              const text = JSON.stringify(node);
              const first = seen.get(text);
              if (first !== undefined && JSON.stringify({ sameAs: first }).length < text.length) {
                found.push(`${device}: ${pointer} repeats ${first}`);
                return;
              }
              if (first === undefined) {
                seen.set(text, pointer);
              }
              Object.entries(node).forEach(([key, item]) =>
                walk(item, `${pointer}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`),
              );
            };
            walk(JSON.parse(answer?.content ?? "{}"), "");
            return found;
          });
          assert.deepStrictEqual(twice, [], `blocks a report holds twice (DB-14):\n${twice.join("\n")}`);
        });

        it("carries no fixed text", function () {
          // krobi 2026-10-20 00:29 "no dummy text", 00:46 for the fleet (DB-14): a sentence of four words or more that
          // stands the same in the report of every device and holds a text of the adapter's own source says nothing
          // about one device. A counterpart's answer or error text is no text of the source, so an account-wide block
          // the same for every device stays out; so do the frame, the environment, the object tree and every log line
          // (two real govee reports of 2026-10-18: exactly the five fixed sentences, no other hit)
          const RECORDS = [
            "readMe",
            "adapter",
            "version",
            "exportedAt",
            "runtime",
            "connected",
            "liveRead",
            "environment",
            "objectTree",
            "logs",
          ];
          const words = text => text.trim().split(/\s+/).length;
          const own = [];
          const read = dir => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              const file = path.join(dir, entry.name);
              if (entry.isDirectory()) {
                read(file);
              } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
                for (const m of fs
                  .readFileSync(file, "utf8")
                  .matchAll(
                    /\x22((?:\\.|[^\x22\\\n])*)\x22|\x27((?:\\.|[^\x27\\\n])*)\x27|\x60((?:\\.|[^\x60\\])*)\x60/g,
                  )) {
                  own.push(
                    ...(m[1] ?? m[2] ?? m[3])
                      .split(/\$\x7b[^\x7d]*\x7d/)
                      .map(part => part.replace(/\\(.)/g, "$1").trim())
                      .filter(part => words(part) >= 4),
                  );
                }
              }
            }
          };
          read(path.join(ADAPTER_DIR, "src"));
          const sentences = answer => {
            const found = new Set();
            const walk = node => {
              if (typeof node === "string") {
                if (words(node) >= 4 && own.some(text => node.includes(text))) {
                  found.add(node);
                }
              } else if (node !== null && typeof node === "object" && !["ts", "level", "msg"].every(k => k in node)) {
                Object.values(node).forEach(walk);
              }
            };
            Object.entries(JSON.parse(answer?.content ?? "{}"))
              .filter(([key]) => !RECORDS.includes(key))
              .forEach(([, part]) => walk(part));
            return found;
          };
          const fixed = [reports.reports, reports.offline]
            .filter(group => new Set(group.map(({ device }) => device)).size > 1)
            .flatMap(group => {
              const each = group.map(({ answer }) => sentences(answer));
              return [...each[0]].filter(s => each.every(set => set.has(s)));
            });
          assert.deepStrictEqual(
            [...new Set(fixed)],
            [],
            `sentences of the adapter's own source that stand the same in the report of every device (DB-14):\n${[...new Set(fixed)].join("\n")}`,
          );
        });

        it("restarts at most once for its own instance object", function () {
          assert.deepStrictEqual(restarts.again, [], "the instance object changed again after the restart it caused");
        });
      });
    }

    const previousFile = process.env.INVENTORY_PREVIOUS;
    if (previousFile && fs.existsSync(previousFile)) {
      suite("upgrade from the previous release", getHarness => {
        let harness;
        let watch;
        let restarts;
        let verdictAt;
        let maskedLeft;
        const previous = JSON.parse(fs.readFileSync(previousFile, "utf8"));
        before(async function () {
          this.timeout(120000);
          harness = getHarness();
          clearInstanceData(harness);
          watch = await watchObjectWrites(harness);
          // The harness registers its own before() (fresh DB) ahead of this one,
          // so the seed survives and the adapter starts on top of the OLD objects.
          await seedPrevious(harness, previous);
          await seedInstanceData(harness, previous);
          await restoreMaskedSecrets(harness);
          maskedLeft = await maskedSecretsLeft(harness);
          // Round 189: the settings of the previous release, not those of a fresh installation
          await resetInstanceNative(harness, await previousNative());
          // The inventory was written in FIRST_LANGUAGE: labels an adapter localises itself (`states`)
          // only compare in the same language.
          await setSystemLanguage(harness, FIRST_LANGUAGE);
          restarts = playControllerRestarts(harness, watch);
          await harness.startAdapterAndWait(false, adapterEnv());
          await feedFixtures(harness);
          // On the seeded set feedFixtures may return at once, or wait for a state this run writes
          // itself; waitForAdapterWork adds the adapter's last start step either way.
          await waitForAdapterWork(harness);
          // A migration that wrote the instance object restarts the instance (round 64) — the verdict
          // comes after the second start has done its work.
          await restarts.done;
          await waitForAdapterWork(harness);
          verdictAt = Date.now();
          fs.writeFileSync(
            path.join(RESOURCE_DIR, "window.json"),
            JSON.stringify({ start: verdictAt, end: verdictAt + SETTLE_MS }),
          );
        });

        it("every current object carries the current texts and roles", async function () {
          this.timeout(30000);
          const current = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
          const live = await dumpObjects(harness);
          const stale = [];
          for (const [id, obj] of Object.entries(current)) {
            const got = live[id];
            if (!got) {
              stale.push(`${id}: missing after upgrade`);
              continue;
            }
            // Every field of `common`, not a chosen few: an adapter writes only what differs (round 61),
            // so every changed field must reach an existing installation.
            for (const f of new Set([...Object.keys(obj.common ?? {}), ...Object.keys(got.common ?? {})])) {
              if (f === "custom") {
                continue; // the user's recording — judged on its own below (round 64)
              }
              if (canonical(got.common?.[f]) !== canonical(obj.common?.[f])) {
                stale.push(`${id}: ${f} still ${JSON.stringify(got.common?.[f])}`);
              }
            }
            // The KIND of the object (state/channel/device/folder/meta) lives one level
            // ABOVE `common`; `common.type` is the VALUE type (string/number/
            // boolean) — something entirely different that merely shares the name. Without
            // this comparison a type migration that never reaches an existing installation
            // stays green: every text matches while every datapoint under the wrongly
            // declared container is a repochecker E2001 (hueemu v1.17.0, `clients` from
            // `meta` to `folder` — found on the live tree, by no gate).
            if (got.type !== obj.type) {
              stale.push(`${id}: type still ${JSON.stringify(got.type)}, want ${JSON.stringify(obj.type)}`);
            }
          }
          assert.deepStrictEqual(stale, [], "objects an update did not reach:\n" + stale.join("\n"));
        });

        it("objects the release removed are gone (no leftovers)", async function () {
          this.timeout(30000);
          const current = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
          const live = await dumpObjects(harness);
          const leftovers = Object.keys(previous).filter(id => !(id in current) && id in live);
          assert.deepStrictEqual(leftovers, [], "leftover objects:\n" + leftovers.join("\n"));
        });

        it("rewrites no object unchanged", function () {
          const idle = [...new Set(watch.unchanged)];
          assert.deepStrictEqual(idle, [], `objects written without a change:\n${idle.join("\n")}`);
        });

        it("rewrites no state unchanged", function () {
          const idle = [...new Set(watch.unchangedStates)];
          assert.deepStrictEqual(idle, [], `states written without a change:\n${idle.join("\n")}`);
        });

        // A kept object that is deleted and created anew makes the suite judge a fresh object, not the
        // upgraded one (hassemu v1.43.1: the stale cleanup removed 18 seeded clients before the dump).
        it("deletes no object the release keeps", function () {
          const current = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
          const lost = [...new Set(watch.deleted)].filter(id => id in previous && id in current);
          assert.deepStrictEqual(lost, [], `kept objects deleted during the upgrade:\n${lost.join("\n")}`);
        });

        it("starts on no masked secret from the previous dump", function () {
          assert.deepStrictEqual(
            maskedLeft,
            [],
            `seeded objects still carry ${ENCRYPTED_MARKER}:\n${maskedLeft.join("\n")}`,
          );
        });

        it("a recording goes on only with its own datapoint", async function () {
          this.timeout(30000);
          const live = await dumpObjects(harness);
          const carriers = new Map();
          for (const [id, obj] of Object.entries(live)) {
            const origin = obj.common?.custom?.[RECORDING]?.origin;
            if (origin) {
              carriers.set(origin, [...(carriers.get(origin) ?? []), id]);
            }
          }
          const wrong = [];
          for (const [origin, ids] of carriers) {
            if (ids.length > 1) {
              wrong.push(`${origin} → ${ids.join(", ")}: one recording on several datapoints`);
            } else if (ids[0] !== origin && live[origin]?.type === "state") {
              wrong.push(`${origin} → ${ids[0]}: copied while ${origin} lives on`);
            } else if (
              ids[0] !== origin &&
              MOVES[origin] !== ids[0] &&
              live[ids[0]].common?.type !== previous[origin]?.common?.type
            ) {
              wrong.push(`${origin} → ${ids[0]}: another value type — a new datapoint, not the same one moved`);
            }
          }
          // A state that lives on keeps what hangs on it — the recording is the user's, never destroyed.
          for (const [id, obj] of Object.entries(previous)) {
            if (obj.type === "state" && live[id]?.type === "state" && !carriers.get(id)?.includes(id)) {
              wrong.push(`${id}: its recording is gone although the datapoint lives on`);
            }
          }
          // A state the release moves under a new id (MOVES) takes its recording along (krobi 2026-09-02).
          // Round 174 (a responder 2026-11-12: a state that moved and changed its value type in one release had
          // no green way): the move the adapter declares is the same datapoint — the value-type line above
          // judges only a recording that landed on another id without one; the type change itself is the
          // tree's to judge (A14 G8).
          // Round 189 (R189-32): and its series goes on under the old id — the move gives the recording the old id as
          // `aliasId` (fleet master datapoint-move.ts), or influxdb, history and sql begin a new series there.
          for (const [from, to] of Object.entries(MOVES)) {
            if (previous[from]?.type !== "state") {
              continue;
            }
            if (!carriers.get(from)?.includes(to)) {
              wrong.push(`${from} → ${to}: its recording did not move with the datapoint`);
            } else if (live[to].common?.custom?.[RECORDING]?.aliasId !== from) {
              wrong.push(`${from} → ${to}: its recording begins a new series — aliasId is not ${from}`);
            }
          }
          assert.deepStrictEqual(wrong, [], `recordings that left their datapoint:\n${wrong.join("\n")}`);
        });

        // Round 189 (R189-32): a datapoint the release moves keeps its value — the first value the adapter writes
        // under the new id is the old one with its ack, ts, lc and q, before anything it writes there itself.
        it("a moved datapoint keeps its value", function () {
          const wrong = [];
          for (const [from, to] of Object.entries(MOVES)) {
            if (previous[from]?.type === "state" && watch.firstStates.get(to) !== SEEDED_VALUES.get(from)) {
              wrong.push(
                `${from} → ${to}: first written as ${watch.firstStates.get(to) ?? "nothing"}, held ${SEEDED_VALUES.get(from)}`,
              );
            }
          }
          assert.deepStrictEqual(wrong, [], `moved datapoints that lost their value:\n${wrong.join("\n")}`);
        });

        // Round 177 (krobi 2026-11-12 20:02–20:06, a fleet decision): an alias of the user follows a datapoint the
        // release moves (the fleet master enum-carry.ts carries it), and one on a datapoint that stays is left alone.
        it("an alias of the user follows its datapoint", async function () {
          this.timeout(30000);
          const wrong = [];
          for (const { id, seeded, expected } of userAliases(previous)) {
            const target = (await harness.objects.getObjectAsync(id))?.common?.alias?.id;
            if (canonical(target) !== canonical(expected)) {
              wrong.push(
                `${id}: points at ${JSON.stringify(target)}, want ${JSON.stringify(expected)} (seeded on ${JSON.stringify(seeded)})`,
              );
            }
          }
          assert.deepStrictEqual(
            wrong,
            [],
            `aliases of the user that did not follow their datapoint:\n${wrong.join("\n")}`,
          );
        });

        // What a fresh installation does not have, an upgrade must not have either — whatever made it (round 64:
        // a datapoint created because the old one was recorded is exactly that).
        it("creates nothing a fresh installation lacks", async function () {
          this.timeout(30000);
          const current = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
          const live = await dumpObjects(harness);
          const extra = Object.keys(live).filter(id => !(id in current));
          assert.deepStrictEqual(extra, [], `objects a fresh installation does not have:\n${extra.join("\n")}`);
        });

        it("restarts at most once for its own instance object", function () {
          assert.deepStrictEqual(restarts.again, [], "the instance object changed again after the restart it caused");
        });

        // Last in the suite: a write after the verdict means waitForAdapterWork ended before the adapter did.
        it("writes nothing after the verdict", async function () {
          this.timeout(SETTLE_MS + 5000);
          await waitWindow("writes after the verdict", verdictAt + SETTLE_MS - Date.now());
          const late = [...new Set(watch.times.filter(([, t]) => t > verdictAt).map(([id]) => id))];
          assert.deepStrictEqual(late, [], `objects written after the verdict:\n${late.join("\n")}`);
        });
      });
    }

    // Round 124 (plan P5): the fleet suites — one master for every adapter, called with this copy's own helpers.
    require("./fleet-suites.js")(suite, {
      ADAPTER_DIR,
      ADAPTER,
      NS,
      FIRST_LANGUAGE,
      SECOND_LANGUAGE,
      NETWORK_HOOK,
      OUTAGE_FLAG,
      RESOURCE_DIR,
      HANG_DEADLINE_MS,
      CHOSEN_ADDRESS,
      clearInstanceData,
      resetInstanceNative,
      fixtureNative,
      seedInstanceObjects,
      setSystemLanguage,
      playControllerRestarts,
      restartAsTheHost,
      adapterEnv,
      feedFixtures,
      waitForAdapterWork,
      dumpObjects,
      dumpStates,
      withinDeadline,
      readCalls,
      PACING_HOOKS,
      countThisInstallation,
      stopCounting,
    });
  },
});

// Round 62: after every suite, every adapter process of this run has exited — what it left open after onUnload fails
// the run. Every start leaves a marker: no marker means a start without adapterEnv(), a marker without a report a
// process that never reached its exit (killed after a hanging onUnload, or crashed).
after(function () {
  const files = fs.readdirSync(RESOURCE_DIR);
  const starts = files.filter(f => f.endsWith(".start")).map(f => f.slice(0, -".start".length));
  const silent = starts.filter(pid => !files.includes(`${pid}.json`));
  const reports = starts
    .filter(pid => !silent.includes(pid))
    .map(pid => JSON.parse(fs.readFileSync(path.join(RESOURCE_DIR, `${pid}.json`), "utf8")));
  const left = reports.flatMap(r => r.left);
  const reread = reports.flatMap(r =>
    Object.entries(r.quiet)
      .filter(([id]) => READ_ONLY.has(id))
      .map(([id, n]) => `${id} ×${n}`),
  );
  const single = reports.flatMap(r =>
    Object.entries(r.single)
      .filter(([id]) => READ_ONLY.has(id))
      .map(([id, n]) => `${id} ×${n}`),
  );
  // Round 113: every TCP connection and unicast datagram of the run ends on this machine (the probe sees where a fixture
  // hook sent it)
  const away = [
    ...new Set(
      files
        .filter(f => f.endsWith(".lands"))
        .flatMap(f => fs.readFileSync(path.join(RESOURCE_DIR, f), "utf8").split("\n").filter(Boolean))
        .map(l => JSON.parse(l))
        .map(c => `${c.kind} ${c.host}:${c.port}`),
    ),
  ];
  // Round 157 (inventory-template audit V13): `calls only counterparts it declares` reads the calls up to its own suite —
  // every call after it (the commands, the reports, the fleet suites) is judged here, over the whole run; a copy without a
  // counterpart (its sealed register) carries no apiLimits
  const undeclared =
    typeof apiLimits === "function" && fs.existsSync(API_LIMITS)
      ? [
          ...new Set(
            limitCalls(RESOURCE_DIR, readCalls(), false)
              .filter(c => !apiLimits().some(d => fits(c, d.match)))
              .map(channel),
          ),
        ]
      : [];
  // Round 170 (R170-64): in a run folder the probe stays with the run (its retention removes it) — the lab run of
  // round 170 had to run again to read its answer stamps; elsewhere (CI, the tmpdir) it goes
  if (!process.env.KROBI_RUN_DIR) {
    fs.rmSync(RESOURCE_DIR, { recursive: true, force: true });
  }
  assert.ok(starts.length > 0, "no adapter start loaded the resource probe — a start without adapterEnv()");
  assert.deepStrictEqual(silent, [], "adapter processes that never reached their exit (killed or crashed)");
  assert.deepStrictEqual(left, [], `left open after onUnload:\n${left.join("\n")}`);
  assert.deepStrictEqual(
    reread,
    [],
    `read-only states read back from the database while nothing changed:\n${reread.join("\n")}`,
  );
  assert.deepStrictEqual(
    single,
    [],
    `read-only states read one by one from the database (one bulk getStatesAsync at the start, then compare in memory):\n${single.join("\n")}`,
  );
  assert.deepStrictEqual(
    undeclared,
    [],
    `calls in the run to counterparts src/lib/api-limits.json does not declare:\n${undeclared.join("\n")}`,
  );
  assert.deepStrictEqual(
    away,
    [],
    `connections that left this machine — the run reached the real world (a route missing in FIXTURE_HOOKS, a device on the network):\n${away.join("\n")}`,
  );
});

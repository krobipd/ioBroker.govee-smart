/* global describe, it, before, after */
"use strict";
// test/inventory.js — the adapter's part of the object inventory (round 203, R203-1). The fixed part — every helper,
// every suite, the root hook — is the fleet master test/inventory-core.js, byte-identical in every adapter; this file
// holds only what the adapter knows: the places below, each with its contract, and suites of its own. It calls the
// fixed part once, at its end. Suites of its own go into `suites(suite)` of that call, with `suiteState`/`restoreState`
// for the bindings they write outside a suite (the D06 contract); a helper of the fixed part is read by name —
// `const { NS, dumpObjects } = require("./inventory-core.js");`.
const inventory = require("./inventory-core.js");
// Round 165: every wait of this file through the master's one helper — each is its own line in the D06 protocol
const { waitWindow } = require("./fleet-suites.js");
// Round 165: the hook waitForAdapterWork through the master's measurement — every call is one "work-wait" line of the
// D06 protocol with its seconds
const { workWaitOf } = require("./fleet-suites.js");
const fs = require("node:fs");
const path = require("node:path");
// R203-3: what the adapter's code reads of the fixed part
const {
  ADAPTER,
  ADDRESS_KEY,
  INVENTORY,
  NS,
  RESOURCE_DIR,
  RESTART_DELAY_MS,
  dumpObjects,
  internals,
} = require("./inventory-core.js");

const dgram = require("node:dgram");

const http = require("node:http");

const tls = require("node:tls");

const crypto = require("node:crypto");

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

const ACCOUNT_TOPIC = "GA/fixture-account";

// the topic the account's devices report on
const FIXTURE_IOT_ENDPOINT = "a1fixture2govee-ats.iot.eu-central-1.amazonaws.com";

const FIXTURE_TLS = makeFixtureTls();

process.env.GOVEE_FIXTURE_MQTT_PORT = String(FIXTURE_MQTT_PORT);

process.env.GOVEE_FIXTURE_MQTT_CA = FIXTURE_TLS.caFile;

const LAN_LISTEN_PORT = 4002;

// where the adapter listens for device replies
const LAN_COMMAND_PORT = 4003;

// where devices listen for adapter commands
const LAN_SCAN_PORT = 4001;

// where devices answer the adapter's discovery scan
const LAN_DEVICE = { sku: "H6172", device: "AA:BB:CC:DD:EE:FF:00:01" };

// every address this host carries — an address chosen among them is the only one the adapter listens on
const HOST_ADDRESSES = new Set(
  Object.values(require("node:os").networkInterfaces())
    .flatMap(list => list ?? [])
    .map(i => i.address),
);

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
 * The H5140 and the H7131 report the temperature they measure. The H5140's frame is the first of homebridge-govee #1281
 * (a live unit, 21.30 °C), the H7131's are one status answer of homebridge-govee #335 (2022-10-20, 72 °F; its owner names
 * the model in #322). Both come without the envelope, whose device id is personal.
 *
 * @type {{ cmd: string, sku: string, device: string, state?: object, op: { command: string[] } }[]}
 */
const REPORTS = [
  require("./fixtures/inventory/govee-h1310-status.json"),
  require("./fixtures/inventory/govee-h6199-status.json"),
  require("./fixtures/inventory/govee-h61a8-status.json"),
  require("./fixtures/inventory/govee-h607c-status.json"),
  require("./fixtures/inventory/govee-h7073-status.json"),
  require("./fixtures/inventory/govee-h5140-status.json"),
  require("./fixtures/inventory/govee-h7131-status.json"),
  {
    ...require("./fixtures/inventory/govee-h66a0-status.json"),
    sku: "H66A1",
    device: "AA:BB:CC:DD:EE:FF:00:14",
    cmd: "status",
  },
];

/**
 * Values that stand once every report has arrived: the first and the last segment of each light, the projector's laser,
 * the measured temperatures.
 */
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
  "devices.h5140-0016.sensor.temperature": 21.3,
  "devices.h7131-0012.sensor.temperature": 72,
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
  ["AA:BB:CC:DD:EE:FF:00:17", { state: require("./fixtures/inventory/govee-h7152-state.json") }],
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
  "devices.h7152-0017.info.online": false,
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
  "Dehumidifier Cellar",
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
 * Adapter-specific: every object id the fixtures produce (parcelapp derives them from its fixture packages).
 *
 * @returns {string[]} the ids
 */
function expectedObjectIds() {
  return [];
}

inventory({
  ENCRYPTED_NATIVE,
  FIXTURE_HOOKS,
  FIXTURE_NATIVE,
  LOCAL_STATES,
  MOVES,
  OUTAGE_SHOWN,
  PACING_HOOKS,
  REPORT_PERSONAL,
  SEND_CONFIRMED,
  expectedObjectIds,
  feedFixtures,
  feedReservedNames,
  fixtureNative,
  previousNative,
  restoreMaskedSecrets,
  seedInstanceData,
  seedInstanceObjects,
  waitForAdapterWork,
  suiteState: () => ({ FIXTURE_DEVICES: JSON.parse(JSON.stringify(FIXTURE.devices)) }),
  restoreState: state => {
    FIXTURE.devices.splice(0, FIXTURE.devices.length, ...state.FIXTURE_DEVICES);
  },
});

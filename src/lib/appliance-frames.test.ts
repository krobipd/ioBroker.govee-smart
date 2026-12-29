import { vi } from "vitest";

vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: vi.fn((key: string) => ({ en: key })),
    translate: vi.fn((key: string) => key),
  },
}));

import {
  decodeApplianceFrames,
  decodePartSwitches,
  decodeTemperatureUnit,
  pushesTemperature,
  pushesTemperatureUnit,
} from "./appliance-frames";
import { PUSH_DECODERS, type PushDecoder } from "./device-catalog";
import { createTestDevice } from "../../test/test-helpers";
import type { CloudCapability, GoveeDevice } from "./types";

/** The H7127's declared capabilities — issue #47, 2.34.0 export (`capabilities`). */
const H7127_CAPS: CloudCapability[] = [
  {
    type: "devices.capabilities.on_off",
    instance: "powerSwitch",
    parameters: {
      dataType: "ENUM",
      options: [
        { name: "on", value: 1 },
        { name: "off", value: 0 },
      ],
    },
  },
  {
    type: "devices.capabilities.work_mode",
    instance: "workMode",
    parameters: {
      dataType: "STRUCT",
      fields: [
        {
          fieldName: "workMode",
          dataType: "ENUM",
          options: [
            { name: "gearMode", value: 1 },
            { name: "Custom", value: 2 },
            { name: "Auto", value: 3 },
          ],
          required: true,
        },
        {
          fieldName: "modeValue",
          dataType: "ENUM",
          options: [
            {
              name: "gearMode",
              options: [
                { name: "Sleep", value: 1 },
                { name: "Low", value: 2 },
                { name: "High", value: 3 },
              ],
            },
            { name: "Custom", defaultValue: 0 },
            { name: "Auto", defaultValue: 0 },
          ],
          required: true,
        },
      ],
    },
  },
  { type: "devices.capabilities.property", instance: "filterLifeTime" },
  { type: "devices.capabilities.property", instance: "airQuality" },
];

const purifier = (): GoveeDevice =>
  createTestDevice({
    sku: "H7127",
    deviceId: "AA:BB:CC:DD:EE:11",
    type: "devices.types.air_purifier",
    lanIp: undefined,
    capabilities: H7127_CAPS,
    channels: { lan: false, mqtt: true, cloud: true },
  });

// status x_1789105586836013, 2026-09-11 05:46:28 Z — Custom mode, last manual
// level 3, air quality 6, filter 72 % (the cloud read of the same export says
// workMode 2 / modeValue 0, airQuality 6, filterLifeTime 72).
const PUSH_2026_09_11 = [
  "qhcAAAAAAAAAAAAAAAAAAAAAAL0=",
  "qhkA//8GAEgAAAAAAAAAAAAAAP0=",
  "qhIAAAAAAAAAAAAAAAAAAAAAALg=",
  "qiYAAAAAAAAAAAAAAAAAAAAAAIw=",
  "qgUAAgAAAAAAAAAAAAAAAAAAAK0=",
  "qgUBAwAAAAAAAAAAAAAAAAAAAK0=",
  "qgUCAAMACgAKAgAKAAoB/////60=",
  "qgUDAAAOAAAAAAAAAAAAAAAAAKI=",
  "qhYA/////wAAAAAAAAAAAAAAALw=",
  "qggAAAAAAAAAAAAAAAAAAAAAAKI=",
];
// status o_1789018372832, 2026-09-10 05:32:53 Z — gear mode, level 1, air
// quality 6, filter 73 % (the app showed 73 % that morning).
const PUSH_2026_09_10 = [
  "qhcAAAAAAAAAAAAAAAAAAAAAAL0=",
  "qhkA//8GAEkAAAAAAAAAAAAAAPw=",
  "qhIAAAAAAAAAAAAAAAAAAAAAALg=",
  "qiYAAAAAAAAAAAAAAAAAAAAAAIw=",
  "qgUAAQAAAAAAAAAAAAAAAAAAAK4=",
  "qgUBAQAAAAAAAAAAAAAAAAAAAK8=",
  "qgUCAAMACgAKAgAKAAoB/////60=",
  "qgUDAAAOAAAAAAAAAAAAAAAAAKI=",
  "qhYA/////wAAAAAAAAAAAAAAALw=",
  "qggAAAAAAAAAAAAAAAAAAAAAAKI=",
];

describe("decodeApplianceFrames — H7127 status push (issue #47, spec §11)", () => {
  it("reads mode, level and filter life from the 2026-09-11 packet (Custom mode → level 0, as the cloud reports it)", () => {
    expect(decodeApplianceFrames(purifier(), PUSH_2026_09_11, "h7127-purifier")).toEqual([
      { type: "devices.capabilities.work_mode", instance: "workMode", state: { value: { workMode: 2, modeValue: 0 } } },
      { type: "devices.capabilities.property", instance: "filterLifeTime", state: { value: 72 } },
    ]);
  });

  it("reads the 2026-09-10 packet — gear mode with its level, filter 73 %", () => {
    expect(decodeApplianceFrames(purifier(), PUSH_2026_09_10, "h7127-purifier")).toEqual([
      { type: "devices.capabilities.work_mode", instance: "workMode", state: { value: { workMode: 1, modeValue: 1 } } },
      { type: "devices.capabilities.property", instance: "filterLifeTime", state: { value: 73 } },
    ]);
  });

  it("does not write air quality — byte 5 is measured once and never seen changing", () => {
    expect(decodeApplianceFrames(purifier(), PUSH_2026_09_11, "h7127-purifier").map(c => c.instance)).not.toContain(
      "airQuality",
    );
  });

  it("drops a frame whose checksum does not match, and everything it would have carried", () => {
    const corrupted = PUSH_2026_09_10.map(f =>
      f === "qhkA//8GAEkAAAAAAAAAAAAAAPw=" ? "qhkA//8GAEkAAAAAAAAAAAAAAP0=" : f,
    );
    const out = decodeApplianceFrames(purifier(), corrupted, "h7127-purifier");
    expect(out.map(c => c.instance)).toEqual(["workMode"]);
  });

  it("drops a mode or level the device did not declare — a differently laid-out frame writes nothing", () => {
    const device = purifier();
    // Declared modes 1..3; frame says mode 7 (aa 05 00 07 … xor).
    const mode7 = Buffer.from("aa050007000000000000000000000000000000", "hex");
    const xor = mode7.reduce((a, b) => a ^ b, 0);
    const frames = [Buffer.concat([mode7, Buffer.from([xor])]).toString("base64")];
    expect(decodeApplianceFrames(device, frames, "h7127-purifier")).toEqual([]);
  });

  // Audit 2026-09-12 (T2): raising the plausibility bound from 100 to 255
  // survived the whole suite — a frame claiming 200 % filter life reached the
  // datapoint. Byte 7 is a percentage; anything above 100 is a differently
  // laid-out frame, not a reading.
  it("drops a filter value above 100 % instead of writing it", () => {
    const sensors = Buffer.from("aa1900ffff0600c8000000000000000000000000", "hex").subarray(0, 19);
    const xor = sensors.reduce((a, b) => a ^ b, 0);
    const frame = Buffer.concat([sensors, Buffer.from([xor])]).toString("base64");
    const out = decodeApplianceFrames(purifier(), [frame], "h7127-purifier");
    expect(out).toEqual([]);
    // …while the same frame with a plausible value is written.
    const ok = Buffer.from("aa1900ffff0600480000000000000000000000", "hex").subarray(0, 19);
    const okFrame = Buffer.concat([ok, Buffer.from([ok.reduce((a, b) => a ^ b, 0)])]).toString("base64");
    expect(decodeApplianceFrames(purifier(), [okFrame], "h7127-purifier")).toEqual([
      { type: "devices.capabilities.property", instance: "filterLifeTime", state: { value: 72 } },
    ]);
  });

  // Audit 2026-09-12 (T3): applying the H7127 decoder to EVERY sku survived —
  // the existing "sku without a decoder" case below uses a device that has no
  // declared capabilities either, so it proves nothing about the sku gate. This
  // one carries the H7127's own capabilities under a foreign sku: only the gate
  // can keep it empty. The rule is explicit in CLAUDE.md — a decoder is valid
  // for the sku whose frames were measured, and for no other.
  it("decodes nothing for a foreign sku that declares the SAME capabilities", () => {
    const foreign = createTestDevice({
      sku: "H7126",
      deviceId: "AA:BB:CC:DD:EE:22",
      type: "devices.types.air_purifier",
      lanIp: undefined,
      capabilities: H7127_CAPS,
      channels: { lan: false, mqtt: true, cloud: true },
    });
    expect(decodeApplianceFrames(foreign, PUSH_2026_09_11, undefined)).toEqual([]);
    // the very same packet on the measured sku does decode
    expect(decodeApplianceFrames(purifier(), PUSH_2026_09_11, "h7127-purifier")).toHaveLength(2);
  });

  it("returns [] for a SKU without a decoder, for a light, and for junk", () => {
    expect(
      decodeApplianceFrames(
        createTestDevice({ sku: "H7131", type: "devices.types.heater" }),
        PUSH_2026_09_11,
        undefined,
      ),
    ).toEqual([]);
    expect(decodeApplianceFrames(createTestDevice(), PUSH_2026_09_11, undefined)).toEqual([]);
    expect(decodeApplianceFrames(purifier(), ["not base64!!", 42, null], "h7127-purifier")).toEqual([]);
    expect(decodeApplianceFrames(purifier(), undefined, "h7127-purifier")).toEqual([]);
  });
});

/**
 * The H1741's status packet frames, verbatim from the issue #50 reports — only the `aa 42` frame differs.
 *
 * @param level the base64 `aa 42` frame of the report
 */
function h1741Push(level: string): string[] {
  return [
    "qgUVAAqMAAAAAAAAAAAAAAAAADw=",
    "qqUBZP+NC2T/jQtk/40LZP+NCw4=",
    "qqUCZP+NC2T/jQtk/40LZP+NCw0=",
    "qhEAHg8PAP8yAAAAAAAAAAAAAGg=",
    "qhL/ZAAAgAoA/65UAAAAAAAAAKw=",
    "qiP/AAAAgAAAAIAAAACAAAAAgHY=",
    "qkECAAAAAAAAAAAAAAAAAAAAAOk=",
    level,
    "qvEAAAAAAAAAAAAAAAAAAAAAAFs=",
  ];
}

/**
 * A 20-byte status frame from its leading bytes, zero-padded, with the XOR checksum Govee puts in the last byte.
 *
 * @param head the frame's leading bytes in hex
 */
function frame(head: string): string {
  const bytes = Buffer.alloc(20);
  Buffer.from(head, "hex").copy(bytes);
  bytes[19] = bytes.subarray(0, 19).reduce((x, b) => x ^ b, 0);
  return bytes.toString("base64");
}

describe("decodeApplianceFrames — H1741 battery (issue #50)", () => {
  const lamp = (): GoveeDevice => createTestDevice({ sku: "H1741", type: "devices.types.light" });
  const battery = (value: number): unknown[] => [
    { type: "devices.capabilities.property", instance: "battery", state: { value } },
  ];

  it("reads the level as the app's battery bars: two bars, full, one bar", () => {
    // 2026-09-23 05:13 — 0x30, level 3: two bars.
    expect(decodeApplianceFrames(lamp(), h1741Push("qkIwAAAAAAAAAAAAAAAAAAAAANg="), "h1741-battery")).toEqual(
      battery(50),
    );
    // 2026-09-25 13:14 — 0x50, level 5, right after a full charge.
    expect(decodeApplianceFrames(lamp(), h1741Push("qkJQAAAAAAAAAAAAAAAAAAAAALg="), "h1741-battery")).toEqual(
      battery(100),
    );
    // 2026-09-26 11:24 — 0x20, level 2: one bar, shortly before the battery saver.
    expect(decodeApplianceFrames(lamp(), h1741Push("qkIgAAAAAAAAAAAAAAAAAAAAAMg="), "h1741-battery")).toEqual(
      battery(25),
    );
  });

  it("takes the level from bits 4–6 only — charging, full and saver bits do not move it", () => {
    // 2026-09-25 13:12 — 0xd4: charging (bit 7), level 5, bit 2.
    expect(decodeApplianceFrames(lamp(), h1741Push("qkLUAAAAAAAAAAAAAAAAAAAAADw="), "h1741-battery")).toEqual(
      battery(100),
    );
    // 0x15: level 1, bit 2, battery saver (bit 0) — the empty icon.
    expect(decodeApplianceFrames(lamp(), h1741Push(frame("aa4215")), "h1741-battery")).toEqual(battery(0));
    // 0x48: level 4 with the full bit.
    expect(decodeApplianceFrames(lamp(), h1741Push(frame("aa4248")), "h1741-battery")).toEqual(battery(75));
    // 0x0f: level 0 — the app shows four bars for any level outside 1…4.
    expect(decodeApplianceFrames(lamp(), h1741Push(frame("aa420f")), "h1741-battery")).toEqual(battery(100));
    // 0xa0: charging (bit 7) at level 2 — one bar, not the four the charging bit would make of it.
    expect(decodeApplianceFrames(lamp(), h1741Push(frame("aa42a0")), "h1741-battery")).toEqual(battery(25));
  });

  it("drops a frame with a wrong checksum", () => {
    const broken = Buffer.from("aa423000000000000000000000000000000000d9", "hex").toString("base64");
    expect(decodeApplianceFrames(lamp(), h1741Push(broken), "h1741-battery")).toEqual([]);
  });

  it("reads nothing from another device's `aa 42` — mains devices send it too", () => {
    const h1310 = createTestDevice({ sku: "H1310", type: "devices.types.fan" });
    expect(decodeApplianceFrames(h1310, h1741Push("qkIwAAAAAAAAAAAAAAAAAAAAANg="), undefined)).toEqual([]);
  });
});

describe("decodePartSwitches — the lit parts of a lamp (aa 30 <part 0> <part 1>)", () => {
  const PARTS = ["mainLightToggle", "backgroundLightToggle"];
  const lamp = (instances = PARTS): GoveeDevice =>
    createTestDevice({
      sku: "H1252",
      capabilities: instances.map(instance => ({ type: "devices.capabilities.toggle", instance })),
    });
  const frame = (...head: number[]): string => {
    const bytes = Buffer.alloc(20);
    Buffer.from(head).copy(bytes);
    bytes[19] = bytes.subarray(0, 19).reduce((xor, b) => xor ^ b, 0);
    return bytes.toString("base64");
  };
  const read = (command: unknown, parts: string[] | undefined = PARTS, device = lamp()): unknown[] =>
    decodePartSwitches(device, command, parts).map(c => [c.instance, c.state?.value]);

  it("reads each part from its own byte", () => {
    expect(read([frame(0xaa, 0x05, 0x15), frame(0xaa, 0x30, 1, 0)])).toEqual([
      ["mainLightToggle", 1],
      ["backgroundLightToggle", 0],
    ]);
    expect(read([frame(0xaa, 0x30, 0, 1)])).toEqual([
      ["mainLightToggle", 0],
      ["backgroundLightToggle", 1],
    ]);
  });

  it("reads nothing without the quirk, without the frame, and from junk", () => {
    expect(decodePartSwitches(lamp(), [frame(0xaa, 0x30, 1, 0)], undefined)).toEqual([]);
    expect(read([frame(0xaa, 0x05, 0x15)])).toEqual([]);
    expect(read("aa30")).toEqual([]);
  });

  it("drops a frame that says something else — another byte value or a wrong checksum", () => {
    expect(read([frame(0xaa, 0x30, 8, 1)])).toEqual([]);
    const broken = Buffer.from(frame(0xaa, 0x30, 1, 0), "base64");
    broken[19] ^= 1;
    expect(read([broken.toString("base64")])).toEqual([]);
  });

  it("reads the three heads of a H60B2 from its own frame (homebridge-govee #1395)", () => {
    const heads = ["light1Toggle", "light2Toggle", "light3Toggle"];
    const tree = createTestDevice({
      capabilities: heads.map(instance => ({ type: "devices.capabilities.toggle", instance })),
    });
    const bytes = Buffer.alloc(20);
    bytes.set([0xaa, 0x36, 1, 0, 1]);
    bytes[19] = 0xaa ^ 0x36;
    const report = [bytes.toString("base64")];
    expect(decodePartSwitches(tree, report, heads, "h60b2").map(c => c.state?.value)).toEqual([1, 0, 1]);
    expect(decodePartSwitches(tree, report, heads), "only with the encoding").toEqual([]);
  });

  it("fills only a switch the device declares", () => {
    expect(read([frame(0xaa, 0x30, 1, 1)], PARTS, lamp(["mainLightToggle"]))).toEqual([["mainLightToggle", 1]]);
  });
});

describe("measured temperatures from a device's own push (GV-11)", () => {
  const device = createTestDevice({ capabilities: [] });
  /**
   * A frame with its checksum, padded with zeros.
   *
   * @param hex The leading bytes
   */
  const frame = (hex: string): string => {
    const bytes = Buffer.alloc(20);
    Buffer.from(hex.replace(/ /g, ""), "hex").copy(bytes);
    bytes[19] = bytes.subarray(0, 19).reduce((xor, b) => xor ^ b, 0);
    return bytes.toString("base64");
  };
  const raw = (hex: string): string => Buffer.from(hex, "hex").toString("base64");
  const read = (decoder: PushDecoder, ...packets: unknown[]): unknown =>
    Object.fromEntries(decodeApplianceFrames(device, packets, decoder).map(c => [c.instance, c.state?.value]));

  it("kettles: the water in °F whatever the kettle shows (four recordings)", () => {
    const water = (hex: string): unknown => read("h7175-kettle", raw(hex));
    expect(water("aa100123280100000000000000000000000000b1")).toEqual({ sensorTemperature: 32.22 });
    expect(water("aa100144c001000000000000000000000000003e")).toEqual({ sensorTemperature: 80 });
    expect(water("aa10014268010000000000000000000000000090")).toEqual({ sensorTemperature: 76.67 });
    expect(water("aa100150dc010000000000000000000000000036")).toEqual({ sensorTemperature: 97.22 });
  });

  it("kettles: a number that is no water is no reading, and other frames say nothing", () => {
    expect(read("h7175-kettle", frame("aa 10 01 00 00"))).toEqual({});
    expect(read("h7175-kettle", frame("aa 10 01 ff ff"))).toEqual({});
    expect(read("h7175-kettle", frame("aa 10 01 59 d9")), "230.01 °F").toEqual({});
    expect(read("h7175-kettle", frame("aa 10 02 23 28"))).toEqual({});
    expect(read("h7175-kettle", raw("aa100123280100000000000000000000000000b2")), "wrong checksum").toEqual({});
  });

  it("kettles: the unit they are set to (both recorded)", () => {
    const unit = (packets: unknown, decoder: PushDecoder | undefined = "h7175-kettle"): unknown =>
      decodeTemperatureUnit(packets, decoder);
    expect(unit([raw("aa1f0801000000000000000000000000000000bc")])).toBe("°F");
    expect(unit([raw("aa1f0800000000000000000000000000000000bd")])).toBe("°C");
    expect(unit([frame("aa 1f 08 02")])).toBeUndefined();
    expect(unit([frame("aa 1f 07 01")])).toBeUndefined();
    expect(unit([frame("aa 10 08 01")]), "the same place in another frame").toBeUndefined();
    expect(unit("aa1f0801")).toBeUndefined();
    expect(unit([raw("aa1f0801000000000000000000000000000000bc")], "h7131-heater")).toBeUndefined();
    expect(decodeTemperatureUnit([raw("aa1f0801000000000000000000000000000000bc")], undefined)).toBeUndefined();
  });

  it("H7130: hundredths in the unit byte 1 names, the sign in bit 15", () => {
    expect(read("h7130-heater", frame("aa 1a 01 00 00 00 80 01 1c 5c"))).toEqual({ sensorTemperature: 22.56 });
    expect(read("h7130-heater", frame("aa 1a 01 00 00 00 80 00 08 ca"))).toEqual({ sensorTemperature: 22.5 });
    expect(read("h7130-heater", frame("aa 1a 01 00 00 00 80 00 80 fa"))).toEqual({ sensorTemperature: -2.5 });
    expect(read("h7130-heater", frame("aa 1a 01 00 00 00 80 01 ff ff"))).toEqual({});
  });

  it("the other heaters: tenths of °F with the humidity packed behind them — H7133 four bytes later", () => {
    // 73.4 °F and 45 % = 734045 = 0b335d
    expect(read("h7131-heater", frame("aa 1a 00 00 00 00 80 0b 33 5d"))).toEqual({ sensorTemperature: 23 });
    expect(read("h7133-heater", frame("aa 1a 00 00 00 00 00 00 00 00 80 0b 33 5d"))).toEqual({ sensorTemperature: 23 });
    // the sign: 0.5 °F below zero
    expect(read("h7131-heater", frame("aa 1a 00 00 00 00 80 80 13 88"))).toEqual({ sensorTemperature: -18.06 });
    expect(read("h7131-heater", frame("aa 1a 00 00 00 00 80 ff ff ff"))).toEqual({});
  });

  it("a thermometer paired with a heater reports °C, and only while it is online", () => {
    // 21.5 °C and 40 % = 215040 = 034800
    for (const decoder of ["h7130-heater", "h7131-heater"] as const) {
      expect(read(decoder, frame("aa 1a 00 00 00 00 01 03 48 00"))).toEqual({ sensorTemperature: 21.5 });
      expect(read(decoder, frame("aa 1a 00 00 00 00 00 03 48 00"))).toEqual({});
      expect(read(decoder, frame("aa 1a 00 00 00 00 01 ff ff ff"))).toEqual({});
    }
  });

  it("H5140: °C in hundredths, little endian (three frames of one unit, homebridge-govee #1281)", () => {
    const co2 = (...packets: string[]): unknown => read("h5140-co2", ...packets);
    expect(co2("qgpSCJoQOwPkhwEAAAAAAAAAACo=")).toEqual({ sensorTemperature: 21.3 });
    expect(co2("qgpICKQQdwPjhwEAAAAAAAAAAEU=")).toEqual({ sensorTemperature: 21.2 });
    expect(co2("qgpSCK4QmgPthwEAAAAAAAAAALY=")).toEqual({ sensorTemperature: 21.3 });
    expect(co2(frame("aa 01 29 09 c0 12 2c 03"))).toEqual({ sensorTemperature: 23.45 });
  });

  it("H5140: the temperature is signed, and what is no reading is the app's rule", () => {
    // −5.50 °C and 60.00 °C at 48.00 %
    expect(read("h5140-co2", frame("aa 0a da fd c0 12 2c 03"))).toEqual({ sensorTemperature: -5.5 });
    expect(read("h5140-co2", frame("aa 0a 70 17 c0 12 2c 03"))).toEqual({ sensorTemperature: 60 });
    expect(read("h5140-co2", frame("aa 0a 29 09 00 00 2c 03")), "no humidity").toEqual({});
    expect(read("h5140-co2", frame("aa 0a 29 09 21 4e 2c 03")), "200.01 %").toEqual({});
    expect(read("h5140-co2", frame("aa 0a ff ff c0 12 2c 03")), "−1").toEqual({});
    expect(read("h5140-co2", frame("aa 0a f0 d8 c0 12 2c 03")), "−100 °C").toEqual({});
    expect(read("h5140-co2", frame("aa 05 00 01")), "a report without its frame").toEqual({});
  });

  it("heaters: three recorded reports (homebridge-govee #335)", () => {
    // H7131: 72.0 °F · H7130: 68.00 °F, beside `curTem: 6800` · a thermometer paired with a heater: 24.2 °C
    expect(read("h7131-heater", "qhoAAZ7cgQr8gAABAAAAAAAAAAU=")).toEqual({ sensorTemperature: 22.22 });
    expect(read("h7130-heater", "qhoBAJyEgQEakAAAAAAAAAAAAKM=")).toEqual({ sensorTemperature: 20 });
    expect(read("h7131-heater", "qhoBAQh6AQOy4gAAAAAAAAAAAJA=")).toEqual({ sensorTemperature: 24.2 });
  });

  it("the calibration set in the Govee app is added — to the device's own sensor, never to a paired thermometer", () => {
    const calibrated = createTestDevice({ capabilities: [], temperatureCalibration: -1.5 });
    const value = (decoder: PushDecoder, packet: string): unknown =>
      decodeApplianceFrames(calibrated, [packet], decoder).find(c => c.instance === "sensorTemperature")?.state?.value;
    expect(value("h5140-co2", "qgpSCJoQOwPkhwEAAAAAAAAAACo=")).toBe(19.8);
    expect(value("h5106-air", raw("076c0000011770f830152c000001271000000001"))).toBe(17.5);
    expect(value("h7130-heater", "qhoBAJyEgQEakAAAAAAAAAAAAKM=")).toBe(18.5);
    expect(value("h7131-heater", "qhoAAZ7cgQr8gAABAAAAAAAAAAU=")).toBe(20.72);
    expect(value("h7133-heater", frame("aa 1a 00 00 00 00 00 00 00 00 80 0b 33 5d"))).toBe(21.5);
    expect(value("h7131-heater", "qhoBAQh6AQOy4gAAAAAAAAAAAJA=")).toBe(24.2);
    expect(value("h7175-kettle", raw("aa100123280100000000000000000000000000b1"))).toBe(32.22);
  });

  it("H5106: a packet without prefix and checksum (two units, lasswellt #200)", () => {
    const air = (...hex: string[]): unknown => read("h5106-air", ...hex.map(raw));
    expect(air("076c0000011770f830152c000001271000000001")).toEqual({ sensorTemperature: 19, sensorHumidity: 54.2 });
    expect(air("0103e80000000101010700123b05011300063b01", "09ce0000001388fc18156800000026ac00000000")).toEqual({
      sensorTemperature: 25.1,
      sensorHumidity: 54.8,
    });
    expect(air("0103e80000000101010700123b05011300063b01")).toEqual({});
    expect(air("4e200000011770f830152c000001271000000001"), "200 °C").toEqual({});
    expect(air("076c0000011770f830fa00000001271000000001"), "640 % humidity").toEqual({});
    expect(air("076c"), "a short packet").toEqual({});
  });

  it("H5106: the PM2.5 of the same packets, where the device declares its air quality", () => {
    const air = createTestDevice({
      capabilities: [{ type: "devices.capabilities.property", instance: "airQuality" }] as CloudCapability[],
    });
    const pm25 = (hex: string): unknown =>
      decodeApplianceFrames(air, [raw(hex)], "h5106-air").find(c => c.instance === "airQuality")?.state?.value;
    // both against the app: 1 and 0 µg/m³; the third is the first with 300 in bytes 18–19
    expect(pm25("076c0000011770f830152c000001271000000001")).toBe(1);
    expect(pm25("09ce0000001388fc18156800000026ac00000000")).toBe(0);
    expect(pm25("076c0000011770f830152c00000127100000012c")).toBe(300);
  });

  it("H7107: the fan's own sensor in °F (two readings against the app, homebridge-govee #1394)", () => {
    expect(read("h7107-fan", frame("aa 10 81 0a ad 98"))).toEqual({ sensorTemperature: 21.06 });
    expect(read("h7107-fan", frame("aa 10 81 0a 8a 70"))).toEqual({ sensorTemperature: 20.56 });
    expect(read("h7107-fan", frame("aa 1a 81 0a ad 98")), "the heaters' frame").toEqual({});
  });

  it("junk is no reading for any decoder", () => {
    for (const decoder of PUSH_DECODERS) {
      expect(read(decoder, null, 7, "", "not base64!", raw("aa")), decoder).toEqual({});
    }
  });

  it("knows which models report their temperature and their unit", () => {
    expect(PUSH_DECODERS.filter(d => !pushesTemperature(d))).toEqual([
      "h7127-purifier",
      "h1741-battery",
      "h7142-humidifier",
      "h7143-humidifier",
      "h7145-humidifier",
    ]);
    expect(PUSH_DECODERS.filter(d => pushesTemperatureUnit(d))).toEqual(["h7175-kettle"]);
    expect(pushesTemperature(undefined)).toBe(false);
  });
});

/** `workMode` as Govee's API declares it for the H7142 (homebridge-govee #1294, `capability detail`). */
const HUMIDIFIER_WORK_MODE: CloudCapability = {
  type: "devices.capabilities.work_mode",
  instance: "workMode",
  parameters: {
    dataType: "STRUCT",
    fields: [
      {
        fieldName: "workMode",
        dataType: "ENUM",
        options: [
          { name: "Manual", value: 1 },
          { name: "Custom", value: 2 },
          { name: "Auto", value: 3 },
        ],
        required: true,
      },
      {
        fieldName: "modeValue",
        dataType: "ENUM",
        options: [
          { name: "Manual", options: [1, 2, 3, 4, 5, 6, 7, 8, 9].map(value => ({ value })) },
          { defaultValue: 0, name: "Custom" },
          { name: "Auto", range: { min: 40, max: 80 } },
        ],
        required: false,
      },
    ],
  },
};

describe("humidifiers — mode, measured humidity and the empty tank from their own push", () => {
  const device = createTestDevice({ type: "devices.types.humidifier", capabilities: [HUMIDIFIER_WORK_MODE] });
  const frame = (hex: string): string => {
    const bytes = Buffer.alloc(20);
    Buffer.from(hex.replace(/ /g, ""), "hex").copy(bytes);
    bytes[19] = bytes.subarray(0, 19).reduce((xor, b) => xor ^ b, 0);
    return bytes.toString("base64");
  };
  const read = (decoder: PushDecoder, ...hex: string[]): unknown =>
    Object.fromEntries(decodeApplianceFrames(device, hex.map(frame), decoder).map(c => [c.instance, c.state?.value]));

  it("H7142: the humidity of its own sensor (recorded, 53 % in the app)", () => {
    expect(decodeApplianceFrames(device, ["qhCBAAISAAAAAAAAAAAAAAAAACs="], "h7142-humidifier")).toEqual([
      { type: "devices.capabilities.property", instance: "sensorHumidity", state: { value: 53 } },
    ]);
  });

  it("H7145: the humidity of a paired thermometer (recorded), none without a sensor or a reading", () => {
    expect(read("h7145-humidifier", "aa 10 01 02 f3 a0")).toEqual({ sensorHumidity: 44 });
    expect(read("h7145-humidifier", "aa 10 01 80 27 d8"), "below zero degrees").toEqual({ sensorHumidity: 20 });
    expect(read("h7145-humidifier", "aa 10 00 02 f3 a0"), "no sensor").toEqual({});
    expect(read("h7145-humidifier", "aa 10 01 ff ff ff"), "no reading").toEqual({});
    expect(read("h7145-humidifier", "aa 10 01 00 00 00"), "nothing measured").toEqual({});
  });

  it("each mode takes the level from its own frame (recorded on a H7145)", () => {
    const levels = ["aa 05 01 06", "aa 05 02 00 08 00 3c", "aa 05 03 b2 01"];
    const mode = (hex: string): unknown => read("h7145-humidifier", hex, ...levels);
    expect(mode("aa 05 00 01")).toEqual({ workMode: { workMode: 1, modeValue: 6 } });
    expect(mode("aa 05 00 02"), "a mode without levels").toEqual({ workMode: { workMode: 2, modeValue: 0 } });
    expect(mode("aa 05 00 03"), "target 50 %, bit 7 is a switch").toEqual({ workMode: { workMode: 3, modeValue: 50 } });
  });

  it("a level the device does not declare, or none, leaves only the mode", () => {
    const mode = (...hex: string[]): unknown => read("h7145-humidifier", ...hex);
    expect(mode("aa 05 00 01")).toEqual({ workMode: { workMode: 1 } });
    expect(mode("aa 05 00 01", "aa 05 01 0a")).toEqual({ workMode: { workMode: 1 } });
    expect(mode("aa 05 00 03", "aa 05 03 27"), "39 %").toEqual({ workMode: { workMode: 3 } });
    expect(mode("aa 05 00 03", "aa 05 03 51"), "81 %").toEqual({ workMode: { workMode: 3 } });
    expect(mode("aa 05 00 07", "aa 05 07 01"), "a mode it does not declare").toEqual({});
  });

  it("one range for every mode holds the level too (a fan's speed)", () => {
    const fan = createTestDevice({
      type: "devices.types.fan",
      capabilities: [
        {
          type: "devices.capabilities.work_mode",
          instance: "workMode",
          parameters: {
            dataType: "STRUCT",
            fields: [
              { fieldName: "workMode", dataType: "ENUM", options: [{ name: "Normal", value: 1 }] },
              { fieldName: "modeValue", dataType: "INTEGER", range: { min: 1, max: 12, precision: 1 } },
            ],
          },
        },
      ],
    });
    const speed = (hex: string): unknown =>
      decodeApplianceFrames(fan, [frame("aa 05 00 01"), frame(hex)], "h7107-fan")[0]?.state?.value;
    expect(speed("aa 05 01 0c")).toEqual({ workMode: 1, modeValue: 12 });
    expect(speed("aa 05 01 0d")).toEqual({ workMode: 1 });
  });

  it("H7142: the empty tank is a stop in its mode frame, and any other mode ends it (recorded)", () => {
    const lack = (hex: string): unknown => (read("h7142-humidifier", hex) as Record<string, unknown>).lackWaterEvent;
    expect(lack("aa 05 00 04 01")).toBe(true);
    expect(lack("aa 05 00 01")).toBe(false);
    expect(lack("aa 05 00 04 02"), "the tank is off its base").toBeUndefined();
    expect(lack("aa 05 01 09"), "no mode frame").toBeUndefined();
    expect(read("h7142-humidifier", "aa 05 00 04 01"), "a stop is no mode of the device").toEqual({
      lackWaterEvent: true,
    });
    expect(lack("aa 17 00 01"), "its warning frame stays zero").toBeUndefined();
  });

  it("H7145: the warning byte — empty, refilled, tank lifted (all recorded), 4 as in the app", () => {
    const lack = (hex: string): unknown => read("h7145-humidifier", hex);
    expect(lack("aa 17 00 01")).toEqual({ lackWaterEvent: true });
    expect(lack("aa 17 00 04")).toEqual({ lackWaterEvent: true });
    expect(lack("aa 17 01 00")).toEqual({ lackWaterEvent: false });
    expect(lack("aa 17 01 20")).toEqual({});
  });

  it("H7143: the warning byte stands one place later", () => {
    expect(read("h7143-humidifier", "aa 17 00 00 01")).toEqual({ lackWaterEvent: true });
    expect(read("h7143-humidifier", "aa 17 00 01 00")).toEqual({ lackWaterEvent: false });
  });
});

import {
  buildScenePackets,
  sceneDataCommand,
  sceneCommandAndData,
  usesSceneEncoding,
  buildGradientPacket,
  buildPartSwitchPacket,
  buildMusicModePacket,
  buildDiyPackets,
  buildSegmentBitmask,
  buildSegmentColorPacket,
  buildSegmentBrightnessPacket,
  applySceneSpeed,
  decodeBleFrame,
} from "./ble-frame";

describe("buildScenePackets", () => {
  it("should build a single activation packet for scene code only", () => {
    const packets = buildScenePackets(42, "");
    expect(packets).toHaveLength(1);
    // Decode the activation packet
    const buf = Buffer.from(packets[0], "base64");
    expect(buf).toHaveLength(20);
    expect(buf[0]).toBe(0x33); // cmd
    expect(buf[1]).toBe(0x05);
    expect(buf[2]).toBe(0x04);
    expect(buf[3]).toBe(42); // lo byte
    expect(buf[4]).toBe(0); // hi byte
    // Bytes 5-18 should be zero padding
    for (let i = 5; i < 19; i++) {
      expect(buf[i]).toBe(0);
    }
    // Last byte is XOR checksum
    let xor = 0;
    for (let i = 0; i < 19; i++) {
      xor ^= buf[i];
    }
    expect(buf[19]).toBe(xor);
  });

  it("should encode scene code as little-endian 16-bit", () => {
    const packets = buildScenePackets(0x1234, "");
    const buf = Buffer.from(packets[0], "base64");
    expect(buf[3]).toBe(0x34); // lo
    expect(buf[4]).toBe(0x12); // hi
  });

  it("should include A3 data packets for scenceParam", () => {
    // Small param: 5 bytes → fits in one A3 packet + activation
    const param = Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05]).toString("base64");
    const packets = buildScenePackets(100, param);
    expect(packets.length).toBeGreaterThan(1);
    // Last packet is always the activation packet
    const lastBuf = Buffer.from(packets[packets.length - 1], "base64");
    expect(lastBuf[0]).toBe(0x33);
    expect(lastBuf[1]).toBe(0x05);
    expect(lastBuf[2]).toBe(0x04);
    expect(lastBuf[3]).toBe(100); // lo
    expect(lastBuf[4]).toBe(0); // hi
    // First packet should start with A3 header
    const firstBuf = Buffer.from(packets[0], "base64");
    expect(firstBuf[0]).toBe(0xa3);
  });

  it("should produce 20-byte packets with valid XOR checksums", () => {
    // Larger param data to produce multiple A3 packets
    const bigParam = Buffer.alloc(40, 0xab).toString("base64");
    const packets = buildScenePackets(500, bigParam);
    for (const p of packets) {
      const buf = Buffer.from(p, "base64");
      expect(buf).toHaveLength(20);
      // Verify XOR checksum
      let xor = 0;
      for (let i = 0; i < 19; i++) {
        xor ^= buf[i];
      }
      expect(buf[19]).toBe(xor);
    }
  });

  it("should handle empty scenceParam (scene code only)", () => {
    const packets = buildScenePackets(1, "");
    expect(packets).toHaveLength(1);
  });
});

describe("scene type picks the command byte of the data frames (H612F, 2026-12-17)", () => {
  // Govee's library for the H612F, recorded 2026-12-16: Sweet is sceneType 1. On krobi's strip it ran with `01` and showed the wrong animation with `02`.
  const sweet = "gwH/tP8yAATwAB7qACu8AP/jAP8=";
  const firstFrame = (packets: string[]): string => Buffer.from(packets[0], "base64").toString("hex");

  it("type 1 sends 01 — byte for byte the frame that ran on the strip", () => {
    expect(firstFrame(buildScenePackets(1170, sweet, 1))).toBe("a300010201" + "8301ffb4ff320004f0001eea002b" + "8e");
  });

  it("type 2, no type and an unknown type keep 02", () => {
    for (const type of [2, null, undefined, 5]) {
      expect(firstFrame(buildScenePackets(1170, sweet, type))).toBe(
        "a300010202" + "8301ffb4ff320004f0001eea002b" + "8d",
      );
    }
  });

  it("sceneDataCommand: 1 → 01, everything else → 02", () => {
    expect(sceneDataCommand(1)).toBe(0x01);
    expect(sceneDataCommand(2)).toBe(0x02);
    expect(sceneDataCommand(0)).toBe(0x02);
    expect(sceneDataCommand(6)).toBe(0x02);
    expect(sceneDataCommand(null)).toBe(0x02);
    expect(sceneDataCommand(undefined)).toBe(0x02);
  });

  it("a scene without data sends only the activation, whatever its type", () => {
    expect(buildScenePackets(42, "", 1)).toEqual(buildScenePackets(42, ""));
  });
});

describe("scene encoding h6022 — the app's scene switch 12 (#126)", () => {
  // govee2mqtt PR #716 (`src/lan_api.rs`, test `scene_command_h6022`), proven on a H6022 by two users: the frames below
  // are its snapshot, byte for byte. The data is Aurora (code 8481) of Govee's H6022 library, recorded 2026-12-16 (sceneType 5).
  const aurora =
    "QQD/AGQAAi0AAx8AARoAAP8LFRYgISorLDQ1Nj4/QElKS1VdYGdocnN8fVFkBgAB//8AAAAAIgADFAABD4sA/xchIiwtNjc4Qmhpc3R+f1lkBgAB//8AAAAA";
  const hex = (packets: string[]): string[] => packets.map(p => Buffer.from(p, "base64").toString("hex"));

  it("Aurora: 41 becomes 58 5a — the frames of PR #716", () => {
    expect(hex(buildScenePackets(8481, aurora, 5, "h6022"))).toEqual(
      [
        "a3 00 01 06 58 5a 00 ff 00 64 00 02 2d 00 03 1f 00 01 1a 15",
        "a3 01 00 00 ff 0b 15 16 20 21 2a 2b 2c 34 35 36 3e 3f 40 0f",
        "a3 02 49 4a 4b 55 5d 60 67 68 72 73 7c 7d 51 64 06 00 01 bc",
        "a3 03 ff ff 00 00 00 00 22 00 03 14 00 01 0f 8b 00 ff 17 f8",
        "a3 04 21 22 2c 2d 36 37 38 42 68 69 73 74 7e 7f 59 64 06 e2",
        "a3 ff 00 01 ff ff 00 00 00 00 00 00 00 00 00 00 00 00 00 5d",
        "33 05 04 21 21 00 00 00 00 00 00 00 00 00 00 00 00 00 00 32",
      ].map(line => line.replace(/ /g, "")),
    );
  });

  it("Flash: a short scene starting with 00 becomes command 04 and the data from byte 1, in one frame", () => {
    // Flash (code 20900) of the same library, sceneType 5; expected frame worked out by hand from the rule.
    expect(hex(buildScenePackets(20900, "AAkANgku/iyC/yH/nSM=", 5, "h6022"))[0]).toBe(
      "a3ff010104090036092efe2c82ff21ff9d23008f",
    );
  });

  it("the rule as the app writes it: 41 and 40 → 58 5a + rest, anything else → 04 + rest", () => {
    expect(sceneCommandAndData([0x41, 0x99], 5, "h6022")).toEqual({ command: 0x58, data: [0x5a, 0x99] });
    expect(sceneCommandAndData([0x40, 0x99], 5, "h6022")).toEqual({ command: 0x58, data: [0x5a, 0x99] });
    expect(sceneCommandAndData([0x00, 0x99], 5, "h6022")).toEqual({ command: 0x04, data: [0x99] });
    expect(sceneCommandAndData([0x7f, 0x99], 5, "h6022")).toEqual({ command: 0x04, data: [0x99] });
  });

  it("only a type-5 scene of a model with the quirk is encoded; everything else keeps today's bytes", () => {
    expect(buildScenePackets(8481, aurora, 5)).toEqual(buildScenePackets(8481, aurora, 2));
    expect(buildScenePackets(8481, aurora, 2, "h6022")).toEqual(buildScenePackets(8481, aurora, 2));
    expect(buildScenePackets(8481, aurora, 1, "h6022")).toEqual(buildScenePackets(8481, aurora, 1));
    expect(buildScenePackets(42, "", 5, "h6022")).toEqual(buildScenePackets(42, ""));
    expect(usesSceneEncoding(5, "h6022")).toBe(true);
    expect(usesSceneEncoding(5, undefined)).toBe(false);
    expect(usesSceneEncoding(null, "h6022")).toBe(false);
  });
});

describe("buildGradientPacket", () => {
  it("should build gradient ON packet", () => {
    const buf = Buffer.from(buildGradientPacket(true), "base64");
    expect(buf).toHaveLength(20);
    expect(buf[0]).toBe(0x33);
    expect(buf[1]).toBe(0x14);
    expect(buf[2]).toBe(0x01);
    for (let i = 3; i < 19; i++) {
      expect(buf[i]).toBe(0);
    }
  });

  it("should build gradient OFF packet", () => {
    const buf = Buffer.from(buildGradientPacket(false), "base64");
    expect(buf[0]).toBe(0x33);
    expect(buf[1]).toBe(0x14);
    expect(buf[2]).toBe(0x00);
  });

  it("should have valid XOR checksum", () => {
    const buf = Buffer.from(buildGradientPacket(true), "base64");
    let xor = 0;
    for (let i = 0; i < 19; i++) {
      xor ^= buf[i];
    }
    expect(buf[19]).toBe(xor);
  });
});

describe("buildPartSwitchPacket", () => {
  it("builds the frames the Govee app stored in a H607C's own snapshot (issue #15)", () => {
    const hex = (part: number, on: boolean): string =>
      Buffer.from(buildPartSwitchPacket(part, on), "base64").toString("hex");
    expect(hex(0, true)).toBe(`33300001${"00".repeat(15)}02`);
    expect(hex(1, true)).toBe(`33300101${"00".repeat(15)}03`);
    expect(hex(1, false)).toBe(`33300100${"00".repeat(15)}02`);
  });

  it("the heads of a H60B2 have a frame of their own, recorded on the device (homebridge-govee #1395)", () => {
    const hex = (part: number, on: boolean): string =>
      Buffer.from(buildPartSwitchPacket(part, on, "h60b2"), "base64").toString("hex");
    expect(hex(0, false)).toBe(`33360000${"00".repeat(15)}05`);
    expect(hex(2, true)).toBe(`33360201${"00".repeat(15)}06`);
  });
});

describe("buildMusicModePacket", () => {
  const spectrum = { subMode: 0x13, code: 0x04, colorLead: [0] } as const;

  it("puts sub-mode, effect code and sensitivity behind 33 05 and closes with the XOR checksum", () => {
    const buf = Buffer.from(buildMusicModePacket(spectrum, 50), "base64");
    expect(buf).toHaveLength(20);
    expect(buf.subarray(0, 19).toString("hex")).toBe("3305130432".padEnd(38, "0"));
    expect(buf[19]).toBe(buf.subarray(0, 19).reduce((xor, byte) => xor ^ byte, 0));
  });

  it("drops a colour the effect's frame has no field for", () => {
    const fountain = { subMode: 0x13, code: 0x35 } as const;
    expect(buildMusicModePacket(fountain, 50, { r: 1, g: 2, b: 3 })).toBe(buildMusicModePacket(fountain, 50));
  });
});

describe("buildDiyPackets", () => {
  it("should build activation-only packet when no param data", () => {
    const packets = buildDiyPackets("");
    expect(packets).toHaveLength(1);
    const buf = Buffer.from(packets[0], "base64");
    expect(buf[0]).toBe(0x33);
    expect(buf[1]).toBe(0x05);
    expect(buf[2]).toBe(0x0a);
  });

  it("should include A1 data packets for scenceParam", () => {
    const param = Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05]).toString("base64");
    const packets = buildDiyPackets(param);
    expect(packets.length).toBeGreaterThan(1);
    const firstBuf = Buffer.from(packets[0], "base64");
    expect(firstBuf[0]).toBe(0xa1);
    const lastBuf = Buffer.from(packets[packets.length - 1], "base64");
    expect(lastBuf[0]).toBe(0x33);
    expect(lastBuf[1]).toBe(0x05);
    expect(lastBuf[2]).toBe(0x0a);
  });

  it("should produce 20-byte packets with valid checksums", () => {
    const bigParam = Buffer.alloc(30, 0xcd).toString("base64");
    const packets = buildDiyPackets(bigParam);
    for (const p of packets) {
      const buf = Buffer.from(p, "base64");
      expect(buf).toHaveLength(20);
      let xor = 0;
      for (let i = 0; i < 19; i++) {
        xor ^= buf[i];
      }
      expect(buf[19]).toBe(xor);
    }
  });

  it("preserves the A1-02 prefix on the continuation line (M1: no off-by-one)", () => {
    const bigParam = Buffer.alloc(30, 0xcd).toString("base64"); // >15 bytes → forces a continuation line
    const packets = buildDiyPackets(bigParam);
    // packets = [data0, data1(continuation), activation]. The continuation line
    // must start A1 02 FF — the off-by-one clobbered the mandatory 0x02.
    const cont = Buffer.from(packets[1], "base64");
    expect([cont[0], cont[1], cont[2]]).toEqual([0xa1, 0x02, 0xff]);
  });
});

// Byte-golden master for the A3/A1 packet framing — pins the exact base64
// output so a DRY refactor of buildScenePackets/buildDiyPackets is provably
// byte-identical. The structural tests above check headers/checksums; these
// lock every byte, including the multi-packet continuation where numLines
// increments and lastLineMarker moves (the subtle off-by-one spot).
describe("A-frame packet framing (byte-golden)", () => {
  const small = Buffer.from([1, 2, 3, 4, 5]).toString("base64"); // 5B → single data chunk
  const big = Buffer.from(Array.from({ length: 40 }, (_, i) => i)).toString("base64"); // 40B → crosses the 19-byte boundary twice

  it("buildScenePackets: empty / single / multi-packet are byte-exact", () => {
    expect(buildScenePackets(42, "")).toEqual(["MwUEKgAAAAAAAAAAAAAAAAAAABg="]);
    expect(buildScenePackets(100, small)).toEqual(["o/8BAQIBAgMEBQAAAAAAAAAAAF8=", "MwUEZAAAAAAAAAAAAAAAAAAAAFY="]);
    expect(buildScenePackets(500, big)).toEqual([
      "owABAwIAAQIDBAUGBwgJCgsMDaI=",
      "owEODxAREhMUFRYXGBkaGxwdHrw=",
      "o/8fICEiIyQlJicAAAAAAAAAAEM=",
      "MwUE9AEAAAAAAAAAAAAAAAAAAMc=",
    ]);
  });

  it("buildDiyPackets: empty / single / multi-packet are byte-exact", () => {
    expect(buildDiyPackets("")).toEqual(["MwUKAAAAAAAAAAAAAAAAAAAAADw="]);
    expect(buildDiyPackets(small)).toEqual(["oQL/AQECAwQFAAAAAAAAAAAAAFw=", "MwUKAAAAAAAAAAAAAAAAAAAAADw="]);
    expect(buildDiyPackets(big)).toEqual([
      "oQIAAwABAgMEBQYHCAkKCwwNDq8=",
      "oQIBDxAREhMUFRYXGBkaGxwdHrI=",
      "oQL/HyAhIiMkJSYnAAAAAAAAAEM=",
      "MwUKAAAAAAAAAAAAAAAAAAAAADw=",
    ]);
  });
});

describe("buildSegmentBitmask", () => {
  it("should set bit 0 for segment 0", () => {
    const mask = buildSegmentBitmask([0], 7);
    expect(mask[0]).toBe(0x01);
    for (let i = 1; i < 7; i++) {
      expect(mask[i]).toBe(0);
    }
  });

  it("should set bit 5 for segment 5", () => {
    const mask = buildSegmentBitmask([5], 7);
    expect(mask[0]).toBe(0x20);
  });

  it("should set bits across multiple bytes", () => {
    const mask = buildSegmentBitmask([0, 8, 16], 7);
    expect(mask[0]).toBe(0x01);
    expect(mask[1]).toBe(0x01);
    expect(mask[2]).toBe(0x01);
  });

  it("should handle multi-segment in same byte (3+4+5 = 0x38)", () => {
    const mask = buildSegmentBitmask([3, 4, 5], 7);
    expect(mask[0]).toBe(0x38);
  });

  it("should ignore segments beyond byte count", () => {
    const mask = buildSegmentBitmask([56], 7);
    for (let i = 0; i < 7; i++) {
      expect(mask[i]).toBe(0);
    }
  });
});

describe("buildSegmentColorPacket", () => {
  it("should build 20-byte packet with correct header", () => {
    const buf = Buffer.from(buildSegmentColorPacket(0, 255, 0, [5]), "base64");
    expect(buf).toHaveLength(20);
    expect(buf[0]).toBe(0x33);
    expect(buf[1]).toBe(0x05);
    expect(buf[2]).toBe(0x15);
    expect(buf[3]).toBe(0x01);
    expect(buf[4]).toBe(0);
    expect(buf[5]).toBe(255);
    expect(buf[6]).toBe(0);
  });

  it("should match verified test packet for segment 5 green", () => {
    // Research: 33 05 15 01 00 ff 00 00 00 00 00 00 20 00 00 00 00 00 00 fd
    const buf = Buffer.from(buildSegmentColorPacket(0, 0xff, 0, [5]), "base64");
    expect(buf[12]).toBe(0x20);
    expect(buf[19]).toBe(0xfd);
  });

  it("should match verified test packet for segments 3+4+5 blue", () => {
    // Research: 33 05 15 01 00 00 ff 00 00 00 00 00 38 00 00 00 00 00 00 e5
    const buf = Buffer.from(buildSegmentColorPacket(0, 0, 0xff, [3, 4, 5]), "base64");
    expect(buf[12]).toBe(0x38);
    expect(buf[19]).toBe(0xe5);
  });

  it("should handle high segment numbers (10+11+12)", () => {
    // Research: 33 05 15 01 ff 00 00 00 00 00 00 00 00 1c 00 00 00 00 00 c1
    const buf = Buffer.from(buildSegmentColorPacket(0xff, 0, 0, [10, 11, 12]), "base64");
    expect(buf[13]).toBe(0x1c);
    expect(buf[19]).toBe(0xc1);
  });

  it("should have valid XOR checksum", () => {
    const buf = Buffer.from(buildSegmentColorPacket(128, 64, 32, [0, 7]), "base64");
    let xor = 0;
    for (let i = 0; i < 19; i++) {
      xor ^= buf[i];
    }
    expect(buf[19]).toBe(xor);
  });
});

describe("segment frames of lights that are no strip", () => {
  const hex = (packet: string): string => Buffer.from(packet, "base64").subarray(0, 19).toString("hex");
  const padded = (head: string): string => head.replace(/ /g, "").padEnd(38, "0");

  it("a wall panel carries the mask right behind the colour temperature; its brightness frame is the strip's", () => {
    expect(hex(buildSegmentColorPacket(1, 2, 3, [0, 9], "panel"))).toBe(padded("33 05 15 01 01 02 03 00 00 01 02"));
    expect(buildSegmentBrightnessPacket(40, [0, 9], "panel")).toBe(buildSegmentBrightnessPacket(40, [0, 9]));
  });

  // The two frames as measured on an H60B0 (lasswellt/govee-homeassistant #211): `33 05 2c 02 01 R G B 00 00 <mask>`
  // and `33 05 2c 02 02 <1-100> <mask>`, two mask bytes, bit i = segment i.
  it("the side light of the H60B0 answers to 2c 02", () => {
    expect(hex(buildSegmentColorPacket(1, 2, 3, [0, 7], "h60b0"))).toBe(padded("33 05 2c 02 01 01 02 03 00 00 81"));
    expect(hex(buildSegmentBrightnessPacket(40, [1], "h60b0"))).toBe(padded("33 05 2c 02 02 28 02"));
  });

  it("the H60B0 frames stay inside the brightness and the mask width the light takes", () => {
    expect(hex(buildSegmentBrightnessPacket(0, [0, 15, 16, 55], "h60b0"))).toBe(padded("33 05 2c 02 02 01 01 80"));
  });
});

describe("buildSegmentBrightnessPacket", () => {
  it("should build 20-byte packet with correct header", () => {
    const buf = Buffer.from(buildSegmentBrightnessPacket(30, [5]), "base64");
    expect(buf).toHaveLength(20);
    expect(buf[0]).toBe(0x33);
    expect(buf[1]).toBe(0x05);
    expect(buf[2]).toBe(0x15);
    expect(buf[3]).toBe(0x02);
    expect(buf[4]).toBe(30);
  });

  it("should match verified test packet for segment 5 brightness 30%", () => {
    // Research: 33 05 15 02 1e 20 00 00 00 00 00 00 00 00 00 00 00 00 00 1f
    const buf = Buffer.from(buildSegmentBrightnessPacket(30, [5]), "base64");
    expect(buf[4]).toBe(0x1e);
    expect(buf[5]).toBe(0x20);
    expect(buf[19]).toBe(0x1f);
  });

  it("should clamp brightness to 0-100", () => {
    const buf = Buffer.from(buildSegmentBrightnessPacket(150, [0]), "base64");
    expect(buf[4]).toBe(100);
  });

  it("should have valid XOR checksum", () => {
    const buf = Buffer.from(buildSegmentBrightnessPacket(50, [0, 1, 2]), "base64");
    let xor = 0;
    for (let i = 0; i < 19; i++) {
      xor ^= buf[i];
    }
    expect(buf[19]).toBe(xor);
  });
});

describe("applySceneSpeed", () => {
  it("should replace speed byte at pageLength - 5", () => {
    // 1 page, 26 bytes data. Speed byte at position 21 (26-5).
    const pageData = new Array(26).fill(0);
    pageData[21] = 255; // default speed
    const param = Buffer.from([1, 26, ...pageData]).toString("base64");
    const config = JSON.stringify([{ page: 0, defaultIndex: 1, moveIn: [242, 249, 254] }]);

    const result = applySceneSpeed(param, 0, config);
    const bytes = Array.from(Buffer.from(result, "base64"));
    expect(bytes[2 + 21]).toBe(242); // moveIn[0]
  });

  it("should handle multiple pages with different configs", () => {
    // 2 pages, each 10 bytes. Speed at position 5 (10-5).
    const page0 = new Array(10).fill(0);
    page0[5] = 200;
    const page1 = new Array(10).fill(0);
    page1[5] = 200;
    const param = Buffer.from([2, 10, ...page0, 10, ...page1]).toString("base64");
    const config = JSON.stringify([
      { page: 0, moveIn: [100, 110] },
      { page: 1, moveIn: [120, 130] },
    ]);

    const result = applySceneSpeed(param, 1, config);
    const bytes = Array.from(Buffer.from(result, "base64"));
    // Page 0: offset=1, data starts at 2, speed at 2+5=7
    expect(bytes[7]).toBe(110); // moveIn[1] for page 0
    // Page 1: offset=1+1+10=12, data starts at 13, speed at 13+5=18
    expect(bytes[18]).toBe(130); // moveIn[1] for page 1
  });

  it("should return original param when no config matches", () => {
    const pageData = new Array(10).fill(0xaa);
    const param = Buffer.from([1, 10, ...pageData]).toString("base64");
    const config = JSON.stringify([{ page: 5, moveIn: [100] }]); // page 5 doesn't exist

    const result = applySceneSpeed(param, 0, config);
    expect(result).toBe(param);
  });

  it("should return original param for empty config", () => {
    const param = Buffer.from([1, 5, 0, 0, 0, 0, 0]).toString("base64");
    expect(applySceneSpeed(param, 0, "")).toBe(param);
    expect(applySceneSpeed(param, 0, "invalid")).toBe(param);
    expect(applySceneSpeed(param, 0, "[]")).toBe(param);
  });

  it("should not modify when speedLevel exceeds moveIn range", () => {
    const pageData = new Array(10).fill(0);
    pageData[5] = 200;
    const param = Buffer.from([1, 10, ...pageData]).toString("base64");
    const config = JSON.stringify([{ page: 0, moveIn: [100, 110] }]);

    const result = applySceneSpeed(param, 5, config); // level 5 > moveIn.length
    const bytes = Array.from(Buffer.from(result, "base64"));
    expect(bytes[7]).toBe(200); // unchanged
  });
});

describe("decodeBleFrame — the one rule a received frame passes (audit DRY-8)", () => {
  const frame = (bytes: number[]): string => Buffer.from(bytes).toString("base64");
  const valid = (): number[] => {
    const b = [0xaa, 0xa5, 0x01, ...new Array<number>(16).fill(0x10)];
    return [...b, b.reduce((x, y) => x ^ y, 0)];
  };

  it("takes a 20-byte frame whose byte 19 is the XOR of bytes 0–18", () => {
    expect(decodeBleFrame(frame(valid()))?.length).toBe(20);
  });

  it("rejects a wrong checksum", () => {
    const b = valid();
    b[19] ^= 0xff;
    expect(decodeBleFrame(frame(b))).toBeNull();
  });

  it("rejects a frame of more than 20 bytes — the checksum sits in byte 19 of exactly 20", () => {
    expect(decodeBleFrame(frame([...valid(), 0]))).toBeNull();
  });

  it("rejects a short frame and anything that is no text", () => {
    expect(decodeBleFrame(frame(valid().slice(0, 19)))).toBeNull();
    expect(decodeBleFrame(42)).toBeNull();
    expect(decodeBleFrame("")).toBeNull();
  });
});

describe("encoder byte bounds — one clamp rule (audit DRY-9)", () => {
  const bytes = (b64: string): number[] => [...Buffer.from(b64, "base64")];

  it("a colour channel outside 0–255 is clamped, not wrapped (256 used to send 0, 300 sent 44)", () => {
    expect(bytes(buildSegmentColorPacket(300, -5, 128.6, [0])).slice(4, 7)).toEqual([255, 0, 129]);
    const spectrum = { subMode: 0x13, code: 0x04, colorLead: [0] } as const;
    expect(bytes(buildMusicModePacket(spectrum, 50, { r: 256, g: 0, b: 0 })).slice(7, 10)).toEqual([255, 0, 0]);
  });

  it("a segment brightness is rounded like the LAN brightness, and no number is 0", () => {
    expect(bytes(buildSegmentBrightnessPacket(50.7, [0]))[4]).toBe(51);
    expect(bytes(buildSegmentBrightnessPacket(Number.NaN, [0]))[4]).toBe(0);
    expect(bytes(buildSegmentBrightnessPacket(140, [0]))[4]).toBe(100);
  });
});

import { projectorBlock, projectorPackets, projectorValues, withProjectorValue } from "./projector";

/** The status report of the H7073 from issue #91 (2026-11-26), whole. */
const REPORT = [
  "qgUEZAAAAAAAAAAAAAAAAAAAAM8=",
  "qhEAHg8PAP8yAAAAAAAAAAAAAGg=",
  "rAACAAkDBQE5AQEBATIBCgEKZM8=",
  "rP8BMgIA/wAAAP8AAAAAAAAAAGI=",
];
const BLOCK = [1, 57, 1, 1, 1, 1, 50, 1, 10, 1, 10, 100, 1, 50, 2, 0, 255, 0, 0, 0, 255];

/**
 * A frame of 19 bytes with its checksum, base64.
 *
 * @param bytes Its leading bytes
 */
const frame = (...bytes: number[]): string => {
  const padded = [...bytes, ...Array<number>(19 - bytes.length).fill(0)];
  return Buffer.from([...padded, padded.reduce((xor, byte) => xor ^ byte, 0)]).toString("base64");
};

/**
 * A block as the device reports it.
 *
 * @param block The block
 */
const reportOf = (block: number[]): string[] => {
  const tail = block.slice(12);
  const chunks: number[][] = [];
  for (let at = 0; at < tail.length; at += 17) {
    chunks.push(tail.slice(at, at + 17));
  }
  return [
    frame(0xac, 0x00, chunks.length + 1, 0x00, chunks[chunks.length - 1].length, 0x03, 0x05, ...block.slice(0, 12)),
    ...chunks.map((chunk, i) => frame(0xac, i === chunks.length - 1 ? 0xff : i + 1, ...chunk)),
  ];
};

const hex = (packets: string[]): string[] => packets.map(packet => Buffer.from(packet, "base64").toString("hex"));

describe("projectorBlock", () => {
  it("joins the recorded report of #91", () => {
    expect(projectorBlock(REPORT)).toEqual(BLOCK);
  });

  it("joins a report of three frames (eight colours)", () => {
    const block = [...BLOCK.slice(0, 14), 8, ...Array.from({ length: 24 }, (_, i) => i + 1)];
    const report = reportOf(block);
    expect(report).toHaveLength(3);
    expect(projectorBlock(report)).toEqual(block);
  });

  it("builds the recorded frames from the recorded block (the test's own encoder is the device's form)", () => {
    expect(reportOf(BLOCK)).toEqual(REPORT.slice(2));
  });

  it.each([
    ["no list", undefined],
    ["no such frame", REPORT.slice(0, 2)],
    ["the first frame alone", [REPORT[2]]],
    ["the last frame alone", [REPORT[3]]],
    ["frames in the wrong order", [REPORT[3], REPORT[2]]],
    ["a damaged checksum", [REPORT[2], "rP8BMgIA/wAAAP8AAAAAAAAAAGM="]],
    ["no text", [REPORT[2], 7]],
    [
      "a middle frame missing",
      reportOf([...BLOCK.slice(0, 14), 8, ...Array<number>(24).fill(9)]).filter((_, i) => i !== 1),
    ],
    ["a middle frame with a wrong number", [frame(0xac, 0, 3, 0, 1, 3, 5), frame(0xac, 2), frame(0xac, 0xff)]],
    [
      "a middle frame with a wrong number in a block of the right length",
      reportOf([...BLOCK.slice(0, 14), 8, ...Array<number>(24).fill(9)]).map((packet, i) => {
        const bytes = Buffer.from(packet, "base64").subarray(0, 19);
        return i === 1 ? frame(0xac, 2, ...bytes.subarray(2)) : packet;
      }),
    ],
    [
      "a first frame that names another count of frames",
      [
        frame(...[...Buffer.from(REPORT[2], "base64").subarray(0, 19)].map((byte, i) => (i === 2 ? 3 : byte))),
        REPORT[3],
      ],
    ],
    ["more colours than the length carries", reportOf([...BLOCK.slice(0, 14), 3, 1, 2, 3])],
    ["more than eight colours", reportOf([...BLOCK.slice(0, 14), 9, ...Array<number>(27).fill(9)])],
  ])("is null for %s", (_, report) => {
    expect(projectorBlock(report)).toBeNull();
  });
});

describe("projectorValues", () => {
  it("reads every setting of the recorded block", () => {
    expect(projectorValues(BLOCK)).toEqual({
      "laser.power": true,
      "laser.brightness": 57,
      "laser.pattern_red": "1",
      "laser.pattern_green": "1",
      "laser.pattern_blue": "1",
      "laser.breathing": true,
      "laser.breathing_speed": 50,
      "laser.orbit": true,
      "laser.orbit_speed": 10,
      "aurora.power": true,
      "aurora.flow_speed": 10,
      "aurora.brightness": 100,
      "aurora.color_change": "1",
      "aurora.color_change_speed": 50,
      "aurora.colors": "#00ff00,#0000ff",
    });
  });

  it("gives every setting its own byte", () => {
    const values = projectorValues([0, 11, 12, 13, 14, 0, 16, 0, 18, 0, 20, 21, 3, 23, 0]);
    expect(Object.values(values)).toEqual([
      false,
      11,
      "12",
      "13",
      "14",
      false,
      16,
      false,
      18,
      false,
      20,
      21,
      "3",
      23,
      "",
    ]);
  });

  it("leaves an empty place out of the colour list", () => {
    const block = [...BLOCK.slice(0, 14), 3, 1, 0, 0, 0, 0, 0, 0, 0, 2];
    expect(projectorValues(block)["aurora.colors"]).toBe("#010000,#000002");
  });
});

describe("withProjectorValue", () => {
  it.each([
    ["laser.power", false, 0, 0],
    ["laser.brightness", 80, 1, 80],
    ["laser.pattern_red", "0", 2, 0],
    ["laser.pattern_green", "16", 3, 16],
    ["laser.pattern_blue", 7, 4, 7],
    ["laser.breathing", false, 5, 0],
    ["laser.breathing_speed", 1, 6, 1],
    ["laser.orbit", false, 7, 0],
    ["laser.orbit_speed", 99.6, 8, 100],
    ["aurora.power", false, 9, 0],
    ["aurora.flow_speed", 0, 10, 0],
    ["aurora.brightness", 42, 11, 42],
    ["aurora.color_change", "4", 12, 4],
    ["aurora.color_change_speed", 77, 13, 77],
  ])("%s = %s changes its byte and nothing else", (id, value, at, byte) => {
    const expected = [...BLOCK];
    expected[at] = byte;
    expect(withProjectorValue(BLOCK, id, value)).toEqual(expected);
  });

  it("leaves the reported block itself alone", () => {
    const block = [...BLOCK];
    withProjectorValue(block, "laser.brightness", 1);
    withProjectorValue(block, "aurora.colors", "#ffffff");
    expect(block).toEqual(BLOCK);
  });

  it("replaces the colour list, longer or shorter", () => {
    const head = BLOCK.slice(0, 14);
    expect(withProjectorValue(BLOCK, "aurora.colors", "#ff8001")).toEqual([...head, 1, 255, 128, 1]);
    expect(withProjectorValue(BLOCK, "aurora.colors", Array(8).fill("#010203").join())).toHaveLength(15 + 24);
    expect(withProjectorValue(BLOCK, "aurora.colors", " 010203 , #0A0B0C,#111111")).toEqual([
      ...head,
      ...[3, 1, 2, 3, 10, 11, 12, 17, 17, 17],
    ]);
  });

  it.each([
    ["laser.power", 1],
    ["laser.power", "true"],
    ["laser.brightness", 0],
    ["laser.brightness", 101],
    ["laser.brightness", null],
    ["laser.brightness", ""],
    ["laser.brightness", "bright"],
    ["laser.brightness", true],
    ["laser.pattern_red", "17"],
    ["laser.pattern_red", " "],
    ["laser.pattern_red", -1],
    ["aurora.color_change", "0"],
    ["aurora.color_change", "5"],
    ["aurora.colors", ""],
    ["aurora.colors", "#ff0000,"],
    ["aurora.colors", "red"],
    ["aurora.colors", "#ff0000,#000000"],
    ["aurora.colors", Array(9).fill("#ff0000").join(",")],
    ["aurora.colors", 0xff0000],
    ["control.power", true],
  ])("%s does not take %s", (id, value) => {
    expect(withProjectorValue(BLOCK, id, value)).toBeNull();
  });
});

describe("projectorPackets", () => {
  it("sends the block in A3 frames, then switches to the operate mode", () => {
    expect(hex(projectorPackets(BLOCK))).toEqual([
      "a30001020c01390101010132010a010a640132f1",
      "a3ff0200ff000000ff000000000000000000005e",
      "33050c000000000000000000000000000000003a",
    ]);
  });
});

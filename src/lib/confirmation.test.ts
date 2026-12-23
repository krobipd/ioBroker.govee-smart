import { describe, expect, it } from "vitest";
import { createTestDevice } from "../../test/test-helpers";
import { confirmationFor } from "./confirmation";

describe("confirmationFor — a command that went over the Govee account (K18, GV-13)", () => {
  const device = createTestDevice({ lanIp: undefined, iotTopic: "GD/0123" });
  const channels = { lanListening: false, brokerConnected: true, viaBroker: true };

  it("waits for the device's report, learned or not", () => {
    for (const id of ["control.power", "segments.3.color", "laser.power", "aurora.colors"]) {
      expect(confirmationFor(device, id, channels), id).toBe("report");
    }
  });

  it("the segment input line is confirmed by its send — no report ever fills it", () => {
    expect(confirmationFor(device, "segments.command", channels)).toBe("send");
  });
});

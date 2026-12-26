// GV-27 — The segment wizard is a React component of its own (variant B), not built on dm-utils.
// krobi 2026-07-11 (note, no wording kept): "B (custom React, like public-holidays)"; approved 2026-10-08 09:39
/// <reference types="node" />
import type * as DeviceListModule from "../useDeviceList";
import * as fs from "node:fs";
import * as path from "node:path";
import { render, screen, waitFor } from "@testing-library/react";
import { I18n } from "@iobroker/gui-components";
import { beforeEach, describe, expect, it, vi } from "vitest";

import enJson from "../i18n/en.json";

vi.mock("../useDeviceList", async importOriginal => ({
  ...(await importOriginal<typeof DeviceListModule>()),
  makeDeviceListApi: () => ({
    listDevices: () =>
      Promise.resolve([{ value: "H6160:AABB", label: "Strip Living", model: "H6160", online: true, segments: 10 }]),
  }),
}));

import ExpertConfig from "../ExpertConfig";

beforeEach(() => {
  I18n.extendTranslations(enJson, "en");
  I18n.setLanguage("en");
});

function readJson(...parts: string[]): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(process.cwd(), "..", ...parts), "utf-8")) as Record<string, unknown>;
}

describe("GV-27 the segment wizard is the adapter's own React component", () => {
  it("the settings page mounts a component of the adapter's own", () => {
    const names: string[] = [];
    JSON.parse(JSON.stringify(readJson("admin", "jsonConfig.json")), (_key, value: unknown) => {
      const item = value as { type?: unknown; name?: unknown } | null;
      if (item?.type === "custom" && typeof item.name === "string") {
        names.push(item.name);
      }
      return value;
    });
    expect(names.filter(name => name.endsWith("/ExpertConfig"))).toHaveLength(1);
  });

  it("that component opens the segment wizard", async () => {
    const props = {
      oContext: { adapterName: "govee-smart", instance: 0, socket: {}, themeType: "light", forceUpdate: () => {} },
      data: {},
      originalData: {},
      schema: { type: "custom" },
      attr: "_expert",
      onChange: () => {},
      onError: () => {},
      themeType: "light",
      alive: true,
    };
    render(<ExpertConfig {...(props as unknown as React.ComponentProps<typeof ExpertConfig>)} />);
    await waitFor(() => expect(screen.queryByTestId("wiz-start")).not.toBeNull());
  });

  it("the device manager built on dm-utils carries no way to the segment wizard", () => {
    const dm = fs.readFileSync(path.join(process.cwd(), "..", "src", "lib", "govee-device-management.ts"), "utf-8");
    if (!dm.includes("@iobroker/dm-utils")) {
      throw new Error("precondition: this file is the device manager");
    }
    expect(dm.split("\n").filter(line => /segment|wizard/i.test(line))).toEqual([]);
  });
});

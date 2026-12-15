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
  it("the Expert tab of the settings page mounts the adapter's own component, which opens on the segment wizard", async () => {
    const config = JSON.stringify(readJson("admin", "jsonConfig.json"));
    expect(config).toContain("ConfigCustomGoveeSegmentSet/Components/ExpertConfig");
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
    await waitFor(() => expect(screen.getByTestId("wiz-start")).toBeTruthy());
  });

  it("the Expert tab binds the adapter's own component, and no dm-utils path carries the segment wizard", () => {
    // 1. The Expert tab of the settings page holds one custom item: the adapter's own component.
    const tabs = (
      readJson("admin", "jsonConfig.json") as { items?: Record<string, { items?: Record<string, unknown> }> }
    ).items;
    const expert = Object.values(tabs?._expert?.items ?? {}) as Array<{ type?: string; name?: string }>;
    expect(expert.filter(item => item.type === "custom").map(item => item.name)).toEqual([
      "ConfigCustomGoveeSegmentSet/Components/ExpertConfig",
    ]);
    // 2. The device manager (dm-utils) reaches only what it is built for — its four actions, the modules it imports and
    // three members of the adapter. An action that opens the wizard or sets segments, under any name, needs one more.
    const dm = fs.readFileSync(path.join(process.cwd(), "..", "src", "lib", "govee-device-management.ts"), "utf-8");
    expect(dm.match(/\bhandler:/g)).toHaveLength(4);
    expect([...dm.matchAll(/^\s*id: "([^"]+)",$/gm)].map(m => m[1]).sort()).toEqual([
      "add",
      "delete",
      "edit",
      "excluded",
    ]);
    const modules = [...dm.matchAll(new RegExp('\\bfrom\\s+"([^"]+)";', "g"))].map(m => m[1]).sort();
    expect(modules).toEqual([
      "./dm-log",
      "./err-text",
      "./excluded-devices",
      "./govee-lan-client",
      "./handlers/device-cards",
      "./i18n",
      "./ipv4",
      "./types",
      "@iobroker/adapter-core",
      "@iobroker/dm-utils",
    ]);
    expect([...new Set([...dm.matchAll(/this\.adapter\.(\w+)/g)].map(m => m[1]))].sort()).toEqual([
      "config",
      "log",
      "namespace",
    ]);
    // the running adapter's parts reach the device manager only as the host its imported functions take
    expect(dm.match(/this\.host\.\w/g)).toBeNull();
    expect(dm.match(/\(this\.host\b/g)?.length).toBeGreaterThan(0);
  });
});

// GV-27 — The segment wizard is a React component of its own (variant B), not built on dm-utils.
// krobi 2026-07-11 (note, no wording kept): "B (custom React, like public-holidays)"; approved 2026-10-08 09:39
/// <reference types="node" />
import type * as DeviceListModule from "../useDeviceList";
import * as fs from "node:fs";
import * as path from "node:path";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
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

import components from "../Components";

beforeEach(() => {
  I18n.extendTranslations(enJson, "en");
  I18n.setLanguage("en");
});

/** The names of the components of its own the settings page mounts, as the adapter exports them. */
function mounted(): string[] {
  const names: string[] = [];
  JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "..", "admin", "jsonConfig.json"), "utf-8"),
    (_key, value: unknown) => {
      const item = value as { type?: unknown; name?: unknown } | null;
      if (item?.type === "custom" && typeof item.name === "string") {
        names.push(item.name.slice(item.name.lastIndexOf("/") + 1));
      }
      return value;
    },
  );
  return names;
}

/** A socket of the admin that answers nothing. */
const socket = {
  sendTo: () => Promise.resolve(null),
  getState: () => Promise.resolve(null),
  subscribeState: () => Promise.resolve(),
  unsubscribeState: () => {},
};

/**
 * Whether a component shows the segment wizard.
 *
 * @param Component the component
 */
async function showsWizard(Component: React.ComponentType<any>): Promise<boolean> {
  const props = {
    oContext: { adapterName: "govee-smart", instance: 0, socket, themeType: "light", forceUpdate: () => {} },
    data: {},
    originalData: {},
    schema: { type: "custom" },
    attr: "_custom",
    onChange: () => {},
    onError: () => {},
    themeType: "light",
    alive: true,
  };
  render(<Component {...props} />);
  const shown = await waitFor(() => screen.getByTestId("wiz-start")).then(
    () => true,
    () => false,
  );
  cleanup();
  return shown;
}

/**
 * Every package a source file takes something from, over the files it imports.
 *
 * @param file the file
 * @param seen the files read already
 */
function packagesOf(file: string, seen = new Set<string>()): string[] {
  const full = [file, `${file}.ts`, `${file}.tsx`].find(f => /\.tsx?$/.test(f) && fs.existsSync(f));
  if (!full || seen.has(full)) {
    return [];
  }
  seen.add(full);
  const from = [...fs.readFileSync(full, "utf-8").matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(m => m[1]);
  return from.flatMap(name => (name.startsWith(".") ? packagesOf(path.join(path.dirname(full), name), seen) : [name]));
}

describe("GV-27 the segment wizard is the adapter's own React component", () => {
  it("the settings page mounts a component of the adapter's own that shows the segment wizard", async () => {
    const own = components as unknown as Record<string, React.ComponentType<any>>;
    const showing: string[] = [];
    for (const name of mounted().filter(n => n in own)) {
      if (await showsWizard(own[name])) {
        showing.push(name);
      }
    }
    expect(showing).not.toEqual([]);
  });

  it("the segment wizard is not built on dm-utils", () => {
    const packages = packagesOf(path.join(process.cwd(), "src", "SegmentWizard.tsx"));
    if (!packages.includes("react")) {
      throw new Error("precondition: the wizard's imports were read");
    }
    expect(packages.filter(name => /dm-utils|dm-gui/.test(name))).toEqual([]);
  });
});

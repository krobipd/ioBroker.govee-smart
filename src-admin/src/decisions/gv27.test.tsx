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

import { SegmentWizard } from "../SegmentWizard";

beforeEach(() => {
  I18n.extendTranslations(enJson, "en");
  I18n.setLanguage("en");
});

/** A socket of the admin that answers nothing. */
const socket = {
  sendTo: () => Promise.resolve(null),
  getState: () => Promise.resolve(null),
  subscribeState: () => Promise.resolve(),
  unsubscribeState: () => {},
};

/** Where this admin's sources stand. */
const ADMIN = path.join(process.cwd(), "src");
/** Where the adapter's sources stand. */
const ADAPTER = path.join(process.cwd(), "..", "src");
/** The packages of the device manager: its back end and its components for the admin. */
const DEVICE_MANAGER = /dm-utils|dm-gui/;

/**
 * The source files below a folder, without the tests.
 *
 * @param dir the folder
 */
function sources(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, encoding: "utf-8" })
    .filter(name => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
    .map(name => path.join(dir, name));
}

/**
 * What a source file imports, as it names it.
 *
 * @param file the file
 */
function importsOf(file: string): string[] {
  const text = fs.readFileSync(file, "utf-8");
  return [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(m => m[1]);
}

/**
 * A source file with everything it imports from the repository, over the files it imports.
 *
 * @param file the file
 * @param seen the files read already
 */
function withImports(file: string, seen = new Set<string>()): Set<string> {
  const full = [file, `${file}.ts`, `${file}.tsx`].find(f => /\.tsx?$/.test(f) && fs.existsSync(f));
  if (full && !seen.has(full)) {
    seen.add(full);
    importsOf(full)
      .filter(name => name.startsWith("."))
      .forEach(name => withImports(path.join(path.dirname(full), name), seen));
  }
  return seen;
}

/**
 * The packages of the device manager a source file takes something from.
 *
 * @param file the file
 */
const deviceManagerIn = (file: string): string[] => importsOf(file).filter(name => DEVICE_MANAGER.test(name));

/**
 * A precondition of the test, no statement of the rule: it ends the test with a plain error.
 *
 * @param ok whether it holds
 * @param what what was expected
 */
function need(ok: boolean, what: string): void {
  if (!ok) {
    throw new Error(`precondition: ${what}`);
  }
}

const WIZARD = path.join(ADMIN, "SegmentWizard.tsx");

describe("GV-27 the segment wizard is the adapter's own React component", () => {
  it("a component of the adapter's own shows the segment wizard", async () => {
    render(
      <SegmentWizard
        socket={socket}
        namespace="govee-smart.0"
      />,
    );
    const shown = await waitFor(() => screen.getByTestId("wiz-start")).then(
      () => true,
      () => false,
    );
    cleanup();
    expect(shown).toBe(true);
  });

  it("the segment wizard is not built on dm-utils", () => {
    const files = [...withImports(WIZARD)];
    need(files.flatMap(importsOf).includes("react"), "the wizard's imports were read");
    expect(files.filter(file => deviceManagerIn(file).length > 0)).toEqual([]);
  });

  it("nor is a component that shows it", () => {
    const showing = sources(ADMIN).filter(file => file !== WIZARD && withImports(file).has(WIZARD));
    need(showing.length > 0, "a component shows the wizard");
    expect(showing.filter(file => deviceManagerIn(file).length > 0)).toEqual([]);
  });

  it("the adapter's device manager offers no segment wizard", () => {
    const managers = sources(ADAPTER).filter(file => importsOf(file).includes("@iobroker/dm-utils"));
    const code = managers.map(file => fs.readFileSync(file, "utf-8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""));
    need(
      code.some(text => /extends\s+DeviceManagement\b/.test(text)),
      "the device manager was read",
    );
    const wizard = /\w*(?:wizard|assistant|segment\w*(?:detect|measur)|(?:detect|measur)\w*segment)\w*/gi;
    expect(code.flatMap(text => text.match(wizard) ?? [])).toEqual([]);
  });
});

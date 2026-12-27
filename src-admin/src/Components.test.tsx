// What the settings page mounts: `admin/jsonConfig.json` names the exported components, and one of them shows the wizard.
/// <reference types="node" />
import type * as DeviceListModule from "./useDeviceList";
import * as fs from "node:fs";
import * as path from "node:path";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { I18n } from "@iobroker/gui-components";
import { beforeEach, describe, expect, it, vi } from "vitest";

import enJson from "./i18n/en.json";

vi.mock("./useDeviceList", async importOriginal => ({
  ...(await importOriginal<typeof DeviceListModule>()),
  makeDeviceListApi: () => ({
    listDevices: () =>
      Promise.resolve([{ value: "H6160:AABB", label: "Strip Living", model: "H6160", online: true, segments: 10 }]),
  }),
}));

import components from "./Components";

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

describe("the components the settings page mounts", () => {
  it("every one is exported, and one of them shows the segment wizard (GV-27)", async () => {
    const own = components as unknown as Record<string, React.ComponentType<any>>;
    expect(mounted().filter(name => !(name in own))).toEqual([]);
    const showing: string[] = [];
    for (const name of mounted().filter(n => n in own)) {
      if (await showsWizard(own[name])) {
        showing.push(name);
      }
    }
    expect(showing).not.toEqual([]);
  });
});

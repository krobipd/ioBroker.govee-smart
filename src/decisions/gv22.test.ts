// GV-22 — The Wiki lists the devices by device type in blocks that fold open and shut.
// krobi 2026-09-08 18:35: "with so many devices I would suggest building the wiki by device types that can be folded open
// and shut so the page stays clear"; 2026-10-07 20:27: "gv22 yes"
import { describe, expect, it } from "vitest";
import { renderDeviceSections, type DeviceSectionTexts } from "../lib/wiki-device-sections";
import { DEVICE_TYPES } from "../lib/device-catalog";

const texts: DeviceSectionTexts = {
  typeSummary: "{title} — {n} {models}",
  modelOne: "model",
  modelMany: "models",
  typeTitles: Object.fromEntries(DEVICE_TYPES.map(t => [t, `Type ${t}`])) as DeviceSectionTexts["typeTitles"],
  colSku: "SKU",
  colName: "Name",
  colStatus: "Status",
  colSince: "Since",
};

const catalog = {
  H6199: { name: "Strip", type: "light", status: "seed" },
  H6172: { name: "Desk", type: "light", status: "reported" },
  H5179: { name: "Thermometer", type: "thermometer", status: "verified" },
} as const;

/** The page as its folding blocks: what the block's title says and what stands inside it. */
function blocks(): Array<{ title: string; body: string }> {
  const page = renderDeviceSections(catalog, texts).lines.join("\n");
  return [...page.matchAll(/<details>\s*<summary>(.*?)<\/summary>([\s\S]*?)<\/details>/g)].map(m => ({
    title: m[1],
    body: m[2],
  }));
}

describe("GV-22 the Wiki's devices by type in folding blocks", () => {
  for (const [sku, { type }] of Object.entries(catalog)) {
    it(`the ${sku} stands in the folding block of the type ${type} and in no other`, () => {
      const holding = blocks().filter(b => b.body.includes(sku));
      expect(holding).toHaveLength(1);
      expect(holding[0].title).toContain(`Type ${type}`);
      const others = Object.values(catalog).filter(d => d.type !== type);
      expect(others.filter(d => holding[0].title.includes(`Type ${d.type}`))).toEqual([]);
    });
  }

  for (const type of new Set(Object.values(catalog).map(d => d.type))) {
    it(`the type ${type} has one block, and every device of the type stands in it`, () => {
      const ofType = blocks().filter(b => b.title.includes(`Type ${type}`));
      expect(ofType).toHaveLength(1);
      const skus = Object.entries(catalog).flatMap(([sku, d]) => (d.type === type ? [sku] : []));
      expect(skus.filter(sku => !ofType[0].body.includes(sku))).toEqual([]);
    });
  }
});

import { describe, expect, it, vi } from "vitest";
import { extendIfChanged, ObjectWrites } from "./object-write";

describe("extendIfChanged", () => {
  it("writes a missing object, skips an unchanged one, writes a changed one", async () => {
    const store = new Map<string, unknown>();
    const adapter = {
      getObjectAsync: vi.fn((id: string) =>
        Promise.resolve(structuredClone((store.get(id) as ioBroker.Object) ?? null)),
      ),
      extendObject: vi.fn((id: string, patch: ioBroker.PartialObject) => {
        store.set(id, { ...(store.get(id) as object), ...patch });
        return Promise.resolve();
      }),
    };
    expect(await extendIfChanged(adapter, "a", { type: "channel", common: { name: "A" } })).toBe(true);
    expect(await extendIfChanged(adapter, "a", { type: "channel", common: { name: "A" } })).toBe(false);
    expect(await extendIfChanged(adapter, "a", { type: "channel", common: { name: "B" } })).toBe(true);
    expect(adapter.extendObject).toHaveBeenCalledTimes(2);
  });
});

describe("ObjectWrites — what a stop waits for (fleet suite D4)", () => {
  it("settles only after every write under way, also a failed one", async () => {
    const writes = new ObjectWrites(() => false);
    let created: () => void = () => undefined;
    let refuse: (e: Error) => void = () => undefined;
    const order: string[] = [];
    const first = writes
      .run(() => new Promise<void>(resolve => (created = resolve)), undefined)
      .then(() => order.push("created"));
    const second = writes
      .run(() => new Promise<void>((_, reject) => (refuse = reject)), undefined)
      .catch(() => order.push("refused"));
    const settled = writes.settled().then(() => order.push("settled"));

    refuse(new Error("DB closed"));
    await second;
    expect(order).toEqual(["refused"]);
    created();
    await Promise.all([first, settled]);
    expect(order.at(-1)).toBe("settled");
    expect(order).toContain("created");
  });

  it("starts nothing once the instance is stopping and hands back the given answer", async () => {
    const write = vi.fn(() => Promise.resolve(true));
    expect(await new ObjectWrites(() => true).run(write, false)).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });
});

/**
 * ui-events.test.ts — the extension's own bus. Its events are the names in
 * `UI_EVENTS`, and the bus awaits every handler, so a screen can order its work
 * after whatever else draws on the ui. `on` hands back the removal of exactly
 * the registration it made.
 */
import { describe, expect, it, vi } from "vitest";
import { EventBus, UI_EVENTS } from "../../src/ui/ui-events.js";

/** Let the bus's promise continuations run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
};

describe("EventBus", () => {
  it("resolves with no handler registered", async () => {
    await expect(
      new EventBus().emit(UI_EVENTS.SCREEN_OPEN),
    ).resolves.toBeUndefined();
  });

  it("waits for every handler before it resolves", async () => {
    const bus = new EventBus();
    const order: string[] = [];
    bus.on(UI_EVENTS.SCREEN_OPEN, async () => {
      await Promise.resolve();
      order.push("slow");
    });
    bus.on(UI_EVENTS.SCREEN_OPEN, () => {
      order.push("fast");
    });

    await bus.emit(UI_EVENTS.SCREEN_OPEN);

    expect(order).toEqual(["fast", "slow"]);
  });

  it("runs only the handlers of the event emitted", async () => {
    const bus = new EventBus();
    const open = vi.fn();
    const close = vi.fn();
    bus.on(UI_EVENTS.SCREEN_OPEN, open);
    bus.on(UI_EVENTS.SCREEN_CLOSE, close);

    await bus.emit(UI_EVENTS.SCREEN_CLOSE);

    expect(close).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
  });

  it("answers whether an event has anyone listening", () => {
    const bus = new EventBus();
    expect(bus.has(UI_EVENTS.SCREEN_OPEN)).toBe(false);

    const off = bus.on(UI_EVENTS.SCREEN_OPEN, () => {});
    expect(bus.has(UI_EVENTS.SCREEN_OPEN)).toBe(true);
    expect(bus.has(UI_EVENTS.SCREEN_CLOSE)).toBe(false);

    off();
    expect(bus.has(UI_EVENTS.SCREEN_OPEN)).toBe(false);
  });

  it("stops calling a handler once its registration is removed", async () => {
    const bus = new EventBus();
    const handler = vi.fn();
    const off = bus.on(UI_EVENTS.SCREEN_OPEN, handler);

    off();
    await bus.emit(UI_EVENTS.SCREEN_OPEN);

    expect(handler).not.toHaveBeenCalled();
  });

  it("holds the same handler once, however many times it is registered", async () => {
    const bus = new EventBus();
    const handler = vi.fn();
    const off = bus.on(UI_EVENTS.SCREEN_OPEN, handler);
    bus.on(UI_EVENTS.SCREEN_OPEN, handler);

    await bus.emit(UI_EVENTS.SCREEN_OPEN);
    off();
    await bus.emit(UI_EVENTS.SCREEN_OPEN);

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("reports a handler that fails, without waiting for the handlers after it", async () => {
    const bus = new EventBus();
    const after = vi.fn();
    bus.on(UI_EVENTS.SCREEN_OPEN, async () => {
      await settle();
      throw new Error("no ui to give back");
    });
    bus.on(UI_EVENTS.SCREEN_OPEN, after);

    await expect(bus.emit(UI_EVENTS.SCREEN_OPEN)).rejects.toThrow(
      "no ui to give back",
    );
    // Promises run as they are created: the failing handler never stopped the
    // second one being asked.
    expect(after).toHaveBeenCalledTimes(1);
  });
});

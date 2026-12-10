/**
 * schema-submenu.test.ts — the schema-checked numeric submenu: a valid value
 * reaches the row, a refused one goes to the ui, and empty clears.
 */

import { describe, expect, it, vi } from "vitest";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  PollingPeriodSecondsSchema,
  WATCHDOG_POLLING_PERIOD_EXPECTED,
} from "../../src/config/watchdog-polling.js";
import { createSchemaSubmenu } from "../../src/ui/menu/submenus/numeric-input.js";

/** The submenu over an empty-input case: clears by default, refuses on request. */
function harness(options: { empty?: "clear" | "refuse" } = {}) {
  const notify = vi.fn();
  const ctx = { ui: { notify } } as unknown as ExtensionCommandContext;
  const onValid = vi.fn();
  const onEmpty = vi.fn();
  const done = vi.fn();
  const open = createSchemaSubmenu(ctx, {
    schema: PollingPeriodSecondsSchema,
    expected: WATCHDOG_POLLING_PERIOD_EXPECTED,
    onValid,
    empty:
      options.empty === "refuse"
        ? { kind: "refuse" }
        : { kind: "clear", onEmpty },
  });
  const input = open("5", done) as unknown as {
    onSubmit?: (text: string) => void;
  };
  return { notify, onValid, onEmpty, done, input };
}

describe("schema-checked numeric submenu", () => {
  it("submits a valid subsecond value", () => {
    const { input, onValid, done } = harness();

    input.onSubmit?.("0.5");

    expect(onValid).toHaveBeenCalledWith(0.5);
    expect(done).toHaveBeenCalledWith("0.5");
  });

  it("refuses a value under the floor through the ui", () => {
    const { input, notify, onValid } = harness();

    input.onSubmit?.("0.05");

    expect(onValid).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("0.1"),
      "error",
    );
  });

  it("refuses a value finer than a millisecond", () => {
    const { input, notify, onValid } = harness();

    input.onSubmit?.("0.3000005");

    expect(onValid).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.any(String), "error");
  });

  it("clears the row on empty input", () => {
    const { input, onEmpty, done } = harness();

    input.onSubmit?.("  ");

    expect(onEmpty).toHaveBeenCalled();
    expect(done).toHaveBeenCalledWith("");
  });

  it("refuses empty input when the caller asks for that", () => {
    const { input, notify, onValid, done } = harness({ empty: "refuse" });

    input.onSubmit?.("  ");

    expect(onValid).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.any(String), "error");
  });
});

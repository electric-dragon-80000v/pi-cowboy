/**
 * config-watchdog-interval.test.ts — the sweep interval through config.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_STALL_THRESHOLD_SECONDS,
  DEFAULT_WATCHDOG_POLLING_PERIOD_SECONDS,
} from "../src/agents/watchdog.js";
import {
  isProjectAllowedAgentKey,
  mergeDefaults,
  type ConfigIO,
  type LoadedConfig,
  type RawConfig,
} from "../src/config/config-io.js";
import { validateRawLayer } from "../src/config/config-validation.js";
import {
  MAX_STALL_THRESHOLD_SECONDS,
  MAX_WATCHDOG_POLLING_PERIOD_SECONDS,
  MIN_STALL_THRESHOLD_SECONDS,
  MIN_WATCHDOG_POLLING_PERIOD_SECONDS,
  WATCHDOG_POLLING_OFF,
} from "../src/config/watchdog-polling.js";
import { loadedStore } from "./helpers/loaded-store.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function memoryIO(global: RawConfig): ConfigIO {
  return {
    load: (): LoadedConfig => ({
      global: structuredClone(global),
      project: null,
      projectStatus: "untrusted",
    }),
    isGlobalWritable: () => true,
    paths: () => ({ global: "config.json" }),
    saveGlobal: () => {},
    saveProject: () => {},
  };
}

/** Values a configured interval may take: subsecond through a day, at millisecond precision. */
const VALID = [
  MIN_WATCHDOG_POLLING_PERIOD_SECONDS,
  0.5,
  1,
  2.5,
  120,
  MAX_WATCHDOG_POLLING_PERIOD_SECONDS,
] as const;

/** Values it may not: under the floor, over the cap, or finer than a millisecond. */
const INVALID = [
  0,
  0.05,
  -5,
  2.5005,
  MAX_WATCHDOG_POLLING_PERIOD_SECONDS + 0.5,
] as const;

describe("watchdogInterval", () => {
  it.each(VALID)("keeps the valid interval %s", (value) => {
    expect(
      validateRawLayer({ agent: { watchdogInterval: value } }, "config.json")
        .agent?.watchdogInterval,
    ).toBe(value);
  });

  it("keeps the off value", () => {
    expect(
      validateRawLayer(
        { agent: { watchdogInterval: WATCHDOG_POLLING_OFF } },
        "config.json",
      ).agent?.watchdogInterval,
    ).toBe(WATCHDOG_POLLING_OFF);
  });

  it.each([...INVALID, "5", Number.NaN])(
    "drops the invalid interval %s",
    (value) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});

      expect(
        validateRawLayer({ agent: { watchdogInterval: value } }, "config.json")
          .agent?.watchdogInterval,
      ).toBeUndefined();
    },
  );

  it("defaults to five seconds and resolves a global override", () => {
    expect(DEFAULT_WATCHDOG_POLLING_PERIOD_SECONDS).toBe(5);
    expect(mergeDefaults({}).agent.watchdogInterval).toBe(5);
    expect(
      loadedStore(memoryIO({ agent: { watchdogInterval: 30 } })).agent
        .watchdogInterval,
    ).toBe(30);
  });

  it.each(INVALID)("refuses to write the invalid interval %s", (value) => {
    const store = loadedStore(memoryIO({}));

    expect(() => store.mutate.agent.setWatchdogPollingPeriod(value)).toThrow(
      RangeError,
    );
  });

  it("writes a subsecond interval, turns polling off, and clears to the default", () => {
    const store = loadedStore(memoryIO({}));

    store.mutate.agent.setWatchdogPollingPeriod(0.5);
    expect(store.agent.watchdogInterval).toBe(0.5);

    store.mutate.agent.setWatchdogPollingPeriod(WATCHDOG_POLLING_OFF);
    expect(store.agent.watchdogInterval).toBe(WATCHDOG_POLLING_OFF);

    store.mutate.agent.setWatchdogPollingPeriod(undefined);
    expect(store.agent.watchdogInterval).toBe(
      DEFAULT_WATCHDOG_POLLING_PERIOD_SECONDS,
    );
  });

  it("rejects project use: the interval is a property of the machine", () => {
    expect(isProjectAllowedAgentKey("watchdogInterval")).toBe(false);
  });
});

describe("stallThreshold", () => {
  /** Values a configured threshold may take: five seconds through a day, at millisecond precision. */
  const VALID_THRESHOLDS = [
    MIN_STALL_THRESHOLD_SECONDS,
    7.5,
    60,
    MAX_STALL_THRESHOLD_SECONDS,
  ] as const;

  /** Values it may not: under the floor, over the cap, or finer than a millisecond. */
  const INVALID_THRESHOLDS = [
    MIN_STALL_THRESHOLD_SECONDS - 1,
    0,
    -5,
    60.0005,
    MAX_STALL_THRESHOLD_SECONDS + 0.5,
  ] as const;

  it.each(VALID_THRESHOLDS)("keeps the valid threshold %s", (value) => {
    expect(
      validateRawLayer({ agent: { stallThreshold: value } }, "config.json")
        .agent?.stallThreshold,
    ).toBe(value);
  });

  it.each([...INVALID_THRESHOLDS, "60", Number.NaN])(
    "drops the invalid threshold %s",
    (value) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});

      expect(
        validateRawLayer({ agent: { stallThreshold: value } }, "config.json")
          .agent?.stallThreshold,
      ).toBeUndefined();
    },
  );

  it("defaults to a minute and resolves a global override", () => {
    expect(DEFAULT_STALL_THRESHOLD_SECONDS).toBe(60);
    expect(mergeDefaults({}).agent.stallThreshold).toBe(60);
    expect(
      loadedStore(memoryIO({ agent: { stallThreshold: 90 } })).agent
        .stallThreshold,
    ).toBe(90);
  });

  it.each(INVALID_THRESHOLDS)(
    "refuses to write the invalid threshold %s",
    (value) => {
      const store = loadedStore(memoryIO({}));

      expect(() => store.mutate.agent.setStallThreshold(value)).toThrow(
        RangeError,
      );
    },
  );

  it("writes a threshold and clears back to the default", () => {
    const store = loadedStore(memoryIO({}));

    store.mutate.agent.setStallThreshold(10);
    expect(store.agent.stallThreshold).toBe(10);

    store.mutate.agent.setStallThreshold(undefined);
    expect(store.agent.stallThreshold).toBe(DEFAULT_STALL_THRESHOLD_SECONDS);
  });

  it("rejects project use: the threshold travels with the polling cadence", () => {
    expect(isProjectAllowedAgentKey("stallThreshold")).toBe(false);
  });
});

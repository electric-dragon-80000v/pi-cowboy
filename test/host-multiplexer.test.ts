/**
 * host-multiplexer.test.ts — which multiplexer this process is detected to be running
 * inside. Detection is environment-only, so each case sets the variable and
 * restores it; "not hosted at all" must stay distinct from "hosted by herdr".
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getHostMultiplexer,
  multiplexerHosts,
  type HostMultiplexer,
} from "../src/host-multiplexer.js";

// The suite may itself run inside Rex: its marks are cleared so a case states
// the host it means.
beforeEach(() => {
  vi.stubEnv("HERDR_ENV", "");
  vi.stubEnv("HC_TERMINAL_ID", "");
  vi.stubEnv("REX_SESSION", "");
  vi.stubEnv("REX_BLOCK", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("getHostMultiplexer", () => {
  it("answers herdr for a process herdr started", () => {
    vi.stubEnv("HERDR_ENV", "1");

    const multiplexer: HostMultiplexer | undefined = getHostMultiplexer();

    expect(multiplexer).toBe("herdr");
  });

  it("answers undefined outside every multiplexer", () => {
    vi.stubEnv("HERDR_ENV", "");
    vi.stubEnv("HC_TERMINAL_ID", "");

    expect(getHostMultiplexer()).toBeUndefined();
  });

  it("answers rex for a terminal Rex started", () => {
    vi.stubEnv("REX_SESSION", "session:s1");
    vi.stubEnv("REX_BLOCK", "block:b1");

    expect(getHostMultiplexer()).toBe("rex");
  });

  it("answers the nearer host when Rex runs another multiplexer's terminal", () => {
    vi.stubEnv("REX_SESSION", "session:s1");
    vi.stubEnv("REX_BLOCK", "block:b1");
    vi.stubEnv("HC_TERMINAL_ID", "t7");

    expect(getHostMultiplexer()).toBe("herdr-app");
  });

  it("answers undefined for a marker that is not the value herdr sets", () => {
    // Only the exact value herdr writes counts; another process setting the
    // variable for its own reasons must not make the extension activate.
    vi.stubEnv("HERDR_ENV", "0");
    vi.stubEnv("HC_TERMINAL_ID", "");

    expect(getHostMultiplexer()).toBeUndefined();
  });
});

describe("multiplexerHosts", () => {
  it("answers for one multiplexer, which is what the built-in registration wires", () => {
    vi.stubEnv("HERDR_ENV", "1");
    vi.stubEnv("HC_TERMINAL_ID", "");
    expect(multiplexerHosts("herdr")).toBe(true);

    vi.stubEnv("HERDR_ENV", "");
    expect(multiplexerHosts("herdr")).toBe(false);
  });
});

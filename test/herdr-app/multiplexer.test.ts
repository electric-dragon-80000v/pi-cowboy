/**
 * multiplexer.test.ts — whether the herdr-app multiplexer claims the process it
 * runs in.
 *
 * Detection is the one decision this multiplexer makes for the whole session: a
 * false positive takes the session away from herdr, and a false negative leaves
 * pi-cowboy unhosted inside Herdr App.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HERDR,
  HERDR_APP,
  getHostMultiplexer,
  hcTerminalId,
  multiplexerHosts,
} from "../../src/host-multiplexer.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Herdr App detection", () => {
  it("hosts a process that carries a terminal address", () => {
    vi.stubEnv("HERDR_ENV", "");
    vi.stubEnv("HC_TERMINAL_ID", "t7");

    expect(multiplexerHosts(HERDR_APP)).toBe(true);
  });

  it("does not host a process with no terminal address", () => {
    vi.stubEnv("HERDR_ENV", "");
    vi.stubEnv("HC_TERMINAL_ID", "");

    expect(hcTerminalId()).toBeUndefined();
    expect(multiplexerHosts(HERDR_APP)).toBe(false);
  });

  it("leaves the session to herdr whenever herdr marks the process", () => {
    vi.stubEnv("HERDR_ENV", "1");
    vi.stubEnv("HC_TERMINAL_ID", "t7");

    expect(multiplexerHosts(HERDR_APP)).toBe(false);
    expect(getHostMultiplexer()).toBe(HERDR);
  });

  it("is the host under a non-herdr environment that also names a terminal", () => {
    vi.stubEnv("HERDR_ENV", "");
    vi.stubEnv("HC_TERMINAL_ID", "t7");

    expect(getHostMultiplexer()).toBe(HERDR_APP);
  });
});

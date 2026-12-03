/**
 * opencode.test.ts — what this plugin lays over opencode: a steer that pastes
 * into the agent in the terminal's foreground instead of asking the agent
 * surface.
 *
 * opencode reports no OSC 7501 status to hc, so the agent surface refuses it;
 * the paste path is the one that delivers.
 */

import { describe, expect, it, vi } from "vitest";
import type { DeliverOutcome } from "../../src/agents/agent-host.js";
import type { HarnessLayer } from "../../src/agents/harness/harness-decoration.js";
import type { HcPane } from "../../src/infrastructure/herdr-app-host.js";
import { HERDR_APP } from "../../src/host-multiplexer.js";
import { opencodePaneSteering } from "../../src/infrastructure/herdr-app-opencode.js";

type SteerRequest = Parameters<NonNullable<HarnessLayer["steer"]>>[0];
type SteerNext = Parameters<NonNullable<HarnessLayer["steer"]>>[1];

/** The steer the decoration declares; every test drives it directly. */
function steer(): NonNullable<HarnessLayer["steer"]> {
  const declared = opencodePaneSteering().steer;
  if (declared === undefined)
    throw new Error("the decoration declares a steer");
  return declared;
}

/** A pane as this plugin builds it, recording the writes a steer makes. */
function hcPane(overrides: Partial<HcPane> = {}) {
  const writes: string[] = [];
  const pane: HcPane = {
    kind: HERDR_APP,
    run: async () => {},
    sendKeys: async () => {},
    waitForOutput: async () => {},
    focusPane: async (paneId) => {
      writes.push(`focus ${paneId}`);
    },
    foregroundPid: async () => 4242,
    submit: async (paneId, text, pid) => {
      writes.push(`submit ${paneId} ${pid} ${text}`);
    },
    ...overrides,
  };
  return { pane, writes };
}

function request(pane: HcPane, message = "tighten the loop"): SteerRequest {
  return {
    pi: {} as never,
    pane,
    paneId: "t7",
    message,
    signal: new AbortController().signal,
    staged: {
      systemPromptFile: "/staged/system.md",
      taskFile: "/staged/task.md",
      resultFile: "/staged/result.md",
    },
  };
}

const SUBMITTED: DeliverOutcome = { kind: "submitted" };

function fallback(): SteerNext {
  return vi.fn(async () => SUBMITTED);
}

describe("opencode's pane steering", () => {
  it("declares only the steer, so opencode keeps everything else of its own", () => {
    expect(Object.keys(opencodePaneSteering())).toEqual(["steer"]);
  });

  it("pastes the message and its Enter into the agent in the foreground", async () => {
    const { pane, writes } = hcPane();
    const next = fallback();

    await expect(steer()(request(pane), next)).resolves.toEqual(SUBMITTED);

    expect(writes).toEqual(["submit t7 4242 tighten the loop"]);
    expect(next).not.toHaveBeenCalled();
  });

  it("leaves another multiplexer to the base's own steer", async () => {
    const { pane, writes } = hcPane({ kind: "herdr" });
    const next = fallback();

    await expect(steer()(request(pane), next)).resolves.toEqual(SUBMITTED);

    expect(next).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);
  });

  it("leaves a pane with no paste surface to the base's own steer", async () => {
    const { pane } = hcPane({ submit: undefined });
    const next = fallback();

    await steer()(request(pane), next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  it("types nothing at a shell prompt", async () => {
    const { pane, writes } = hcPane({ foregroundPid: async () => undefined });

    const outcome = await steer()(request(pane), fallback());

    expect(outcome).toEqual({
      kind: "not-submitted",
      detail: expect.stringMatching(/shell prompt/),
    });
    expect(writes).toEqual([]);
  });

  it("reports a terminal it could not read", async () => {
    const { pane } = hcPane({
      foregroundPid: async () => {
        throw new Error("hc timed out");
      },
    });

    const outcome = await steer()(request(pane), fallback());

    expect(outcome).toEqual({
      kind: "not-submitted",
      detail: expect.stringMatching(
        /could not read terminal t7 \(hc timed out\)/,
      ),
    });
  });

  it("reports a paste the terminal did not take", async () => {
    const { pane } = hcPane({
      submit: async () => {
        throw new Error("no such terminal");
      },
    });

    const outcome = await steer()(request(pane), fallback());

    expect(outcome).toEqual({
      kind: "not-submitted",
      detail: expect.stringMatching(
        /did not take the message \(no such terminal\)/,
      ),
    });
  });
});

/**
 * opencode-steering.test.ts — what this layer lays over opencode: a steer that
 * writes into the agent in the pane's foreground instead of asking the agent
 * surface.
 *
 * opencode reports no OSC 7501 status, so the agent surface refuses it; the
 * write path is the one that delivers, and the pane's own foreground identity
 * is what keeps it safe.
 */

import { describe, expect, it, vi } from "vitest";
import type { DeliverOutcome, PaneControl } from "../src/agents/agent-host.js";
import type { HarnessLayer } from "../src/agents/harness/harness-decoration.js";
import { HERDR_APP, REX } from "../src/host-multiplexer.js";
import { opencodePaneSteering } from "../src/infrastructure/opencode-steering.js";

type SteerRequest = Parameters<NonNullable<HarnessLayer["steer"]>>[0];
type SteerNext = Parameters<NonNullable<HarnessLayer["steer"]>>[1];

/** The steer the decoration declares; every test drives it directly. */
function steer(): NonNullable<HarnessLayer["steer"]> {
  const declared = opencodePaneSteering().steer;
  if (declared === undefined)
    throw new Error("the decoration declares a steer");
  return declared;
}

/** A pane as a runtime builds it, recording the writes a steer makes. */
function paneOf(kind: string, overrides: Partial<PaneControl> = {}) {
  const writes: string[] = [];
  const pane: PaneControl = {
    kind,
    run: async () => {},
    sendKeys: async () => {},
    waitForOutput: async () => {},
    foregroundPid: async () => 4242,
    submit: async (paneId, text, pid) => {
      writes.push(`submit ${paneId} ${pid} ${text}`);
    },
    ...overrides,
  };
  return { pane, writes };
}

function request(
  pane: PaneControl,
  message = "tighten the loop",
): SteerRequest {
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

  it.each([
    ["herdr-app", HERDR_APP],
    ["rex", REX],
  ])(
    "writes the message and its Enter through a %s pane",
    async (_label, kind) => {
      const { pane, writes } = paneOf(kind);
      const next = fallback();

      await expect(steer()(request(pane), next)).resolves.toEqual(SUBMITTED);

      expect(writes).toEqual(["submit t7 4242 tighten the loop"]);
      expect(next).not.toHaveBeenCalled();
    },
  );

  it("leaves a pane that cannot name the process in front to the base's steer", async () => {
    const { pane, writes } = paneOf("herdr", { foregroundPid: undefined });
    const next = fallback();

    await expect(steer()(request(pane), next)).resolves.toEqual(SUBMITTED);

    expect(next).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);
  });

  it("leaves a pane with no checked write to the base's steer", async () => {
    const { pane } = paneOf("herdr", { submit: undefined });
    const next = fallback();

    await steer()(request(pane), next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  it("types nothing at a shell prompt", async () => {
    const { pane, writes } = paneOf(HERDR_APP, {
      foregroundPid: async () => undefined,
    });

    const outcome = await steer()(request(pane), fallback());

    expect(outcome).toEqual({
      kind: "not-submitted",
      detail: expect.stringMatching(/shell prompt/),
    });
    expect(writes).toEqual([]);
  });

  it("reports a pane it could not read", async () => {
    const { pane } = paneOf(HERDR_APP, {
      foregroundPid: async () => {
        throw new Error("hc timed out");
      },
    });

    const outcome = await steer()(request(pane), fallback());

    expect(outcome).toEqual({
      kind: "not-submitted",
      detail: expect.stringMatching(
        /could not read the program in front of t7 \(hc timed out\)/,
      ),
    });
  });

  it("reports a write the pane did not take", async () => {
    const { pane } = paneOf(HERDR_APP, {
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

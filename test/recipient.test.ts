/**
 * recipient.test.ts — who hears about a run: the gate, the brand that keeps the
 * gate the only way in, and the channel each kind of news travels on.
 */

import { describe, expect, it } from "vitest";
import { withoutCues, type AgentSpawn, type ManualRun } from "../src/types.js";
import type { CueEvent } from "../src/templates/orchestrators/types.js";
import {
  CUE_DELIVERY,
  recipientFor,
  type CueDelivery,
  type QueuedNudge,
  type Recipient,
} from "../src/spawn/recipient.js";
import { TEST_ORCHESTRATION } from "./helpers/orchestration.js";

/**
 * A running spawn carrying the two facts the gate reads, and neither of them
 * when the caller names neither — the absent shapes are what a record written
 * before the facts were kept looks like.
 */
function spawnOf(options: {
  orchestrate?: "auto" | "manual";
  runInBackground?: boolean;
}): AgentSpawn {
  return {
    id: "abc12345",
    display: {
      type: "general-purpose",
      description: "some task",
      orchestration: TEST_ORCHESTRATION,
      orchestrate: options.orchestrate ?? "auto",
      ...(options.runInBackground === undefined
        ? {}
        : { invocation: { runInBackground: options.runInBackground } }),
    },
    lifecycle: { phase: "running", startedAt: 0 },
    execution: { promise: Promise.resolve(""), history: [] },
  } as unknown as AgentSpawn;
}

describe("recipientFor", () => {
  it("hands back the run itself for an auto, background run", () => {
    const spawn = spawnOf({ orchestrate: "auto", runInBackground: true });
    expect(recipientFor(spawn)).toBe(spawn);
  });

  it("reads an absent background flag as background", () => {
    const spawn = spawnOf({});
    expect(recipientFor(spawn)).toBe(spawn);
  });

  it("has nobody waiting for a manual run, whatever the parent does", () => {
    expect(recipientFor(spawnOf({ orchestrate: "manual" }))).toBeUndefined();
    expect(
      recipientFor(spawnOf({ orchestrate: "manual", runInBackground: false })),
    ).toBeUndefined();
  });

  it("has nobody waiting for a foreground run, whichever way it reports", () => {
    expect(
      recipientFor(spawnOf({ orchestrate: "auto", runInBackground: false })),
    ).toBeUndefined();
    expect(recipientFor(spawnOf({ runInBackground: false }))).toBeUndefined();
  });
});

describe("Recipient", () => {
  it("cannot be written down: only the gate produces one", () => {
    const spawn = spawnOf({});
    // @ts-expect-error — the brand is not exported, so no agent can fabricate one.
    const forged: Recipient = spawn;
    expect(forged).toBe(spawn);

    const gated = recipientFor(spawn);
    expect(gated).toBe(spawn);
  });
});

/** The coordinator's settlement entry point: it takes a recipient and nothing else. */
function settlementHandler(recipient: Recipient): number {
  return recipient.id.length;
}

/** A manual run: the same record, with the wording for an announcement removed. */
function manualRun(): ManualRun {
  const spawn = spawnOf({ orchestrate: "manual" });
  return {
    id: spawn.id,
    lifecycle: spawn.lifecycle,
    execution: spawn.execution,
    display: {
      type: spawn.display.type,
      description: spawn.display.description,
      orchestrate: "manual",
      orchestration: withoutCues(TEST_ORCHESTRATION),
    },
  };
}

describe("ManualRun", () => {
  it("carries no cue table, so no announcement can be built from it", () => {
    const manual = manualRun();
    // @ts-expect-error — a manual run has no cues: it was told not to report.
    expect(manual.display.orchestration.cues).toBeUndefined();
    expect(manual.display.orchestration.guidance).toBe(
      TEST_ORCHESTRATION.guidance,
    );
  });

  it("is not a recipient: a settlement handler cannot take one", () => {
    const manual = manualRun();
    // @ts-expect-error — only a run somebody waits on reaches a settlement handler.
    expect(settlementHandler(manual)).toBeGreaterThan(0);
    expect(manual.display.orchestrate).toBe("manual");
  });
});

describe("CUE_DELIVERY", () => {
  it("names a channel for every cue event", () => {
    const channels: Record<CueEvent, CueDelivery> = CUE_DELIVERY;
    expect(Object.keys(channels)).toEqual([
      "spawned",
      "queued",
      "settled",
      "stalled",
    ]);
    expect(channels.spawned).toBe("call-result");
    expect(channels.queued).toBe("call-result");
    expect(channels.settled).toBe("follow-up");
    expect(channels.stalled).toBe("follow-up");
  });

  it("rejects a table that leaves an event undecided", () => {
    // @ts-expect-error — every cue event has to carry a channel.
    const undecided: Record<CueEvent, CueDelivery> = {
      spawned: "call-result",
      queued: "call-result",
      settled: "follow-up",
    };
    expect(undecided.stalled).toBeUndefined();
  });
});

describe("QueuedNudge", () => {
  it("gives each kind exactly the payload it carries", () => {
    const settled: QueuedNudge = { kind: "settled", agentId: "abc12345" };
    const followUp: QueuedNudge = {
      kind: "follow-up",
      agentId: "abc12345",
      deliverable: "kept going",
    };
    // @ts-expect-error — a follow-up has to say what arrived.
    const unexplained: QueuedNudge = { kind: "follow-up", agentId: "abc12345" };
    const overfilled: QueuedNudge = {
      kind: "settled",
      agentId: "abc12345",
      // @ts-expect-error — a settlement carries nothing beyond the run it is about.
      deliverable: "kept going",
    };

    expect(settled.kind).toBe("settled");
    expect(followUp.kind).toBe("follow-up");
    expect(unexplained.agentId).toBe("abc12345");
    expect(overfilled.agentId).toBe("abc12345");
  });
});

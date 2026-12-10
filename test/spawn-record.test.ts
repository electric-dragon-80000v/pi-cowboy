/**
 * spawn-record.test.ts — the record projection and its codec.
 * A record is every field of an AgentSpawn except the three that only mean
 * something inside a live process, so `spawnFromRecord` is `encodeSpawnRecord`'s
 * inverse and the three minted fields are the only difference.
 */

import { describe, expect, it } from "vitest";
import {
  ownerLabel,
  withoutCues,
  type AgentSpawn,
  type AutoRun,
  type ManualRun,
} from "../src/types.js";
import {
  decodeJournalEntry,
  encodeForget,
  encodeSpawnRecord,
  recordScopedTo,
  spawnFromRecord,
} from "../src/agents/spawn-record.js";
import { CURRENT_RECORD_VERSION } from "../src/agents/spawn-record-migration.js";
import { TEST_ORCHESTRATION } from "./helpers/orchestration.js";

/** The same run asked not to report: its template keeps everything but the cues. */
function manualSpawn(): ManualRun {
  const base = fullSpawn();
  return {
    ...base,
    display: {
      ...base.display,
      orchestrate: "manual",
      orchestration: withoutCues(base.display.orchestration),
    },
  };
}

const HOST = {
  multiplexer: "herdr",
  name: "cow-fix-login-01234567",
  paneId: "w1:p1",
  tabId: "w1:t1",
  workspaceId: "w1",
  paneCreated: true,
} as const;

/** A spawn carrying every optional field a record can hold. */
function fullSpawn(): AutoRun {
  return {
    id: "01234567",
    lifecycle: {
      phase: "settled",
      startedAt: 1_700_000_000_000,
      launch: { resultFile: "/tmp/pi-cowboy/01234567/result.md" },
      worktreeRetentionReason: { kind: "unverifiable", detail: "probe failed" },
      status: "completed",
      result: "the report",
      completedAt: 1_700_000_010_000,
    },
    display: {
      type: "general-purpose",
      description: "fix the login flow",
      taskSlug: "fix-login-flow",
      orchestration: TEST_ORCHESTRATION,
      orchestrate: "auto",
      invocation: {
        modelName: "sonnet",
        thinkingLevel: "high",
        fork: true,
        runInBackground: true,
      },
      worktree: {
        kind: "owned",
        path: "/repo/wt",
        branch: "cow-fix-login-01234567",
      },
      toolCallId: "call_1",
    },
    execution: {
      promise: Promise.resolve("resolved elsewhere"),
      abortController: new AbortController(),
      spawnCtx: { cwd: "/repo" } as never,
      host: HOST,
      harness: "pi",
      history: [
        {
          harness: "claude",
          host: { ...HOST, paneId: "w1:p0" },
          cwd: "/repo/wt",
          sessionId: "claude-session",
          startedAt: 1_699_999_000_000,
          endedAt: 1_699_999_500_000,
        },
      ],
    },
  };
}

describe("encodeSpawnRecord", () => {
  it("carries the whole spawn except the three fields a process owns", () => {
    const record = encodeSpawnRecord(fullSpawn());

    expect(record.v).toBe(CURRENT_RECORD_VERSION);

    expect(record.id).toBe("01234567");
    expect(record.lifecycle).toMatchObject({
      phase: "settled",
      status: "completed",
      result: "the report",
    });
    expect(record.display).toMatchObject({
      type: "general-purpose",
      taskSlug: "fix-login-flow",
      worktree: { kind: "owned", branch: "cow-fix-login-01234567" },
      invocation: { modelName: "sonnet" },
    });
    expect(record.execution.host).toEqual(HOST);
    expect(record.execution.harness).toBe("pi");
    expect(record.execution.history).toHaveLength(1);
    // The transcript-only handle belongs to the session that rendered the call.
    expect(record.display).not.toHaveProperty("toolCallId");
  });

  it("omits absent optionals rather than writing undefined", () => {
    const record = encodeSpawnRecord({
      id: "abcdefgh",
      lifecycle: { phase: "queued", queuedAt: 1 },
      display: {
        type: "general-purpose",
        description: "d",
        orchestration: TEST_ORCHESTRATION,
        orchestrate: "auto",
      },
      execution: {
        promise: Promise.resolve(""),
        abortController: new AbortController(),
        history: [],
      },
    });

    expect(JSON.parse(JSON.stringify(record))).toEqual(record);
    expect(record.display).not.toHaveProperty("taskSlug");
    expect(record.display).not.toHaveProperty("invocation");
    expect(record.display).not.toHaveProperty("worktree");
    expect(record.execution).not.toHaveProperty("host");
    expect(record.execution).not.toHaveProperty("harness");
  });
});

describe("recordScopedTo", () => {
  it("is true when every address names the plane asked about", () => {
    expect(recordScopedTo(encodeSpawnRecord(fullSpawn()), "herdr")).toBe(true);
  });

  it("is false when the active run's address names another plane", () => {
    const spawn = fullSpawn();
    spawn.execution.host = { ...HOST, multiplexer: "herdr-core" };

    expect(recordScopedTo(encodeSpawnRecord(spawn), "herdr")).toBe(false);
  });

  it("is false when an earlier run's address names another plane", () => {
    const original = fullSpawn();
    const spawn: AgentSpawn = {
      ...original,
      execution: {
        ...original.execution,
        history: original.execution.history.map((run) => ({
          ...run,
          host: { ...run.host, multiplexer: "herdr-core" },
        })),
      },
    };

    expect(recordScopedTo(encodeSpawnRecord(spawn), "herdr")).toBe(false);
  });

  it("is true for a record with no address at all", () => {
    const record = encodeSpawnRecord({
      id: "abcdefgh",
      lifecycle: { phase: "queued", queuedAt: 1 },
      display: {
        type: "general-purpose",
        description: "d",
        orchestration: TEST_ORCHESTRATION,
        orchestrate: "auto",
      },
      execution: {
        promise: Promise.resolve(""),
        abortController: new AbortController(),
        history: [],
      },
    });

    expect(recordScopedTo(record, "herdr-core")).toBe(true);
  });
});

describe("ownerLabel", () => {
  it("names the plane an archived address belongs to, not the active host's", () => {
    const original = fullSpawn();
    const spawn: AgentSpawn = {
      ...original,
      execution: {
        ...original.execution,
        history: original.execution.history.map((run) => ({
          ...run,
          host: { ...run.host, multiplexer: "herdr-core" },
        })),
      },
    };

    expect(ownerLabel(encodeSpawnRecord(spawn), "herdr")).toBe(
      'multiplexer "herdr-core"',
    );
  });

  it("is undefined when every address is spelled here", () => {
    expect(ownerLabel(encodeSpawnRecord(fullSpawn()), "herdr")).toBeUndefined();
  });

  it("names every recorded plane when the session runs none", () => {
    expect(ownerLabel(encodeSpawnRecord(fullSpawn()), undefined)).toBe(
      'multiplexer "herdr"',
    );
  });
});

describe("spawnFromRecord", () => {
  it("round-trips every persisted field", () => {
    const original = fullSpawn();
    const restored = spawnFromRecord(encodeSpawnRecord(original), "owned");

    expect(restored.id).toBe(original.id);
    expect(restored.ownership).toBe("owned");
    expect(restored.lifecycle).toEqual(original.lifecycle);
    expect(restored.display).toEqual({
      type: original.display.type,
      description: original.display.description,
      taskSlug: original.display.taskSlug,
      orchestration: original.display.orchestration,
      orchestrate: original.display.orchestrate,
      invocation: original.display.invocation,
      worktree: original.display.worktree,
    });
    expect(restored.execution.host).toEqual(original.execution.host);
    expect(restored.execution.harness).toBe(original.execution.harness);
    expect(restored.execution.history).toEqual(original.execution.history);
  });

  it("carries no wording a manual run will never use", () => {
    const record = encodeSpawnRecord(manualSpawn());

    expect(record.display.orchestration.cues).toBeUndefined();
    const restored = spawnFromRecord(record, "owned");
    expect(restored.display.orchestrate).toBe("manual");
    // @ts-expect-error — a manual run carries no cue table to read.
    expect(restored.display.orchestration.cues).toBeUndefined();
    expect(restored.display.orchestration.guidance).toBe(
      TEST_ORCHESTRATION.guidance,
    );
  });

  it("mints the three fields that cannot travel", () => {
    const restored = spawnFromRecord(encodeSpawnRecord(fullSpawn()), "owned");

    // Fresh and un-aborted: a restored spawn stops nothing until it is told to.
    expect(restored.execution.abortController).toBeInstanceOf(AbortController);
    expect(restored.execution.abortController.signal.aborted).toBe(false);
    // Already settled: a restored run has no waiter left to unblock.
    expect(restored.execution.promise).toBeInstanceOf(Promise);
    // Absent, so a nudge takes its primary delivery path.
    expect(restored.execution).not.toHaveProperty("spawnCtx");
  });

  it("does not share mutable structure with the record", () => {
    const record = encodeSpawnRecord(fullSpawn());
    const restored = spawnFromRecord(record, "owned");

    restored.execution.history.push({
      harness: "pi",
      host: HOST,
      cwd: null,
      sessionId: "s",
      startedAt: 0,
      endedAt: 0,
    });

    expect(record.execution.history).toHaveLength(1);
  });
});

describe("decodeJournalEntry", () => {
  it("reads back what it wrote", () => {
    const record = encodeSpawnRecord(fullSpawn());
    const entry = { v: 2, kind: "spawn", at: 1, record } as const;

    expect(decodeJournalEntry(JSON.parse(JSON.stringify(entry)))).toEqual(
      entry,
    );
    expect(decodeJournalEntry(encodeForget("01234567", 9))).toEqual({
      v: 2,
      kind: "forgotten",
      spawnId: "01234567",
      at: 9,
    });
  });

  it("reads back a stalled run's record", () => {
    const spawn = fullSpawn();
    spawn.lifecycle = { phase: "stalled", startedAt: 7 };
    const entry = {
      v: CURRENT_RECORD_VERSION,
      kind: "spawn",
      at: 1,
      record: encodeSpawnRecord(spawn),
    } as const;

    expect(decodeJournalEntry(JSON.parse(JSON.stringify(entry)))).toEqual(
      entry,
    );
  });

  it("brings a v1 record up to the current version", () => {
    const record = JSON.parse(
      JSON.stringify(encodeSpawnRecord(fullSpawn())),
    ) as Record<string, unknown>;
    record.v = 1;
    record.lifecycle = { phase: "spawned", startedAt: 7 };

    expect(
      decodeJournalEntry({ v: 1, kind: "spawn", at: 1, record }),
    ).toMatchObject({
      v: CURRENT_RECORD_VERSION,
      record: {
        v: CURRENT_RECORD_VERSION,
        lifecycle: { phase: "running", startedAt: 7 },
      },
    });
  });

  it.each([
    ["a non-object", "nope"],
    ["null", null],
    ["an unknown version", { v: 3, kind: "forgotten", spawnId: "a", at: 1 }],
    ["an unknown kind", { v: 2, kind: "nonsense" }],
    ["a spawn without a record", { v: 2, kind: "spawn" }],
    ["a tombstone without an id", { v: 2, kind: "forgotten", at: 1 }],
    [
      "a lifecycle with an unknown phase",
      {
        v: 2,
        kind: "spawn",
        record: {
          v: 2,
          writtenAt: 1,
          id: "a",
          lifecycle: { phase: "exploded" },
          display: {
            type: "t",
            description: "d",
            orchestration: TEST_ORCHESTRATION,
          },
          execution: { history: [] },
        },
      },
    ],
  ])("answers null for %s", (_label, data) => {
    expect(decodeJournalEntry(data)).toBeNull();
  });
});

describe("a record from a hand-edited file", () => {
  /** One valid record's JSON, for a case to damage. */
  function goodRecord(): Record<string, unknown> {
    return JSON.parse(JSON.stringify(encodeSpawnRecord(fullSpawn()))) as Record<
      string,
      unknown
    >;
  }

  function entry(record: unknown): unknown {
    return { v: 2, kind: "spawn", at: 1, record };
  }

  it("is refused when its id is not one this extension mints", () => {
    const record = goodRecord();
    record.id = "../../etc/passwd";

    expect(decodeJournalEntry(entry(record))).toBeNull();
  });

  it("is refused when its id has the wrong length", () => {
    const record = goodRecord();
    record.id = "abc";

    expect(decodeJournalEntry(entry(record))).toBeNull();
  });

  it("is refused when its report path is not absolute", () => {
    const record = goodRecord();
    (record.lifecycle as Record<string, unknown>).launch = {
      resultFile: "relative/result.md",
    };

    expect(decodeJournalEntry(entry(record))).toBeNull();
  });

  it("is refused when its report path climbs out with `..`", () => {
    const record = goodRecord();
    (record.lifecycle as Record<string, unknown>).launch = {
      resultFile: "/tmp/pi-cowboy/../../etc/shadow",
    };

    expect(decodeJournalEntry(entry(record))).toBeNull();
  });

  it("is refused when its worktree path climbs out with `..`", () => {
    const record = goodRecord();
    (record.display as Record<string, unknown>).worktree = {
      kind: "owned",
      path: "/repo/../../../etc",
      branch: "cow-x-01234567",
    };

    expect(decodeJournalEntry(entry(record))).toBeNull();
  });

  it("still accepts the paths the extension itself writes", () => {
    // The same record untouched, so the checks above are not simply rejecting all.
    expect(decodeJournalEntry(entry(goodRecord()))).not.toBeNull();
  });
});

describe("a record states what the spawn was when it was taken", () => {
  it("copies every nested value, so a later mutation cannot rewrite it", () => {
    const spawn = fullSpawn();
    const record = encodeSpawnRecord(spawn);

    // The writer goes on mutating the spawn in place between polls.
    spawn.lifecycle = { phase: "queued", queuedAt: 9 };
    spawn.display.orchestration.name = "mutated";
    spawn.display.orchestration.cues.spawned = "mutated";
    spawn.display.invocation!.modelName = "mutated";
    spawn.display.worktree!.branch = "mutated";

    // The record still describes the moment it was taken.
    expect(record.lifecycle).toMatchObject({ phase: "settled" });
    expect(record.display.orchestration.name).not.toBe("mutated");
    expect(record.display.orchestration.cues?.spawned).not.toBe("mutated");
    expect(record.display.invocation?.modelName).not.toBe("mutated");
    expect(record.display.worktree?.branch).not.toBe("mutated");
  });

  it("copies a lifecycle's nested launch too", () => {
    const spawn = fullSpawn();
    const record = encodeSpawnRecord(spawn);
    if (record.lifecycle.phase !== "settled")
      throw new Error("expected settled");

    const launch =
      spawn.lifecycle.phase === "settled" ? spawn.lifecycle.launch : undefined;
    if (launch !== undefined) launch.resultFile = "/mutated";

    expect(record.lifecycle.launch?.resultFile).not.toBe("/mutated");
  });
});

/**
 * result-reconciliation.test.ts — which writes of a run's result file the parent
 * has not been shown.
 */

import { describe, expect, it } from "vitest";
import type { AgentLifecycleState } from "../src/types.js";
import {
  createResultReconciliation,
  settledWithReport,
  type ResultReconciliationDeps,
} from "../src/agents/result-reconciliation.js";
import type { SpawnRecord } from "../src/agents/spawn-record.js";
import { TEST_ORCHESTRATION } from "./helpers/orchestration.js";

/** A record holding one lifecycle, as reconciliation reads it. */
function record(lifecycle: AgentLifecycleState): SpawnRecord {
  return {
    v: 2,
    id: "aaaaaaaa",
    lifecycle,
    display: {
      type: "general-purpose",
      description: "task",
      orchestration: TEST_ORCHESTRATION,
    },
    execution: { history: [] },
  };
}

/** The one read a record's file gets, from a fixed answer. */
function over(answer: ResultReconciliationDeps["read"]) {
  const reconciliation = createResultReconciliation({ read: answer });
  return reconciliation;
}

const LAUNCHED: AgentLifecycleState = {
  phase: "running",
  startedAt: 1,
  launch: { resultFile: "/staging/aaaaaaaa/result.md", reportDeliveredAt: 10 },
};

describe("the report a start owes the parent", () => {
  it("is the file's content when the stamp is newer than the delivery", async () => {
    const report = await over(async () => ({
      content: "work",
      mtime: 11,
    })).owed(record(LAUNCHED));
    expect(report).toEqual({
      kind: "owed",
      report: { content: "work", mtime: 11 },
    });
  });

  it("is nothing when the stamp is the delivered one", async () => {
    const report = await over(async () => ({
      content: "work",
      mtime: 10,
    })).owed(record(LAUNCHED));
    expect(report).toEqual({ kind: "none", reason: "delivered" });
  });

  it("reads nothing for a record that never launched", async () => {
    let read = 0;
    const report = await over(async () => {
      read += 1;
      return { content: "work", mtime: 11 };
    }).owed(
      record({
        phase: "never-started",
        queuedAt: 1,
        status: "error",
        error: "x",
        completedAt: 2,
      }),
    );
    expect(read).toBe(0);
    expect(report).toEqual({ kind: "none", reason: "not-launched" });
  });

  it("treats an absent file as nothing owed", async () => {
    expect(await over(async () => null).owed(record(LAUNCHED))).toEqual({
      kind: "none",
      reason: "no-words",
    });
  });

  it("falls back to the recorded settlement for a record written before the stamp", async () => {
    const settled: AgentLifecycleState = {
      phase: "settled",
      startedAt: 1,
      launch: { resultFile: "/staging/aaaaaaaa/result.md" },
      status: "completed",
      result: "done",
      completedAt: 2,
    };
    const same = await over(async () => ({ content: "done", mtime: 99 })).owed(
      record(settled),
    );
    // The settlement is the record of delivery: its own words are not news.
    expect(same).toEqual({ kind: "none", reason: "delivered" });

    const grown = await over(async () => ({ content: "more", mtime: 99 })).owed(
      record(settled),
    );
    expect(grown).toEqual({
      kind: "owed",
      report: { content: "more", mtime: 99 },
    });
  });
});

describe("the settlement a recovered report records", () => {
  it.each(["running", "stalled"] as const)(
    "settles a %s run as the completion it was",
    (phase) => {
      const live: AgentLifecycleState = {
        phase,
        startedAt: 1,
        launch: { resultFile: "/staging/aaaaaaaa/result.md" },
      };

      expect(
        settledWithReport(record(live), { content: "work", mtime: 12 }, 20)
          .lifecycle,
      ).toEqual({
        phase: "settled",
        startedAt: 1,
        launch: {
          resultFile: "/staging/aaaaaaaa/result.md",
          reportDeliveredAt: 12,
        },
        status: "completed",
        result: "work",
        completedAt: 20,
      });
    },
  );
});

/**
 * spawn-record-migration.test.ts — the forward-only climb of a persisted record.
 *
 * The input is untrusted, so every case here is a shape a hand-edited session
 * file could hold. Migration renames; it never validates, and it never moves a
 * record backwards.
 */

import { describe, expect, it } from "vitest";
import {
  CURRENT_RECORD_VERSION,
  VERSION_MIGRATIONS,
  migrateJournalEntry,
} from "../src/agents/spawn-record-migration.js";
import { TEST_ORCHESTRATION } from "./helpers/orchestration.js";

/** A v1 record carrying `lifecycle`, with every other field valid. */
function v1Record(lifecycle: unknown): Record<string, unknown> {
  return {
    v: 1,
    id: "aaaaaaaa",
    lifecycle,
    display: {
      type: "t",
      description: "d",
      orchestration: TEST_ORCHESTRATION,
    },
    execution: { history: [] },
  };
}

describe("migrateJournalEntry", () => {
  it("renames the live phase and carries the start and launch across", () => {
    const launch = { resultFile: "/tmp/pi-cowboy/aaaaaaaa/result.md" };
    const migrated = migrateJournalEntry({
      v: 1,
      kind: "spawn",
      at: 5,
      record: v1Record({ phase: "spawned", startedAt: 7, launch }),
    }) as Record<string, unknown>;

    expect(migrated.v).toBe(CURRENT_RECORD_VERSION);
    expect(migrated.at).toBe(5);
    expect(migrated.record).toMatchObject({
      v: CURRENT_RECORD_VERSION,
      lifecycle: { phase: "running", startedAt: 7, launch },
    });
  });

  it("leaves an ended lifecycle alone", () => {
    const lifecycle = {
      phase: "settled",
      startedAt: 1,
      status: "completed",
      result: "r",
      completedAt: 2,
    };

    const migrated = migrateJournalEntry({
      v: 1,
      kind: "spawn",
      at: 1,
      record: v1Record(lifecycle),
    }) as Record<string, unknown>;

    expect((migrated.record as { lifecycle: unknown }).lifecycle).toEqual(
      lifecycle,
    );
  });

  it("bumps a tombstone", () => {
    expect(
      migrateJournalEntry({
        v: 1,
        kind: "forgotten",
        spawnId: "aaaaaaaa",
        at: 3,
      }),
    ).toEqual({
      v: CURRENT_RECORD_VERSION,
      kind: "forgotten",
      spawnId: "aaaaaaaa",
      at: 3,
    });
  });

  it("returns a current entry unchanged", () => {
    const entry = {
      v: CURRENT_RECORD_VERSION,
      kind: "forgotten",
      spawnId: "aaaaaaaa",
      at: 3,
    };

    expect(migrateJournalEntry(entry)).toBe(entry);
  });

  it("returns a newer entry unchanged, so the decoder refuses it", () => {
    const entry = {
      v: CURRENT_RECORD_VERSION + 1,
      kind: "forgotten",
      spawnId: "aaaaaaaa",
      at: 3,
    };

    expect(migrateJournalEntry(entry)).toBe(entry);
  });

  it.each([
    ["a non-object", "nope"],
    ["null", null],
    ["an array", []],
    ["an unknown kind", { v: 1, kind: "nonsense" }],
    ["a spawn without a record", { v: 1, kind: "spawn" }],
    ["a record that is not an object", { v: 1, kind: "spawn", record: 5 }],
    ["a version below the first step", { v: 0, kind: "nonsense" }],
    ["a fractional version", { v: 1.5, kind: "nonsense" }],
    ["a version that is not a number", { v: "1", kind: "nonsense" }],
  ])("returns %s unchanged", (_label, data) => {
    expect(migrateJournalEntry(data)).toBe(data);
  });
});

describe("VERSION_MIGRATIONS", () => {
  it("holds one step per version below the current one, in order", () => {
    expect(VERSION_MIGRATIONS.map((step) => step.from)).toEqual(
      Array.from({ length: CURRENT_RECORD_VERSION - 1 }, (_, i) => i + 1),
    );
  });

  it.each(
    Array.from({ length: CURRENT_RECORD_VERSION - 1 }, (_, i) => [i + 1]),
  )("gives the step from v%i a pipe to run", (from) => {
    const pipe =
      VERSION_MIGRATIONS.find((step) => step.from === from)?.migrate ?? [];

    expect(pipe.length).toBeGreaterThan(0);
    expect(pipe.every((migrate) => typeof migrate === "function")).toBe(true);
  });
});

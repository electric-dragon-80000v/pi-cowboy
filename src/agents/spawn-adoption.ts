/**
 * spawn-adoption.ts — materialise the spawn store from the session at start.
 *
 * One call, two set differences against the store, so no `session_start` reason is
 * needed and neither half depends on the caller classifying the start:
 *
 *   - a record the branch knows and the store does not is restored (a `/reload`,
 *     or a `--resume` into another branch);
 *   - a spawn the store holds and the branch does not is written to the branch
 *     (a `/new`, `/resume` or `/fork` that replaced the session while spawns kept
 *     running).
 *
 * Both can apply to the same start — a `/resume` into an older branch while this
 * process still tracks a later spawn restores and seeds in one pass — which is
 * also how two spawns on one task slug can meet (`reportSlugCollision`).
 *
 * A restored record is a claim, not a fact — and so is its address. Pane ids are
 * per-multiplexer names and a record says which one minted it, so a record whose
 * addresses name another plane is left alone before anything is probed: its pane
 * cannot be observed from here, and "this session cannot read that address" is not
 * evidence the run is over. It is held as `not-owned` — listed nowhere this
 * session acts, published nowhere, and left in the branch where the plane that
 * can read it will find it — and the start names the agent it left so a record
 * left for that reason is not mistaken for one recovery lost.
 *
 * A record scoped to this session is put to `spawn-verification.ts` before it is
 * materialised. The verdict decides:
 *
 *   - `adopt-live`  the run may still exist — restore it as recorded;
 *   - `settle`      its process is gone — record the end with a reason, which
 *                   frees its task slug for dedup and lets cleanup reach the
 *                   work tree (keeping it, with that reason, if it is dirty);
 *   - `forget`      nothing is left — leave a tombstone so no reload revives it.
 *
 * A report outranks that end. A run whose process is gone may still have left its
 * result file, and a parent acts on those words whether or not a pane survives:
 * `result-reconciliation.ts` decides whether the file holds something undelivered,
 * and such a record settles as the completion it was instead of an error or a
 * tombstone. A record that ended already is asked the same question, because an
 * agent can keep writing after its first report settled it.
 *
 * What is worth attaching needs no separate set: the store itself is the set,
 * and the manager reads it from there (see `AgentManager.attachSpawns`). The
 * spawn's recorded lifecycle tells the session whether there is a process to
 * supervise or only an outcome to answer with.
 *
 * A restore publishes nothing: the branch already holds what was just read, and
 * only a record whose restored shape differs (a demoted queue entry, a settled
 * one, a delivery stamped) is written back. A recovered report is not published
 * either: it is handed to the caller, which sends it once it can.
 */

import { createLogger } from "../logger.js";
import { assertNever, errorMessage } from "../utils.js";
import {
  ACTIVE_AGENT_PHASES,
  isLivePhase,
  ownerLabel,
  type AgentLifecycleState,
  type AgentSpawn,
  type LivePhase,
  type OwnershipKind,
} from "../types.js";
import type { AgentMultiplexer } from "./agent-host.js";
import type { AgentSpawnStore } from "./agent-spawn-store.js";
import {
  markReportDelivered,
  settledWithReport,
  type OwedReport,
  type ReconciledDelivery,
} from "./result-reconciliation.js";
import type { SpawnJournal } from "./spawn-journal.js";
import {
  recordScopedTo,
  spawnFromRecord,
  type SpawnRecord,
} from "./spawn-record.js";
import type { Verdict } from "./spawn-verification.js";

const log = createLogger("adoption");

/** The note a restored queue entry carries: it was queued, and the queue it waited on is gone. */
export const RELOAD_QUEUED_MESSAGE =
  "The session was reloaded before the queued agent could start.";

/** Asking one record what it is worth; injected so adoption names no multiplexer. */
export type VerdictSource = (record: SpawnRecord) => Promise<Verdict>;

export interface AdoptSpawnRecordsRequest {
  readonly journal: SpawnJournal;
  readonly store: AgentSpawnStore;
  /**
   * The multiplexer this session runs. A record whose addresses were minted by
   * another one is left for that plane rather than verified: pane ids are not
   * portable, and asking this plane about one would read a live run as gone.
   */
  readonly multiplexer: AgentMultiplexer;
  /** How a restored record is checked. Production always has a multiplexer to ask. */
  readonly verdictOf: VerdictSource;
  /** The report a record's file holds that the parent has not been shown. */
  readonly owedReport: (record: SpawnRecord) => Promise<OwedReport>;
  /** A report recovered here, for the caller to deliver once it can. */
  onReportOwed?(delivery: ReconciledDelivery): void;
  /** Where a record that could not be restored is reported. */
  notify?(message: string, kind: "warning"): void;
}

/**
 * What to materialise for one record: the record's ownership, or the tombstone an
 * owned record may owe instead. The ownership arms take their tags from
 * `OwnershipKind`, so a plane this decision does not account for is a type error
 * rather than a string that quietly falls through. A pure answer — nothing is
 * written here, so the probes can run concurrently and the journal can be applied
 * afterwards in record order.
 */
type Restored =
  | {
      readonly kind: Extract<OwnershipKind, "owned">;
      readonly record: SpawnRecord;
      /** The branch does not yet hold this shape — the only reason a restore writes. */
      readonly writeBack: boolean;
      /** Words the parent has not been shown, for delivery once the session can send. */
      readonly delivery?: ReconciledDelivery;
    }
  /**
   * The record belongs to another multiplexer: this session cannot observe its
   * pane or write its end, so it is left exactly as recorded.
   */
  | {
      readonly kind: Extract<OwnershipKind, "not-owned">;
      readonly record: SpawnRecord;
    }
  /** A tombstone is owed: the record is over and nothing is materialised. */
  | { readonly kind: "dropped" };

/**
 * A queued run cannot survive a session. The pools are per session and rebuilt
 * empty, so nothing is left to drain the entry, while a queued phase still
 * counts as active and would block dedup for its task slug forever. The restored
 * spawn therefore takes the terminal outcome a discarded queue entry already
 * has, which leaves it listed and cleanable.
 */
function demoteQueued(record: SpawnRecord, at: number): SpawnRecord {
  if (record.lifecycle.phase !== "queued") return record;
  const { queuedAt } = record.lifecycle;
  return {
    ...record,
    lifecycle: {
      phase: "never-started",
      queuedAt,
      status: "error",
      error: RELOAD_QUEUED_MESSAGE,
      completedAt: at,
    },
  };
}

/** The lifecycle a verifier's `settle` verdict applies to: only an in-flight run is ever asked about. */
type LiveLifecycle = Extract<AgentLifecycleState, { phase: LivePhase }>;

/**
 * Record that a run ended while no session was watching. It keeps the start it
 * earned and the launch it left behind, so status still reports a real duration
 * and cleanup still knows where the report lives.
 */
function settleRecord(
  record: SpawnRecord,
  lifecycle: LiveLifecycle,
  reason: string,
  at: number,
): SpawnRecord {
  return {
    ...record,
    lifecycle: {
      phase: "settled",
      startedAt: lifecycle.startedAt,
      ...(lifecycle.launch === undefined ? {} : { launch: lifecycle.launch }),
      status: "error",
      error: reason,
      completedAt: at,
    },
  };
}

/** Ask the verifier, and turn its answer into what to materialise. */
async function decide(
  record: SpawnRecord,
  request: AdoptSpawnRecordsRequest,
  at: number,
): Promise<Restored> {
  // Checked before any probe, and before the queue demotion: another plane's
  // address is not one this session can read, so its record is neither observed,
  // settled, nor forgotten here.
  if (!recordScopedTo(record, request.multiplexer)) {
    return { kind: "not-owned", record };
  }
  // A queued entry is settled by the demotion, never put to the verifier: it
  // never had a pane or a process to observe.
  const demoted = demoteQueued(record, at);
  if (demoted !== record) {
    return {
      kind: "owned",
      record: demoted,
      writeBack: true,
    };
  }
  if (isInFlight(record)) return verifyInFlight(record, request, at);
  if (isSettled(record)) return reconcileSettled(record, request);
  return { kind: "owned", record, writeBack: false };
}

/** An in-flight record: the one phase whose claim is still a claim. */
type InFlightRecord = SpawnRecord & { readonly lifecycle: LiveLifecycle };

function isInFlight(record: SpawnRecord): record is InFlightRecord {
  return isLivePhase(record.lifecycle.phase);
}

/** An ended record: its outcome is its own answer, but its report may have grown. */
type SettledRecord = SpawnRecord & {
  readonly lifecycle: Extract<AgentLifecycleState, { phase: "settled" }>;
};

function isSettled(record: SpawnRecord): record is SettledRecord {
  return record.lifecycle.phase === "settled";
}

/**
 * A report this record left behind, turned into the settlement it becomes. The
 * run is over either way; the report is what the parent acts on.
 */
async function recoverReport(
  record: InFlightRecord,
  request: AdoptSpawnRecordsRequest,
  at: number,
): Promise<Restored | null> {
  const owed = await request.owedReport(record);
  if (owed.kind === "none") return null;
  const report = owed.report;
  return {
    kind: "owned",
    record: settledWithReport(record, report, at),
    writeBack: true,
    delivery: { kind: "settled", spawnId: record.id },
  };
}

/**
 * An ended record asked whether its file grew: a report newer than the one it
 * settled on is work beyond the recorded result.
 */
async function reconcileSettled(
  record: SettledRecord,
  request: AdoptSpawnRecordsRequest,
): Promise<Restored> {
  const owed = await request.owedReport(record);
  if (owed.kind === "none") return { kind: "owned", record, writeBack: false };
  const report = owed.report;
  return {
    kind: "owned",
    record: markReportDelivered(record, report),
    writeBack: true,
    delivery: {
      kind: "follow-up",
      spawnId: record.id,
      deliverable: report.content,
    },
  };
}

/** The verified half of `decide`, narrowed to the one phase it decides about. */
async function verifyInFlight(
  record: InFlightRecord,
  request: AdoptSpawnRecordsRequest,
  at: number,
): Promise<Restored> {
  const verdict = await request.verdictOf(record);
  switch (verdict.kind) {
    case "adopt-live":
      // The watching supervisor delivers whatever the file already holds.
      return {
        kind: "owned",
        record,
        writeBack: false,
      };
    case "forget": {
      // The run's environment is gone, but its words may not be: a report that was
      // never delivered keeps the record instead of a tombstone.
      const recovered = await recoverReport(record, request, at);
      return recovered ?? { kind: "dropped" };
    }
    case "settle": {
      const recovered = await recoverReport(record, request, at);
      if (recovered !== null) return recovered;
      const settled = settleRecord(
        record,
        record.lifecycle,
        verdict.reason,
        at,
      );
      // The end is news the branch does not have, so the apply pass writes it.
      return {
        kind: "owned",
        record: settled,
        writeBack: true,
      };
    }
  }
}

/**
 * The warning one left-alone record earns. A start that quietly omits a live
 * agent reads as recovery losing work, so the notice names the agent, the
 * worktree it ran in, and the plane its record belongs to.
 */
function notOwnedNotice(
  record: SpawnRecord,
  multiplexer: AgentMultiplexer,
): string {
  const owner = ownerLabel(record, multiplexer) ?? "another multiplexer";
  const worktree = record.display.worktree;
  const agent =
    worktree === undefined
      ? `agent ${record.id}`
      : `agent ${record.id} (worktree "${worktree.branch}")`;
  return `Cowboy did not restore ${agent}: it belongs to ${owner}, and this session runs "${multiplexer}". Its pane was not checked, and the record stays in the session for the multiplexer that minted it to restore.`;
}

/**
 * Say so when a restored run lands on a task slug another tracked run already holds.
 *
 * The store keys on id alone, so both are kept — deliberately. `/resume` into a
 * branch written before a later spawn can surface a record whose slug this process
 * already has an agent for, and dropping either would be wrong: the running one
 * would vanish from the list, and the restored one is a pane this start just
 * verified live. Dedup reads active phases, so the pair shows up as a refused
 * spawn for that slug rather than as two agents on one task; that is a confusing
 * refusal, and naming it here is what stops it looking like a bug.
 */
function reportSlugCollision(
  restored: AgentSpawn,
  request: AdoptSpawnRecordsRequest,
): void {
  const slug = restored.display.taskSlug;
  if (slug === undefined) return;
  const holder = request.store
    .list(ACTIVE_AGENT_PHASES)
    .find(
      (other) =>
        other.id !== restored.id &&
        other.display.taskSlug === slug &&
        other.lifecycle.phase !== "never-started",
    );
  if (holder === undefined) return;
  log.warn("restored run shares a task slug with a tracked one", {
    spawnId: restored.id,
    otherId: holder.id,
    taskSlug: slug,
  });
  request.notify?.(
    `Cowboy restored agent ${restored.id}, and agent ${holder.id} is already tracked for task "${slug}". Both are listed; that task cannot take a new agent until one of them is stopped or cleaned up.`,
    "warning",
  );
}

/**
 * Restore the branch's spawns into an empty store, then seed a branch that does
 * not know the spawns the store already holds. Never throws: a session whose
 * file was hand-edited must still start.
 */
export async function adoptSpawnRecords(
  request: AdoptSpawnRecordsRequest,
): Promise<void> {
  const { journal, store } = request;
  let records: readonly SpawnRecord[];
  try {
    const replay = journal.replay();
    if (replay.unreadable > 0) {
      log.warn("unreadable spawn journal entries", {
        count: replay.unreadable,
      });
      request.notify?.(
        `Cowboy could not read ${replay.unreadable} recorded agent${replay.unreadable === 1 ? "" : "s"} from this session; ${replay.unreadable === 1 ? "it is" : "they are"} not listed.`,
        "warning",
      );
    }
    records = replay.records;
  } catch (error) {
    log.warn("spawn replay failed", { detail: errorMessage(error) });
    request.notify?.(
      "Cowboy could not read its recorded agents from this session; any still running are not listed.",
      "warning",
    );
    records = [];
  }

  const remembered = new Set(records.map((record) => record.id));
  const at = Date.now();
  // A record this session already tracks is a replacement session's, not a
  // reload's; it needs no verdict and no restore.
  const missing = records.filter(
    (record) => store.get(record.id) === undefined,
  );
  // The probes are multiplexer round trips, so they run together rather than one
  // after another; the store and the journal are applied afterwards in record
  // order, which keeps the append-only branch in the order it was written. One
  // record's failure is its own — see the apply loop below.
  const decisions = await Promise.allSettled(
    missing.map((record) => decide(record, request, at)),
  );
  for (const [index, record] of missing.entries()) {
    try {
      const outcome = decisions[index]!;
      // A probe failure is this record's, not the batch's: it is reported below
      // exactly like a record that could not be materialised.
      if (outcome.status === "rejected") throw outcome.reason;
      const restored = outcome.value;
      switch (restored.kind) {
        case "not-owned":
          // Held, never written: a tombstone here would end a run for the plane
          // that can still read its address, and the record itself is not ours to
          // restate. Keeping it in the store is what lets the plane that minted it
          // find it again, while the listing this session acts on leaves it out.
          store.add(spawnFromRecord(restored.record, "not-owned"));
          request.notify?.(
            notOwnedNotice(restored.record, request.multiplexer),
            "warning",
          );
          break;
        case "dropped":
          journal.forget(record.id);
          break;
        case "owned": {
          const spawn = spawnFromRecord(restored.record, "owned");
          store.add(spawn);
          // One write per restore: the shape the branch does not already hold.
          if (restored.writeBack) journal.record(spawn);
          if (restored.delivery !== undefined) {
            request.onReportOwed?.(restored.delivery);
          }
          reportSlugCollision(spawn, request);
          break;
        }
        default:
          assertNever(restored);
      }
    } catch (error) {
      // One unreadable record is one lost agent, never a lost session.
      log.warn("spawn record could not be restored", {
        spawnId: record.id,
        detail: errorMessage(error),
      });
      request.notify?.(
        `Cowboy could not restore agent ${record.id} from this session; it is no longer listed.`,
        "warning",
      );
    }
  }

  // The other direction: a spawn this process still tracks that the branch has
  // never heard of. Only this session's own spawns seed the branch; a not-owned
  // record came from it and is already written. Written through the journal
  // rather than through a publish, so adoption is the same whether or not an
  // observer is bound yet.
  for (const spawn of store.list()) {
    if (remembered.has(spawn.id)) continue;
    journal.record(spawn);
  }
}

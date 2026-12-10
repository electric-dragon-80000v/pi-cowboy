/**
 * result-reconciliation.ts — the report a run left behind, delivered after the fact.
 *
 * A run's liveness and its deliverable are different facts. Adoption asks whether
 * a record's process still exists; this asks whether the file that run writes
 * still holds words the parent has not been shown. The file outlives every answer
 * to the first question: the process may have exited, the pane may be gone, and
 * the report can still be sitting on disk.
 *
 * The watermark is the file's own stamp. Every report handed to the parent records
 * the mtime it carried (`AgentLaunchState.reportDeliveredAt`), so a start compares
 * the file against the last delivery instead of inventing a clock, and a report
 * written while pi was closed is exactly the one whose stamp is newer. A record
 * written before the watermark existed falls back to the settlement it recorded:
 * the same words are the same report.
 *
 * The path comes from the record, never from `subagentResultFileFor`: TMPDIR can
 * name a different staging root in the session that reads the file than in the one
 * that launched the run.
 *
 * Nothing here revives, stops, or re-admits a run. A recovered report settles a
 * record whose process is gone, or arrives as a follow-up for one that had already
 * settled; a live run is left to the supervisor watching it, which delivers the
 * same file and records the same watermark.
 */

import type { DeliverableReport } from "../subagent/deliverable.js";
import type { AgentLaunchState } from "../types.js";
import type { SpawnRecord } from "./spawn-record.js";

/**
 * A report a start recovered, for the coordinator that can send it. A settlement
 * is announced from the record the start just materialised; a follow-up carries
 * words the recorded result does not.
 */
export type ReconciledDelivery =
  | { readonly kind: "settled"; readonly spawnId: string }
  | {
      readonly kind: "follow-up";
      readonly spawnId: string;
      readonly deliverable: string;
    };

export interface ResultReconciliationDeps {
  /** Read one result file (`FileDeliverable.readDeliverable`). */
  read(resultFile: string): Promise<DeliverableReport | null>;
}

/**
 * What a record owes the parent. `none` names why there is nothing to deliver,
 * so "this run never launched" and "the parent already has these words" are not
 * the same silence.
 */
export type OwedReport =
  | { readonly kind: "owed"; readonly report: DeliverableReport }
  | {
      readonly kind: "none";
      readonly reason: "not-launched" | "no-words" | "delivered";
    };

export interface ResultReconciliation {
  /** The report on this record's file that the parent has not been shown. */
  owed(record: SpawnRecord): Promise<OwedReport>;
}

/** The launch a record carries, or undefined for a record that never launched. */
function launchOf(record: SpawnRecord) {
  return "launch" in record.lifecycle ? record.lifecycle.launch : undefined;
}

/**
 * Whether this report is one the parent has not been shown: news. A launch with
 * no watermark has delivered nothing, so whatever its file holds is news. The
 * file's own stamp is compared against the last delivery, never a clock of the
 * reader's, so the answer is the same in whichever process reads the record.
 */
export function isUndeliveredReport(
  launch: AgentLaunchState | undefined,
  report: DeliverableReport,
): boolean {
  if (launch?.reportDeliveredAt === undefined) return true;
  return report.mtime > launch.reportDeliveredAt;
}

/**
 * Whether this report is one the parent has already been shown. Without a
 * watermark the settlement is the record of delivery: a report whose words it
 * carries is not news, and one whose words differ is.
 */
function alreadyDelivered(
  record: SpawnRecord,
  report: DeliverableReport,
): boolean {
  const launch = launchOf(record);
  if (launch?.reportDeliveredAt !== undefined) {
    return !isUndeliveredReport(launch, report);
  }
  const lifecycle = record.lifecycle;
  return (
    lifecycle.phase === "settled" &&
    lifecycle.status === "completed" &&
    lifecycle.result === report.content
  );
}

export function createResultReconciliation(
  deps: ResultReconciliationDeps,
): ResultReconciliation {
  return {
    async owed(record) {
      const launch = launchOf(record);
      // A record written before its run was placed names no file: there is
      // nothing to read.
      if (launch === undefined) return { kind: "none", reason: "not-launched" };
      const report = await deps.read(launch.resultFile);
      if (report === null) return { kind: "none", reason: "no-words" };
      return alreadyDelivered(record, report)
        ? { kind: "none", reason: "delivered" }
        : { kind: "owed", report };
    },
  };
}

/** The record with this report stamped as delivered; nothing else changes. */
export function markReportDelivered(
  record: SpawnRecord,
  report: DeliverableReport,
): SpawnRecord {
  const lifecycle = record.lifecycle;
  if (lifecycle.phase === "queued" || lifecycle.phase === "never-started") {
    return record;
  }
  const launch = lifecycle.launch;
  if (launch === undefined) return record;
  return {
    ...record,
    lifecycle: {
      ...lifecycle,
      launch: { ...launch, reportDeliveredAt: report.mtime },
    },
  };
}

/**
 * The settled record a recovered report produces: the run's process is gone, and
 * the report it left is the outcome the parent gets. The stamp rides the launch,
 * so the next start knows these words were handed over.
 */
export function settledWithReport(
  record: SpawnRecord,
  report: DeliverableReport,
  at: number,
): SpawnRecord {
  const lifecycle = record.lifecycle;
  // A report settles a live run, whichever of the two live phases it is in.
  if (lifecycle.phase === "queued" || lifecycle.phase === "never-started")
    return record;
  return {
    ...record,
    lifecycle: {
      phase: "settled",
      startedAt: lifecycle.startedAt,
      ...(lifecycle.launch === undefined
        ? {}
        : { launch: { ...lifecycle.launch, reportDeliveredAt: report.mtime } }),
      status: "completed",
      result: report.content,
      completedAt: at,
    },
  };
}

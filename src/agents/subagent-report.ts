/**
 * subagent-report.ts — what a subagent-result message reports.
 *
 * The message renderer picks the panel colour from this kind, never from the
 * headline text. The kind is a closed union, so a new producer fails to compile
 * until the renderer has a style for it.
 */

import { hasOutcome, type AgentLifecycleState } from "../types.js";
import { assertNever } from "../utils.js";

/** The kind of a subagent-result message: a settlement, a follow-up or a stall. */
export type SubagentReportKind =
  "completed" | "stopped" | "error" | "follow-up" | "stalled";

/** One entry per kind, so a kind added to the union fails to compile until it is listed here. */
const REPORT_KINDS = {
  completed: true,
  stopped: true,
  error: true,
  "follow-up": true,
  stalled: true,
} as const satisfies Record<SubagentReportKind, true>;

/** Narrow an untrusted details value to a report kind. */
export function isSubagentReportKind(
  value: unknown,
): value is SubagentReportKind {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(REPORT_KINDS, value)
  );
}

/** The kind a settled run's report carries: its outcome, or a stop when it ended without one. */
export function settlementReportKind(
  lifecycle: AgentLifecycleState,
): SubagentReportKind {
  if (!hasOutcome(lifecycle)) return "stopped";
  switch (lifecycle.status) {
    case "completed":
      return "completed";
    case "error":
      return "error";
    case "stopped":
      return "stopped";
    default:
      return assertNever(lifecycle);
  }
}

/**
 * tool-status.ts — cowboy_status tool implementation.
 *
 * Read-only: reports what the spawn store already holds, plus the one fact it
 * does not — the FIFO place of a queued run. Whether a run's result file holds
 * an undelivered report is reconciliation's question, asked at start where the
 * answer can be acted on. Nothing is stopped, steered, revived, or removed.
 *
 * The tool is registered on demand rather than at load: a session with no run
 * to report has no use for it, and the stall cue — the one message that names
 * it — is what brings it into the session (see `ensureStatusToolRegistered`).
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONSTRAINED_SAMPLING } from "../cowboy-tools.js";
import { getManager, getPiInstance } from "../shell.js";
import {
  ALL_AGENT_PHASES,
  hasOutcome,
  isActivePhase,
  lifecycleStartTime,
  lifecycleStatus,
  type AgentLifecycleState,
} from "../types.js";
import { formatMs } from "../ui/format.js";
import { runBatch, type BatchItem } from "./batch.js";
import { formatActiveAgents } from "./protocol.js";
import {
  encodeSpawnRecord,
  type SpawnRecord,
  type SpawnRecordDisplay,
} from "./spawn-record.js";
import {
  StatusQuerySchema,
  type StatusQueryParams,
} from "./schemas/status-query.schema.js";
import { withCowboyRenderer } from "./tool-renderer.js";
import {
  successResult,
  type ToolResult,
  type ToolSeverity,
} from "./tool-result.js";

/** The tool's name. It stays out of `COWBOY_TOOLS`: the stall cue registers it. */
export const STATUS_TOOL_NAME = "cowboy_status";

/**
 * The spawn's lifecycle, with the FIFO place folded into the arm that has one.
 * `AgentLifecycleState` is the state; the queue position is the one fact the
 * lifecycle does not carry, because the pools own it. `null` is a queued spawn
 * the pools hold no entry for — a run between admission and its slot, which has
 * no place to name.
 */
export type AgentState =
  | (Extract<AgentLifecycleState, { phase: "queued" }> & {
      readonly queuePosition: number | null;
    })
  | Exclude<AgentLifecycleState, { phase: "queued" }>;

/** One agent as the status view reads it: the journal's projection, plus the fact it does not hold. */
export interface AgentStatusReport {
  readonly id: string;
  readonly display: Pick<
    SpawnRecordDisplay,
    "type" | "description" | "taskSlug" | "worktree"
  >;
  readonly state: AgentState;
  readonly execution: SpawnRecord["execution"];
  /** The clock every duration is measured against. */
  readonly observedAt: number;
}

/** One id's outcome: a report, or an id nothing answers to. */
export type StatusItemOutcome =
  | { kind: "reported"; agent: AgentStatusReport }
  | { kind: "unknown"; agentId: string; activeAgents: string };

/** The status tool: one report per id, or one per listed agent when no id is named. */
export const statusTool = {
  name: STATUS_TOOL_NAME,
  label: STATUS_TOOL_NAME,
  description:
    "Check the status of subagents in this session (read-only). Reports each agent's state (queued with queue position, active, or finished), elapsed time, harness, worktree branch, and report status. Unknown IDs are reported individually without failing the request.",
  parameters: StatusQuerySchema,
  execute: executeStatusTool,
  constrainedSampling: CONSTRAINED_SAMPLING,
};

/**
 * Register the status tool for a session that is about to send a stall notice.
 * The notice tells the parent to check the run with this tool, so the tool has
 * to exist by then; checking the session's own tool list keeps a `/reload` (a
 * fresh pi instance that lost the registration) working the same way.
 */
export function ensureStatusToolRegistered(): void {
  const pi = getPiInstance();
  if (pi.getAllTools().some((tool) => tool.name === STATUS_TOOL_NAME)) return;
  pi.registerTool(withCowboyRenderer(statusTool));
}

/** How one status outcome reads: an id nothing answers to is the only warning. */
export function statusSeverity(outcome: StatusItemOutcome): ToolSeverity {
  return outcome.kind === "reported" ? "success" : "warning";
}

/** The lifecycle with the FIFO place folded into the queued arm. */
function stateOf(
  record: SpawnRecord,
  queuePosition: number | null,
): AgentState {
  const lifecycle = record.lifecycle;
  return lifecycle.phase === "queued"
    ? { ...lifecycle, queuePosition }
    : lifecycle;
}

/** The display fields the report carries; the orchestration text stays behind. */
function displayOf(record: SpawnRecord): AgentStatusReport["display"] {
  const display = record.display;
  return {
    type: display.type,
    description: display.description,
    ...(display.taskSlug === undefined ? {} : { taskSlug: display.taskSlug }),
    ...(display.worktree === undefined ? {} : { worktree: display.worktree }),
  };
}

/** The status word: `AgentStatus`, with the queue place on the one word that has one. */
function statusText(state: AgentState): string {
  if (state.phase !== "queued") return lifecycleStatus(state);
  return state.queuePosition === null
    ? "queued"
    : `queued #${state.queuePosition}`;
}

/**
 * What the record says about the run's report: no file was ever named, one was
 * handed over, or nothing has been delivered yet. Whether the file holds words
 * the parent has not seen is reconciliation's question, not this one's.
 */
function reportText(agent: AgentStatusReport): string {
  const launch = "launch" in agent.state ? agent.state.launch : undefined;
  if (launch === undefined) return "no result file";
  if (launch.reportDeliveredAt !== undefined) return "report delivered";
  return isActivePhase(agent.state.phase) ? "no report yet" : "no report";
}

/** One agent as one line: identity, placement, state, duration, worktree, report. */
function renderStatusReport(agent: AgentStatusReport): string {
  const { state, display, execution } = agent;
  const fields = [
    agent.id,
    ...(execution.harness === undefined ? [] : [execution.harness]),
    display.type,
    statusText(state),
    formatMs(
      (hasOutcome(state) ? state.completedAt : agent.observedAt) -
        lifecycleStartTime(state),
    ),
    ...(display.worktree === undefined
      ? []
      : [`wt:${display.worktree.branch}`]),
    ...(display.description === "" ? [] : [`— ${display.description}`]),
    ...(hasOutcome(state)
      ? [`${formatMs(agent.observedAt - state.completedAt)} ago`]
      : []),
    reportText(agent),
  ];
  return fields.join(" • ");
}

/**
 * cowboy_status handler. Reports every id in `agent_ids` in input order, or
 * every listed agent when none is named. Read-only and best effort: an id
 * nothing answers to is reported as such and never blocks the rest.
 */
export async function executeStatusTool(
  _toolCallId: string,
  params: StatusQueryParams,
  _signal: AbortSignal | undefined,
  _onUpdate:
    ((update: ToolResult<{ agents: StatusItemOutcome[] }>) => void) | undefined,
  _ctx: ExtensionContext,
): Promise<ToolResult<{ agents: StatusItemOutcome[] }>> {
  const manager = getManager();
  const ids =
    params.agent_ids ??
    manager.listAgents(ALL_AGENT_PHASES).map((spawn) => spawn.id);
  if (ids.length === 0) {
    return successResult("No agents have been spawned this session.", {
      agents: [],
    });
  }

  // One clock for the whole call, so every duration is measured against the
  // same instant and two rows can be compared.
  const observedAt = Date.now();

  return runBatch({
    toolName: STATUS_TOOL_NAME,
    param: "agent_ids",
    detailsKey: "agents",
    items: ids,
    severity: statusSeverity,
    handleItem: async (agentId): Promise<BatchItem<StatusItemOutcome>> => {
      const spawn = manager.getSpawn(agentId);
      if (spawn === undefined) {
        const activeAgents = formatActiveAgents(manager);
        return {
          outcome: { kind: "unknown", agentId, activeAgents },
          text: `Agent ${agentId} not found. Active agents: ${activeAgents}`,
        };
      }
      const record = encodeSpawnRecord(spawn);
      const agent: AgentStatusReport = {
        id: record.id,
        display: displayOf(record),
        state: stateOf(record, manager.queuePosition(record.id)),
        execution: record.execution,
        observedAt,
      };
      return {
        outcome: { kind: "reported", agent },
        text: renderStatusReport(agent),
      };
    },
  });
}

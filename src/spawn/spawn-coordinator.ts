/**
 * spawn-coordinator.ts — shell-bound spawn orchestration and nudge emitter.
 * Delegates dedup/admission to task-registry.ts; keeps what the registry's shell-free
 * design excludes: rejection-to-error conversion, spawnCtx capture, awaiting, nudging,
 * and the launch announcement naming the new agent's id.
 * Admission is non-destructive: a duplicate is rejected and the existing attempt keeps running.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getPiInstance, getRuntime } from "../shell.js";
import {
  hasOutcome,
  lifecycleStatus,
  type AgentSpawn,
  type LivePhase,
  type SpawnConfig,
} from "../types.js";
import type { AgentManager } from "../agents/agent-manager.js";
import {
  buildAgentDetails,
  formatResultContent,
  settledHeadline,
} from "../agents/protocol.js";
import { stallNotice } from "../agents/stall-notice.js";
import {
  settlementReportKind,
  type SubagentReportKind,
} from "../agents/subagent-report.js";
import {
  type AdmissionResult,
  type TaskRegistry,
  findTaskDedup,
  TaskAlreadyInFlightError,
} from "../task-registry.js";
import type { LiveAttempt } from "../agents/agent-host.js";
import type { ReconciledDelivery } from "../agents/result-reconciliation.js";
import { isExtensionEnabled } from "../extension-toggle.js";
import { actionReport } from "../ui/action-report.js";
import { recipientFor, type QueuedNudge, type Recipient } from "./recipient.js";
// Re-exported for the spawn suite.
export { findTaskDedup, TaskAlreadyInFlightError } from "../task-registry.js";

// --- Types ---

/** Input for spawn(). */
export interface SpawnIntent extends SpawnConfig {
  type: string;
  prompt: string;
  runInBackground: boolean;
  /** Parent run's interrupt signal; foreground spawns only. */
  signal?: AbortSignal;
}

/** Result of a spawn request. */
interface SpawnResult {
  agentId: string;
  spawn: AgentSpawn;
}

/** One agent's news: the message it becomes, the notice a failed send shows, and the report kind the renderer colours it by. */
interface News {
  readonly content: string;
  readonly fallback: string;
  readonly kind: SubagentReportKind;
}

// --- Constants ---

/** Nudge batch window (ms). */
const NUDGE_DELAY_MS = 200;

// --- SpawnCoordinator ---

export class SpawnCoordinator {
  private manager: AgentManager;

  /**
   * News waiting on the batch window: one entry per run and kind, so a newer
   * report replaces the one before it in place.
   */
  private pending: QueuedNudge[] = [];

  private nudgeTimer: ReturnType<typeof setTimeout> | null = null;

  /** Set during dispose to block nudge emission after session replacement. */
  private disposed = false;

  /** Unified admission layer, shared with the manager. */
  private registry: TaskRegistry;

  constructor(manager: AgentManager) {
    this.manager = manager;
    // One registry per manager: admission is the manager's own, never a second one.
    this.registry = manager.getRegistry();
  }

  /**
   * Spawn + wire tracking + (foreground) await. Converts an admit rejection into
   * TaskAlreadyInFlightError; a rejection ends nothing but this request.
   */
  async spawn(
    ctx: ExtensionContext,
    intent: SpawnIntent,
  ): Promise<SpawnResult> {
    // Dedup verifies only: a duplicate rejects the new request and leaves the existing attempt untouched.
    const admission = await this.registry.admit(intent);
    if (admission.status === "rejected") {
      // The registry only rejects on dedup, so a rejection implies a task slug.
      throw await this.inFlightError(intent.taskSlug!, admission);
    }

    const agentId = admission.agentId;
    const spawn = this.manager.getSpawn(agentId)!;
    // Keeps the UI-notify fallback reachable for later nudges.
    spawn.execution.spawnCtx = ctx;

    // Ahead of the foreground branch, which blocks on settlement — announcing
    // after it would report a launch only once the run is over.
    this.announceSpawn(ctx, spawn);

    if (!intent.runInBackground) {
      await spawn.execution.promise;
    }

    return { agentId, spawn };
  }

  /**
   * Announce an admitted spawn, naming the id stop/cleanup/steer take. Reached
   * by every spawn, and the only report the spawn wizard gives: its run returns
   * no tool result to read.
   */
  private announceSpawn(ctx: ExtensionContext, spawn: AgentSpawn): void {
    if (!ctx.hasUI) return;
    const lifecycle = spawn.lifecycle;
    // A spawn aborted on admission never launched: there is nothing to report.
    if (hasOutcome(lifecycle)) return;
    const verb = lifecycle.phase === "queued" ? "Queued" : "Spawned";
    actionReport(ctx.ui).succeeded(
      `${verb} agent ${spawn.id} (${spawn.display.type})`,
    );
  }

  /** Reconstruct the dedup evidence behind an admit rejection so the error names the conflict. */
  private async inFlightError(
    taskSlug: string,
    rejection: Extract<AdmissionResult, { status: "rejected" }>,
  ): Promise<TaskAlreadyInFlightError> {
    // Another tool call in this session owns the task.
    const spawn = this.manager.getSpawn(rejection.conflictingId);
    if (spawn) {
      return new TaskAlreadyInFlightError({ kind: "spawn", spawn }, taskSlug);
    }
    // Herdr conflict: re-read the live registry; the rejection carries only the id.
    const herdrAttempts = await getRuntime().host.findAttempts(taskSlug);
    const dedup = findTaskDedup([], herdrAttempts);
    if (dedup.kind !== "none") {
      return new TaskAlreadyInFlightError(dedup, taskSlug);
    }
    // The conflict vanished mid-read; still suppress the duplicate delegation.
    const attempt: LiveAttempt = { name: rejection.conflictingId };
    return new TaskAlreadyInFlightError(
      { kind: "multiplexer", attempt },
      taskSlug,
    );
  }

  /**
   * Drop everything one agent still has queued: the parent asked for the
   * teardown itself, so neither a settlement's nudge nor a report already in
   * the batch may announce assets the teardown is removing. A report that
   * arrives after this is queued afresh, not swallowed.
   */
  dropNudge(agentId: string): void {
    this.pending = this.pending.filter((nudge) => nudge.agentId !== agentId);
  }

  /** Queue one announcement, coalescing everything a run reports within the window. */
  private schedule(nudge: QueuedNudge): void {
    const queued = this.pending.findIndex(
      (other) => other.agentId === nudge.agentId && other.kind === nudge.kind,
    );
    if (queued === -1) this.pending.push(nudge);
    else this.pending[queued] = nudge;
    this.ensureNudgeTimer();
  }

  /**
   * A settled agent reported again: it kept working after writing its result, or
   * a message reached its pane without reviving it. The report is news the
   * recorded result does not carry, so it is delivered apart from that result.
   */
  onAgentFollowUp(recipient: Recipient, deliverable: string): void {
    this.schedule({ kind: "follow-up", agentId: recipient.id, deliverable });
  }

  /**
   * A sweep's reading of a run. A stall is announced through the same batch
   * window as a settlement; the manager reports phase changes only, so every
   * stall that reaches here is a new episode. What a stall says — and whether
   * its template says anything at all — is the stall cue's business.
   */
  onPhaseObserved(recipient: Recipient, phase: LivePhase): void {
    if (phase !== "stalled") return;
    this.schedule({ kind: "stalled", agentId: recipient.id });
  }

  /** One batch window serves every kind of news; whatever is pending rides it. */
  private ensureNudgeTimer(): void {
    if (this.nudgeTimer) return;

    this.nudgeTimer = setTimeout(() => {
      this.nudgeTimer = null;
      const pending = this.pending;
      this.pending = [];
      const settlements = pending.filter((nudge) => nudge.kind === "settled");
      const followUps = pending.filter(
        (nudge): nudge is Extract<QueuedNudge, { kind: "follow-up" }> =>
          nudge.kind === "follow-up",
      );
      const stalls = pending.filter((nudge) => nudge.kind === "stalled");

      for (const nudge of settlements) {
        this.emitReport(nudge.agentId, settlementNews);
      }
      for (const nudge of followUps) {
        this.emitReport(nudge.agentId, (spawn) =>
          followUpNews(spawn, nudge.deliverable),
        );
      }
      for (const nudge of stalls) {
        this.emitReport(nudge.agentId, stallNotice);
      }
    }, NUDGE_DELAY_MS);
  }

  /**
   * Nudge on every settlement of a run whose parent is waiting — a revived run
   * notifies on each settlement, not just the first. A stop the user ordered
   * from the status menu is the one exception: they did it on purpose, so the
   * orchestrator is not woken to react.
   */
  onAgentComplete(recipient: Recipient): void {
    // A stop the user ordered from the menu is not news — they were right there.
    // A stop the orchestrator ordered through stop_cowboy_agent still reports.
    if (stoppedByUser(recipient)) return;
    this.schedule({ kind: "settled", agentId: recipient.id });
  }

  /**
   * Deliver the reports a start recovered from the branch (see
   * result-reconciliation.ts): a run settled from its file is announced like any
   * other settlement, and a report written after the recorded one arrives as the
   * follow-up it is. Both pass the same gate every announcement passes, so a
   * run nobody is waiting for stays silent and a stop the user ordered stays
   * quiet.
   */
  deliverReconciled(deliveries: readonly ReconciledDelivery[]): void {
    for (const delivery of deliveries) {
      const spawn = this.manager.getSpawn(delivery.spawnId);
      if (!spawn) continue;
      const recipient = recipientFor(spawn);
      if (!recipient) continue;
      if (delivery.kind === "settled") this.onAgentComplete(recipient);
      else this.onAgentFollowUp(recipient, delivery.deliverable);
    }
  }

  dispose(): void {
    if (this.nudgeTimer) {
      clearTimeout(this.nudgeTimer);
      this.nudgeTimer = null;
    }
    this.pending = [];
    this.disposed = true;
  }

  // ── Private ──

  /**
   * Deliver one agent's news as a follow-up: the parent reads it when its turn
   * ends, never mid-thought. A failed send falls back to the session that
   * spawned the run.
   *
   * News a run no longer has to give — a stall that ended before the window
   * closed, a template with no cue for it — renders as nothing and sends
   * nothing.
   */
  private emitReport(
    agentId: string,
    news: (recipient: Recipient) => News | undefined,
  ): void {
    // Skip if disposed: pi may be stale after session replacement.
    if (this.disposed) return;
    // The one emission point, so news whose batch window straddles the switch is
    // silenced too; it is not replayed on re-enable.
    if (!isExtensionEnabled()) return;

    // Read pi at call time for a fresh reference after reload.
    const pi = getPiInstance();
    const spawn = this.manager.getSpawn(agentId);
    if (!spawn) return;
    // Read once more at send time: a record restored or replaced since the nudge
    // was queued answers for itself, and a run nobody waits for gets nothing.
    const recipient = recipientFor(spawn);
    if (!recipient) return;

    const message = news(recipient);
    if (message === undefined) return;
    const { content, fallback, kind } = message;
    const details = {
      ...buildAgentDetails(spawn, {
        includeRunInfo: true,
        includeStatus: true,
      }),
      report: kind,
    };

    try {
      pi.sendMessage(
        {
          customType: "subagent-result",
          content,
          details,
          display: true,
        },
        {
          deliverAs: "followUp",
          triggerTurn: true,
        },
      );
    } catch {
      // sendMessage failed — fall back to the captured spawning-session context.
      const spawnCtx = spawn.execution.spawnCtx;
      if (!spawnCtx) return;
      try {
        spawnCtx.ui.notify(fallback, "info");
      } catch {
        // Spawn ctx may also be stale after session replacement.
      }
    }
  }
}

/** A settlement's message, and the notice a failed send leaves with the spawner. */
function settlementNews(spawn: Recipient): News {
  return {
    content: `${settledHeadline(spawn)}\n\n${formatResultContent(spawn)}`,
    fallback: `[Cowboy agent "${spawn.display.type}" ${lifecycleStatus(spawn.lifecycle)}] Result available`,
    kind: settlementReportKind(spawn.lifecycle),
  };
}

/**
 * A report that arrived after the run settled. The run's own result is already
 * with the parent; this is what came after it.
 */
function followUpNews(spawn: Recipient, deliverable: string): News {
  const headline = `[Cowboy agent "${spawn.display.type}" ${spawn.id} reported again after settling]`;
  return {
    content: `${headline}\n\n${deliverable}`,
    fallback: `${headline} New report available`,
    kind: "follow-up",
  };
}

/** Whether a settlement is a stop the user ordered from the status menu. */
function stoppedByUser(spawn: AgentSpawn): boolean {
  const lifecycle = spawn.lifecycle;
  return (
    hasOutcome(lifecycle) &&
    lifecycle.status === "stopped" &&
    lifecycle.stop.initiator === "user"
  );
}

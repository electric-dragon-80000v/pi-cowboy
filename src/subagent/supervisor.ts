/**
 * supervisor.ts — ProcessSupervisorEngine: one subagent process in a herdr pane.
 *
 * - `start(plan, ref)` launches pi into a caller-resolved host; the supervisor
 *   never creates a host, and returns on spawn acceptance, not registry presence.
 * - `adopt(ref)` binds an already-spawned run without launching (the revive seam).
 * - SETTLEMENT IS REPORT-ONLY AND PER TURN: only the subagent's own report
 *   settles a turn — a result deliverable held unchanged for one confirm poll
 *   — plus an explicit stop(). Herdr state never settles; a turn with no
 *   report stays unsettled until the user stops it.
 * - SETTLEMENT IS NOT THE END OF THE WATCH: the loop keeps polling after a
 *   settlement, so a run that keeps working (or is steered) reports again.
 *   `watch()` hands out one promise per settlement, so the same supervisor
 *   settles once for every turn its process takes.
 * - The watch ends at `stop()`, `detach()`, or `abandon()`.
 * - `stop(graceMs)` is STOP-KEYS-THEN-WAIT: the harness's own stop sequence
 *   goes through the active pane first, then the multiplexer is asked to
 *   confirm the process is gone. It NEVER closes the pane, since closing it
 *   breaks the worktree removal that runs AFTER stop() returns. A pending watch
 *   always ends `stopped`, even when the process survives.
 * - `abandon()` is DISPOSAL ONLY for a discarded parent session (`/new`,
 *   `/reload`, `/fork`): polling stops, the pane/process/artifacts survive, and
 *   watch() never settles.
 * - Artifacts are NOT this multiplexer's to remove: a settled run stays watched, so
 *   its result directory survives settlement and is removed when the run is
 *   dropped (see removeResultArtifacts in result-artifacts.ts).
 * - One supervisor per run: re-delegation and revive each use a fresh instance.
 */

import { createLogger } from "../logger.js";
import { errorMessage } from "../utils.js";
import type {
  AgentHost,
  AgentHostRef,
  AgentMultiplexerKind,
} from "../agents/agent-host.js";
import type { StopInitiator } from "../types.js";
import type { DeliverableReport, DeliverableSource } from "./deliverable.js";

const log = createLogger("supervisor");

export interface SubagentLaunchPlan {
  name?: string;
  cwd?: string;
  piArgs: string[];
  /** The multiplexer agent kind the launched process must be detected as. */
  agentMultiplexerKind: AgentMultiplexerKind;
  taskSlug?: string;
}

export type SubagentExitOutcome =
  | {
      kind: "completed";
      deliverable: string;
      /** The report's own stamp: the watermark a later start compares the file against. */
      mtime: number;
    }
  | { kind: "stopped"; initiator: StopInitiator };

export interface ProcessSupervisor {
  start(plan: SubagentLaunchPlan, ref: AgentHostRef): Promise<void>;
  /**
   * Bind an already-spawned run without launching; the host is never called.
   *
   * A report the run had already written is news like any other, not a baseline to
   * swallow. A run reaches this seam either because a launch is about to replace
   * the file, because a revive already deleted it, or because a reload restored a
   * record that is still `running` — and a run only stays `running` when no
   * settlement happened, settlement being what delivers a report. So whatever is on
   * disk here has not been handed to a parent, which is why it settles normally.
   */
  adopt(ref: AgentHostRef): void;
  /**
   * Wait for the run's next settlement: its report, or the stop that ends it.
   * One promise per settlement; a caller that wants the next turn's outcome
   * asks again after applying this one.
   */
  watch(): Promise<SubagentExitOutcome>;
  stop(graceMs: number): Promise<boolean>;
  /**
   * Stop watching. The watch is over for the caller — the outcome is left as it
   * stands, and the pane, process, and artifacts are untouched.
   */
  detach(): void;
  abandon(): void;
}

/** Tunables for a ProcessSupervisorEngine. All optional; defaults are production-shaped. */
export interface ProcessSupervisorOptions {
  /** Report poll interval (ms). Default 2000. */
  pollMs?: number;
  /**
   * Ask this run's process to exit and confirm it is gone. Production wires the
   * harness's stop sequence through the active pane, then the multiplexer's
   * registry check; the default waits on the host alone, for callers with no
   * harness to ask.
   */
  stopProcess?: (ref: AgentHostRef, timeoutMs: number) => Promise<boolean>;
  /** Who stop() represents; the stopped outcome carries it. Default "user". */
  stopInitiator?: StopInitiator;
}

const DEFAULT_POLL_MS = 2_000;

/** A promise with its resolver, for a cell that is filled in exactly once. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  // The executor runs synchronously, so the resolver exists before the promise leaves this call.
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * Lifecycle of one run as this multiplexer sees it: idle -> watching -> ended. A
 * watching run carries the host address it polls, so "watching without a host"
 * is unrepresentable and no caller has to re-check for it. Ended means the
 * loop is gone and nothing further will settle.
 */
type SupervisorPhase =
  | { kind: "idle" }
  | { kind: "watching"; ref: AgentHostRef }
  | { kind: "ended" };

/** One turn's settlement cell: the promise watch() handed out, filled by settle(). */
interface ArmedSettlement {
  readonly resolve: (outcome: SubagentExitOutcome) => void;
}

export class ProcessSupervisorEngine implements ProcessSupervisor {
  private readonly pollMs: number;
  private readonly stopInitiator: StopInitiator;
  private readonly stopProcess: (
    ref: AgentHostRef,
    timeoutMs: number,
  ) => Promise<boolean>;

  private phase: SupervisorPhase = { kind: "idle" };
  /** The settlement watch() is waiting for, when one is armed. */
  private armed: ArmedSettlement | null = null;
  /**
   * Settlements decided before a watch asked for them: applying one turn's
   * outcome is asynchronous, so the next turn can settle first.
   */
  private pending: SubagentExitOutcome[] = [];
  /** The loop starts on the first watch() and runs until a stop or detach. */
  private started = false;
  /** watch() on a run that ended without a settlement: nothing will ever fill it. */
  private readonly never = new Promise<SubagentExitOutcome>(() => {});
  /** Ends the loop's wait; set only while the loop sleeps between polls. */
  private wakeLoop: (() => void) | null = null;
  /** The last report confirmed stable and handed on. */
  private delivered: DeliverableReport | null = null;
  /** A report seen once; a report still being written is not final. */
  private held: DeliverableReport | null = null;
  private watchStartedAt = 0;

  constructor(
    private readonly host: AgentHost,
    private readonly deliverable: DeliverableSource,
    options: ProcessSupervisorOptions = {},
  ) {
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.stopInitiator = options.stopInitiator ?? "user";
    this.stopProcess =
      options.stopProcess ??
      ((ref, timeoutMs) => host.waitUntilGone(ref, { timeoutMs }));
  }

  /**
   * Launch pi into the caller's pane (never created or closed here). Returns on
   * spawn acceptance, not registry presence. One launch per instance; a failed
   * launch reverts to idle so the caller may retry.
   */
  async start(plan: SubagentLaunchPlan, ref: AgentHostRef): Promise<void> {
    if (this.phase.kind !== "idle") {
      throw new Error(
        "ProcessSupervisor.start() may launch once per supervisor — create a fresh instance per attempt",
      );
    }
    this.phase = { kind: "watching", ref };
    try {
      await this.host.start(ref, {
        name: plan.name ?? "subagent",
        piArgs: plan.piArgs,
        agentMultiplexerKind: plan.agentMultiplexerKind,
      });
    } catch (err) {
      // A failed launch is not a run: revert so the caller may retry, unless
      // something settled the run while the launch was in flight.
      if (this.isWatching()) this.phase = { kind: "idle" };
      throw err;
    }
  }

  /**
   * Bind an already-spawned run without launching. One adoption per instance —
   * revive with a fresh multiplexer. Throws when this instance is not idle.
   */
  adopt(ref: AgentHostRef): void {
    if (this.phase.kind !== "idle") {
      throw new Error(
        "ProcessSupervisor.adopt() supervises one run per supervisor — create a fresh instance per attempt",
      );
    }
    this.phase = { kind: "watching", ref };
    log.debug("adopted", {
      paneId: ref.paneId,
      pollMs: this.pollMs,
      stopInitiator: this.stopInitiator,
    });
  }

  /**
   * Wait for the run's next settlement: its report or a stop. Rejects when the
   * supervisor was never started, or when a settlement is already awaited.
   * The run's single loop polls it, so a host round trip slower than the
   * interval cannot stack observations.
   *
   * An adopted run's existing report is news like any other, and is not treated as
   * already delivered: a record survives as `running` only when no settlement —
   * which is what delivers a report — ever happened for it (see `adopt`).
   */
  watch(): Promise<SubagentExitOutcome> {
    const queued = this.pending.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    switch (this.phase.kind) {
      case "idle":
        return Promise.reject(
          new Error(
            "ProcessSupervisor.watch() requires start() or adopt() first",
          ),
        );
      case "ended":
        // Detached or abandoned with no settlement: nothing will ever settle it.
        return this.never;
      case "watching":
        break;
    }
    if (this.armed !== null) {
      return Promise.reject(
        new Error(
          "ProcessSupervisor.watch() is already waiting for this turn's settlement",
        ),
      );
    }
    const settlement = deferred<SubagentExitOutcome>();
    this.armed = { resolve: settlement.resolve };
    if (!this.started) {
      this.started = true;
      const { ref } = this.phase;
      this.watchStartedAt = performance.now();
      log.debug("started", {
        paneId: ref.paneId,
        pollMs: this.pollMs,
        stopInitiator: this.stopInitiator,
      });
      void this.runLoop().catch((err) => {
        // The loop's own steps absorb their failures; this is a bug worth seeing.
        log.error("poll loop failed", { errorMessage: errorMessage(err) });
      });
    }
    return settlement.promise;
  }

  /**
   * Stop this run: send its harness's stop sequence through the active pane,
   * then wait up to graceMs for the multiplexer to confirm the process is gone.
   * NEVER closes the pane — the worktree removal runs AFTER this returns. True
   * when the process is confirmed gone (including already-gone); always ends a
   * pending watch `stopped`.
   */
  async stop(graceMs: number): Promise<boolean> {
    const phase = this.phase;
    if (phase.kind !== "watching") {
      return false; // nothing live to stop
    }
    const { ref } = phase;
    const stopped = await this.stopProcess(ref, graceMs).catch((err) => {
      log.debug("stop failed", {
        errorMessage: errorMessage(err),
      });
      return false;
    });
    log.debug("stop requested", {
      paneId: ref.paneId,
      graceMs,
      stopped,
      initiator: this.stopInitiator,
    });
    this.settle({ kind: "stopped", initiator: this.stopInitiator });
    // A stopped run is over: nothing written after this belongs to it.
    this.stopPolling("stopped");
    return stopped;
  }

  /**
   * Disposal-only teardown for a discarded parent session: stop polling, leave
   * watch() pending with NO outcome, and leave pane, process, and artifacts
   * untouched. Idempotent; a no-op once finalized.
   */
  abandon(): void {
    this.stopPolling("abandoned");
  }

  /** Stop watching a run the caller has stopped tracking. Idempotent. */
  detach(): void {
    this.stopPolling("detached");
  }

  /**
   * End the poll loop and let the run rest where it is: no settlement is
   * invented, and the pane, process, and artifacts are untouched. A no-op once
   * the loop is gone.
   */
  private stopPolling(event: "stopped" | "detached" | "abandoned"): void {
    const phase = this.phase;
    if (phase.kind !== "watching") return;
    log.debug(event, {
      paneId: phase.ref.paneId,
      pollMs: this.pollMs,
      armed: this.armed !== null,
      pending: this.pending.length,
    });
    this.phase = { kind: "ended" };
    this.endWait();
  }

  /**
   * Record one turn's decision: hand it to the armed watch, or hold it for the
   * next. Decisions are not once-per-supervisor — the run can take another
   * turn, and that turn settles like the first.
   */
  private settle(outcome: SubagentExitOutcome): void {
    if (this.phase.kind !== "watching") return;
    log.debug("settlement decision", {
      ...outcome,
      paneId: this.phase.ref.paneId,
      runDurationMs: this.watchStartedAt
        ? performance.now() - this.watchStartedAt
        : 0,
    });
    const armed = this.armed;
    if (armed !== null) {
      this.armed = null;
      armed.resolve(outcome);
      return;
    }
    this.pending.push(outcome);
  }

  /**
   * The run's one loop: each pass waits out an interval, then polls. It keeps
   * going past settlement, so a later turn settles through the same watch; only
   * a stop or a detach ends the wait.
   */
  private async runLoop(): Promise<void> {
    for (;;) {
      if (!(await this.pauseUntilNextPoll())) return;
      await this.pollOnce();
    }
  }

  /**
   * Wait out one poll interval. False once the watch is over — the one question
   * a suspension point has to ask, and the only place the loop asks it. Unref'd,
   * so a pending poll never holds the process open.
   */
  private pauseUntilNextPoll(): Promise<boolean> {
    if (!this.isWatching()) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.wakeLoop = null;
        resolve(true);
      }, this.pollMs);
      timer.unref();
      this.wakeLoop = () => {
        clearTimeout(timer);
        resolve(false);
      };
    });
  }

  /** End the loop's wait: the watch is over, so no further poll happens. */
  private endWait(): void {
    this.wakeLoop?.();
    this.wakeLoop = null;
  }

  /** One poll: read the run's report, then settle the run or announce a follow-up. */
  private async pollOnce(): Promise<void> {
    const report = await this.readDeliverable();
    // No report yet: keep polling. No watchdog, turn limit, liveness probe, or
    // failed turn ends a run — only a report or an explicit stop does.
    if (report === null || report.content.trim().length === 0) {
      this.held = null;
      return;
    }
    // The deliverable already handed on: those words are with the parent, so a
    // later write that repeats them is not a report. News is the words, never
    // the write — a re-saved report must not arrive twice.
    if (this.delivered !== null && this.delivered.content === report.content) {
      this.held = null;
      return;
    }
    // First sighting or rewrite: hold one poll; a report still being edited is
    // not final.
    if (this.held === null || !sameReport(this.held, report)) {
      this.held = report;
      log.debug("deliverable held for confirmation");
      return;
    }
    this.held = null;
    this.delivered = report;
    this.settle({
      kind: "completed",
      deliverable: report.content,
      mtime: report.mtime,
    });
  }

  /** One artifact read; a failed read is a poll with nothing in it. */
  private async readDeliverable(): Promise<DeliverableReport | null> {
    try {
      return await this.deliverable.readDeliverable();
    } catch (err) {
      log.debug("readDeliverable failed", {
        errorMessage: errorMessage(err),
      });
      return null;
    }
  }

  /** Whether this multiplexer is still watching a run: asked at each transition and at each wait's start. */
  private isWatching(): boolean {
    return this.phase.kind === "watching";
  }
}

/** Whether two reads are the same report: same words, same write. */
function sameReport(a: DeliverableReport, b: DeliverableReport): boolean {
  return a.content === b.content && a.mtime === b.mtime;
}

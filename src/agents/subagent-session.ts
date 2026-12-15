/**
 * subagent-session.ts — One subagent run's lifecycle and spawn projection.
 * Exports SubagentSession, buildAgentSpawn, DISPOSE_QUEUED_MESSAGE.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { createLogger } from "../logger.js";
import {
  resolveMainCheckout,
  worktreeRetentionReason,
} from "../infrastructure/git-client.js";
import {
  getAgentSpawns,
  getHarnessRegistry,
  getPiInstance,
  getSessionCtx,
  getStore,
  getWorktreeMaterialization,
} from "../shell.js";
import {
  subagentResultFileFor,
  subagentSystemFileFor,
  subagentTaskFileFor,
} from "../paths.js";
import {
  removeResultArtifacts,
  removeResultFile,
} from "../subagent/result-artifacts.js";
import {
  createPaneSupervisor,
  type SupervisorTransport,
} from "../subagent/pane-supervisor.js";
import {
  type ProcessSupervisor,
  type ProcessSupervisorOptions,
  type SubagentExitOutcome,
} from "../subagent/supervisor.js";
import type {
  ConcurrencyPools,
  PoolReservation,
} from "../concurrency-pools.js";
import {
  lifecycleResult,
  isLivePhase,
  lifecycleStatus,
  orchestrationOf,
  withoutCues,
  type AgentLaunchState,
  type AgentSpawn,
  type LivePhase,
  type ModelChoice,
  type SpawnConfig,
  type StopInitiator,
  type WorktreeRetentionReason,
} from "../types.js";
import { errorMessage, modelChoiceKey } from "../utils.js";
import {
  provisionOwnedCheckout,
  spawnAgentName,
  type OwnedCheckout,
} from "../spawn/sandbox.js";
import type { AgentHost, AgentHostRef, DeliverOutcome } from "./agent-host.js";
import type {
  AnyHarnessId,
  HarnessContinuation,
  HarnessRunStaging,
  TranscriptExtraKind,
} from "./harness.js";
import {
  engageExecution,
  endExecutionRun,
  placeExecution,
} from "./agent-environment.js";
import {
  exportRunSession,
  renderHandoverTask,
  type HandoverFault,
  type HandoverOutcome,
  type HandoverSourceFault,
  type RunSession,
} from "./handover.js";
import {
  exportWorktreeName,
  handoverExportArtifact,
  type HandoverExportOutcome,
} from "./handover-export.js";
import { buildLaunchPlan, type SubagentLaunchPlan } from "./agent-runner.js";
import {
  abortQueuedRun,
  activateRun,
  createRun,
  disposeLiveRun,
  disposeQueuedRun,
  dropRun,
  enterSettling,
  failStart,
  finishSettling,
  handoverRun,
  observeRunPhase,
  projectLifecycle,
  restoreRun,
  reviveRun,
  startRun,
  type RunArtifacts,
  type RunState,
} from "./run-state.js";
import type { SubagentType } from "./types.js";
import { reviveSettledRun } from "./agent-reviver.js";

export { DISPOSE_QUEUED_MESSAGE } from "./run-state.js";

const log = createLogger("session");

/** Steer verdict; refusals carry the reason. */
export type SteerOutcome =
  | { kind: "delivered" }
  /**
   * The pane took the message, but the run could not be revived, so no second
   * completion message will arrive. Distinct from a refusal: the steer landed.
   */
  | { kind: "delivered-not-revived"; reason: string }
  | { kind: "refused"; reason: string };

export interface SpawnOptions extends SpawnConfig {
  isBackground?: boolean;
  /** Parent abort signal — when aborted, the subagent is also stopped. */
  signal?: AbortSignal;
}

/**
 * Spawn options after the spawn path has resolved the harness the launch uses.
 * Carrying it here keeps admission, a queued drain, a revived turn, and the
 * launch plan on one value instead of resolving the harness again later.
 */
export interface ResolvedSpawnOptions extends SpawnOptions {
  harness: AnyHarnessId;
}

export interface SpawnArgs {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  type: SubagentType;
  prompt: string;
  options: ResolvedSpawnOptions;
}

/** Spawn is born queued and mutated in place; its identity is public API. */
export function buildAgentSpawn(
  args: SpawnArgs,
  promise: Promise<string>,
): AgentSpawn {
  const { type, options } = args;
  const displayBase = {
    type,
    description: options.description,
    taskSlug: options.taskSlug,
    // Stamped rather than copied, so every spawn's record says whether its
    // result is delivered inline or announced later. A reader a reload restored
    // takes that from the record; only this process ever knew the request.
    invocation: {
      ...options.invocation,
      runInBackground: options.isBackground ?? true,
    },
    worktree: options.worktree,
  };
  const lifecycle: AgentSpawn["lifecycle"] = {
    phase: "queued",
    queuedAt: Date.now(),
  };
  const execution: AgentSpawn["execution"] = {
    promise,
    abortController: new AbortController(),
    host: options.hostRef,
    modelKey: modelChoiceKey(options.modelChoice),
    history: [],
  };
  // The two arms are the two kinds of run: a manual one's display is the
  // request's cue-less template, so it holds no wording it could announce.
  const request = options.orchestration;
  switch (request.mode) {
    case "manual":
      return {
        id: "",
        lifecycle,
        execution,
        display: {
          ...displayBase,
          orchestrate: "manual",
          orchestration: withoutCues(request.template),
        },
      };
    case "auto":
      return {
        id: "",
        lifecycle,
        execution,
        display: {
          ...displayBase,
          orchestrate: "auto",
          orchestration: request.template,
        },
      };
  }
}

/**
 * When this run started, for a process that got that far: a queued run, and one
 * that ended without launching, have no start instant to key a session store on.
 */
function startedAtOf(state: RunState): number | undefined {
  if (state.shell === "dropped") return undefined;
  const process = state.process;
  if (process.kind === "queued") return undefined;
  if (process.kind === "settled" && !process.started) return undefined;
  return process.startedAt;
}

/**
 * The args an attached session carries. Nothing here is a launch parameter: an
 * attached run takes no admission and provisions no worktree, and what the
 * session reads later (harness, model key) comes off the spawn.
 * `prompt` is empty because the run it describes was launched by a session that
 * is gone — the task text is not recoverable, and nothing on this path replays it.
 */
function attachArgs(spawn: AgentSpawn, harness: AnyHarnessId): SpawnArgs {
  return {
    pi: getPiInstance(),
    ctx: getSessionCtx(),
    type: spawn.display.type,
    prompt: "",
    options: {
      spawnId: spawn.id,
      description: spawn.display.description,
      taskSlug: spawn.display.taskSlug,
      orchestration: orchestrationOf(spawn),
      worktree: spawn.display.worktree,
      hostRef: spawn.execution.host,
      harness,
    },
  };
}

/** One terminal writer for the completion promise, even when host calls race. */
class CompletionGate {
  private resolve?: (value: string) => void;
  readonly promise: Promise<string>;

  constructor() {
    this.promise = new Promise<string>((resolve) => {
      this.resolve = resolve;
    });
  }

  open(value: string): void {
    const resolve = this.resolve;
    if (!resolve) return;
    this.resolve = undefined;
    resolve(value);
  }
}

export interface SubagentSessionDeps {
  transport: SupervisorTransport;
  /** The pool accountant the run charges and returns capacity through. */
  pools: ConcurrencyPools;
  /**
   * Called once per run end, whatever ended it: the settle pass, a failed
   * start, or a queued abort.
   */
  onRunEnded(spawn: AgentSpawn): void;
  /**
   * A report from a run that already settled: work the recorded result does not
   * carry, reported while the run stays settled.
   */
  onFollowUpResult(spawn: AgentSpawn, deliverable: string): void;
}

interface SubagentSessionOptions {
  id: string;
  args: SpawnArgs;
  deps: SubagentSessionDeps;
  /**
   * The spawn this session supervises, when it was not born here. An attached run
   * already exists in the store with its own identity and state, so the session
   * adopts it instead of building and registering a second one.
   */
  existing?: AgentSpawn;
}

/**
 * Placement ownership across one launch. A started run owns its pane (the
 * pane and process stay alive for stay-alive cleanup), so only a held
 * placement is ever released: start success commits and disarms the launch's
 * single finally, while every pre-start exit still holds and releases once.
 */
type LaunchPlacement =
  | { kind: "none" }
  | { kind: "held"; host: AgentHost; ref: AgentHostRef }
  | { kind: "committed" };

type LaunchFailure = { kind: "none" } | { kind: "failed"; error: unknown };

/**
 * What a launch does about the workspace it runs in. A spawn may provision the
 * owned checkout it was named for; a handover's next run already has one and
 * must never create a second.
 */
type LaunchOrigin = { kind: "spawn" } | { kind: "handover" };

/** What a handover asks one session to do: launch the next run under another harness. */
export interface SessionHandoverRequest {
  readonly harness: AnyHarnessId;
  /** The next run's model and level; absent leaves the harness to choose. */
  readonly modelChoice?: ModelChoice;
  /** Record kinds to quote in the session; absent leaves the transcript default. */
  readonly extras?: readonly TranscriptExtraKind[];
}

/** The one shape a handover or an export that did not happen takes. */
function faulted<F extends HandoverFault>(
  fault: F,
): { kind: "faulted"; fault: F } {
  return { kind: "faulted", fault };
}

/** A started run as a read sees it: the harness that ran it, its pane, and where its checkout is. */
interface StartedRunSource {
  readonly from: AnyHarnessId;
  readonly ref: AgentHostRef;
  readonly cwd: string;
  /**
   * When the run started. A harness whose store names sessions by creation time
   * reads it as a lower bound, so what a read finds cannot predate the run.
   */
  readonly startedAt: number;
}

/** A settled run as a handover reads it. */
interface HandoverSource extends StartedRunSource {
  /** The run that was read, so a revive during the read is noticed. */
  readonly settled: RunState;
}

/** Whether there is a session to read, and at what address. */
type HandoverSourceRead =
  | ({ readonly kind: "ready" } & HandoverSource)
  | { readonly kind: "faulted"; readonly fault: HandoverSourceFault };

/** An export reads any run that started, so it has no settled run to recheck. */
type ExportSourceRead =
  | ({ readonly kind: "ready" } & StartedRunSource)
  | { readonly kind: "faulted"; readonly fault: HandoverSourceFault };

/**
 * Per-run lifecycle. State moves only through commit, which projects the
 * spawn's lifecycle from the run, so the two cannot disagree. The supervisor
 * stays an attachment, not state, so stop can detach it before waiting and
 * its watcher cannot recurse. A settled session revives on steer (see revive
 * below).
 */
export class SubagentSession {
  readonly id: string;
  private readonly args: SpawnArgs;
  private readonly deps: SubagentSessionDeps;
  private readonly gate = new CompletionGate();
  private readonly stableSpawn: AgentSpawn;
  private run: RunState;
  /** The run's launch artifacts; settlement keeps them and a revive resumes them. */
  private launchState?: AgentLaunchState;
  /** Why an owned worktree was kept; only a settled run carries one. */
  private retention?: WorktreeRetentionReason;
  /** Live supervisor attachment: launched, or adopted on revive. */
  private supervisor?: ProcessSupervisor;
  private parentBinding?: { signal: AbortSignal; handler: () => void };

  constructor({ id, args, deps, existing }: SubagentSessionOptions) {
    this.id = id;
    this.args = args;
    this.deps = deps;
    if (existing !== undefined) {
      // A spawn the store already holds is adopted, never built or registered
      // again. Its run state comes from the same record the store was restored
      // from, whether that run is still in flight or already ended.
      const run = restoreRun(existing.lifecycle);
      if (run === undefined) {
        throw new Error(
          `agent ${existing.id}'s recorded lifecycle cannot be restored`,
        );
      }
      this.stableSpawn = existing;
      this.run = run;
      return;
    }
    this.stableSpawn = buildAgentSpawn(args, this.gate.promise);
    this.stableSpawn.id = id;
    const birth = this.stableSpawn.lifecycle;
    // The spawn is born queued, so the run starts from its queued time.
    this.run = createRun(
      birth.phase === "queued" ? birth.queuedAt : Date.now(),
    );
    // Registered before queue/start/settle; leaves only on explicit drop, so
    // the spawn outlives session disposal and stays listed and cleanable.
    getAgentSpawns().add(this.stableSpawn);
    this.bindParentSignal();
  }

  /**
   * Adopt a spawn this session did not create — one a reload restored from the
   * branch or an earlier session of this process left in the store.
   *
   * The run state comes from the recorded lifecycle, so live and ended runs take
   * the same path: an in-flight run's process is already in its pane and gets a
   * supervisor, while an ended run needs only the outcome, harness address and
   * checkout the record carries for a handover, an export or a later steer. A
   * queued run is adopted as queued; there is no launch here to start it.
   * `start()` is never taken on this path: nothing is launched, admitted or
   * provisioned.
   */
  static attach(options: {
    spawn: AgentSpawn;
    harness: AnyHarnessId;
    deps: SubagentSessionDeps;
  }): SubagentSession {
    const { spawn, deps } = options;
    const ref = spawn.execution.host;
    // Only a run still in flight needs a pane to reach it. An ended one has no
    // process, so the absence of a ref says nothing about whether it is attachable.
    if (isLivePhase(spawn.lifecycle.phase) && ref === undefined) {
      throw new Error(
        `agent ${spawn.id} is in flight but names no pane, so it cannot be attached`,
      );
    }

    const session = new SubagentSession({
      id: spawn.id,
      args: attachArgs(spawn, options.harness),
      deps,
      existing: spawn,
    });
    // A nudge this run produces should reach the session that adopted it. A
    // context is not part of a record, so this is the first moment one exists.
    spawn.execution.spawnCtx ??= getSessionCtx();
    // The launch and any retention reason ride the lifecycle. Keeping them on
    // the session's artifacts means a later commit projects the same record back,
    // including on the ended arm.
    session.launchState =
      "launch" in spawn.lifecycle ? spawn.lifecycle.launch : undefined;
    session.retention =
      "worktreeRetentionReason" in spawn.lifecycle
        ? spawn.lifecycle.worktreeRetentionReason
        : undefined;
    if (session.isActive() && ref !== undefined) {
      const supervisor = createPaneSupervisor({
        host: deps.transport.createHost(getPiInstance()),
        resultFile: session.resultFilePath(),
        supervisorOptions: session.supervisorOptions(),
        transport: deps.transport,
      });
      // Adopted, never launched: the pane already holds the run's process.
      supervisor.adopt(ref);
      // No parent binding: the turn that spawned this run is over, so there is
      // no in-flight parent to inherit an interrupt from (see `bindParentSignal`).
      // Already active from construction: attaching publishes no state change
      // the journal would have to drop.
      session.beginWatch(supervisor, session.run);
    }
    return session;
  }

  get spawn(): AgentSpawn {
    return this.stableSpawn;
  }

  get promise(): Promise<string> {
    return this.gate.promise;
  }

  isQueued(): boolean {
    return this.run.shell === "held" && this.run.process.kind === "queued";
  }
  isLaunching(): boolean {
    return (
      this.run.shell !== "dropped" && this.run.process.kind === "launching"
    );
  }
  isActive(): boolean {
    return this.run.shell !== "dropped" && this.run.process.kind === "active";
  }
  /**
   * A run whose terminal is decided is settled, even while the settle pass
   * still runs its probes: steer observes this, so a message landing mid-pass
   * delivers with settled semantics and revives the next turn.
   */
  isSettled(): boolean {
    return (
      this.run.shell === "held" &&
      (this.run.process.kind === "settling" ||
        this.run.process.kind === "settled")
    );
  }

  /**
   * Take the watchdog's reading of this run. The phase is derived state, so it
   * lands through the one writer like any other move, and a run that is not
   * active — still launching, already settling, disposed, dropped — takes no
   * reading. A settled run resumes as a continued turn; the sweep reports a
   * live reading only after it has seen the settled pane quiet.
   */
  observePhase(phase: LivePhase): void {
    const next = observeRunPhase(this.run, phase);
    if (next !== this.run) this.commit(next);
  }

  /**
   * The run's one writer: move the state, then project the spawn's lifecycle
   * from it, so a reader can never see the spawn disagree with the run. The
   * projection is what the store publishes, and every mutation a record
   * carries — placement, harness, worktree, retention — is followed by a
   * commit, so one publish here keeps the session's mirror in step.
   */
  private commit(next: RunState): void {
    this.run = next;
    this.spawn.lifecycle = projectLifecycle(next, this.artifacts);
    getAgentSpawns().save(this.spawn);
  }

  /**
   * The harness that occupies this run's pane. Recorded before its prepare runs, so
   * it is the one that must tear that state down — and the only one a revived,
   * attached, or handed-over run has, since its launch options belong to a session
   * that may not be this one.
   */
  private harnessId(): AnyHarnessId | undefined {
    return this.spawn.execution.harness ?? this.args.options.harness;
  }

  /** What the projection reads off the session: the launch this run produced and the retention reason it recorded. */
  private get artifacts(): RunArtifacts {
    return { launch: this.launchState, retention: this.retention };
  }

  /** Project the run before the async launch; a spawn that is not queued takes no pool. */
  start(reservation?: PoolReservation): void {
    if (!this.isQueued()) return;
    if (reservation) this.deps.pools.reserve(this.id, reservation);
    this.commit(startRun(this.run, Date.now()));
    void this.launch();
  }

  rollbackStart(): void {
    this.commit(dropRun(this.run, this.artifacts));
    this.detachParentBinding();
    this.gate.open("");
  }

  settleStartFailure(err: unknown): void {
    this.commit(failStart(this.run, errorMessage(err), Date.now()));
    this.detachParentBinding();
    this.gate.open("");
    this.deps.onRunEnded(this.spawn);
  }

  /**
   * Send a message to the agent's pane. Steering a settled session revives it:
   * a fresh supervisor adopts the same host and settles the run again.
   */
  async steer(message: string): Promise<SteerOutcome> {
    if (this.isQueued()) {
      return {
        kind: "refused",
        reason: `agent ${this.id} is queued — it has no pane yet, so it cannot receive a message. Wait for a concurrency slot (or stop it).`,
      };
    }
    const ref = this.spawn.execution.host;
    if (!ref) {
      // A missing host ref means different things along a run's life, so name
      // the one this is rather than blaming cleanup every time.
      const reason = this.isLaunching()
        ? `agent ${this.id} is still starting up — its pane does not exist yet, so it cannot receive a message. Retry in a moment.`
        : this.spawn.lifecycle.phase === "never-started"
          ? `agent ${this.id} never started, so it has no pane and there is nobody to receive the message.`
          : `agent ${this.id} has no pane (it was cleaned up), so there is nobody to receive the message.`;
      return { kind: "refused", reason };
    }
    // Snapshot settlement up front: the message delivers as the run was.
    const wasSettled = this.isSettled();
    // A delivered message revives a settled run, and that next run must not
    // inherit the abort a stop left on the run it replaces.
    if (wasSettled) this.renewAbortController();
    // The harness owns how its process takes input; this is the only steer
    // route, so nothing here knows a pane command or a TUI's submit key. Read off
    // the spawn: it is the harness that actually occupies the pane, which a
    // restored or handed-over run kept while this session's options never saw it.
    const harnessId = this.harnessId();
    const harness =
      harnessId === undefined ? undefined : getHarnessRegistry().get(harnessId);
    if (!harness) {
      return {
        kind: "refused",
        reason: `agent ${this.id} runs harness "${harnessId ?? "unknown"}", which this session has not registered, so there is no route to send a message.`,
      };
    }
    let submit: DeliverOutcome;
    try {
      submit = await harness.steer({
        pi: this.args.pi,
        pane: this.deps.transport.createPane(getPiInstance()),
        paneId: ref.paneId,
        message,
        signal: this.spawn.execution.abortController.signal,
        staged: this.stagedPaths(),
      });
    } catch (error) {
      submit = { kind: "not-submitted", detail: errorMessage(error) };
    }
    if (submit.kind === "not-submitted") {
      return {
        kind: "refused",
        reason: `the message could not be delivered to agent ${this.id} — ${submit.detail}`,
      };
    }
    if (wasSettled) {
      // The message is in the pane from here on, so a revive that throws is
      // reported, not thrown: the steer landed and only the second turn's
      // watch is missing.
      try {
        this.revive(ref);
      } catch (error) {
        return {
          kind: "delivered-not-revived",
          reason: `the message reached its pane, but the agent could not be revived: ${errorMessage(error)}. No completion message will arrive — read the pane for the result.`,
        };
      }
    }
    return { kind: "delivered" };
  }

  /**
   * Return a settled run to the active lifecycle. Artifact policy (result-dir
   * recreation, stale-report removal) and adoption live in agent-reviver.ts;
   * the spawn's state resets here, in the attach seam, so the run stays its
   * only writer. See agent-reviver.ts for the pane guardrails.
   */
  private revive(ref: AgentHostRef): void {
    reviveSettledRun({
      spawn: this.spawn,
      hostRef: ref,
      transport: this.deps.transport,
      supervisorOptions: this.supervisorOptions(),
      attachSupervisor: (supervisor, launch) => {
        // A revived turn is a live process again, so it takes the same pools the
        // first turn held. It has not settled yet: no report, no retention reason.
        this.launchState = launch;
        this.retention = undefined;
        this.beginWatch(supervisor, reviveRun(this.run, Date.now()));
      },
      rebindParentSignal: () => this.bindParentSignal(),
    });
  }

  /**
   * Take a live process under watch: adopt it, take its pools back, and settle
   * into the detached-but-watching run the supervisor reports through.
   *
   * The one tail both entry points share — a revived turn and an agent this
   * session attached after a reload. Both are live processes in existing panes
   * that no launch will produce, and both are here for the same reason: a run
   * that survives without a session watching it can never report again.
   *
   * The supervisor watches through `applySupervisorOutcome`, so whatever settles
   * it — its own report, or a stop that reaches its pane — lands in this session's
   * settle pass and, from there, in the journal.
   */
  private beginWatch(supervisor: ProcessSupervisor, next: RunState): void {
    // A *different* supervisor's watch has done its job; this run's reports are the
    // new one's to find. A launch arrives holding the supervisor it just started,
    // so detaching unconditionally would end the watch this call is about to arm.
    if (this.supervisor !== supervisor) this.supervisor?.detach();
    // A live process again, so it takes the pools a launched run would hold: its
    // model's, its provider's, its harness's, and the global limit. A revive or an
    // attach is not an admission, so the run cannot wait for room and may pass a
    // limit; a launch already took its slots, and reacquiring is a no-op there.
    this.deps.pools.reacquire(this.id, {
      harness: this.harnessId() ?? this.args.options.harness,
      modelKey: this.spawn.execution.modelKey,
    });
    this.supervisor = supervisor;
    // A launch and a revive move the run; an attach arrives already active, and
    // committing an unchanged state would publish a no-op the journal has to drop.
    if (next !== this.run) this.commit(next);
    void this.watchTurns(supervisor).catch((error: unknown) => {
      // A watch that never starts (a second one on a spent supervisor, a
      // detached run) leaves this run unsettled with nothing coming. Say so
      // rather than let the rejection escape the event loop unhandled.
      log.warn("run watch failed", {
        spawnId: this.id,
        detail: errorMessage(error),
      });
    });
  }

  /**
   * Consume the supervisor's settlements, one turn at a time. A report settles
   * the turn it ends; the next report — a rewritten deliverable or a genuinely
   * later turn — settles the run again. The loop ends when the watch names a
   * different supervisor (a revive replaced this one) or the run stops.
   */
  private async watchTurns(supervisor: ProcessSupervisor): Promise<void> {
    while (this.supervisor === supervisor) {
      const outcome = await supervisor.watch();
      await this.applySupervisorOutcome(supervisor, outcome);
      if (outcome.kind === "stopped") return;
    }
  }

  async abort(initiator?: StopInitiator): Promise<boolean> {
    const stopIssued = this.isLaunching() || this.isActive();
    const run = this.run;
    log.debug("abort requested", {
      initiator,
      process: run.shell === "dropped" ? "dropped" : run.process.kind,
      shell: run.shell,
      stopIssued,
    });
    if (this.isQueued()) {
      this.deps.pools.cancelQueued(this.id);
      this.commit(abortQueuedRun(this.run, initiator ?? "agent", Date.now()));
      this.detachParentBinding();
      this.gate.open("");
      this.deps.onRunEnded(this.spawn);
      return true;
    }
    if (!this.isLaunching() && !this.isActive()) return false;
    this.spawn.execution.abortController.abort();
    await this.stopPaneProcess();
    // Re-read the run after the stop: disposal may have moved it meanwhile.
    if (!this.isLaunching() && !this.isActive()) return false;
    this.commit(
      enterSettling(
        this.run,
        { kind: "stopped", initiator: initiator ?? "agent" },
        Date.now(),
      ),
    );
    await this.settle(false);
    return true;
  }

  /**
   * The harness, its address, the start it earned, and the checkout a read reads
   * from, for a run that engaged them. A run that never started engaged none.
   */
  private readTarget():
    | ({ readonly kind: "ready" } & StartedRunSource)
    | { readonly kind: "faulted"; readonly fault: HandoverSourceFault } {
    const from = this.spawn.execution.harness;
    const ref = this.spawn.execution.host;
    const startedAt = startedAtOf(this.run);
    if (from === undefined || ref === undefined || startedAt === undefined) {
      return faulted({ kind: "never-started" });
    }
    return {
      kind: "ready",
      from,
      ref,
      cwd: this.args.options.worktree?.path ?? this.args.ctx.cwd,
      startedAt,
    };
  }

  /**
   * The run a handover would read, or the fault saying there is nothing to
   * read: only a settled run that started and holds an address has a session
   * a handover may replace.
   */
  private handoverSource(): HandoverSourceRead {
    const settled = this.run;
    // A run settled before it started (stopped or failed while queued) never
    // engaged an environment, so the check below is what reports it.
    if (settled.shell !== "held" || settled.process.kind !== "settled") {
      return faulted({
        kind: "agent-not-settled",
        status: lifecycleStatus(this.spawn.lifecycle),
      });
    }
    if (!settled.process.started) return faulted({ kind: "never-started" });
    const target = this.readTarget();
    if (target.kind === "faulted") return target;
    return { ...target, settled };
  }

  /**
   * The run an export would read, or the fault saying there is nothing to
   * read. Every started run is exportable: its harness writes the session it
   * reads while the run is still working, and an export only snapshots text.
   */
  private exportSource(): ExportSourceRead {
    const run = this.run;
    // A dropped or disposed run is no longer this session's to read.
    if (run.shell !== "held") {
      return faulted({
        kind: "agent-not-settled",
        status: lifecycleStatus(this.spawn.lifecycle),
      });
    }
    // Queued, or settled before it started: no harness ever ran, so no session.
    if (
      run.process.kind === "queued" ||
      (run.process.kind === "settled" && !run.process.started)
    ) {
      return faulted({ kind: "never-started" });
    }
    return this.readTarget();
  }

  /**
   * The session the next run continues, under the name the harness that ran it
   * gives it: the id it exported and the environment that run resolved for its
   * own store, read while its process can still answer. A harness that keeps no
   * environment the extension needs answers none, and the continuation carries
   * none; a read that fails refuses the handover before anything is stopped.
   */
  private async continuation(
    from: AnyHarnessId,
    paneId: string,
    cwd: string,
    sessionId: string,
  ): Promise<HarnessContinuation> {
    const readEnv = getHarnessRegistry().get(from)?.readEnv;
    if (readEnv === undefined) return { sessionId, env: {} };
    return {
      sessionId,
      env: await readEnv({
        pi: this.args.pi,
        subagentId: this.id,
        paneId,
        cwd,
        staged: this.stagedPaths(),
      }),
    };
  }

  /** The run's staging paths, named by every harness request that survives a reload. */
  private stagedPaths(): HarnessRunStaging {
    return {
      systemPromptFile: subagentSystemFileFor(this.id),
      taskFile: subagentTaskFileFor(this.id),
      resultFile: subagentResultFileFor(this.id),
    };
  }

  /**
   * Read one run's session through the harness that ran it, applying the
   * configured loss policy and carrying the kinds the caller asked for.
   * Nothing is stopped or written.
   */
  private async readRunSession(
    source: StartedRunSource,
    extras: readonly TranscriptExtraKind[] = [],
  ): Promise<RunSession> {
    return await exportRunSession(
      getHarnessRegistry(),
      source.from,
      {
        pi: this.args.pi,
        subagentId: this.id,
        paneId: source.ref.paneId,
        cwd: source.cwd,
        startedAt: source.startedAt,
        staged: this.stagedPaths(),
      },
      {
        maxExcludedRatio: getStore().agent.handoverMaxExcludedRatio,
        extras,
      },
    );
  }

  /**
   * The task a handover hands forward — launched into the next run or written
   * to a file: the ended run's session, quoted, with the chain that led to it.
   */
  private handoverTask(
    source: StartedRunSource,
    sessionId: string,
    session: string,
  ): string {
    return renderHandoverTask({
      taskSlug: this.spawn.display.taskSlug,
      sourceName: getHarnessRegistry().displayName(source.from),
      previous: this.spawn.execution.history.map(
        ({ harness, sessionId: previous }) => ({
          harness,
          sessionId: previous,
        }),
      ),
      current: { harness: source.from, sessionId },
      session,
    });
  }

  /**
   * Hand the environment to the next run of the same spawn, under another
   * harness. Gated on a settled run — a handover reads a finished session and
   * then replaces the run that produced it — and refused as a capability gap
   * when the source harness cannot export its own session. The next run is an
   * ordinary launch: the same checkout, the same staging directory, a new pane.
   */
  async handover(request: SessionHandoverRequest): Promise<HandoverOutcome> {
    const source = this.handoverSource();
    if (source.kind === "faulted") return source;
    const { from, ref, cwd, settled } = source;

    // Export before stopping: a harness that cannot export its session must
    // change nothing at all, so the capability is the first question asked.
    const exported = await this.readRunSession(source, request.extras);
    if (exported.kind === "faulted") return exported;
    // A steer may have revived the run while its session was exported; that
    // session is no longer finished, so this handover no longer applies.
    if (this.run !== settled) {
      return faulted({
        kind: "agent-not-settled",
        status: lifecycleStatus(this.spawn.lifecycle),
      });
    }
    let continuation: HarnessContinuation;
    try {
      continuation = await this.continuation(
        from,
        ref.paneId,
        cwd,
        exported.sessionId,
      );
    } catch (error) {
      return faulted({
        kind: "session-export-failed",
        harness: from,
        detail: `the run's own environment could not be read back: ${errorMessage(error)}`,
      });
    }

    // A settled run's process may still be alive, and launching the next
    // harness anyway would put two agents in one checkout.
    let stopped: boolean;
    try {
      stopped = await this.stopHarnessProcess(ref, 12_000);
    } catch (error) {
      return faulted({ kind: "stop-failed", detail: errorMessage(error) });
    }
    if (!stopped) {
      return faulted({
        kind: "stop-failed",
        detail: "the source process did not confirm it was gone",
      });
    }
    // The old process is gone, so its watch has nothing left to report: a
    // follow-up would belong to the run that just ended.
    this.supervisor?.detach();
    this.supervisor = undefined;

    try {
      await getHarnessRegistry().require(from).teardown({
        pi: this.args.pi,
        paneId: ref.paneId,
        cwd,
        subagentId: this.id,
      });
    } catch (error) {
      return faulted({
        kind: "launch-failed",
        detail: `source harness teardown failed: ${errorMessage(error)}`,
      });
    }

    // The ended run's report is still on disk; the next run must settle on its
    // own (a revive resets the same file for the same reason).
    removeResultFile(this.resultFilePath());
    const task = this.handoverTask(
      source,
      exported.sessionId,
      exported.session,
    );

    endExecutionRun(this.spawn.execution, {
      harness: from,
      host: ref,
      cwd,
      sessionId: exported.sessionId,
      startedAt: source.startedAt,
      endedAt: Date.now(),
    });
    this.args.prompt = task;
    this.args.options.harness = request.harness;
    this.args.options.modelChoice = request.modelChoice;
    this.launchState = undefined;
    this.retention = undefined;
    // A handover is not an admission, like a revive: the ended run released
    // its slots, and the next one takes them back before it launches.
    this.deps.pools.reacquire(this.id, {
      harness: request.harness,
      modelKey: modelChoiceKey(request.modelChoice),
    });
    this.commit(handoverRun(this.run, Date.now()));
    // The next run belongs to the same spawn, so it answers to the same parent:
    // an abort must stop it as it would stop a revive. The controller that
    // stopped the ended run is spent; this run starts with its own.
    this.renewAbortController();
    this.bindParentSignal();
    await this.launch({ kind: "handover" }, continuation);
    if (!this.isActive()) {
      const lifecycle = this.spawn.lifecycle;
      return faulted({
        kind: "launch-failed",
        detail:
          lifecycle.phase === "settled" && lifecycle.status === "error"
            ? lifecycle.error
            : "the next run did not start",
      });
    }
    return {
      kind: "handed-over",
      from,
      to: request.harness,
      ...(exported.loss === undefined ? {} : { loss: exported.loss }),
    };
  }

  /**
   * The handover artifact for this run without handing it over: the session is
   * read and the next run's task rendered, and nothing is stopped, archived,
   * or launched. The run may still be working; the read snapshots what its
   * harness has written so far. Writing it to disk belongs to the caller.
   */
  async exportHandover(
    extras: readonly TranscriptExtraKind[] = [],
  ): Promise<HandoverExportOutcome> {
    const source = this.exportSource();
    if (source.kind === "faulted") return source;
    const exported = await this.readRunSession(source, extras);
    if (exported.kind === "faulted") return exported;
    return handoverExportArtifact({
      worktree: exportWorktreeName(this.spawn.display.worktree, this.spawn.id),
      harness: source.from,
      sessionId: exported.sessionId,
      text: this.handoverTask(source, exported.sessionId, exported.session),
      ...(exported.loss === undefined ? {} : { loss: exported.loss }),
    });
  }

  /**
   * Unblock awaiters without touching the pane, and let the run's artifacts go:
   * a dropped spawn has no reporters left, so its result directory is removed.
   */
  drop(): void {
    this.commit(dropRun(this.run, this.artifacts));
    // The report watch outlives settlement, so dropping the spawn is what ends
    // it; only a run whose removal is confirmed lets go of its artifacts.
    this.supervisor?.detach();
    this.supervisor = undefined;
    removeResultArtifacts(this.resultFilePath());
    this.detachParentBinding();
    this.gate.open("");
  }

  /** Parent disposal does not stop independent panes or report completion. */
  settleForDispose(): void {
    if (this.isQueued()) {
      this.commit(disposeQueuedRun(this.run, Date.now()));
      this.gate.open("");
    } else if (this.isLaunching() || this.isActive()) {
      this.commit(disposeLiveRun(this.run));
      this.gate.open("");
    }
    // Disposal stops tracking only: abandon the poll loop, leave pane and process alive.
    this.supervisor?.abandon();
    this.supervisor = undefined;
    this.detachParentBinding();
  }

  private async launch(
    origin: LaunchOrigin = { kind: "spawn" },
    continuation?: HarnessContinuation,
  ): Promise<void> {
    let placement: LaunchPlacement = { kind: "none" };
    let failure: LaunchFailure = { kind: "none" };
    const teardownSafety = { confirmed: true };
    // The cwd a harness teardown needs if the launch fails past the plan; a
    // failure before the plan leaves it undefined, and no harness is recorded.
    let launchCwd: string | undefined;
    try {
      const host = this.deps.transport.createHost(this.args.pi);
      const pane = this.deps.transport.createPane(this.args.pi);
      const { pi, ctx, type, prompt, options } = this.args;
      // An owned checkout is provisioned here, once the run holds a slot: a
      // queued run must not hold a worktree or a pane. A caller that already
      // provisioned one (the spawn wizard) passes its own hostRef.
      // The wizard's placement belongs to the launch that provisioned it: a
      // handover's run addresses a pane of its own, never the one it ends.
      let ref = origin.kind === "spawn" ? options.hostRef : undefined;
      if (
        origin.kind === "spawn" &&
        !ref &&
        options.worktree?.kind === "owned"
      ) {
        let checkout: OwnedCheckout;
        try {
          checkout = await provisionOwnedCheckout({
            pi,
            host,
            parentCwd: ctx.cwd,
            spawnId: this.spawn.id,
            agentType: type,
            taskSlug: options.taskSlug,
            worktreeRoot: getStore().agent.worktreeRoot,
            branchPrefix: getStore().agent.worktreePrefix,
            base: options.worktree.base,
            materialization: getWorktreeMaterialization(),
            notify: (message, kind) => ctx.ui.notify(message, kind),
          });
        } catch (err) {
          // Allocation unwound itself: no checkout exists, so the failed settle
          // must not name one.
          options.worktree = undefined;
          this.spawn.display.worktree = undefined;
          throw err;
        }
        // The fallback has no checkout: the run starts in the parent cwd like
        // any non-repo run, and the launch opens its own pane.
        options.worktree =
          checkout.kind === "owned"
            ? { kind: "owned", ...checkout.worktree }
            : undefined;
        this.spawn.display.worktree = options.worktree;
        ref = checkout.kind === "owned" ? checkout.hostRef : undefined;
      }
      const agentName = spawnAgentName(
        options.worktree === undefined
          ? {
              kind: "parent-cwd",
              type,
              taskSlug: options.taskSlug,
              id: this.id,
              prefix: getStore().agent.worktreePrefix,
            }
          : { kind: "checkout", branch: options.worktree.branch },
      );
      const plan: SubagentLaunchPlan = await buildLaunchPlan(
        pi,
        ctx,
        type,
        prompt,
        {
          agentId: this.id,
          harness: options.harness,
          modelChoice: options.modelChoice,
          fork: options.fork,
          cwd: options.worktree?.path,
          projectTrusted: options.projectTrusted,
          description: options.description,
          ...(continuation === undefined ? {} : { continuation }),
          worktree: options.worktree,
          agentGuidance: options.orchestration.template.guidance,
          orchestrate: options.orchestration.mode,
        },
      );
      const launch: AgentLaunchState = { resultFile: plan.launch.resultFile };
      this.launchState = launch;
      launchCwd = plan.cwd;
      const harnesses = getHarnessRegistry();
      const harness = harnesses.require(plan.harness);
      if (!ref) {
        const worktree = options.worktree;
        ref = await host.hostAt({
          unit: "pane",
          cwd: plan.cwd,
          label: options.taskSlug ?? type,
          name: agentName,
          ...(worktree === undefined
            ? {}
            : {
                checkout: {
                  path: worktree.path,
                  repoCwd: await resolveMainCheckout(pi, worktree.path),
                  branch: worktree.branch,
                },
              }),
        });
      }
      placement = { kind: "held", host, ref };
      if (!this.isLaunching()) return;
      placeExecution(this.spawn.execution, ref);
      // Recorded before prepare: cleanup and a failed launch read it to tear
      // this harness's pane state down, regardless of later config changes.
      engageExecution(this.spawn.execution, plan.harness);
      // The pane exists now, so the harness can bring it into its launch state.
      await harness.prepare({
        pi,
        pane,
        paneId: ref.paneId,
        cwd: plan.cwd,
        launch: plan.launch,
        config: harnesses.config(plan.harness),
      });
      const supervisor = createPaneSupervisor({
        host,
        resultFile: launch.resultFile,
        supervisorOptions: this.supervisorOptions(),
        transport: this.deps.transport,
      });
      this.supervisor = supervisor;
      await supervisor.start(
        {
          // The address resolved which agent name is free in this pane; the
          // base name (a checkout's branch) is shared by every agent there and
          // is only what the multiplexer was asked to disambiguate.
          name: ref.name,
          cwd: plan.cwd,
          piArgs: plan.piArgs,
          agentMultiplexerKind: harness.agentMultiplexerKind,
          taskSlug: options.taskSlug,
        },
        ref,
      );
      if (!this.isLaunching() || this.launchAborted()) return;
      if (harness.postStart) {
        try {
          await harness.postStart({
            pi,
            pane,
            paneId: ref.paneId,
            cwd: plan.cwd,
            launch: plan.launch,
            config: harnesses.config(plan.harness),
            signal: this.spawn.execution.abortController.signal,
          });
        } catch (error) {
          if (!this.launchAborted()) {
            teardownSafety.confirmed = await supervisor.stop(2_000);
            if (!teardownSafety.confirmed) placement = { kind: "committed" };
          }
          throw error;
        }
      }
      placement = { kind: "committed" };
      if (!this.isLaunching() || this.launchAborted()) return;
      // The one place a watch is armed, shared with revive and attach. A launch is
      // the only caller whose supervisor has never watched before, which is why
      // `beginWatch` detaches whatever it replaces.
      this.beginWatch(supervisor, activateRun(this.run));
    } catch (err) {
      failure = { kind: "failed", error: err };
    } finally {
      if (placement.kind === "held")
        await placement.host
          .release(placement.ref, "placement")
          .catch(() => {});
    }
    if (failure.kind === "failed" && this.isLaunching()) {
      // Best-effort: a failed teardown is logged, never allowed to mask the
      // launch error that caused it.
      const harnessId = this.spawn.execution.harness;
      if (harnessId !== undefined && teardownSafety.confirmed) {
        try {
          await getHarnessRegistry()
            .require(harnessId)
            .teardown({
              pi: this.args.pi,
              paneId: this.spawn.execution.host?.paneId ?? null,
              cwd: launchCwd ?? null,
              subagentId: this.spawn.id,
            });
        } catch (error) {
          log.warn("harness teardown failed after a failed launch", {
            spawnId: this.spawn.id,
            harness: harnessId,
            error: errorMessage(error),
          });
        }
      }
      this.commit(
        enterSettling(
          this.run,
          { kind: "failed", error: errorMessage(failure.error) },
          Date.now(),
        ),
      );
      await this.settle(false);
    }
  }

  private launchAborted(): boolean {
    return this.spawn.execution.abortController.signal.aborted;
  }

  /**
   * The controller belongs to the run that is launching or active, not to the
   * spawn: a stop aborts the one it ended, and nothing a later run launches may
   * start already aborted.
   */
  private renewAbortController(): void {
    this.spawn.execution.abortController = new AbortController();
  }

  /** Report-only: poll for the report; no liveness or turn policy. */
  private supervisorOptions(): ProcessSupervisorOptions {
    return {
      stopInitiator: "agent",
      stopProcess: (ref, timeoutMs) => this.stopHarnessProcess(ref, timeoutMs),
    };
  }

  /**
   * Record that the parent has been shown the report written at `mtime`, so a
   * start can tell which writes it has not seen. The launch carries the stamp,
   * and a revive or handover starts a new launch on a fresh file.
   */
  private rememberReport(mtime: number): void {
    if (this.launchState === undefined) return;
    this.launchState = { ...this.launchState, reportDeliveredAt: mtime };
  }

  /**
   * Ask the run's harness to exit through the session's active pane, then let
   * the multiplexer confirm the process is gone. A harness stop that fails is
   * best effort, exactly like a TUI keypress that does not land: the caller
   * acts on the confirmation, never on the keypress.
   */
  private async stopHarnessProcess(
    ref: AgentHostRef,
    timeoutMs: number,
  ): Promise<boolean> {
    const harnessId = this.spawn.execution.harness ?? this.args.options.harness;
    try {
      await getHarnessRegistry()
        .require(harnessId)
        .stop({
          pi: this.args.pi,
          pane: this.deps.transport.createPane(this.args.pi),
          paneId: ref.paneId,
          staged: this.stagedPaths(),
        });
    } catch (err) {
      // A stop key can race the TUI exiting on its own; the confirmation, not
      // the keypress, is what decides whether the stop succeeded.
      log.debug("harness stop failed", {
        harness: harnessId,
        paneId: ref.paneId,
        detail: errorMessage(err),
      });
    }
    return this.deps.transport
      .createHost(this.args.pi)
      .waitUntilGone(ref, { timeoutMs });
  }

  /** Where the run's result artifacts live; a run that never launched still reserves the path. */
  private resultFilePath(): string {
    return this.launchState?.resultFile ?? subagentResultFileFor(this.id);
  }

  private async applySupervisorOutcome(
    supervisor: ProcessSupervisor,
    outcome: SubagentExitOutcome,
  ): Promise<void> {
    if (this.supervisor !== supervisor || this.run.shell !== "held") return;
    log.debug("outcome mapped", {
      kind: outcome.kind,
    });
    switch (outcome.kind) {
      case "completed": {
        const process = this.run.process;
        if (process.kind === "settled" && !process.started) return;
        if (
          process.kind !== "launching" &&
          process.kind !== "active" &&
          process.kind !== "settled"
        ) {
          return;
        }
        // A settled run, or a turn the sweep continued from one, rewrites the
        // outcome that turn already published: the parent hears a follow-up,
        // not a second completion. A launched or revived turn is a new
        // settlement and announces like the first.
        const revised =
          process.kind === "settled" ||
          (process.kind === "active" && process.turn.kind === "continued");
        // Stamped before the settling commit, which is what publishes it.
        this.rememberReport(outcome.mtime);
        this.commit(
          enterSettling(
            this.run,
            { kind: "completed", result: outcome.deliverable || "" },
            Date.now(),
          ),
        );
        await this.settle(revised);
        return;
      }
      case "stopped":
        await this.abort(outcome.initiator);
    }
  }

  private async stopPaneProcess(): Promise<void> {
    const supervisor = this.supervisor;
    if (supervisor) {
      this.supervisor = undefined;
      await supervisor.stop(2_000);
      return;
    }
    const ref = this.spawn.execution.host;
    if (!ref) return;
    await this.stopHarnessProcess(ref, 12_000);
  }

  /**
   * Settle passes serialize: a revive can move the run out of settling while
   * a pass still awaits its probes, and the revived run settles through this
   * same method. Chained, never concurrent — a second settlement waits for
   * the in-flight pass instead of doubling its effects or racing its writes.
   */
  private settleChain: Promise<void> = Promise.resolve();

  private async settle(revised: boolean): Promise<void> {
    if (this.run.shell !== "held" || this.run.process.kind !== "settling")
      return;
    const previous = this.settleChain;
    let done!: () => void;
    const current = new Promise<void>((resolve) => {
      done = resolve;
    });
    this.settleChain = current;
    await previous;
    try {
      await this.runSettlePass(revised);
    } finally {
      done();
    }
  }

  /**
   * One turn's terminal pass. Past the first await a revive may have moved the
   * run, so per-run writes apply only to the run that entered, matched by
   * identity — the revived turn keeps its supervisor, its blank retention
   * reason, and its rebound parent binding.
   * Release, detach, and the gate are idempotent, so the same turn settling
   * again costs nothing but the refreshed outcome and its notification.
   */
  private async runSettlePass(revised: boolean): Promise<void> {
    const settlingRun = this.run;
    if (settlingRun.shell !== "held" || settlingRun.process.kind !== "settling")
      return;
    // The gate opens once: snapshot the entered run's result before a revive
    // can re-project the lifecycle to running.
    const result = lifecycleResult(this.spawn.lifecycle);
    const retention = await this.readWorktreeRetention();
    this.deps.pools.release(this.id);
    // The supervisor stays attached past settlement: its watch is what reports
    // the next turn. A revive replaces it (see revive).
    // A revised outcome rewrites words the parent already has, so it arrives as
    // the follow-up it is; a new turn announces its own completion.
    if (revised) this.deps.onFollowUpResult(this.spawn, result);
    else this.deps.onRunEnded(this.spawn);
    // A revive rebound the parent signal for the next turn; detach only ours.
    if (this.run === settlingRun) this.detachParentBinding();
    this.gate.open(result);
    if (this.run === settlingRun) {
      // Still ours: publish this run's probe answer, mapping the probe's clean
      // (null) to the field's absent (undefined); a revive cleared the reason
      // for the next turn, so writing after one would resurrect it.
      this.retention = retention ?? undefined;
      this.commit(finishSettling(this.run));
    }
    // A run revived mid-pass settles through its own chained pass, which runs
    // that run's probe, release, and nudge; finishing it here would settle it
    // ahead of all three.
  }

  private async readWorktreeRetention(): Promise<WorktreeRetentionReason | null> {
    const worktree = this.spawn.display.worktree;
    if (worktree?.kind !== "owned") return null;
    return worktreeRetentionReason(getPiInstance(), worktree.path);
  }

  private detachParentBinding(): void {
    const binding = this.parentBinding;
    if (!binding) return;
    this.parentBinding = undefined;
    binding.signal.removeEventListener("abort", binding.handler);
  }

  /**
   * Parent abort stops this run; re-bound on revive since settlement detaches it.
   *
   * An attached run has nothing to bind. The parent signal is a *foreground*
   * spawn's: the turn that is blocked waiting on it passes its own abort signal so
   * an interrupt lands on the child too. An adopted run was spawned by a turn that
   * is over — the session it belonged to ended — so there is no in-flight parent to
   * inherit an interrupt from, and no signal to store. Its stops are the explicit
   * ones: `stop_cowboy_agent`, the status menu, and cleanup. That is the asymmetry:
   * not a missed attachment, but a parent that no longer exists.
   */
  private bindParentSignal(): void {
    if (this.parentBinding) return;
    const signal = this.args.options.signal;
    if (!signal || signal.aborted) return;
    const handler = () => {
      log.debug("parent signal fired", { initiator: "user" });
      void this.abort("user");
    };
    signal.addEventListener("abort", handler, { once: true });
    this.parentBinding = { signal, handler };
  }
}

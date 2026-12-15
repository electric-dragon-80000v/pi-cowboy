/**
 * agent-manager.ts — Fleet controller for independently running subagents.
 * Exports AgentManager; re-exports spawn and steer types.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  getAgentSpawns,
  getCoordinatorOrNull,
  getPiInstance,
  getSessionCtx,
} from "../shell.js";
import { subagentResultFileFor } from "../paths.js";
import {
  ConcurrencyPools,
  type ConcurrencyConfig,
  type PoolReservation,
} from "../concurrency-pools.js";
import { HerdrTaskRegistry } from "../task-registry.js";
import { createLogger } from "../logger.js";
import { errorMessage, modelChoiceKey } from "../utils.js";
import {
  ACTIVE_AGENT_PHASES,
  ALL_AGENT_PHASES,
  LIVE_AGENT_PHASES,
  hasOutcome,
  isLivePhase,
  isLiveSpawn,
  lifecycleStartTime,
  type AgentPhase,
  type AgentSpawn,
  type LiveAgentSpawn,
  type LivePhase,
  type SweptAgentSpawn,
  type StopInitiator,
  type WorktreeRetentionReason,
} from "../types.js";
import { FileDeliverable } from "../subagent/deliverable.js";
import { removeResultArtifacts } from "../subagent/result-artifacts.js";
import type { SupervisorTransport } from "../subagent/pane-supervisor.js";
import type { ExecutionRuntime } from "./execution-runtime.js";
import { createCleanup } from "./agent-cleanup.js";
import {
  createMultiplexerAgentAssets,
  type AgentAssets,
  type LocateResult,
} from "./agent-assets.js";
import type { CleanupOptions, CleanupReport } from "./cleanup-policy.js";
import type { HandoverExportOutcome } from "./handover-export.js";
import type { HandoverOutcome } from "./handover.js";
import type { TranscriptExtraKind } from "./harness.js";
import {
  DISPOSE_QUEUED_MESSAGE,
  SubagentSession,
  type ResolvedSpawnOptions,
  type SessionHandoverRequest,
  type SpawnArgs,
  type SpawnOptions,
  type SteerOutcome,
} from "./subagent-session.js";
import { resolveHarnessType } from "./spawn-defaults.js";
import type { SubagentType } from "./types.js";

export type { SpawnOptions, SteerOutcome } from "./subagent-session.js";

/**
 * The transport a session's manager runs on: the session's runtime, which
 * `ExecutionRuntime` builds once per parent session (agent-host.ts). The runtime is
 * bound once here, so every spawn, every cleanup and the registry's dedup check
 * reuse the same host, placements and pane; a multiplexer that opens a connection
 * or starts a service in its `create` would otherwise leak one per call.
 */
export function createAgentManagerTransport(
  runtime: ExecutionRuntime,
): SupervisorTransport {
  return {
    createHost: () => runtime.host,
    createPane: () => runtime.pane,
    createPlacements: () => runtime.placements,
    createDeliverable: (resultFile) => new FileDeliverable(resultFile),
  };
}

type OnAgentComplete = (spawn: AgentSpawn) => void;

/** A report from an agent that already settled: news beyond its recorded result. */
type OnAgentFollowUp = (spawn: AgentSpawn, deliverable: string) => void;

/** A sweep's reading of one live run, told only once it has landed in the record. */
type OnPhaseObserved = (spawn: AgentSpawn, phase: LivePhase) => void;

const log = createLogger("manager");

/** A handover this controller refuses before a session sees it, in the session's outcome shape. */
function handoverRefused(detail: string): HandoverOutcome {
  return { kind: "faulted", fault: { kind: "request-refused", detail } };
}

/**
 * The keep reason a cleanup report carries for a spawn that stays listed. A
 * refusal for a live or contested run names no worktree state, so only a
 * dirty or unverifiable reason is recordable; an unconfirmed removal is
 * recorded as unverifiable with the removal's detail.
 */
function retentionForReport(
  report: CleanupReport,
): WorktreeRetentionReason | undefined {
  if (report.outcome.kind === "refused") {
    const reason = report.outcome.reason;
    return reason.kind === "dirty" || reason.kind === "unverifiable"
      ? reason
      : undefined;
  }
  if (report.worktree.kind === "removal-failed") {
    return {
      kind: "unverifiable",
      detail: `the removal was not confirmed (${report.worktree.detail})`,
    };
  }
  return undefined;
}

/** Fleet controller; each session owns exactly one lifecycle. */
export class AgentManager {
  /** Live sessions by id; the spawn itself stays identity-stable. */
  private readonly sessions = new Map<string, SubagentSession>();
  private onComplete?: OnAgentComplete;
  private onFollowUp?: OnAgentFollowUp;
  private onPhaseObserved?: OnPhaseObserved;
  /**
   * Teardowns in flight, by agent id. One teardown owns an id's artifacts at a
   * time: a cleanup that arrives while one runs waits for it instead of racing
   * it for the same checkout.
   */
  private readonly teardowns = new Map<string, Promise<unknown>>();
  /**
   * Handovers in flight, by agent id. One handover owns an id at a time, and a
   * cleanup or a steer arriving meanwhile waits or refuses instead of racing.
   */
  private readonly handovers = new Map<string, Promise<HandoverOutcome>>();
  /** The resource limiter the fleet drives directly; sessions charge their capacity to it. */
  private readonly pools: ConcurrencyPools;
  /** Task identity and admission serialization; pool accounting lives in `pools`. */
  private readonly registry: HerdrTaskRegistry;
  constructor(
    pools: ConcurrencyPools,
    private readonly transport: SupervisorTransport,
  ) {
    this.pools = pools;
    this.registry = new HerdrTaskRegistry({
      listAgents: () => this.listAgents(ACTIVE_AGENT_PHASES),
      spawn: (type, prompt, options) =>
        this.spawn(getPiInstance(), getSessionCtx(), type, prompt, options),
      getSpawn: (id) => this.getSpawn(id),
      findTaskAttempts: (taskSlug) =>
        this.transport.createHost(getPiInstance()).findAttempts(taskSlug),
      queuePosition: (id) => this.pools.queuePosition(id),
    });
  }

  getRegistry(): HerdrTaskRegistry {
    return this.registry;
  }

  /**
   * Give every spawn this session owns a session, whatever phase its run
   * reached. A live run gets its process supervised; an ended one gets the state
   * a handover, an export or a steer needs to answer by the same id. The spawn
   * holds all the facts — the session's attach seam reads its lifecycle to decide
   * what, if anything, there is to watch. A record another multiplexer minted has
   * no session here: its pane is not an address this multiplexer can read, which
   * is why `list` leaves it out.
   *
   * A spawn with no harness has no address a tool could use, so it stays in the
   * store for status and cleanup alone. Runs already tracked are skipped, which
   * keeps a start after a start cheap.
   */
  attachSpawns(): void {
    const deps = {
      transport: this.transport,
      pools: this.pools,
      onRunEnded: (ended: AgentSpawn) => this.notifyComplete(ended),
      onFollowUpResult: (ended: AgentSpawn, deliverable: string) =>
        this.notifyFollowUp(ended, deliverable),
    };
    for (const spawn of getAgentSpawns().list()) {
      if (this.sessions.has(spawn.id)) continue;
      const harness = spawn.execution.harness;
      if (harness === undefined) continue;
      try {
        this.sessions.set(
          spawn.id,
          SubagentSession.attach({ spawn, harness, deps }),
        );
      } catch (err) {
        // A refusal here is a lost control surface, never a lost agent: the
        // spawn stays listed and cleanable, and the others still get a session.
        log.warn("spawn could not be attached", {
          spawnId: spawn.id,
          detail: errorMessage(err),
        });
      }
    }
  }
  setConcurrency(config: ConcurrencyConfig): void {
    this.pools.setConcurrency(config);
  }
  setOnComplete(cb: OnAgentComplete): void {
    this.onComplete = cb;
  }
  setOnFollowUp(cb: OnAgentFollowUp): void {
    this.onFollowUp = cb;
  }
  setOnPhaseObserved(cb: OnPhaseObserved): void {
    this.onPhaseObserved = cb;
  }
  /**
   * Mint a spawn id unique across every retained spawn, settled ones included:
   * a retained spawn still owns its id, branch, worktree, and herdr name.
   */
  mintSpawnId(): string {
    return getAgentSpawns().mint();
  }

  spawn(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: SubagentType,
    prompt: string,
    options: SpawnOptions,
  ): string {
    // The caller mints the id, so it matches the branch/worktree/herdr suffix.
    const id = options.spawnId;
    // Resolve the harness once, on the spawn path: the pool identity, a queued
    // drain, a revived turn, and the launch plan all read this one value. The
    // caller's validated `harness_type` wins over the template/config chain.
    const { requestedHarness, ...rest } = options;
    const resolvedOptions: ResolvedSpawnOptions = {
      ...rest,
      harness: resolveHarnessType(type, requestedHarness),
    };
    const args: SpawnArgs = { pi, ctx, type, prompt, options: resolvedOptions };
    const admission = this.pools.admitSpawn(
      {
        harness: resolvedOptions.harness,
        modelKey: modelChoiceKey(resolvedOptions.modelChoice),
      },
      {
        id,
        start: (reservation) => this.startSession(id, args, reservation),
      },
    );
    let session: SubagentSession;
    try {
      // Registration refuses a duplicate id; release the granted admission first.
      session = new SubagentSession({
        id,
        args,
        deps: {
          transport: this.transport,
          pools: this.pools,
          onRunEnded: (spawn) => this.notifyComplete(spawn),
          onFollowUpResult: (spawn, deliverable) =>
            this.notifyFollowUp(spawn, deliverable),
        },
      });
    } catch (err) {
      this.pools.release(id);
      throw err;
    }
    this.sessions.set(id, session);
    if (resolvedOptions.signal?.aborted) {
      void session.abort("user");
      return id;
    }
    if (admission.kind === "queue") return id;
    try {
      session.start(admission.reservation);
    } catch (err) {
      session.rollbackStart();
      this.pools.release(id);
      this.sessions.delete(id);
      // A start that never happened leaves no spawn: an orphan would trip dedup on retry.
      getAgentSpawns().drop(id);
      throw err;
    }
    return id;
  }

  private startSession(
    id: string,
    _args: SpawnArgs,
    reservation: PoolReservation,
  ): boolean {
    const session = this.sessions.get(id);
    if (!session || !session.isQueued()) return false;
    try {
      session.start(reservation);
    } catch (err) {
      // Queued-start failure keeps the reservation (asymmetric with direct spawn).
      session.settleStartFailure(err);
    }
    return true;
  }

  /**
   * Route a message to the agent's session. Unknown ids are refused with the
   * reason; settled agents revive in their session. See SubagentSession.
   */
  async steer(id: string, message: string): Promise<SteerOutcome> {
    // The run being replaced has no live process to deliver into: the message
    // would land in a pane whose harness is already on its way out.
    if (this.handovers.has(id)) {
      return {
        kind: "refused",
        reason:
          "it is being handed over to another harness — wait for the handover to finish before steering it.",
      };
    }
    // Steer revives a settled agent, whose worktree a teardown may be removing.
    if (this.teardowns.has(id)) {
      return {
        kind: "refused",
        reason:
          "it is being cleaned up, so its worktree is on its way out — wait for the report before steering it.",
      };
    }
    const session = this.sessions.get(id);
    if (!session) {
      return {
        kind: "refused",
        reason:
          "no live session tracks it — check the id from its spawn or completion result (a cleaned-up agent is gone for good).",
      };
    }
    return session.steer(message);
  }

  /** Whether a handover owns this agent now: a stop arriving mid-handover would race the next run. */
  isHandingOver(id: string): boolean {
    return this.handovers.has(id);
  }

  /**
   * Hand a settled agent over to another harness: the session exports the
   * ended run's session, archives it, and launches the next run in the same
   * checkout. Nothing is removed — the earlier run's pane and harness state
   * stay until cleanup, which tears every run down at its own address.
   */
  async handover(
    id: string,
    request: SessionHandoverRequest,
  ): Promise<HandoverOutcome> {
    if (this.teardowns.has(id)) {
      return handoverRefused(
        "it is being cleaned up — wait for the cleanup report before handing it over.",
      );
    }
    if (this.handovers.has(id)) {
      return handoverRefused(
        "a handover is already in progress — wait for it to finish.",
      );
    }
    const session = this.sessions.get(id);
    if (!session) {
      return { kind: "faulted", fault: { kind: "agent-unknown" } };
    }
    const run = session.handover(request);
    this.handovers.set(id, run);
    try {
      return await run;
    } finally {
      // Only the newest handover clears the id.
      if (this.handovers.get(id) === run) this.handovers.delete(id);
    }
  }

  /**
   * Read one agent's handover artifact without handing it over: nothing is
   * stopped, archived, or launched, and a run still in flight can be read.
   * Refused while a handover owns the id, because that run's session is on its
   * way out from under the read.
   */
  async exportHandover(
    id: string,
    extras: readonly TranscriptExtraKind[] = [],
  ): Promise<HandoverExportOutcome> {
    if (this.handovers.has(id)) {
      return {
        kind: "faulted",
        fault: {
          kind: "handover-in-progress",
          detail:
            "a handover is already in progress — wait for it to finish before exporting it.",
        },
      };
    }
    const session = this.sessions.get(id);
    if (!session) {
      return { kind: "faulted", fault: { kind: "agent-unknown" } };
    }
    return session.exportHandover(extras);
  }

  /** One spawn by id, unfiltered, so cleanup reaches settled spawns too. */
  getSpawn(id: string): AgentSpawn | undefined {
    return getAgentSpawns().get(id);
  }

  /** Assets seam, built per call so probes run against the current shell. */
  private assets(): AgentAssets {
    const pi = getPiInstance();
    // The multiplexer's own host and placement catalog, from the session's transport:
    // the manager never picks a multiplexer for the cleanup and status paths.
    return createMultiplexerAgentAssets(
      pi,
      this.transport.createHost(pi),
      this.transport.createPlacements(pi),
    );
  }

  /**
   * Locate one agent's artifacts. Read-only: nothing is stopped, removed, or
   * released. Covers ids no session tracks (a `/reload` rebuilt the store).
   */
  async locate(id: string): Promise<LocateResult> {
    return this.assets().locate(id, this.getSpawn(id));
  }

  /**
   * Retained spawns this session owns, in the given phases (default: all),
   * newest start first. Pass ACTIVE_AGENT_PHASES for in-flight work,
   * ALL_AGENT_PHASES for status. Another plane's records are held but never
   * listed here — nothing this session runs acts on them.
   */
  /** The runs that have a process, with the start time a watcher dates them by. */
  liveAgents(): LiveAgentSpawn[] {
    return this.listAgents(LIVE_AGENT_PHASES).filter(isLiveSpawn);
  }

  /**
   * The runs a sweep can read: every live run, plus a settled run that
   * delivered its own result. Only a completed run can start a new turn; a
   * stopped run's process was stopped, and a failed one never had a turn. A
   * settled run that starts working again is a new turn, and the sweep is what
   * notices it.
   */
  watchedAgents(): SweptAgentSpawn[] {
    return this.listAgents([...LIVE_AGENT_PHASES, "settled"]).filter(
      (spawn): spawn is SweptAgentSpawn =>
        spawn.lifecycle.phase === "settled"
          ? spawn.lifecycle.status === "completed"
          : this.isRunActive(spawn.id),
    );
  }

  listAgents(phases: readonly AgentPhase[] = ALL_AGENT_PHASES): AgentSpawn[] {
    return getAgentSpawns()
      .list(phases)
      .sort(
        (a, b) =>
          lifecycleStartTime(b.lifecycle) - lifecycleStartTime(a.lifecycle),
      );
  }

  /**
   * Let one run's reading land in the session that owns it, then report the
   * phase that landed. A spawn with no session — one another plane minted, or
   * one this session could not attach — has nothing to write to, and a reading
   * the run already has changes nothing, so neither is news.
   */
  applyObservedPhase(id: string, phase: LivePhase): void {
    const session = this.sessions.get(id);
    if (!session) return;
    const before = this.getSpawn(id)?.lifecycle.phase;
    session.observePhase(phase);
    const spawn = this.getSpawn(id);
    if (spawn === undefined || before === undefined) return;
    if (spawn.lifecycle.phase === before) return;
    // A reading that returns a continued turn to settled records a settlement,
    // not a stall; listeners hear only phases a run is still in.
    if (!isLivePhase(spawn.lifecycle.phase)) return;
    // A listener that throws fails this observation's report, not the phase
    // already recorded; the throw reaches whoever asked for the observation.
    this.onPhaseObserved?.(spawn, spawn.lifecycle.phase);
  }

  /**
   * Whether this run's process is active in its pane. A run still launching has
   * placed its pane but has no turn yet, and a session this one does not track
   * has no process it could vouch for.
   */
  isRunActive(id: string): boolean {
    return this.sessions.get(id)?.isActive() ?? false;
  }

  /** The 1-based FIFO place of a queued spawn; null when the pool holds no entry for it. */
  queuePosition(id: string): number | null {
    return this.pools.queuePosition(id);
  }

  async abort(id: string, initiator?: StopInitiator): Promise<boolean> {
    return (await this.sessions.get(id)?.abort(initiator)) ?? false;
  }

  private notifyComplete(spawn: AgentSpawn): void {
    try {
      this.onComplete?.(spawn);
    } catch (err) {
      // The listener's throw never fails the settle, but the completion it was
      // meant to announce must not vanish with it.
      log.warn("completion notification failed", {
        spawnId: spawn.id,
        detail: errorMessage(err),
      });
    }
  }

  private notifyFollowUp(spawn: AgentSpawn, deliverable: string): void {
    try {
      this.onFollowUp?.(spawn, deliverable);
    } catch (err) {
      // The run it reports on is already settled, so a failed announcement
      // costs the report, never the run.
      log.warn("follow-up notification failed", {
        spawnId: spawn.id,
        detail: errorMessage(err),
      });
    }
  }

  /**
   * Record why a spawn's checkout survived. The caller reports the outcome and
   * the reason rides the spawn, so status still states it after the menu leaves.
   *
   * This is the one write to a spawn that does not go through
   * `SubagentSession.commit`, so it publishes itself: the projection a session owns
   * covers lifecycle moves and the launch and retention it records, and a cleanup
   * report is neither. A future in-place mutation outside a session has to publish
   * the same way — see `AgentSpawnStore.save`.
   */
  private recordRetention(
    spawn: AgentSpawn,
    reason: WorktreeRetentionReason,
  ): void {
    const lifecycle = spawn.lifecycle;
    // The reason lives on the ended phases; an active spawn records none.
    if (hasOutcome(lifecycle)) {
      lifecycle.worktreeRetentionReason = reason;
      getAgentSpawns().save(spawn);
    }
  }

  /**
   * Drop runtime session and store entry for good, and with them the run's
   * staging directory. The removal is keyed on the id, not the session: a
   * disposal leaves a settled spawn tracked with no session at all, and only
   * the canonical path can still name the directory that run wrote to.
   */
  dropSpawn(spawn: AgentSpawn): void {
    this.sessions.get(spawn.id)?.drop();
    this.sessions.delete(spawn.id);
    removeResultArtifacts(subagentResultFileFor(spawn.id));
    getAgentSpawns().drop(spawn.id);
  }

  async cleanup(id: string, opts?: CleanupOptions): Promise<CleanupReport> {
    const run = this.runCleanup(id, this.teardowns.get(id), opts);
    this.teardowns.set(id, run);
    try {
      return await run;
    } finally {
      // Only the newest teardown clears the id; an older one leaves it alone.
      if (this.teardowns.get(id) === run) this.teardowns.delete(id);
    }
  }

  /** Clean one agent up, after whatever teardown for its id is already running. */
  private async runCleanup(
    id: string,
    inFlight: Promise<unknown> | undefined,
    opts: CleanupOptions | undefined,
  ): Promise<CleanupReport> {
    // The earlier teardown's failure is its own report; this one still runs.
    await inFlight?.catch(() => {});
    // A handover launched a run this cleanup must not race for the pane.
    await this.handovers.get(id)?.catch(() => {});
    // Before the teardown, which is slow enough for a pending nudge to fire.
    getCoordinatorOrNull()?.dropNudge(id);
    // Whether the spawn is tracked now: only a tracked run has a recorded
    // result, so it is the only one whose staging directory may be removed
    // without losing something nobody has read (see cleanup's report).
    const tracked = this.getSpawn(id) !== undefined;
    const report = await createCleanup(this.assets()).cleanupAgent(
      id,
      {
        getSpawn: (rid) => this.getSpawn(rid),
        dropSpawn: (spawn) => this.dropSpawn(spawn),
      },
      opts,
    );
    // A spawn the teardown kept stays listed with the reason its checkout
    // survived; a dropped spawn has no record left to annotate.
    const kept = this.getSpawn(id);
    if (kept !== undefined) {
      const retention = retentionForReport(report);
      if (retention !== undefined) this.recordRetention(kept, retention);
    }
    // A teardown that finished the run takes the staging directory with it even
    // when its spawn is kept (a failed or unconfirmed removal): the artifacts
    // are ephemeral, and a later retry does not read them. A refusal removed
    // nothing, so it leaves them where they are.
    if (tracked && report.outcome.kind === "torn-down") {
      removeResultArtifacts(subagentResultFileFor(id));
    }
    return report;
  }

  /**
   * Dispose every runtime session. The shell-owned spawn store stays: settled
   * spawns must stay cleanable and untracked live ones stay visible.
   */
  dispose(): void {
    this.pools.clearQueue();
    for (const session of this.sessions.values()) session.settleForDispose();
    this.sessions.clear();
  }
}

export { DISPOSE_QUEUED_MESSAGE };

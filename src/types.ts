import type { Api, Model } from "@earendil-works/pi-ai";
import { z } from "zod";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentType, AgentInvocation } from "./agents/types.js";
import type { AgentHostRef } from "./agents/agent-host.js";
import type { AnyHarnessId } from "./agents/harness.js";
import type { OrchestratorConfig } from "./templates/orchestrators/types.js";

/**
 * pi's closed thinking vocabulary: `off` plus the six effort levels its CLI
 * accepts. The schema is the one definition — the agent-template config
 * validates against it — and the type is its inference, so the two cannot
 * disagree.
 */
export const ThinkingLevelSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>;

/**
 * A thinking token for a spawn: one of pi's levels, or one in the vocabulary of
 * the harness that will run it. Each harness names its own levels, so the set
 * is open; whether a token means anything on a launch is that launch's
 * business. The known members stay in the union for completion.
 */
export type SpawnThinkingLevel = ThinkingLevel | (string & {});

/**
 * Built-in fallbacks for the configurable spawn defaults. A persisted setting
 * that is unset or names a type/template that no longer resolves degrades to
 * these — a removed registry entry never fails a spawn.
 */
export const DEFAULT_AGENT_TYPE = "general-purpose";
export const DEFAULT_ORCHESTRATOR_NAME = "default";

/**
 * How a spawn delivers its result: `auto` has the agent write its result file
 * when the task ends, `manual` names the file but has it written only when the
 * user asks.
 */
export type OrchestrateMode = "auto" | "manual";

export const DEFAULT_ORCHESTRATE_MODE: OrchestrateMode = "auto";

/**
 * A template as a manual run carries it: every field but the cue table. The run
 * was told not to report, so it has no wording for an announcement — and none
 * for its call's own result either, which is rendered from the template the
 * caller asked with.
 */
export type ManualOrchestration = Omit<OrchestratorConfig, "cues">;

/**
 * A spawn request: its reporting mode together with the template it carries. The
 * two travel as one value, so no request can pair a mode with the cues that mode
 * does not have.
 */
export type SpawnOrchestration =
  | { readonly mode: "auto"; readonly template: OrchestratorConfig }
  | { readonly mode: "manual"; readonly template: ManualOrchestration };

/** A template stripped of its cue table: what a manual run's spawn holds. */
export function withoutCues(orchestration: {
  name: string;
  displayName?: string;
  guidance: string;
}): ManualOrchestration {
  return {
    name: orchestration.name,
    ...(orchestration.displayName === undefined
      ? {}
      : { displayName: orchestration.displayName }),
    guidance: orchestration.guidance,
  };
}

/** The request a spawn's own values spell: its mode and the template it captured. */
export function orchestrationOf(spawn: AgentSpawn): SpawnOrchestration {
  return spawn.display.orchestrate === "auto"
    ? { mode: "auto", template: spawn.display.orchestration }
    : { mode: "manual", template: spawn.display.orchestration };
}

/**
 * Model specification and associated thinking level for a subagent run.
 *
 * Variants:
 * - Resolved Pi model with catalog entry.
 * - Foreign harness model key with display label.
 * - `inherit`: Names no model of the spawn's own — the launch passes no `--model` — while specifying a thinking level.
 * - `levelOnly`: Specifies a thinking level for the harness's default model without setting a model override.
 * - Absent (`undefined`): No model or thinking override specified; inherits defaults.
 *
 * The thinking level is packaged within `ModelChoice` because thinking tokens are
 * validated within the context of the selected harness.
 */
export type ModelChoice =
  | {
      model: Model<Api>;
      /** The concurrency pool identity, always "provider/id". */
      key: string;
      /** The level as the layers named it; null = none was named. */
      thinking: string | null;
    }
  | {
      /** The harness whose vocabulary `key` belongs to. */
      harness: AnyHarnessId;
      key: string;
      /** The display form: the harness list's label for the key, or the key itself. */
      name: string;
      /** The level as the layers named it; null = none was named. */
      thinking: string | null;
    }
  | {
      /**
       * The launcher names no model key, so the launch passes no `--model` and
       * the child's own configured model applies. The level still rides here:
       * choosing an effort without choosing a model is a real spawn, and a
       * level outside this shape would be a level with no model at all.
       */
      inherit: true;
      thinking: string | null;
    }
  | {
      /**
       * The level alone. No layer named a model, so the child runs the
       * harness's own default model at this level; `thinking` is always set,
       * because a spawn that names neither model nor level carries no choice.
       */
      levelOnly: true;
      thinking: string;
    };

/** Shared by every spawn/run shape; add a tunable here once. */
export interface RunTunables {
  /** The model and the level it runs at, resolved as one answer. */
  modelChoice?: ModelChoice;
  /** Fork the parent session into the run (`pi --fork <sessionFile>`). */
  fork?: boolean;
}

/** What both arms of a spawn carry. */
interface SpawnCommon {
  id: string;
  /**
   * Which plane the spawn belongs to. Absent means this session created it; a
   * record another multiplexer minted is restored as `not-owned` (see
   * `OwnershipKind`).
   */
  ownership?: OwnershipKind;
  lifecycle: AgentLifecycleState;
  execution: AgentExecutionState;
}

/**
 * A run that reports its own completion: something may be announced after the
 * call returns, so its template's cue table says how the run ended.
 */
export interface AutoRun extends SpawnCommon {
  display: AgentDisplayInfo & {
    orchestrate: "auto";
    /** Captured verbatim at spawn time; every spawn carries a resolved template. */
    orchestration: OrchestratorConfig;
  };
}

/**
 * A run whose report is written only on request. It has no cue table at all:
 * nothing after the call's return is announced for it, so there is no wording
 * for an announcement it could make.
 */
export interface ManualRun extends SpawnCommon {
  display: AgentDisplayInfo & {
    orchestrate: "manual";
    orchestration: ManualOrchestration;
  };
}

export type AgentSpawn = AutoRun | ManualRun;

export interface EnvInfo {
  isGitRepo: boolean;
  branch: string | null;
  platform: string;
}

/** The resolved run params both the manager and coordinator agree on. */
export interface SpawnConfig extends RunTunables {
  /**
   * The caller's explicit harness: the tool call's `harness_type` or the spawn
   * wizard's Harness row. Absent means the agent template's `harness_type` and
   * then the config setting resolve it.
   */
  requestedHarness?: AnyHarnessId;
  /**
   * The spawn's `id`, so stop/cleanup/steer accept exactly what the spawn
   * result reports.
   */
  spawnId: string;
  description: string;
  /**
   * Names the subagent's branch + herdr tab. Absent means the caller
   * supplied no name — there is no derivation fallback.
   */
  taskSlug?: string;
  /**
   * Worktree coordinates with ownership; absent for parent-cwd runs. The
   * branch doubles as the herdr agent name for worktree runs — parent-cwd
   * runs derive theirs from the task slug (or agent type) and spawn id.
   */
  worktree?: AgentWorktree;
  /** Absent/true = load project resources; false = ignore them. */
  projectTrusted?: boolean;
  /** How this run was asked for; persisted with the spawn so a reload reads it back. */
  invocation?: AgentInvocation;
  /** The reporting mode and the template it carries, captured verbatim at spawn time. */
  orchestration: SpawnOrchestration;
  /** Absent for parent-cwd runs, where the host is created at launch. */
  hostRef?: AgentHostRef;
}

// --- Sub-object interfaces for decomposed AgentSpawn ---

/**
 * The word a reader of a run sees. `running`, `blocked` and `stalled` are all
 * live: the run has a process and no outcome, and the three differ only in what
 * that process is doing.
 */
export type AgentStatus =
  | "queued"
  | "running"
  | "blocked"
  | "stalled"
  | "completed"
  | "stopped"
  | "error";

/** Who initiated an agent stop: "user" via the UI, or "agent" via the parent's own interrupt. */
export type StopInitiator = "user" | "agent";

/** A stop is always explicit; nothing stops a subagent on its own. */
type AgentStop = { initiator: StopInitiator };

/** Exactly one of result, error, or stop; the status word matches whichever is present. */
type AgentOutcome =
  | {
      status: "completed";
      result: string;
      completedAt: number;
    }
  | { status: "error"; error: string; completedAt: number }
  | {
      status: "stopped";
      completedAt: number;
      stop: AgentStop;
    };

/** Outcome shapes reachable without the agent ever starting: dispose (error) and queued/pre-launch stops. */
type AgentNeverStartedOutcome =
  | { status: "error"; error: string; completedAt: number }
  | { status: "stopped"; completedAt: number; stop: AgentStop };

/**
 * queued → running, blocked or stalled → settled. The three live phases are
 * different answers to one question: what is this launched run doing? They are
 * phases rather than flags so that every reader of a live run answers for all
 * three. A run that ends before it ever launches ends `never-started` instead:
 * it has an outcome but no start, so it carries the queue time, never a
 * fabricated start time.
 */
export type AgentLifecycleState =
  | { phase: "queued"; queuedAt: number }
  | { phase: "running"; startedAt: number; launch?: AgentLaunchState }
  | { phase: "blocked"; startedAt: number; launch?: AgentLaunchState }
  | { phase: "stalled"; startedAt: number; launch?: AgentLaunchState }
  | ({
      phase: "settled";
      startedAt: number;
      launch?: AgentLaunchState;
    } & AgentTerminalFacts &
      AgentOutcome)
  | ({
      phase: "never-started";
      queuedAt: number;
    } & AgentTerminalFacts &
      AgentNeverStartedOutcome);

/** One lifecycle phase. */
export type AgentPhase = AgentLifecycleState["phase"];

/**
 * Whether a run in each phase is terminal. The one declaration of the lattice:
 * `satisfies Record<AgentPhase, boolean>` rejects a phase that is added,
 * renamed, or dropped without an entry here, and the phase lists, the
 * predicates, and every caller that filters spawns all read it.
 */
const IS_PHASE_TERMINAL = {
  queued: false,
  running: false,
  blocked: false,
  stalled: false,
  settled: true,
  "never-started": true,
} as const satisfies Record<AgentPhase, boolean>;

/** The phases the table marks, in declaration order. */
function phasesWhere(over: boolean): readonly AgentPhase[] {
  return (Object.keys(IS_PHASE_TERMINAL) as AgentPhase[]).filter(
    (phase) => IS_PHASE_TERMINAL[phase] === over,
  );
}

/** Spawns still in flight: the runs stop and steer act on. */
export const ACTIVE_AGENT_PHASES = phasesWhere(false);

/** Ended spawns — settled, or ended before they ever launched — retained until an explicit drop. */
export const TERMINAL_AGENT_PHASES = phasesWhere(true);

/** Every phase, ended ones included. */
export const ALL_AGENT_PHASES = [
  ...ACTIVE_AGENT_PHASES,
  ...TERMINAL_AGENT_PHASES,
];

/** A phase whose run is still in flight. */
export type ActivePhase = {
  [K in AgentPhase]: (typeof IS_PHASE_TERMINAL)[K] extends false ? K : never;
}[AgentPhase];

/** A phase whose run is over. */
export type EndedPhase = {
  [K in AgentPhase]: (typeof IS_PHASE_TERMINAL)[K] extends true ? K : never;
}[AgentPhase];

/** Whether the run is over. The one membership test; every ended/active check reads it. */
export function isEndedPhase(phase: AgentPhase): phase is EndedPhase {
  return IS_PHASE_TERMINAL[phase];
}

/** Whether the run is still in flight. */
export function isActivePhase(phase: AgentPhase): phase is ActivePhase {
  return !IS_PHASE_TERMINAL[phase];
}

/**
 * The phases a launched run can be in: every active phase but `queued`, which
 * has no process yet. Two runs in different live phases are equally in flight —
 * what differs is what the run is doing, not whether it is over.
 */
export type LivePhase = Exclude<ActivePhase, "queued">;

/** The live phases, in declaration order. */
export const LIVE_AGENT_PHASES: readonly LivePhase[] =
  ACTIVE_AGENT_PHASES.filter((phase): phase is LivePhase => phase !== "queued");

/** Whether the run has a launched process behind it. */
export function isLivePhase(phase: AgentPhase): phase is LivePhase {
  return phase !== "queued" && isActivePhase(phase);
}

/**
 * A spawn whose run is live: it has a process, so its start time is recorded and
 * a watcher has a turn to date its observations from.
 */
export type LiveAgentSpawn = AgentSpawn & {
  readonly lifecycle: Extract<AgentLifecycleState, { phase: LivePhase }>;
};

/** Whether the spawn's run is live rather than queued or ended. */
export function isLiveSpawn(spawn: AgentSpawn): spawn is LiveAgentSpawn {
  return isLivePhase(spawn.lifecycle.phase);
}

/**
 * A spawn the watchdog sweeps: a live run, or a settled run whose process is
 * still supervised. A settled run's pane is still read, because a new turn can
 * start after it delivers its result.
 */
export type SweptAgentSpawn = AgentSpawn & {
  readonly lifecycle: Extract<
    AgentLifecycleState,
    { phase: LivePhase | "settled" }
  >;
};

/**
 * Which plane a recorded spawn belongs to. Pane ids are per-multiplexer names,
 * so a record says which multiplexer minted its addresses: `owned` is the one
 * this session runs, `not-owned` is another's. The kind is read off the record
 * when a session meets it and is never persisted — the same record is `owned`
 * in the session that mints it and `not-owned` anywhere else.
 */
export type OwnershipKind = "owned" | "not-owned";

/**
 * Whether a spawn of each ownership kind belongs in the lists a session acts
 * on. A not-owned spawn is kept in memory — it is the record of another
 * plane's run — but it is never listed, published, or torn down from here: its
 * addresses are not names this session can read. The table is exhaustive, so an
 * ownership kind added to the union fails to compile until its listing is
 * decided.
 */
const OWNERSHIP_IS_LISTED = {
  owned: true,
  "not-owned": false,
} as const satisfies Record<OwnershipKind, boolean>;

function ownershipWhere(listed: boolean): readonly OwnershipKind[] {
  return (Object.keys(OWNERSHIP_IS_LISTED) as OwnershipKind[]).filter(
    (kind) => OWNERSHIP_IS_LISTED[kind] === listed,
  );
}

/** The ownership kinds a listing reader sees by default: what this session can act on. */
export const LISTED_OWNERSHIP_KINDS = ownershipWhere(true);

/** Every ownership kind, including the records held for another plane. */
export const ALL_OWNERSHIP_KINDS = [
  ...LISTED_OWNERSHIP_KINDS,
  ...ownershipWhere(false),
];

/** An ownership kind this session lists and acts on. */
export type ListedOwnershipKind = {
  [K in OwnershipKind]: (typeof OWNERSHIP_IS_LISTED)[K] extends true
    ? K
    : never;
}[OwnershipKind];

/** Whether the kind is one this session lists and acts on. */
export function isListedOwnership(
  kind: OwnershipKind,
): kind is ListedOwnershipKind {
  return OWNERSHIP_IS_LISTED[kind];
}

/** A spawn's ownership; a spawn this session created carries none because it is its own. */
export function ownershipOf(spawn: {
  readonly ownership?: OwnershipKind;
}): OwnershipKind {
  return spawn.ownership ?? "owned";
}

/** A run's addresses: the live host first, then each ended run's. */
export interface AddressedRun {
  readonly execution: {
    readonly host?: { readonly multiplexer: string };
    readonly history: readonly {
      readonly host: { readonly multiplexer: string };
    }[];
  };
}

/**
 * The planes, other than `here`, that minted one of this run's addresses, in
 * the order the addresses carry them. Empty exactly when every address is
 * spelled in `here`. `here` undefined means this session runs no multiplexer,
 * so no address is readable and every recorded plane is foreign.
 */
export function foreignAddressPlanes(
  run: AddressedRun,
  here: string | undefined,
): readonly string[] {
  const hosts = [
    ...(run.execution.host === undefined ? [] : [run.execution.host]),
    ...run.execution.history.map((ended) => ended.host),
  ];
  const planes = new Set<string>();
  for (const host of hosts) {
    if (host.multiplexer !== here) planes.add(host.multiplexer);
  }
  return [...planes];
}

/**
 * The planes a run belongs to when this session cannot act on it, phrased for a
 * refusal (`multiplexer "herdr-app"`), or undefined when every address is
 * spelled in `here`. Read off the addresses themselves, so a record with one
 * address here and one elsewhere names the elsewhere rather than the active
 * host's plane.
 */
export function ownerLabel(
  run: AddressedRun,
  here: string | undefined,
): string | undefined {
  const planes = foreignAddressPlanes(run, here);
  if (planes.length === 0) return undefined;
  const named = planes.map((plane) => `"${plane}"`).join(" and ");
  return planes.length === 1 ? `multiplexer ${named}` : `multiplexers ${named}`;
}

/**
 * What only an ended run carries: why its owned worktree was kept instead of
 * removed. Recorded at settlement, or later by cleanup when it refuses to
 * remove a dirty tree.
 */
interface AgentTerminalFacts {
  worktreeRetentionReason?: WorktreeRetentionReason;
}

/** A run that has ended: settled, or ended before it ever launched. */
type AgentEndedState = Extract<AgentLifecycleState, { phase: EndedPhase }>;

/**
 * Whether the run has a decided outcome. A narrowing predicate: the readers
 * that want `completedAt`, `status`, or the retention reason get both ended
 * phases at once instead of re-testing each.
 */
export function hasOutcome(
  state: AgentLifecycleState,
): state is AgentEndedState {
  return isEndedPhase(state.phase);
}

/** The AgentStatus word for a lifecycle state. */
export function lifecycleStatus(state: AgentLifecycleState): AgentStatus {
  switch (state.phase) {
    case "queued":
      return "queued";
    case "running":
      return "running";
    case "blocked":
      return "blocked";
    case "stalled":
      return "stalled";
    case "settled":
    case "never-started":
      return state.status;
  }
}

/** The agent's result text, or "" for outcomes without one (error/stop). */
export function lifecycleResult(state: AgentLifecycleState): string {
  return state.phase === "settled" && state.status === "completed"
    ? state.result
    : "";
}

/** When the run's clock starts: its queue time until it launches, its start time after. */
export function lifecycleStartTime(state: AgentLifecycleState): number {
  switch (state.phase) {
    case "queued":
    case "never-started":
      return state.queuedAt;
    case "running":
    case "blocked":
    case "stalled":
    case "settled":
      return state.startedAt;
  }
}

/**
 * `dirty` = uncommitted changes in the worktree; `unverifiable` = a git probe
 * failed, kept conservatively. Unmerged branch commits do NOT keep the worktree:
 * they live in the repo's object store while the branch stays mergeable.
 */
export type WorktreeRetentionReason =
  { kind: "dirty" } | { kind: "unverifiable"; detail: string };

/**
 * A run's worktree coordinates: path and branch travel as one, absent for
 * parent-cwd runs. `owned` checkouts are extension-created (provisioned and
 * adopted at launch) and removed on cleanup; `picked` ones pre-existed — the
 * run works inside them but never owns them, so cleanup leaves them alone.
 * The producer records the ownership it knows; nothing derives it later.
 * `base` is a creation coordinate of an owned checkout — the ref its branch
 * starts from — and is absent for the default (the main checkout's HEAD).
 */
export type AgentWorktree =
  | { kind: "owned"; path: string; branch: string; base?: string }
  | { kind: "picked"; path: string; branch: string };

interface AgentDisplayInfo {
  type: SubagentType;
  description: string;
  /**
   * The task identity shared by every agent of the same task; also the dedup
   * key (never more than one live agent per slug). Absent for nameless spawns.
   */
  taskSlug?: string;
  /** The spawn's reporting contract: who writes the report, and when. */
  orchestrate: OrchestrateMode;
  /** Resolved spawn params, captured for UI display. */
  invocation?: AgentInvocation;
  toolCallId?: string;
  /**
   * Where the run executes. Absent for parent-cwd runs — there is no branch
   * to invent for them.
   */
  worktree?: AgentWorktree;
}

/**
 * What a run's launch produced: the file the child reports through. It outlives
 * the run's own process, so a revive resumes the same file.
 */
export interface AgentLaunchState {
  /** Absolute path of the child's report file. */
  resultFile: string;
  /**
   * The file mtime of the newest report this launch handed to the parent. A
   * start compares the file against it to tell a report written while pi was
   * closed from one already delivered; absent when nothing was delivered.
   */
  reportDeliveredAt?: number;
}

/**
 * One run's engagement of the environment: the harness that prepared a pane,
 * and the tree it prepared there. A handover ends the active run and engages
 * the next, so an ended run keeps its own address rather than inheriting the
 * pane its successor occupies.
 */
export interface EngagedRun {
  readonly harness: AnyHarnessId;
  readonly host: AgentHostRef;
  readonly cwd: string | null;
}

/**
 * A run the environment no longer hosts, along with the time span for which it
 * ran and the session its harness exported. A run is archived only after that
 * export succeeded, so the history is also the handover chain: oldest first,
 * each entry naming the session the next run continues.
 */
export interface EndedRun extends EngagedRun {
  /** The id the harness gave the session it exported — the id it resumes that session by. */
  readonly sessionId: string;
  readonly startedAt: number;
  readonly endedAt: number;
}

/**
 * One spawn's execution: the environment its runs occupy, and the objects a
 * session needs to steer, stop, or notify for it. The environment is the
 * stable entity — a handover replaces the run inside it, not the environment itself —
 * so placement and the active run ride here rather than in the phase: a pane
 * may be absent or present in any of them, and a caller that provisioned the
 * checkout itself (the spawn wizard) passes its ref in. The shell-owned store
 * owns this so a spawn outlives the session that created it: a replaced
 * session still lists, steers, and revives it. Read it through
 * `environmentOf` rather than field by field.
 */
export interface AgentExecutionState {
  /** The pane the environment occupies now: what a launch adopts or creates, and what status addresses. A run that fails first never gets one. */
  host?: AgentHostRef;
  /**
   * The harness occupying that pane, recorded before prepare runs. Absent
   * means no run has engaged the pane yet, so there is no harness state to
   * tear down. Cleanup reads it so the harness that prepared a pane is the one
   * that tears it down, regardless of later config changes.
   */
  harness?: AnyHarnessId;
  /**
   * The `<provider>/<modelId>` key the run's model pool was charged from. Absent
   * when the spawn carried no model of its own. Kept beside the harness because
   * it is what a re-acquisition needs: a revived or attached run has no launch
   * options left to read it from.
   */
  modelKey?: string;
  /** Every run this environment hosted before the active one, oldest first. */
  history: EndedRun[];
  /** Opened exactly once at the terminal transition; never the run's own promise. */
  promise: Promise<string>;
  /** Kept for the spawn's lifetime so the UI-notify fallback can reach a live context on any later nudge. */
  spawnCtx?: ExtensionContext;
  /** The interrupt handle, created with the spawn; a queued run is cancelled through the registry instead. */
  abortController: AbortController;
}

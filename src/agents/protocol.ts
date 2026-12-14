/**
 * protocol.ts — the delegation dialogue layer: intent parsing, the turn
 * (sandbox → spawn), and the spawned/queued/settled cues.
 *
 * Nothing happens before validation: `parse` resolves agent type,
 * orchestrator, the harness the launch will use, and the model for that
 * harness (the pi family's credential probe included) and can throw BEFORE
 * the turn provisions a sandbox — an unusable model never leaves a checkout
 * behind, and a duplicate task name is rejected with the existing attempt
 * left running. Every turn returns a dual payload — prose `message` plus
 * structured `details` — produced together, so one never ships without the
 * other. Shell getters are read at call time, never cached.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import type {
  AgentLifecycleState,
  AgentPhase,
  AgentSpawn,
  AgentWorktree,
  ModelChoice,
} from "../types.js";
import {
  ACTIVE_AGENT_PHASES,
  LIVE_AGENT_PHASES,
  hasOutcome,
  isActivePhase,
  lifecycleStartTime,
  lifecycleStatus,
} from "../types.js";
import { getStatusNote } from "../status-note.js";
import {
  buildTaskSlug,
  buildWorktreeBranch,
  buildWorktreePath,
  parseBaseBranch,
  parseWorktreeRequest,
  resolveWorktreeRoot,
  worktreeBranchOf,
  type WorktreeSelection,
} from "../spawn/worktree-policy.js";
import {
  branchExists,
  formatRetentionClause,
  isGitRepo,
  listGitWorktrees,
  resolveMainCheckout,
} from "../infrastructure/git-client.js";
import { canonicalPath } from "../paths.js";
import {
  getAgentConfig,
  resolveTypeOrDiscover,
} from "../templates/agents/agent-types.js";
import {
  readModelRequest,
  readThinkingRequest,
  modelChoiceFor,
  resolveSpawnModel,
} from "../models/model-request.js";
import {
  getCoordinator,
  getManager,
  getPiInstance,
  getSessionCtx,
  getStore,
} from "../shell.js";
import { assertNever, modelChoiceName } from "../utils.js";
import type { OrchestratorConfig } from "../templates/orchestrators/types.js";
import {
  queuedCueContext,
  settledCueContext,
  spawnCueContext,
  type SettledOutcome,
} from "../templates/orchestrators/context.js";
import { renderCue } from "../templates/orchestrators/cues.js";
import type { AnyHarnessId } from "./harness.js";
import { BUILTIN_MULTIPLEXER } from "./multiplexer-registry.js";
import { harnessModelReader } from "./harness/model-list-read.js";
import {
  resolveAgentTypeParam,
  resolveDefaultOrchestrator,
  resolveHarnessType,
  resolveRequestedHarness,
} from "./spawn-defaults.js";
import { BATCH_ITEM_SEPARATOR } from "./batch.js";
import type {
  CowboyAgentParams,
  CowboyAgents,
} from "./schemas/cowboy-agents.schema.js";

// --- Intent ---

/** A validated delegation turn, fully resolved by `parse` before any side effect. The raw tool params are not retained, so a later args mutation cannot change the turn. */
interface DelegationIntent {
  ctx: ExtensionContext;
  /** Original tool_use id, stamped on the spawn for the call renderer. */
  toolCallId: string;
  /** Validated short task slug: dedup and branch identity. */
  taskSlug: string;
  prompt: string;
  description: string;
  /** Raw agent type (explicit param or configured default). */
  agentType: string;
  /** The registered type `agentType` resolves to; an unknown name never reaches a run. */
  resolvedType: string;
  orchestrator: OrchestratorConfig;
  /** Fork the parent session into the child; false means a fresh session. */
  fork: boolean;
  /** Absent means the spawn names neither a model nor a level of its own. */
  modelChoice?: ModelChoice;
  /** The caller's validated `harness_type`; absent means the agent template's `harness_type` and the config setting resolve it. */
  requestedHarness?: AnyHarnessId;
  /** Where the run executes: a new tree, the parent cwd, or an existing checkout. */
  worktree: WorktreeSelection;
  isBackground: boolean;
}

/** A completed turn: prose `message` the orchestrating LLM reads plus structured `details`. */
interface DelegationResult {
  /** Spawned/queued acknowledgement for the orchestrating LLM. */
  message: string;
  /** Structured payload for JSON consumers. */
  details: Record<string, unknown>;
}

// --- Formatters ---

/** Manager surface the active-agent formatter reads. */
interface ToolManagerSurface {
  /** Retained spawns in the given phases (default: every phase). */
  listAgents(phases?: readonly AgentPhase[]): AgentSpawn[];
  getSpawn(id: string): AgentSpawn | undefined;
}

/** Compact one-line list of active agents: "id (type), id (type)". */
export function formatActiveAgents(
  manager: ToolManagerSurface = getManager(),
): string {
  const agents = manager
    .listAgents(ACTIVE_AGENT_PHASES)
    .filter((a) => isActivePhase(a.lifecycle.phase));

  if (agents.length === 0) return "none";

  return agents.map((a) => `${a.id} (${a.display.type})`).join(", ");
}

/** Details payload for one spawn: always type and description; includeStatus adds status and herdr location, includeRunInfo adds the model/thinking and elapsed time. A stop initiator is not a details field — the result note carries it. */
export function buildAgentDetails(
  spawn: AgentSpawn,
  opts?: { includeRunInfo?: boolean; includeStatus?: boolean },
): Record<string, unknown> {
  const details: Record<string, unknown> = {
    type: spawn.display.type,
    description: spawn.display.description,
  };

  if (spawn.display.taskSlug) {
    details.taskSlug = spawn.display.taskSlug;
  }

  if (spawn.display.worktree) {
    details.worktreePath = spawn.display.worktree.path;
    details.worktreeBranch = spawn.display.worktree.branch;
  }
  if (spawn.display.worktree?.kind === "owned") {
    details.worktreeManaged = true;
  }
  const host = spawn.execution.host;
  if (host) {
    details.herdrAgent = host.name;
    details.herdrPane = host.paneId;
    details.herdrTab = host.tabId;
  }

  if (opts?.includeStatus) {
    details.status = lifecycleStatus(spawn.lifecycle);
  }

  if (opts?.includeRunInfo) {
    const elapsedMs = hasOutcome(spawn.lifecycle)
      ? spawn.lifecycle.completedAt - lifecycleStartTime(spawn.lifecycle)
      : 0;

    details.durationMs = elapsedMs;
    details.modelName = spawn.display.invocation?.modelName;
    details.modelId = spawn.display.invocation?.modelName;
    details.thinkingLevel = spawn.display.invocation?.thinkingLevel;
  }

  return details;
}

/** One cue outcome per lifecycle: completed carries its result, error its message, and a run that has not ended reads as a stop. */
function settledOutcome(lifecycle: AgentLifecycleState): SettledOutcome {
  // A cue rendered before the run ended has no result or error to render; the stop arm is the outcome shape that carries neither.
  if (!hasOutcome(lifecycle)) return { kind: "stopped" };
  switch (lifecycle.status) {
    case "completed":
      return { kind: "completed", result: lifecycle.result };
    case "error":
      return { kind: "failed", error: lifecycle.error };
    case "stopped":
      return { kind: "stopped" };
    default:
      return assertNever(lifecycle);
  }
}

/**
 * The settled report's headline: which agent, and how it ended. The settled cue
 * is the run's own report and names no id, so both deliveries — the blocking
 * call's return and the completion nudge — headline it the same way, and the
 * caller always leaves with the id it must still stop, merge and clean up.
 */
export function settledHeadline(spawn: AgentSpawn): string {
  return `[Cowboy agent "${spawn.display.type}" ${spawn.id} ${lifecycleStatus(spawn.lifecycle)}]`;
}

/** Result text plus status note, for display. Errors pass through verbatim. Worktree settles append a lifecycle note stating what remains and directing the orchestrator to call cleanup_cowboy_agent — removal is never implied to happen on its own. */
export function formatResultContent(spawn: AgentSpawn): string {
  const lifecycle = spawn.lifecycle;
  // A retention reason exists only on an ended run: it records a tree kept at settlement or by cleanup.
  const retention = hasOutcome(lifecycle)
    ? lifecycle.worktreeRetentionReason
    : undefined;
  const worktree =
    spawn.display.worktree?.kind === "owned"
      ? spawn.display.worktree
      : undefined;
  // Only a run that reports has a cue table; a manual run's report is its call's
  // own result, so nothing of its own is rendered here.
  const cues =
    spawn.display.orchestrate === "auto"
      ? spawn.display.orchestration.cues
      : {};
  return renderCue(
    cues,
    "settled",
    settledCueContext({
      outcome: settledOutcome(lifecycle),
      statusNote: getStatusNote(lifecycle) || undefined,
      worktree: worktree
        ? {
            path: worktree.path,
            branch: worktree.branch,
            retention: retention ? formatRetentionClause(retention) : undefined,
            // Only a reported run leaves its process alive; a launch failure
            // never started one, and a stopped settle asked its harness to exit.
            processAlive:
              lifecycle.phase === "settled" && lifecycle.status === "completed",
          }
        : undefined,
      multiplexerId: getStore().multiplexer || BUILTIN_MULTIPLEXER,
    }),
  );
}

// --- Protocol ---

/**
 * Per-item input the batch runner feeds to `DelegationProtocol.parse`.
 *
 * The caller may name its own `thinking`. The `_configuredThinking` and
 * `_configuredModel` fields are injected by the `tool_call` listener — never
 * authored by the LLM — so the JSON schema does not name them.
 */
type PerItemParams = CowboyAgentParams & {
  thinking?: string;
  _configuredThinking?: string;
  _configuredModel?: string;
};

/**
 * A caller's `base_branch` must name a local branch, or the spawn fails while
 * nothing is provisioned. Outside a repository there is no base to branch from
 * at all, so that answer is its own refusal.
 */
async function assertBaseBranch(
  ctx: ExtensionContext,
  base: string,
): Promise<void> {
  const pi = getPiInstance();
  if (!(await isGitRepo(pi, ctx.cwd))) {
    throw new Error(
      `\`base_branch\` "${base}" needs a git repository, and this session's cwd is not inside one — nothing was spawned. Omit the parameter to spawn in the parent cwd.`,
    );
  }
  const known = await branchExists(pi, base, ctx.cwd);
  if (known === undefined) {
    throw new Error(
      `\`base_branch\` "${base}" could not be checked: git could not read this repository — nothing was spawned.`,
    );
  }
  if (!known) {
    throw new Error(
      `\`base_branch\` "${base}" is not a local branch of this repository — nothing was spawned. Pass one of the branches from \`git branch\`, or omit the parameter to start from the main checkout's current branch.`,
    );
  }
}

/**
 * Resolve the caller's `worktree` input into the selection the turn carries.
 * `new` and `inherit` pass through, and a new one keeps the caller's base;
 * a picked path must name an existing checkout of this repository, and its
 * branch is read from git rather than trusted from the caller, so details and
 * cues cannot disagree with the tree.
 */
async function resolveWorktreeRequest(
  raw: unknown,
  ctx: ExtensionContext,
  base: string | undefined,
): Promise<WorktreeSelection> {
  const request = parseWorktreeRequest(raw);
  if (request.kind === "new") {
    if (base === undefined) return request;
    await assertBaseBranch(ctx, base);
    return { kind: "new", base };
  }
  if (base !== undefined) {
    const askedFor =
      request.kind === "inherit" ? '"inherit"' : "an existing checkout";
    throw new Error(
      `\`base_branch\` "${base}" applies only to a new worktree, and this call asked for ${askedFor} — nothing was spawned. Omit \`base_branch\`, or pass \`worktree: "new"\`.`,
    );
  }
  if (request.kind === "inherit") return request;
  const canonical = canonicalPath(request.path);
  const entries =
    canonical === undefined
      ? null
      : await listGitWorktrees(getPiInstance(), ctx.cwd);
  const entry = entries?.find(
    (candidate) => canonicalPath(candidate.path) === canonical,
  );
  if (entry === undefined) {
    throw new Error(
      `Worktree "${request.path}" is not an existing checkout of this repository — nothing was spawned. Pass an absolute path from \`git worktree list\`, or "new"/"inherit".`,
    );
  }
  return { kind: "picked", path: entry.path, branch: worktreeBranchOf(entry) };
}

/** One delegation turn, bound to its validated intent. */
export class DelegationProtocol {
  /** The validated intent — fixed at parse time. */
  readonly intent: Readonly<DelegationIntent>;

  private constructor(intent: DelegationIntent) {
    this.intent = intent;
  }

  /** Validate a single spawn's params into its delegation intent. Throws for an unusable task name, agent type or model before anything is provisioned. */
  static async parse(
    params: PerItemParams,
    ctx: ExtensionContext,
    toolCallId: string,
  ): Promise<DelegationProtocol> {
    // A configured default that no longer resolves degrades to `general-purpose` instead of failing the spawn; the fallback is reported here, so the caller sees which type it lost.
    const agentType = resolveAgentTypeParam(
      params.agent_type,
      (message, kind) => {
        ctx.ui.notify(message, kind);
      },
    );
    const prompt = params.prompt;

    // The orchestrator MUST name the task — the branch reads as the task, not the agent type. No derivation fallback.
    const taskName =
      typeof params.task_name === "string" ? params.task_name.trim() : "";
    if (!taskName) {
      throw new Error(
        `cowboy_agent requires a short 2-3 word task name (e.g. "fix login flow") via the \`task_name\` parameter — it names the agent's branch/tab/worktree/agent so you can recognize it at a glance.`,
      );
    }
    const taskSlug = buildTaskSlug(taskName, getStore().agent.worktreePrefix);

    // A configured template name that no longer resolves degrades to `default` instead of failing the spawn; the fallback is reported here, so the caller sees which template it lost.
    const orchestrator = resolveDefaultOrchestrator((message, kind) => {
      ctx.ui.notify(message, kind);
    });

    // Also scan the spawned worktree's .pi/agents/ — it can define a type the parent checkout lacks — unless the target is untrusted. The checkout is not provisioned yet, so only the parent project's directory is scanned here. The type resolves here rather than in `run`, so an unknown name fails the whole batch before any item spawns.
    const resolution = await resolveTypeOrDiscover(
      agentType,
      undefined,
      (message, kind) => {
        ctx.ui.notify(message, kind);
      },
    );
    if (resolution.kind === "ambiguous") {
      throw new Error(
        `Ambiguous agent type: ${agentType}. Candidates: ${resolution.candidates.join(", ")}. Use the exact registered name — nothing was spawned.`,
      );
    }
    if (resolution.kind === "not-found") {
      throw new Error(
        `Unknown agent type: ${agentType} — nothing was spawned. Use an exact registered name, or omit \`agent_type\` to use the configured default.`,
      );
    }

    // An explicit harness is validated here, before any item runs: an unknown
    // id, one this machine cannot launch, and one whose configuration codec
    // failed all refuse, because an explicit request never falls back to pi.
    // Nothing was spawned either way.
    const requestedHarness = resolveRequestedHarness(params.harness_type);

    // The harness the launch will use, resolved the way the launch resolves it.
    // A model key belongs to one harness's catalogue, so model resolution reads
    // this one value rather than resolving a harness of its own.
    const harness = resolveHarnessType(resolution.key, requestedHarness);

    // An unresolvable model fails here, before touching the in-flight attempt or leaving a checkout behind. Provenance is explicit (ModelRequest), never inferred from the args object.
    // The caller's own level wins over the one the listener injected; the
    // resolution below carries whichever wins as written.
    const thinking = readThinkingRequest(
      params as unknown as Record<string, unknown>,
    );
    const requested = await resolveSpawnModel(readModelRequest(params), {
      harness,
      registry: ctx.modelRegistry,
      parent: ctx.model,
      thinking,
      listModels: harnessModelReader(ctx),
    });

    // Resolution reports, the caller shows: a level outside the vocabulary is
    // a warning, and the launch proceeds with the level as written.
    for (const notice of requested.notices) ctx.ui.notify(notice, "warning");

    // The worktree target is resolved before anything spawns: a picked path
    // must exist in this repository, its branch comes from git, and a base a
    // new worktree starts from must name a commit git can check out.
    const worktree = await resolveWorktreeRequest(
      params.worktree,
      ctx,
      parseBaseBranch(params.base_branch),
    );

    // Delegation is always non-blocking: the call returns immediately and the
    // result is delivered as a message when the agent settles.
    const isBackground = true;

    return new DelegationProtocol({
      ctx,
      toolCallId,
      taskSlug,
      prompt,
      description: prompt.split("\n")[0].slice(0, 80) || prompt.slice(0, 80),
      agentType,
      resolvedType: resolution.key,
      orchestrator,
      fork: getAgentConfig(agentType)?.fork ?? false,
      modelChoice: modelChoiceFor(requested.resolved),
      requestedHarness,
      worktree,
      isBackground,
    });
  }

  /** Run the turn: compute the worktree the launch will provision, spawn through the coordinator, then project the spawn into the spawned or queued cue. Nothing is provisioned here — a queued run gets its worktree and pane only when it is granted a slot. */
  async run(signal: AbortSignal | undefined): Promise<DelegationResult> {
    const { ctx, isBackground, taskSlug, resolvedType } = this.intent;
    const pi = getPiInstance();

    // One id per spawn names the worktree branch AND the herdr agent. Minted through the manager, so it is unique against every retained spawn.
    const spawnId = getManager().mintSpawnId();
    // The checkout the launch will use, named by the same policy the sandbox uses, so the cue can name the branch the orchestrator merges without the worktree existing yet. `inherit` has none; `picked` passes through.
    const worktree = await this.resolveWorktree(pi, spawnId);

    // The level rides the choice, resolved together with the model it belongs
    // to, so nothing here re-derives one.
    const thinkingLevel = this.intent.modelChoice?.thinking ?? undefined;
    const modelName = modelChoiceName(this.intent.modelChoice);

    const { agentId, spawn } = await getCoordinator().spawn(ctx, {
      spawnId,
      type: resolvedType,
      prompt: this.intent.prompt,
      description: this.intent.description,
      taskSlug,
      orchestration: { mode: "auto", template: this.intent.orchestrator },
      modelChoice: this.intent.modelChoice,
      requestedHarness: this.intent.requestedHarness,
      fork: this.intent.fork,
      // Coordinates only: the launch provisions the checkout once the run holds a slot.
      worktree,
      invocation: {
        modelName,
        thinkingLevel,
        fork: this.intent.fork,
      },
      runInBackground: isBackground,
      signal: isBackground ? undefined : signal,
    });

    if (this.intent.toolCallId) {
      spawn.display.toolCallId = this.intent.toolCallId;
    }

    if (!isBackground) {
      // Status rides the details like the background cues' own: the tool layer
      // reads it to tell a completed run from one that was stopped.
      const details = buildAgentDetails(spawn, {
        includeRunInfo: true,
        includeStatus: true,
      });
      // Foreground results share the `{ agents: [...] }` shape with the batch
      // path so callers can read a single access pattern.
      details.agentId = agentId;
      if (hasOutcome(spawn.lifecycle) && spawn.lifecycle.status === "error") {
        throw new Error(
          `agent ${agentId} stopped with an error: ${spawn.lifecycle.error || "no error message was recorded"}`,
        );
      }
      return {
        message: `${settledHeadline(spawn)}\n\n${formatResultContent(spawn)}`,
        details,
      };
    }

    // The spawn-time cue is gated on the worktree the launch will provision, never on a spawn field: its branch names exactly the ref the orchestrator merges.
    const cueWorktree = worktree;
    if (spawn.lifecycle.phase === "queued") {
      const runningCount = getManager().listAgents(LIVE_AGENT_PHASES).length;
      const body = renderCue(
        this.intent.orchestrator.cues,
        "queued",
        queuedCueContext({
          agentId,
          worktree: cueWorktree,
          queueRunning: runningCount,
        }),
      );
      const details = buildAgentDetails(spawn);
      details.agentId = agentId;
      details.status = "queued";
      return {
        message: `[Agent queued] ${body}`,
        details,
      };
    }
    const body = renderCue(
      this.intent.orchestrator.cues,
      "spawned",
      spawnCueContext({ agentId, worktree: cueWorktree }),
    );
    const details = buildAgentDetails(spawn);
    details.agentId = agentId;
    details.status = "running";
    return { message: `[Agent spawned] ${body}`, details };
  }

  /**
   * The worktree the launch will use for `spawnId`: the caller's target with
   * the spawn id applied. `new` keeps the sandbox's naming policy, `inherit`
   * has none, and `picked` passes through untouched — the run works there
   * without owning it.
   */
  private async resolveWorktree(
    pi: ExtensionAPI,
    spawnId: string,
  ): Promise<AgentWorktree | undefined> {
    const selection = this.intent.worktree;
    switch (selection.kind) {
      case "inherit":
        return undefined;
      case "picked":
        return selection;
      case "new":
        return this.expectedWorktree(pi, spawnId, selection);
    }
  }

  /**
   * The worktree the launch will create for `spawnId`, or undefined outside a
   * repository. Pure naming: it applies the sandbox's own root resolution and
   * branch policy so the cue names the exact path the checkout will land on,
   * but creates nothing.
   */
  private async expectedWorktree(
    pi: ExtensionAPI,
    spawnId: string,
    selection: Extract<WorktreeSelection, { kind: "new" }>,
  ): Promise<
    { kind: "owned"; path: string; branch: string; base?: string } | undefined
  > {
    const repoRoot = await resolveMainCheckout(pi, getSessionCtx().cwd).catch(
      () => undefined,
    );
    if (repoRoot === undefined) return undefined;
    const prefix = getStore().agent.worktreePrefix;
    const root = resolveWorktreeRoot(getStore().agent.worktreeRoot, repoRoot);
    return {
      kind: "owned",
      path: buildWorktreePath(root, this.intent.taskSlug, spawnId, prefix),
      branch: buildWorktreeBranch(this.intent.taskSlug, spawnId, prefix),
      ...(selection.base === undefined ? {} : { base: selection.base }),
    };
  }
}

/**
 * Run a batch delegation: one validated call shape, one or more spawns.
 *
 * The single-item blocking guard lives here, not in the schema: a
 * non-background call must have exactly one item, and the check fires before
 * any item parses or any side effect runs. Every item parses — task name,
 * model, agent type and worktree — before any item runs, so a bad item fails
 * the whole call with no worktree, pane or spawn behind it. Two items sharing
 * a task name are refused for the same reason.
 *
 * Spawns run in parallel; the coordinator's registry caps concurrency and
 * queues overflow, so a 10-item batch against a 4-slot cap still fans out
 * cleanly without any new queuing in this layer.
 */
export async function runDelegationBatch(
  callParams: CowboyAgents,
  ctx: ExtensionContext,
  toolCallId: string,
  signal: AbortSignal | undefined,
): Promise<DelegationResult> {
  const itemInputs: PerItemParams[] = callParams.agents.map((item) => ({
    ...item,
  }));

  // Every item parses before any item runs, so one bad item fails the whole
  // call while nothing is provisioned.
  const protocols = await Promise.all(
    itemInputs.map((item) => DelegationProtocol.parse(item, ctx, toolCallId)),
  );
  rejectRepeatedTaskSlugs(protocols);

  const results = await Promise.all(protocols.map((p) => p.run(signal)));

  // Single-item foreground still nests its details under `agents[0]` so
  // every cowboy_agent return shape is `{ message, details: { agents: [...] } }`
  // — callers should never branch on the spawn count.
  const message = results.map((r) => r.message).join(BATCH_ITEM_SEPARATOR);
  const details = {
    agents: results.map((r) => r.details),
  };
  return { message, details };
}

/** A task name used twice in one call can never succeed: the first item is in flight by the time the second is admitted, so the registry refuses it and the call fails with the first agent's id lost. Refuse the repeat here instead, while nothing has spawned. */
function rejectRepeatedTaskSlugs(
  protocols: readonly DelegationProtocol[],
): void {
  const slugs = protocols.map((protocol) => protocol.intent.taskSlug);
  const repeated = slugs.filter((slug, index) => slugs.indexOf(slug) !== index);
  if (repeated.length === 0) return;
  throw new Error(
    `cowboy_agent received the same task_name more than once: ${[...new Set(repeated)].join(", ")} — nothing was spawned. Give every item in \`agents\` its own task_name.`,
  );
}

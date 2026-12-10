/**
 * agent-cleanup.ts — state-changing cleanup orchestration (policy lives in cleanup-policy.ts).
 * createWorktreeTeardown: worktree/branch/pane removal over injected actuators.
 * createCleanup: settled-or-recovered run cleanup over the assets seam — all
 * runs in the environment, not only the active one.
 * WorktreeTeardown/Cleanup: the two planes. WorktreeTeardownOutcome: removal result.
 * releaseSpace/releaseRunPlacement: the checkout and branch, and the run's own
 * panes, composed by removeResources in that order.
 * WorktreeRemovalTarget: the tree and panes a teardown removes through.
 * AgentCleanupRegistry: spawn lookup/drop surface.
 * Report-gated (only ended runs are cleaned up; live runs are refused, never stopped);
 * ordered: gate before removal, workspace before pane, branch only after confirmed checkout removal.
 */

import type { AgentSpawn, WorktreeRetentionReason } from "../types.js";
import {
  hasOutcome,
  isListedOwnership,
  ownerLabel,
  ownershipOf,
} from "../types.js";
import type { BranchCleanupResult } from "../infrastructure/git-client.js";
import { createLogger } from "../logger.js";
import { errorMessage } from "../utils.js";
import type { AgentHostRef, HostObservation } from "./agent-host.js";
import type {
  AgentAssets,
  CleanupDeps,
  Located,
  RunTeardown,
} from "./agent-assets.js";
import {
  ambiguousReport,
  assembleReport,
  assessRemovability,
  forcedFields,
  keptReport,
  paneDispositionFor,
  planRecovered,
  recordedSettlement,
  recoveryGate,
  recoveryRefusalReason,
  removalMechanismOf,
  shouldDropSpawn,
  type CleanupOptions,
  type CleanupPlan,
  type CleanupReport,
  type CleanupResult,
  type DiscoveryBasis,
  type PaneOutcome,
  type PaneRemovalContext,
  type RemovablePlan,
  type SettlementVerdict,
  type SpaceOccupancy,
  type SpaceTeardownResult,
  type WorktreeKeptReason,
  type WorktreeOutcome,
  type WorktreeRemovalMechanism,
  type WorktreeTarget,
} from "./cleanup-policy.js";

export type { CleanupDeps } from "./agent-assets.js";

const log = createLogger("cleanup");

/** The agent-tracking surface cleanup needs — injected by the caller. */
export interface AgentCleanupRegistry {
  getSpawn(id: string): AgentSpawn | undefined;
  /** Drop a terminal spawn from tracking (after its resources are gone). */
  dropSpawn(spawn: AgentSpawn): void;
}

/* ── Addresses ─────────────────────────────────────────────────────────── */

/** Actuator address: memory's ref refreshed from the multiplexer's live report; recovered runs rebuild it with `paneCreated` false; no pane address means no ref (git plane removes the checkout). `multiplexer` is the plane the pane was read in, so a tracked run's persisted address keeps the plane that minted it and is never re-stamped with this session's. */
function hostRefFor(located: Located): AgentHostRef | undefined {
  const pane = located.pane;
  const workspaceId = pane?.workspaceId ?? located.worktree?.workspaceId;
  if (pane === null || workspaceId === undefined) return undefined;
  return {
    multiplexer: pane.multiplexer,
    name: located.branch,
    paneId: pane.paneId,
    tabId: pane.tabId,
    workspaceId,
    paneCreated: located.paneCreated,
  };
}

/* ── Removal ───────────────────────────────────────────────────────────── */

/**
 * Remove the extension-owned worktree (failures reported, not hidden); a missing
 * ref/workspace means never adopted, so the git fallback removes it.
 *
 * A workspace is released through herdr and the checkout is then read back: the
 * workspace can be gone (its last pane closed with it) while the checkout it
 * held still sits on disk, and only the git plane can remove that one.
 */
async function removeOwnedTree(
  deps: CleanupDeps,
  worktree: WorktreeTarget,
  ref?: AgentHostRef,
): Promise<Extract<WorktreeOutcome, { kind: "removed" | "removal-failed" }>> {
  const viaHost = workspaceRemovalTarget(worktree, ref);
  const released =
    viaHost === undefined || (await deps.removeSpaceAssociation(viaHost));
  const removed =
    released &&
    (!(await deps.worktreeExists(worktree.worktreePath)) ||
      (await deps.removeGitWorktree(worktree.worktreePath, worktree.repoCwd)));
  if (!removed) {
    return {
      kind: "removal-failed",
      path: worktree.worktreePath,
      detail: released
        ? "git did not confirm the worktree removal"
        : "herdr did not release the worktree's workspace",
    };
  }
  return { kind: "removed", path: worktree.worktreePath };
}

/**
 * Pane outcomes for a removal, one per pane known to the environment: a removed
 * tree takes its workspace's panes with it; a pane in another workspace (such as
 * an earlier run's pane left behind by a handover) survives and is closed only if
 * the extension created it; a surviving tree keeps every pane it hosts.
 */
async function paneOutcomes(
  deps: CleanupDeps,
  panes: readonly AgentHostRef[],
  removal:
    | { readonly kind: "retained" }
    | {
        readonly kind: "removed";
        readonly mechanism: WorktreeRemovalMechanism | null;
        readonly workspaceId: string | undefined;
      },
): Promise<readonly PaneOutcome[]> {
  const outcomes: PaneOutcome[] = [];
  for (const pane of panes) {
    const disposition = paneDispositionFor(pane, removal);
    switch (disposition.kind) {
      case "closed-with-workspace":
        outcomes.push({ kind: "closed", paneId: pane.paneId });
        break;
      case "close":
        await deps.closeRunPlacement(pane);
        outcomes.push({ kind: "closed", paneId: pane.paneId });
        break;
      case "leave-open":
        outcomes.push({ kind: "open", paneId: pane.paneId });
        break;
    }
  }
  return outcomes;
}

/**
 * Pane outcomes for a checkout proven absent: the settlement verdict never
 * reads a pane on the tracked path, so read each here and state only what was
 * observed. A live pane stays open; a gone address is reported gone (never
 * closed — the extension did not close it); an unreadable pane is reported
 * unknown (never evidence either way, and the drop does not rest on it).
 */
async function paneOutcomesForAbsentTree(
  assets: AgentAssets,
  panes: readonly AgentHostRef[],
): Promise<readonly PaneOutcome[]> {
  const outcomes: PaneOutcome[] = [];
  for (const pane of panes) {
    let observation: HostObservation | undefined;
    try {
      observation = await assets.observe(pane);
    } catch {
      outcomes.push({ kind: "unknown", paneId: pane.paneId });
      continue;
    }
    outcomes.push(
      observation === undefined
        ? { kind: "gone", paneId: pane.paneId }
        : { kind: "open", paneId: pane.paneId },
    );
  }
  return outcomes;
}

/**
 * Close the run's own located placement before its space is considered. Only a
 * tracked run's recorded address proves the pane is its own; a recovered pane is
 * adopted, never closed. A caller skips this when the space removal closes the
 * pane with its workspace (see workspaceRemovalTarget).
 */
async function closeOwnPlacement(
  assets: AgentAssets,
  current: AgentHostRef | undefined,
  tracked: boolean,
): Promise<PaneOutcome | undefined> {
  if (current === undefined || !tracked) return undefined;
  await assets.closeRunPlacement(current);
  return { kind: "closed", paneId: current.paneId };
}

/** Remove the checkout/workspace and, only after a confirmed removal, its branch. */
async function releaseSpace(
  deps: CleanupDeps,
  plan: RemovablePlan,
  address: AgentHostRef | undefined,
): Promise<SpaceTeardownResult> {
  if (plan.kind === "no-worktree") {
    return {
      worktree: { kind: "none" },
      branch: { kind: "not-applicable" },
      retainedForOthers: false,
    };
  }
  const { worktree } = plan;
  const outcome = await removeOwnedTree(deps, worktree, address);
  if (outcome.kind === "removed") {
    return {
      worktree: outcome,
      branch: await deps.deleteBranch(
        {
          branch: worktree.branchName,
          worktreePath: worktree.worktreePath,
          repoCwd: worktree.repoCwd,
        },
        worktree.multiplexer,
      ),
      retainedForOthers: false,
    };
  }
  return {
    worktree: outcome,
    branch: { kind: "not-applicable" },
    retainedForOthers: false,
  };
}

/** What a space outcome means for the panes of the run being cleaned up. */
function paneContextFor(
  plan: RemovablePlan,
  space: SpaceTeardownResult,
): PaneRemovalContext {
  if (plan.kind === "no-worktree") {
    return { kind: "removed", mechanism: null, workspaceId: undefined };
  }
  if (space.worktree.kind === "removed") {
    return {
      kind: "removed",
      mechanism: removalMechanismOf(plan.worktree),
      workspaceId: plan.worktree.workspaceId,
    };
  }
  return { kind: "retained" };
}

/** Close or retain the run's own panes for the given removal context. */
async function releaseRunPlacement(
  deps: CleanupDeps,
  panes: readonly AgentHostRef[],
  context: PaneRemovalContext,
): Promise<readonly PaneOutcome[]> {
  return paneOutcomes(deps, panes, context);
}

async function removeResources(
  deps: CleanupDeps,
  plan: RemovablePlan,
  address: AgentHostRef | undefined,
  own: PaneOutcome | undefined,
): Promise<CleanupResult> {
  const space = await releaseSpace(deps, plan, address);
  const rest =
    own === undefined
      ? plan.panes
      : plan.panes.filter((pane) => pane.paneId !== address?.paneId);
  const panes = await releaseRunPlacement(
    deps,
    rest,
    paneContextFor(plan, space),
  );
  return {
    run: { panes: own === undefined ? panes : [own, ...panes] },
    space,
  };
}

/* ── Shared worktree teardown ──────────────────────────────────────────── */

export type WorktreeTeardownOutcome =
  | {
      kind: "removed";
      path: string;
      branchName: string;
      via: WorktreeRemovalMechanism;
      branch: BranchCleanupResult;
    }
  | { kind: "kept"; path: string; reason: WorktreeRetentionReason }
  | { kind: "absent"; path?: string }
  | { kind: "removal-failed"; path: string; detail: string };

/**
 * Removal target: the tree, the address through which it is removed, and every pane
 * known to the environment (current first). The address is the current
 * placement's — a removal releases that workspace, and an ended run's pane may
 * sit in another one — while each pane carries its own address, so closing a pane
 * never depends on callers having to pair them up.
 */
export interface WorktreeRemovalTarget {
  readonly worktree: WorktreeTarget;
  /** The placement whose workspace the removal releases; absent removes through git. */
  readonly address: AgentHostRef | undefined;
  readonly panes: readonly AgentHostRef[];
}

/** The state-changing teardown plane: worktree, then branch, then pane. */
interface WorktreeTeardown {
  /** Tear down one worktree; a detached target runs only the git fallback; never stops an agent. */
  removeWorktree(
    target: WorktreeRemovalTarget,
    opts?: CleanupOptions,
  ): Promise<WorktreeTeardownOutcome>;
}

interface Cleanup extends WorktreeTeardown {
  /** Tear down one settled (or recovered) run's artifacts, then report. */
  cleanupAgent(
    agentId: string,
    registry: AgentCleanupRegistry,
    opts?: CleanupOptions,
  ): Promise<CleanupReport>;
}

/** Bind the teardown plane over its actuators; an absent tree reports before any gate or removal runs. */
export function createWorktreeTeardown(deps: CleanupDeps): WorktreeTeardown {
  return {
    async removeWorktree(
      target: WorktreeRemovalTarget,
      opts?: CleanupOptions,
    ): Promise<WorktreeTeardownOutcome> {
      const { worktree, panes, address } = target;
      try {
        // Applies to multiplexer and git targets alike: a rolled-back create has neither checkout nor workspace.
        if (!(await deps.worktreeExists(worktree.worktreePath))) {
          return { kind: "absent", path: worktree.worktreePath };
        }

        const before = await assessRemovability(
          deps.isWorktreeDirty,
          opts,
          worktree,
        );
        if (before.kind === "kept") {
          return {
            kind: "kept",
            path: worktree.worktreePath,
            reason: before.reason,
          };
        }

        const outcome = await removeOwnedTree(deps, worktree, address);
        if (outcome.kind === "removal-failed") return outcome;
        const mechanism = removalMechanismOf(worktree);
        // Panes close before branch cleanup so a git-owned pane only closes after confirmed checkout removal.
        await paneOutcomes(deps, panes, {
          kind: "removed",
          mechanism,
          workspaceId: worktree.workspaceId,
        });
        const branch = await deps.deleteBranch(
          {
            branch: worktree.branchName,
            worktreePath: worktree.worktreePath,
            repoCwd: worktree.repoCwd,
          },
          worktree.multiplexer,
        );
        return {
          kind: "removed",
          path: worktree.worktreePath,
          branchName: worktree.branchName,
          via: mechanism,
          branch,
        };
      } catch (err: unknown) {
        return {
          kind: "removal-failed",
          path: worktree.worktreePath,
          detail: errorMessage(err),
        };
      }
    },
  };
}

/* ── Shared spaces ────────────────────────────────────────────────────── */

/**
 * The address a removal goes through, or undefined when it is the git fallback.
 * A multiplexer removal closes the workspace its address lives in, and every pane
 * in that workspace — so a pane there is taken by the removal, and a pane
 * elsewhere survives it. A git-plane removal touches no placement at all.
 */
function workspaceRemovalTarget(
  worktree: WorktreeTarget,
  address: AgentHostRef | undefined,
): AgentHostRef | undefined {
  return removalMechanismOf(worktree) === "multiplexer" ? address : undefined;
}

/**
 * Whether the space this plan would remove holds anything besides this run.
 *
 * Only a multiplexer removal of a checkout destroys a workspace, so only that
 * case can take a sibling with it. Reading the registry is the only way to know,
 * and a failed read is not an empty space: that answers `unreadable`, which the
 * caller refuses on.
 */
async function spaceOccupancy(
  assets: AgentAssets,
  plan: CleanupPlan,
  address: AgentHostRef | undefined,
): Promise<SpaceOccupancy> {
  if (plan.kind !== "worktree") return { kind: "exclusive" };
  const target = workspaceRemovalTarget(plan.worktree, address);
  if (target === undefined) return { kind: "exclusive" };
  // A multiplexer whose workspaces are per-placement (Rex layers) never shares
  // one, so there is nothing to scan and no sibling to protect; skipping also
  // avoids refusing cleanup on a transient read failure.
  if (!(assets.sharedWorkspaces ?? true)) return { kind: "exclusive" };
  try {
    const tenants = await assets.otherTenants(
      {
        workspaceId: target.workspaceId,
        checkoutPath: plan.worktree.worktreePath,
      },
      target.paneId,
    );
    return tenants.length === 0
      ? { kind: "exclusive" }
      : { kind: "shared", tenants };
  } catch (error: unknown) {
    return { kind: "unreadable", detail: errorMessage(error) };
  }
}

/* ── The environment ───────────────────────────────────────────────────── */

/**
 * Every pane known to the environment, current first: the located pane (a live
 * read, which may correct a stale record), followed by the panes that earlier
 * runs engaged. Each address appears only once — a handover may reuse a pane,
 * but it remains a single pane.
 */
function environmentPanes(
  current: AgentHostRef | undefined,
  hint: AgentSpawn | undefined,
): readonly AgentHostRef[] {
  const panes: AgentHostRef[] = current === undefined ? [] : [current];
  for (const run of hint === undefined ? [] : hint.execution.history) {
    if (panes.some((known) => known.paneId === run.host.paneId)) continue;
    panes.push(run.host);
  }
  return panes;
}

/**
 * The runs whose harness state cleanup must undo, oldest first: every ended run at the
 * pane and tree it prepared, followed by the active run at the address cleanup
 * located — the live read is fresher than the record, and that tree is the one
 * the dirty probe is about to read.
 */
function teardownRuns(
  hint: AgentSpawn | undefined,
  located: Located,
): readonly RunTeardown[] {
  if (hint === undefined) return [];
  const ended = hint.execution.history.map((run) => ({
    harness: run.harness,
    paneId: run.host.paneId,
    cwd: run.cwd,
  }));
  const active =
    hint.execution.harness === undefined
      ? []
      : [
          {
            harness: hint.execution.harness,
            paneId: located.pane?.paneId ?? null,
            cwd: located.worktree?.path ?? null,
          },
        ];
  return [...ended, ...active];
}

/* ── The cleanup plane ─────────────────────────────────────────────────── */

/** Settlement gate conclusion, plus the outcome the report will carry; refusals name why nothing was touched. */
type CleanupVerdict =
  | { kind: "torn-down"; settlement: SettlementVerdict }
  | {
      kind: "refused";
      settlement: SettlementVerdict;
      reason: WorktreeKeptReason;
      /** Whether the operator override can change this refusal (see keptReport). */
      forceable: boolean;
    };

/** Bind state-changing cleanup over the assets seam (the composition all callers use). */
export function createCleanup(assets: AgentAssets): Cleanup {
  const teardown = createWorktreeTeardown(assets);

  /** Recovered-path verdict carrying the unread deliverable. */
  function recovered(
    agentId: string,
    basis: DiscoveryBasis,
  ): SettlementVerdict {
    return {
      kind: "discovered",
      basis,
      deliverable: assets.deliverable(agentId),
    };
  }

  async function verdictFor(
    agentId: string,
    located: Located,
    hint: AgentSpawn | undefined,
    opts?: CleanupOptions,
  ): Promise<CleanupVerdict> {
    // Memory is the only settlement witness; a live run is refused outright (no probe, no stop).
    if (hint !== undefined) {
      const settlement = recordedSettlement(hint);
      return hasOutcome(hint.lifecycle)
        ? { kind: "torn-down", settlement }
        : {
            kind: "refused",
            settlement,
            reason: { kind: "agent-active", phase: hint.lifecycle.phase },
            // Force never stops a run — see stop_cowboy_agent.
            forceable: false,
          };
    }

    // No recorded end: force overrides without reading; otherwise the multiplexer's live read decides (unreadable refuses — never evidence the run is over).
    if (opts?.force !== undefined) {
      return {
        kind: "torn-down",
        settlement: recovered(agentId, { kind: "forced" }),
      };
    }
    let observation: HostObservation | undefined;
    if (located.pane !== null) {
      try {
        observation = await assets.observe(located.pane);
      } catch (err: unknown) {
        const basis: DiscoveryBasis = {
          kind: "pane-unreadable",
          detail: errorMessage(err),
        };
        return {
          kind: "refused",
          settlement: recovered(agentId, basis),
          reason: recoveryRefusalReason(basis),
          // Force overrides the read it could not make; the refusal is bypassable.
          forceable: true,
        };
      }
    }
    const gate = recoveryGate(observation);
    return gate.kind === "allow"
      ? { kind: "torn-down", settlement: recovered(agentId, gate.basis) }
      : {
          kind: "refused",
          settlement: recovered(agentId, gate.basis),
          reason: recoveryRefusalReason(gate.basis),
          // A pane still reporting `working` is exactly what force exists to override.
          forceable: true,
        };
  }

  /** Clean up one ended run end-to-end (best effort); a refusal removes nothing — no tree, branch, pane, or stop. */
  async function cleanupAgent(
    agentId: string,
    registry: AgentCleanupRegistry,
    opts?: CleanupOptions,
  ): Promise<CleanupReport> {
    const hint = registry.getSpawn(agentId);
    const located = await assets.locate(agentId, hint);
    if (located.kind === "not-found") {
      throw new Error(`Agent ${agentId} not found.`);
    }
    if (located.kind === "ambiguous") {
      // Contested id: cleanup arbitrates nothing, the orchestrator decides by hand.
      return ambiguousReport(
        agentId,
        hint === undefined ? "recovered" : "tracked",
        hint === undefined
          ? recovered(agentId, { kind: "artifacts-ambiguous" })
          : recordedSettlement(hint),
        located.candidates.map((candidate) => candidate.worktreePath),
      );
    }

    // Another plane minted this record: its pane id is a name only in that
    // multiplexer, and the checkout it names may be in use there right now.
    // Nothing of it is this session's to probe, stop, or remove.
    if (hint !== undefined && !isListedOwnership(ownershipOf(hint))) {
      const current = hostRefFor(located);
      return keptReport(
        agentId,
        located.source,
        planRecovered(located, environmentPanes(current, hint)),
        recordedSettlement(hint),
        {
          reason: {
            kind: "unverifiable",
            detail: `it belongs to ${ownerLabel(hint, assets.multiplexer) ?? "another multiplexer"}, so this session cannot observe its pane or remove its checkout`,
          },
          forceable: false,
        },
      );
    }

    const current = hostRefFor(located);
    const plan = planRecovered(located, environmentPanes(current, hint));
    const verdict = await verdictFor(agentId, located, hint, opts);
    if (verdict.kind === "refused") {
      return keptReport(agentId, located.source, plan, verdict.settlement, {
        reason: verdict.reason,
        forceable: verdict.forceable,
      });
    }

    // A workspace is shared: several agents live in one, each in its own tab, and
    // removing the space takes all of them. The checkout waits for the last
    // tenant; this run's own self-created placement still closes. Checked before
    // any pane is touched, so a sibling is never collateral of one agent's teardown.
    const occupancy = await spaceOccupancy(assets, plan, current);
    if (occupancy.kind === "unreadable") {
      return keptReport(agentId, located.source, plan, verdict.settlement, {
        reason: {
          kind: "unverifiable",
          detail: `could not check the workspace for other agents (${occupancy.detail})`,
        },
        // Force removes worktrees, never other agents: a sibling's run is not
        // this operator's to destroy at any price.
        forceable: false,
      });
    }

    // Ordered before the dirty probe — see Harness.teardown. Every run the
    // environment engaged is undone, not only the active one: a handover's
    // outgoing harness left its own pane state behind.
    const runs = teardownRuns(hint, located);
    if (runs.length > 0) {
      try {
        await assets.teardownEnvironment({ subagentId: agentId, runs });
      } catch (err: unknown) {
        // The seam isolates each run's failure; this guards against faults in
        // teardown itself so cleanup still reaches the worktree.
        log.warn("environment teardown failed during cleanup", {
          spawnId: agentId,
          error: errorMessage(err),
        });
      }
    }

    if (occupancy.kind === "shared") {
      const own = await closeOwnPlacement(
        assets,
        current,
        located.source === "tracked",
      );
      const rest = await releaseRunPlacement(
        assets,
        plan.panes.filter((pane) => pane.paneId !== current?.paneId),
        { kind: "retained" },
      );
      const result: CleanupResult = {
        run: { panes: own === undefined ? rest : [own, ...rest] },
        space: {
          worktree:
            plan.kind === "worktree"
              ? { kind: "kept", path: plan.worktree.worktreePath }
              : { kind: "none" },
          branch: { kind: "not-applicable" },
          retainedForOthers: true,
        },
      };
      const report = assembleReport(
        agentId,
        located.source,
        plan,
        verdict.settlement,
        result,
        opts,
      );
      if (shouldDropSpawn(result.run, result.space) && hint !== undefined)
        registry.dropSpawn(hint);
      return report;
    }

    if (plan.kind === "worktree-unlocatable") {
      // An unlocatable tree whose path is absent from disk is already gone:
      // absence is established from the path alone (no repo cwd can address
      // a removal or a dirty probe at a directory that is not there), and
      // the branch stays — only a confirmed checkout removal earns a delete.
      if (
        plan.worktreePath !== null &&
        !(await assets.worktreeExists(plan.worktreePath))
      ) {
        const result: CleanupResult = {
          run: { panes: await paneOutcomesForAbsentTree(assets, plan.panes) },
          space: {
            worktree: { kind: "absent", path: plan.worktreePath },
            branch: { kind: "not-applicable" },
            retainedForOthers: false,
          },
        };
        const report: CleanupReport = {
          agentId,
          source: located.source,
          // Even this hand-built report carries the marker: a forced pass that
          // lands here must not read as a routine "already gone".
          outcome: { kind: "torn-down", ...forcedFields(opts) },
          branchName: plan.branchName,
          settlement: verdict.settlement,
          panes: result.run.panes,
          worktree: result.space.worktree,
          branch: result.space.branch,
        };
        // A recovered run has no record to forget; drop only tracked spawns.
        if (shouldDropSpawn(result.run, result.space) && hint !== undefined)
          registry.dropSpawn(hint);
        return report;
      }
      return keptReport(agentId, located.source, plan, verdict.settlement, {
        reason: {
          kind: "unverifiable",
          detail: "missing worktree path or repo cwd",
        },
        // Force cannot address a removal with no repo cwd — not bypassable.
        forceable: false,
      });
    }

    if (plan.kind === "worktree") {
      const gate = await assessRemovability(
        assets.isWorktreeDirty,
        opts,
        plan.worktree,
      );
      if (gate.kind === "kept") {
        return keptReport(agentId, located.source, plan, verdict.settlement, {
          reason: gate.reason,
          // The dirty/unverifiable probe is exactly what force skips.
          forceable: true,
        });
      }
    }

    // A removal that closes the workspace closes this pane with it. Closing the
    // pane first would destroy the workspace the removal addresses: herdr keeps a
    // workspace only while it has a pane, and its answer to the removal would be
    // `workspace_not_found`.
    const own =
      plan.kind === "worktree" &&
      workspaceRemovalTarget(plan.worktree, current) !== undefined
        ? undefined
        : await closeOwnPlacement(
            assets,
            current,
            located.source === "tracked",
          );
    const result = await removeResources(assets, plan, current, own);
    const report = assembleReport(
      agentId,
      located.source,
      plan,
      verdict.settlement,
      result,
      opts,
    );
    // A recovered run has no record to forget; drop only tracked spawns.
    if (shouldDropSpawn(result.run, result.space) && hint !== undefined)
      registry.dropSpawn(hint);
    return report;
  }

  return { ...teardown, cleanupAgent };
}

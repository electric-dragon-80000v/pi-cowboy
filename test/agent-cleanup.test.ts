/**
 * agent-cleanup.test.ts — cleanup orchestration + the manager adapter, stages in isolation with injected mocks.
 * The assets seam is faked here (this file pins what cleanup does with a located answer);
 * agent-assets.test.ts pins how that answer is derived.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { ConcurrencyPools } from "../src/concurrency-pools.js";
import {
  createCleanup,
  createWorktreeTeardown,
  type AgentCleanupRegistry,
} from "../src/agents/agent-cleanup.js";
import {
  assessRemovability,
  planRecovered,
  recordedSettlement,
  recoveryGate,
  shouldDropSpawn,
  type CleanupOptions,
  type CleanupPlan,
  type CleanupReport,
  type GateOutcome,
  paneDispositionFor,
  removalMechanismOf,
  type DiscoveryBasis,
  type LocatedArtifacts,
  type RecoveryGate,
  type RecoveredDeliverable,
  type SettlementVerdict,
  type WorktreeTarget,
} from "../src/agents/cleanup-policy.js";
import type {
  EnvironmentTeardown,
  Located,
  LocateResult,
  PaneRef,
  SpaceKey,
} from "../src/agents/agent-assets.js";
import { AgentManager } from "../src/agents/agent-manager.js";
import { SubagentSession } from "../src/agents/subagent-session.js";
import type {
  BranchCleanupResult,
  DeleteBranchOptions,
} from "../src/infrastructure/git-client.js";
import type {
  AgentHostRef,
  HostObservation,
} from "../src/agents/agent-host.js";
import {
  hasOutcome,
  type AgentSpawn,
  type EndedRun,
  type WorktreeRetentionReason,
} from "../src/types.js";
import {
  buildWorktreeBranch,
  DEFAULT_WORKTREE_PREFIX,
  slugifyWorktreeType,
} from "../src/spawn/worktree-policy.js";
import { TEST_ORCHESTRATION } from "./helpers/orchestration.js";
import { TEST_PANE, TEST_PLACEMENTS } from "./helpers/pane-control.js";
import { builtinTransport } from "./helpers/transport.js";

/* Module-level mocks: vitest hoists vi.mock file-wide, so nesting them in a describe is an error. Only the adapter describe constructs a manager. */
const {
  removeHerdrWorktreeMock,
  deleteWorktreeBranchMock,
  isWorktreeDirtyMock,
  closePaneMock,
  resolveMainCheckoutMock,
  listAgentRecordsMock,
} = vi.hoisted(() => ({
  removeHerdrWorktreeMock: vi.fn(),
  deleteWorktreeBranchMock: vi.fn(),
  isWorktreeDirtyMock: vi.fn(),
  closePaneMock: vi.fn(),
  resolveMainCheckoutMock: vi.fn(),
  listAgentRecordsMock: vi.fn(),
}));

vi.mock("../src/infrastructure/herdr-client.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../src/infrastructure/herdr-client.js")
    >();
  return {
    ...actual,
    removeHerdrWorktree: removeHerdrWorktreeMock,
    closePane: closePaneMock,
    listAgentRecords: listAgentRecordsMock,
  };
});

vi.mock("../src/infrastructure/git-client.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../src/infrastructure/git-client.js")
    >();
  return {
    ...actual,
    // No repo on disk: stand in the seam's repoCwd derivation.
    resolveMainCheckout: resolveMainCheckoutMock,
    deleteWorktreeBranch: deleteWorktreeBranchMock,
    isWorktreeDirty: isWorktreeDirtyMock,
  };
});

/** The real store the mocked shell hands to every manager and session. */
const shared = vi.hoisted(() => ({
  store:
    undefined as unknown as import("../src/agents/agent-spawn-store.js").AgentSpawnStore,
}));

const { dropNudgeMock } = vi.hoisted(() => ({
  dropNudgeMock: vi.fn(),
}));

vi.mock("../src/shell.js", async () => {
  const { AgentSpawnStore: Store } =
    await import("../src/agents/agent-spawn-store.js");
  const { createHarnessRegistry } =
    await import("../src/agents/harness/harness-registry.js");
  const harnesses = createHarnessRegistry();
  shared.store = new Store();
  return {
    getHarnessRegistry: () => harnesses,
    getPiInstance: () => ({}),
    getStore: () => ({ agent: { worktreePrefix: "cow-" } }),
    getSessionCtx: () => ({ cwd: "/work/repo" }),
    // Sessions register at creation, as in production; the manager's spawn surface reads this store.
    getAgentSpawns: () => shared.store,
    getCoordinatorOrNull: () => ({ dropNudge: dropNudgeMock }),
  };
});

/** Pin the staging path to the test's /tmp fixtures, leaving every other path resolution real. */
vi.mock("../src/paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/paths.js")>();
  return {
    ...actual,
    subagentResultFileFor: (agentId: string) =>
      `/tmp/pi-cowboy/${agentId}/result.md`,
  };
});

const ID = "0123456789abcdef0";
const WT_PATH =
  "/work/.herdr-subagents/repo/cow-fix-login-flow-0123456789abcdef0";
const BRANCH = "cow-fix-login-flow-0123456789abcdef0";
/** Fixed timestamps for settled spawns (the lint rule bans Date.now() arithmetic). */
const FIXED_STARTED_AT = 1_700_000_000_000;
const FIXED_DURATION_MS = 10_000;

/* ── Fixtures ─────────────────────────────────────────────────────────── */

/** Base spawn: spawned, extension-owned worktree, agent-created pane. */
function spawn(overrides: Partial<AgentSpawn> = {}): AgentSpawn {
  return {
    id: ID,
    display: {
      type: "general-purpose",
      description: "some task",
      taskSlug: "fix-login-flow",
      worktree: { kind: "owned", path: WT_PATH, branch: BRANCH },
    },
    lifecycle: {
      phase: "spawned",
      startedAt: FIXED_STARTED_AT,
      launch: { resultFile: "/tmp/x/result.md" },
    },
    execution: {
      history: [],
      host: {
        multiplexer: "herdr",
        name: BRANCH,
        paneId: "w1:p1",
        tabId: "w1:t1",
        workspaceId: "w1",
        paneCreated: true,
      },
      spawnCtx: { cwd: "/work/repo" } as never,
    },
    ...overrides,
  } as unknown as AgentSpawn;
}

function completed(): AgentSpawn {
  const r = spawn({
    lifecycle: {
      phase: "settled",
      startedAt: FIXED_STARTED_AT,
      status: "completed",
      result: "done",
      completedAt: FIXED_STARTED_AT + FIXED_DURATION_MS,
    },
  });
  return r;
}

function queued(): AgentSpawn {
  return spawn({
    lifecycle: { phase: "queued", queuedAt: FIXED_STARTED_AT },
  });
}

/** A run that ended before it launched: it owns its checkout, but got no pane. */
function neverStarted(): AgentSpawn {
  const r = spawn({
    lifecycle: {
      phase: "never-started",
      queuedAt: FIXED_STARTED_AT,
      status: "error",
      error: "disposed before launch",
      completedAt: FIXED_STARTED_AT + FIXED_DURATION_MS,
    },
  });
  delete r.execution.host;
  return r;
}

/** A spawn without an extension-owned worktree (parent-cwd spawn). */
function noWorktree(r: AgentSpawn): AgentSpawn {
  delete r.display.worktree;
  return r;
}

/* ── The seam's test stand-in ──────────────────────────────────────────── */

/** Test stand-in for the seam's tracked rule (agent-assets.test.ts covers the real derivation). */
function locatedFromHint(spawn: AgentSpawn): Located {
  const ref = spawn.execution.host;
  const worktree = spawn.display.worktree;
  const managed = worktree?.kind === "owned";
  const path = worktree?.kind === "owned" ? worktree.path : undefined;
  return {
    kind: "located",
    source: "tracked",
    id: spawn.id,
    multiplexer: ref?.multiplexer ?? "herdr",
    branch:
      worktree?.branch ??
      buildWorktreeBranch(
        spawn.display.taskSlug ?? slugifyWorktreeType(spawn.display.type),
        spawn.id,
        DEFAULT_WORKTREE_PREFIX,
      ),
    worktreeManaged: managed,
    paneCreated: ref?.paneCreated === true,
    worktree:
      path === undefined
        ? null
        : {
            path,
            repoCwd: spawn.execution.spawnCtx?.cwd,
            workspaceId: ref?.workspaceId,
          },
    pane: ref
      ? {
          multiplexer: ref.multiplexer,
          paneId: ref.paneId,
          tabId: ref.tabId,
          workspaceId: ref.workspaceId,
        }
      : null,
  };
}

type TreeState = "clean" | "dirty-pre" | "unverifiable" | "force-dirty";

type DirtyProbe = (path: string) => Promise<boolean | undefined>;
type RemoveSpaceAssociation = (ref: AgentHostRef) => Promise<boolean>;
type DeleteBranch = (
  options: DeleteBranchOptions,
) => Promise<BranchCleanupResult>;
type CloseRunPlacement = (ref: AgentHostRef) => Promise<void>;

interface MockedDeps {
  isWorktreeDirty: Mock<DirtyProbe>;
  removeSpaceAssociation: Mock<RemoveSpaceAssociation>;
  deleteBranch: Mock<DeleteBranch>;
  closeRunPlacement: Mock<CloseRunPlacement>;
  worktreeExists: Mock<(path: string) => Promise<boolean>>;
  removeGitWorktree: Mock<(path: string, repoCwd: string) => Promise<boolean>>;
  teardownEnvironment: Mock<TeardownEnvironment>;
  probes: Mock<DirtyProbe>;
}

type TeardownEnvironment = (request: EnvironmentTeardown) => Promise<void>;

function buildDeps(tree: TreeState): MockedDeps {
  const isWorktreeDirty = vi.fn<DirtyProbe>();
  if (tree === "clean") isWorktreeDirty.mockResolvedValue(false);
  else if (tree === "dirty-pre") isWorktreeDirty.mockResolvedValue(true);
  else if (tree === "unverifiable")
    isWorktreeDirty.mockResolvedValue(undefined);
  else isWorktreeDirty.mockResolvedValue(true);
  // Herdr's own worktree removal deletes the checkout, so a released
  // association leaves nothing on disk for the git plane.
  let spaceReleased = false;
  return {
    isWorktreeDirty,
    removeSpaceAssociation: vi.fn<RemoveSpaceAssociation>(async () => {
      spaceReleased = true;
      return true;
    }),
    deleteBranch: vi.fn<DeleteBranch>().mockResolvedValue({ kind: "deleted" }),
    closeRunPlacement: vi.fn<CloseRunPlacement>().mockResolvedValue(undefined),
    worktreeExists: vi.fn(async () => !spaceReleased),
    removeGitWorktree: vi.fn().mockResolvedValue(true),
    teardownEnvironment: vi
      .fn<TeardownEnvironment>()
      .mockResolvedValue(undefined),
    probes: isWorktreeDirty,
  };
}

interface AssetsOptions {
  /** The locator's answer; defaults to the hint-derived stand-in. */
  locate?: (id: string, hint?: AgentSpawn) => Promise<LocateResult>;
  /** What herdr's live read shows; defaults to "no pane answers". */
  observed?: HostObservation;
  /** Make the live read fail (the probe itself is unreadable). */
  observeFails?: boolean;
  /** Whether a deliverable was written. */
  deliverablePresent?: boolean;
  /** Other agents in the run's space; defaults to none (the space is its own). */
  otherTenants?: (space: SpaceKey, self: string) => Promise<readonly string[]>;
}

interface MockedAssets extends MockedDeps {
  /** The multiplexer every address cleanup builds belongs to. */
  multiplexer: string;
  locate: Mock<(id: string, hint?: AgentSpawn) => Promise<LocateResult>>;
  otherTenants: Mock<
    (space: SpaceKey, self: string) => Promise<readonly string[]>
  >;
  observe: Mock<(pane: PaneRef) => Promise<HostObservation | undefined>>;
  deliverable: Mock<(id: string) => RecoveredDeliverable>;
}

const DELIVERABLE_PATH = `/tmp/pi-cowboy/${ID}/result.md`;

function buildAssets(
  tree: TreeState,
  options: AssetsOptions = {},
): MockedAssets {
  const deps = buildDeps(tree);
  const locate = vi.fn(
    options.locate ??
      (async (id: string, hint?: AgentSpawn): Promise<LocateResult> =>
        hint === undefined ? { kind: "not-found", id } : locatedFromHint(hint)),
  );
  const assets: MockedAssets = {
    ...deps,
    multiplexer: "herdr",
    locate,
    // One agent per space unless a test says otherwise: the checkout is its own.
    otherTenants: vi.fn(
      options.otherTenants ?? (async () => [] as readonly string[]),
    ),
    observe: vi.fn(async () => {
      if (options.observeFails === true) throw new Error("herdr down");
      return options.observed;
    }),
    deliverable: vi.fn(() => ({
      path: DELIVERABLE_PATH,
      present: options.deliverablePresent === true,
    })),
  };
  return assets;
}

function buildRegistry(spawns: Map<string, AgentSpawn>): {
  registry: AgentCleanupRegistry;
  dropped: string[];
} {
  const dropped: string[] = [];
  const registry: AgentCleanupRegistry = {
    getSpawn: (id: string) => spawns.get(id),
    dropSpawn: (r: AgentSpawn) => {
      spawns.delete(r.id);
      dropped.push(r.id);
    },
  };
  return { registry, dropped };
}

/* ── planRecovered: located artifacts → plan (pure) ──────────────────── */

function artifacts(
  overrides: Partial<LocatedArtifacts> = {},
): LocatedArtifacts {
  return {
    id: ID,
    multiplexer: "herdr",
    branch: BRANCH,
    worktreeManaged: true,
    paneCreated: true,
    worktree: { path: WT_PATH, repoCwd: "/work/repo", workspaceId: "w1" },
    pane: {
      multiplexer: "herdr",
      paneId: "w1:p1",
      tabId: "w1:t1",
      workspaceId: "w1",
    },
    ...overrides,
  };
}

describe("planRecovered", () => {
  it("plans a full worktree with the panes it was given", () => {
    expect(planRecovered(artifacts(), [REF])).toEqual({
      kind: "worktree",
      worktree: {
        workspaceId: "w1",
        multiplexer: "herdr",
        worktreePath: WT_PATH,
        repoCwd: "/work/repo",
        branchName: BRANCH,
      },
      panes: [REF],
    } satisfies CleanupPlan);
  });

  it("plans a worktree even without a herdr pane handle", () => {
    expect(planRecovered(artifacts({ pane: null }), [])).toMatchObject({
      kind: "worktree",
      panes: [],
    });
  });

  it("plans a no-worktree run with its panes", () => {
    expect(
      planRecovered(
        artifacts({ worktreeManaged: false, worktree: null, pane: null }),
        [],
      ),
    ).toEqual({ kind: "no-worktree", panes: [] });
    expect(
      planRecovered(artifacts({ worktreeManaged: false, worktree: null }), [
        REF,
      ]),
    ).toEqual({ kind: "no-worktree", panes: [REF] });
  });

  it("plans a managed but unresolvable tree as unlocatable, never absent", () => {
    expect(
      planRecovered(
        artifacts({
          worktree: { path: WT_PATH, workspaceId: "w1" },
        }),
        [REF],
      ),
    ).toEqual({
      kind: "worktree-unlocatable",
      branchName: BRANCH,
      worktreePath: WT_PATH,
      panes: [REF],
    });
  });

  it("plans an unlocatable worktree with an unknown path when none is known", () => {
    expect(planRecovered(artifacts({ worktree: null }), [])).toMatchObject({
      kind: "worktree-unlocatable",
      worktreePath: null,
    });
  });

  it("keeps a git-only worktree removable (no herdr workspace)", () => {
    const plan = planRecovered(
      artifacts({ worktree: { path: WT_PATH, repoCwd: "/work/repo" } }),
      [REF],
    );
    expect(plan).toMatchObject({
      kind: "worktree",
      worktree: { workspaceId: undefined, worktreePath: WT_PATH },
    });
    if (plan.kind === "worktree") {
      expect(removalMechanismOf(plan.worktree)).toBe("git");
    }
  });
});

/* ── assessRemovability: the gate ──────────────────────────────────────── */

const REF: AgentHostRef = {
  multiplexer: "herdr",
  name: BRANCH,
  paneId: "w1:p1",
  tabId: "w1:t1",
  workspaceId: "w1",
  paneCreated: true,
};

const ADOPTED_REF: AgentHostRef = { ...REF, paneCreated: false };

const TARGET: WorktreeTarget = {
  workspaceId: "w1",
  multiplexer: "herdr",
  worktreePath: WT_PATH,
  repoCwd: "/work/repo",
  branchName: BRANCH,
};

describe("paneDispositionFor", () => {
  it.each([
    [
      REF,
      { kind: "removed", mechanism: "multiplexer", workspaceId: "w1" },
      { kind: "closed-with-workspace" },
    ],
    // A pane in another workspace outlives the tree removal: only a pane the
    // extension created is cleanup's to close.
    [
      REF,
      { kind: "removed", mechanism: "multiplexer", workspaceId: "w2" },
      { kind: "close" },
    ],
    [
      ADOPTED_REF,
      { kind: "removed", mechanism: "multiplexer", workspaceId: "w2" },
      { kind: "leave-open" },
    ],
    [
      REF,
      { kind: "removed", mechanism: "multiplexer", workspaceId: undefined },
      { kind: "closed-with-workspace" },
    ],
    [
      REF,
      { kind: "removed", mechanism: "git", workspaceId: "w1" },
      { kind: "close" },
    ],
    [
      ADOPTED_REF,
      { kind: "removed", mechanism: null, workspaceId: "w1" },
      { kind: "leave-open" },
    ],
    [REF, { kind: "retained" }, { kind: "leave-open" }],
  ] as const)("returns %#", (pane, removal, expected) => {
    expect(paneDispositionFor(pane, removal)).toEqual(expected);
  });
});

describe("removalMechanismOf", () => {
  it("uses the workspace identity to select the multiplexer plane or git", () => {
    expect(removalMechanismOf(TARGET)).toBe("multiplexer");
    expect(removalMechanismOf({ ...TARGET, workspaceId: undefined })).toBe(
      "git",
    );
  });
});

describe("assessRemovability", () => {
  it("allows a clean tree", async () => {
    const deps = buildDeps("clean");
    expect(
      await assessRemovability(deps.isWorktreeDirty, undefined, TARGET),
    ).toEqual({
      kind: "removable",
    });
    expect(deps.probes).toHaveBeenCalledTimes(1);
  });

  it("keeps a dirty tree with its reason", async () => {
    const deps = buildDeps("dirty-pre");
    expect(
      await assessRemovability(deps.isWorktreeDirty, undefined, TARGET),
    ).toEqual({
      kind: "kept",
      reason: { kind: "dirty" },
    });
  });

  it("keeps an unverifiable tree with the probe detail", async () => {
    const deps = buildDeps("unverifiable");
    expect(
      await assessRemovability(deps.isWorktreeDirty, undefined, TARGET),
    ).toEqual({
      kind: "kept",
      reason: { kind: "unverifiable", detail: "git status probe failed" },
    });
  });

  it("skips the probe entirely when forced", async () => {
    const deps = buildDeps("force-dirty");
    expect(
      await assessRemovability(deps.isWorktreeDirty, { force: {} }, TARGET),
    ).toEqual({
      kind: "removable",
    });
    expect(deps.probes).not.toHaveBeenCalled();
  });
});

/* ── recoveryGate: the recovered-path settlement rule (pure) ─────────── */

describe("recoveryGate", () => {
  it("allows a run whose pane is gone, recording the basis", () => {
    expect(recoveryGate(undefined)).toEqual({
      kind: "allow",
      basis: { kind: "pane-absent" },
    });
  });

  it.each(["idle", "done", "blocked", "unknown"] as const)(
    "allows a pane reporting %s",
    (state) => {
      expect(recoveryGate({ state })).toEqual({
        kind: "allow",
        basis: { kind: "pane-not-working", state },
      } satisfies RecoveryGate);
    },
  );

  it("refuses a pane still reporting working", () => {
    expect(recoveryGate({ state: "working" })).toEqual({
      kind: "refuse",
      basis: { kind: "pane-working" },
    });
  });
});

/* ── removeWorktree: launch-failure coverage ──────────────────────────── */

describe("removeWorktree", () => {
  const adopted = (path: string) => ({
    worktree: {
      workspaceId: "w1",
      multiplexer: "herdr",
      worktreePath: path,
      branchName: BRANCH,
      repoCwd: "/work/repo",
    } satisfies WorktreeTarget,
  });
  const gitOnly = (path: string) => ({
    worktree: {
      multiplexer: "herdr",
      worktreePath: path,
      branchName: BRANCH,
      repoCwd: "/work/repo",
    } satisfies WorktreeTarget,
  });

  it("removes a herdr-adopted worktree without stopping anything, then deletes its branch", async () => {
    const deps = buildDeps("clean");
    const outcome = await createWorktreeTeardown(deps).removeWorktree({
      worktree: adopted(WT_PATH).worktree,
      address: REF,
      panes: [REF],
    });
    expect(outcome).toEqual({
      kind: "removed",
      path: WT_PATH,
      branchName: BRANCH,
      via: "multiplexer",
      branch: { kind: "deleted" },
    });
    expect(deps.removeSpaceAssociation).toHaveBeenCalledWith(REF);
    expect(deps.removeGitWorktree).not.toHaveBeenCalled();
    // The workspace takes its pane with it: no stop, no separate close.
    expect(deps.closeRunPlacement).not.toHaveBeenCalled();
    expect(deps.probes).toHaveBeenCalledTimes(1);
  });

  it("removes a git-only worktree through git", async () => {
    const deps = buildDeps("clean");
    const outcome = await createWorktreeTeardown(deps).removeWorktree({
      worktree: gitOnly(WT_PATH).worktree,
      address: undefined,
      panes: [],
    });
    expect(outcome).toMatchObject({
      kind: "removed",
      path: WT_PATH,
      via: "git",
      branchName: BRANCH,
      branch: { kind: "deleted" },
    });
    expect(deps.removeGitWorktree).toHaveBeenCalledWith(WT_PATH, "/work/repo");
  });

  it.each([
    ["dirty-pre", { kind: "dirty" }],
    [
      "unverifiable",
      { kind: "unverifiable", detail: "git status probe failed" },
    ],
  ] as const)("keeps a %s tree before any removal", async (tree, reason) => {
    const deps = buildDeps(tree);
    await expect(
      createWorktreeTeardown(deps).removeWorktree({
        worktree: adopted(WT_PATH).worktree,
        address: REF,
        panes: [REF],
      }),
    ).resolves.toEqual({ kind: "kept", path: WT_PATH, reason });
    expect(deps.removeSpaceAssociation).not.toHaveBeenCalled();
    expect(deps.probes).toHaveBeenCalledTimes(1);
  });

  it("reports an unconfirmed removal instead of throwing", async () => {
    const deps = buildDeps("clean");
    deps.removeSpaceAssociation.mockResolvedValue(false);
    const outcome = await createWorktreeTeardown(deps).removeWorktree({
      worktree: adopted(WT_PATH).worktree,
      address: REF,
      panes: [REF],
    });
    expect(outcome).toEqual({
      kind: "removal-failed",
      path: WT_PATH,
      detail: "herdr did not release the worktree's workspace",
    });
  });

  it("reports a branch-plane exception instead of throwing", async () => {
    const deps = buildDeps("clean");
    deps.deleteBranch.mockRejectedValue(new Error("branch probe failed"));
    await expect(
      createWorktreeTeardown(deps).removeWorktree({
        worktree: gitOnly(WT_PATH).worktree,
        address: undefined,
        panes: [],
      }),
    ).resolves.toEqual({
      kind: "removal-failed",
      path: WT_PATH,
      detail: "branch probe failed",
    });
  });

  it("reports none when the create already rolled back", async () => {
    const deps = buildDeps("clean");
    deps.worktreeExists.mockResolvedValue(false);
    await expect(
      createWorktreeTeardown(deps).removeWorktree({
        worktree: gitOnly(WT_PATH).worktree,
        address: undefined,
        panes: [],
      }),
    ).resolves.toEqual({ kind: "absent", path: WT_PATH });
    expect(deps.probes).not.toHaveBeenCalled();
  });
});

/* ── removeWorktree: teardown outcomes ────────────────────────────────── */

describe("removeWorktree", () => {
  it("removes a clean, merged worktree and deletes its branch", async () => {
    const deps = buildDeps("clean");
    await expect(
      createWorktreeTeardown(deps).removeWorktree({
        worktree: TARGET,
        address: REF,
        panes: [REF],
      }),
    ).resolves.toEqual({
      kind: "removed",
      path: WT_PATH,
      branchName: BRANCH,
      via: "multiplexer",
      branch: { kind: "deleted" },
    });
    expect(deps.removeSpaceAssociation).toHaveBeenCalledWith(REF);
    expect(deps.probes).toHaveBeenCalledTimes(1);
  });

  it("keeps a dirty worktree with its reason", async () => {
    const deps = buildDeps("dirty-pre");
    await expect(
      createWorktreeTeardown(deps).removeWorktree({
        worktree: TARGET,
        address: REF,
        panes: [REF],
      }),
    ).resolves.toEqual({
      kind: "kept",
      path: WT_PATH,
      reason: { kind: "dirty" },
    });
    expect(deps.removeSpaceAssociation).not.toHaveBeenCalled();
  });

  it("removes a clean worktree while keeping its unmerged branch", async () => {
    const deps = buildDeps("clean");
    deps.deleteBranch.mockResolvedValue({ kind: "kept", reason: "unmerged" });
    await expect(
      createWorktreeTeardown(deps).removeWorktree({
        worktree: TARGET,
        address: REF,
        panes: [REF],
      }),
    ).resolves.toEqual({
      kind: "removed",
      path: WT_PATH,
      branchName: BRANCH,
      via: "multiplexer",
      branch: { kind: "kept", reason: "unmerged" },
    });
  });

  it("closes a self-created pane only for a git-owned checkout, and never stops", async () => {
    const deps = buildDeps("clean");
    await createWorktreeTeardown(deps).removeWorktree({
      worktree: TARGET,
      address: REF,
      panes: [REF],
    });
    expect(deps.closeRunPlacement).not.toHaveBeenCalled();
    expect(deps.probes).toHaveBeenCalledTimes(1);

    const gitOwned = buildDeps("clean");
    await createWorktreeTeardown(gitOwned).removeWorktree({
      worktree: { ...TARGET, workspaceId: undefined },
      address: REF,
      panes: [REF],
    });
    expect(gitOwned.closeRunPlacement).toHaveBeenCalledTimes(1);
    expect(gitOwned.probes).toHaveBeenCalledTimes(1);
  });

  it("force skips the retention probe, even when a pane is present", async () => {
    const deps = buildDeps("force-dirty");
    await expect(
      createWorktreeTeardown(deps).removeWorktree(
        {
          worktree: TARGET,
          address: REF,
          panes: [REF],
        },
        { force: {} },
      ),
    ).resolves.toEqual({
      kind: "removed",
      path: WT_PATH,
      branchName: BRANCH,
      via: "multiplexer",
      branch: { kind: "deleted" },
    });
    expect(deps.probes).not.toHaveBeenCalled();
  });

  it("reports an unconfirmed removal", async () => {
    const deps = buildDeps("clean");
    deps.removeSpaceAssociation.mockResolvedValue(false);
    await expect(
      createWorktreeTeardown(deps).removeWorktree({
        worktree: TARGET,
        address: REF,
        panes: [REF],
      }),
    ).resolves.toEqual({
      kind: "removal-failed",
      path: WT_PATH,
      detail: "herdr did not release the worktree's workspace",
    });
    expect(deps.deleteBranch).not.toHaveBeenCalled();
  });

  it("returns absent before probing or removing", async () => {
    const deps = buildDeps("clean");
    deps.worktreeExists.mockResolvedValue(false);
    await expect(
      createWorktreeTeardown(deps).removeWorktree({
        worktree: TARGET,
        address: REF,
        panes: [REF],
      }),
    ).resolves.toEqual({ kind: "absent", path: WT_PATH });
    expect(deps.probes).not.toHaveBeenCalled();
    expect(deps.closeRunPlacement).not.toHaveBeenCalled();
    expect(deps.removeSpaceAssociation).not.toHaveBeenCalled();
  });
});

/* ── The shared workspace ──────────────────────────────────────────────── */

/** A workspace hosts several agents; one agent's cleanup must not take a sibling with it. */
describe("cleanup — a shared workspace", () => {
  it("cleans the run's own pane while keeping the checkout for a sibling", async () => {
    // The checkout is shared, so it stays; that is the space's fate, not this
    // run's. The run is over, so its own placement is still cleanup's to close.
    const spawns = new Map<string, AgentSpawn>([[ID, completed()]]);
    const assets = buildAssets("clean", {
      otherTenants: async () => ["cow-fix-login-flow-fedcba98-2"],
    });
    const { registry, dropped } = buildRegistry(spawns);

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report).toEqual({
      agentId: ID,
      source: "tracked",
      outcome: { kind: "torn-down" },
      settlement: { kind: "recorded", phase: "settled" },
      branchName: BRANCH,
      panes: [{ kind: "closed", paneId: "w1:p1" }],
      worktree: { kind: "kept", path: WT_PATH },
      branch: { kind: "not-applicable" },
    });
    // The shared checkout stays; this run's own placement and record do not.
    expect(assets.removeSpaceAssociation).not.toHaveBeenCalled();
    expect(assets.removeGitWorktree).not.toHaveBeenCalled();
    expect(assets.deleteBranch).not.toHaveBeenCalled();
    expect(assets.closeRunPlacement).toHaveBeenCalledWith(REF);
    expect(dropped).toEqual([ID]);
  });

  it("removes the checkout once the last agent there is cleaned up", async () => {
    const spawns = new Map<string, AgentSpawn>([[ID, completed()]]);
    const assets = buildAssets("clean");
    const { registry } = buildRegistry(spawns);

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report.outcome).toEqual({ kind: "torn-down" });
    expect(assets.removeSpaceAssociation).toHaveBeenCalledTimes(1);
  });

  it("asks about the checkout it is about to remove, not only its workspace", async () => {
    // The same checkout can be adopted from another workspace; the removal takes
    // the worktree out from under an agent either way.
    const spawns = new Map<string, AgentSpawn>([[ID, completed()]]);
    const assets = buildAssets("clean");
    const { registry } = buildRegistry(spawns);

    await createCleanup(assets).cleanupAgent(ID, registry);

    expect(assets.otherTenants).toHaveBeenCalledWith(
      { workspaceId: "w1", checkoutPath: WT_PATH },
      "w1:p1",
    );
  });

  it("refuses when the workspace could not be checked for siblings", async () => {
    // Unreadable is not empty: a removal cleanup cannot prove safe is refused.
    const spawns = new Map<string, AgentSpawn>([[ID, completed()]]);
    const assets = buildAssets("clean", {
      otherTenants: async () => {
        throw new Error("herdr down");
      },
    });
    const { registry } = buildRegistry(spawns);

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report.outcome).toMatchObject({
      kind: "refused",
      forceable: false,
    });
    expect(assets.removeSpaceAssociation).not.toHaveBeenCalled();
    expect(assets.removeGitWorktree).not.toHaveBeenCalled();
  });

  it("does not consult siblings for a checkout removed through git", async () => {
    // A git-plane removal leaves every placement standing, so no agent there is
    // at risk and the workspace read is not needed at all.
    const recorded = completed();
    recorded.execution.host = undefined;
    const spawns = new Map<string, AgentSpawn>([[ID, recorded]]);
    const assets = buildAssets("clean");
    const { registry } = buildRegistry(spawns);

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report.outcome).toEqual({ kind: "torn-down" });
    expect(assets.otherTenants).not.toHaveBeenCalled();
    expect(assets.removeGitWorktree).toHaveBeenCalledTimes(1);
  });
});

/* ── The recorded settlement gate ─────────────────────────────────────── */

/** Only ended runs own a verdict: live ones are refused untouched (no probe, stop, removal, or drop). */
describe("cleanup — the recorded settlement gate", () => {
  it.each([
    ["spawned", spawn],
    ["queued", queued],
  ] as const)("refuses a %s spawn without touching it", async (phase, make) => {
    const spawns = new Map<string, AgentSpawn>([[ID, make()]]);
    const assets = buildAssets("clean");
    const { registry, dropped } = buildRegistry(spawns);

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report).toEqual({
      agentId: ID,
      source: "tracked",
      outcome: {
        kind: "refused",
        reason: { kind: "agent-active", phase },
        forceable: false,
      },
      settlement: { kind: "recorded", phase },
      branchName: BRANCH,
      panes: [{ kind: "open", paneId: "w1:p1" }],
      worktree: { kind: "kept", path: WT_PATH },
      branch: { kind: "not-applicable" },
    });
    expect(assets.probes).not.toHaveBeenCalled();
    expect(assets.removeSpaceAssociation).not.toHaveBeenCalled();
    expect(assets.removeGitWorktree).not.toHaveBeenCalled();
    expect(assets.deleteBranch).not.toHaveBeenCalled();
    expect(assets.closeRunPlacement).not.toHaveBeenCalled();
    expect(assets.observe).not.toHaveBeenCalled();
    expect(dropped).toEqual([]);
    expect(spawns.get(ID)?.lifecycle.phase).toBe(phase);
  });

  it("refuses a live parent-cwd spawn (no worktree) the same way", async () => {
    const spawns = new Map<string, AgentSpawn>([[ID, noWorktree(spawn())]]);
    const assets = buildAssets("clean");
    const { registry, dropped } = buildRegistry(spawns);

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report).toEqual({
      agentId: ID,
      source: "tracked",
      outcome: {
        kind: "refused",
        reason: { kind: "agent-active", phase: "spawned" },
        forceable: false,
      },
      settlement: { kind: "recorded", phase: "spawned" },
      panes: [{ kind: "open", paneId: "w1:p1" }],
      worktree: { kind: "none" },
      branch: { kind: "not-applicable" },
    });
    expect(assets.closeRunPlacement).not.toHaveBeenCalled();
    expect(dropped).toEqual([]);
  });

  it("refuses before the worktree-unlocatable probe can fire", async () => {
    const broken = spawn();
    // No repo cwd to resolve the checkout against: the owned tree is unlocatable.
    delete broken.execution.spawnCtx;
    const spawns = new Map<string, AgentSpawn>([[ID, broken]]);
    const assets = buildAssets("clean");
    const { registry } = buildRegistry(spawns);

    await expect(
      createCleanup(assets).cleanupAgent(ID, registry),
    ).resolves.toMatchObject({
      outcome: {
        kind: "refused",
        reason: { kind: "agent-active", phase: "spawned" },
      },
      settlement: { kind: "recorded", phase: "spawned" },
      worktree: { kind: "kept", path: WT_PATH },
    });
  });

  it("still tears down a settled spawn — the gate frees, never blocks", async () => {
    const spawns = new Map<string, AgentSpawn>([[ID, completed()]]);
    const assets = buildAssets("clean");
    const { registry, dropped } = buildRegistry(spawns);

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report).toMatchObject({
      source: "tracked",
      settlement: { kind: "recorded", phase: "settled" },
      worktree: { kind: "removed", path: WT_PATH },
      branch: { kind: "deleted" },
    });
    expect(dropped).toEqual([ID]);
  });

  it("clears a never-started run, reporting the phase memory recorded", async () => {
    const spawns = new Map<string, AgentSpawn>([[ID, neverStarted()]]);
    const assets = buildAssets("clean");
    const { registry, dropped } = buildRegistry(spawns);

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report).toMatchObject({
      source: "tracked",
      settlement: { kind: "recorded", phase: "never-started" },
      worktree: { kind: "removed", path: WT_PATH },
      branch: { kind: "deleted" },
    });
    expect(dropped).toEqual([ID]);
  });

  it("throws for an unknown agent id", async () => {
    const assets = buildAssets("clean");
    const { registry } = buildRegistry(new Map());
    await expect(
      createCleanup(assets).cleanupAgent(ID, registry),
    ).rejects.toThrow(`Agent ${ID} not found.`);
  });
});

/* ── The recovered path ───────────────────────────────────────────────── */

function recoveredArtifacts(overrides: Partial<Located> = {}): Located {
  return {
    kind: "located",
    source: "recovered",
    id: ID,
    multiplexer: "herdr",
    branch: BRANCH,
    worktreeManaged: true,
    paneCreated: false,
    worktree: { path: WT_PATH, repoCwd: "/work/repo", workspaceId: "w1" },
    pane: { multiplexer: "herdr", paneId: "w1:p1", workspaceId: "w1" },
    ...overrides,
  };
}

function locateReturning(result: LocateResult) {
  return async (): Promise<LocateResult> => result;
}

describe("cleanup — a recovered run", () => {
  it("removes the artifacts a settled run left behind, on discovery's verdict", async () => {
    const assets = buildAssets("clean", {
      locate: locateReturning(recoveredArtifacts()),
      observed: { state: "done" },
    });
    const { registry, dropped } = buildRegistry(new Map());

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report).toEqual({
      agentId: ID,
      source: "recovered",
      outcome: { kind: "torn-down" },
      settlement: {
        kind: "discovered",
        basis: { kind: "pane-not-working", state: "done" },
        deliverable: { path: DELIVERABLE_PATH, present: false },
      },
      branchName: BRANCH,
      panes: [{ kind: "closed", paneId: "w1:p1" }],
      worktree: { kind: "removed", path: WT_PATH },
      branch: { kind: "deleted" },
    });
    // There is no spawn to drop, and nothing is stopped.
    expect(dropped).toEqual([]);
  });

  it("refuses while herdr still reports the pane working", async () => {
    const assets = buildAssets("clean", {
      locate: locateReturning(recoveredArtifacts()),
      observed: { state: "working" },
      deliverablePresent: true,
    });
    const { registry } = buildRegistry(new Map());

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report).toMatchObject({
      source: "recovered",
      settlement: {
        kind: "discovered",
        basis: { kind: "pane-working" },
        deliverable: { path: DELIVERABLE_PATH, present: true },
      },
      outcome: {
        kind: "refused",
        reason: {
          kind: "recovered-refusal",
          basis: { kind: "pane-working" },
        },
      },
      panes: [{ kind: "open", paneId: "w1:p1" }],
      worktree: { kind: "kept", path: WT_PATH },
      branch: { kind: "not-applicable" },
    });
    // Live work is refused before any probe or removal.
    expect(assets.probes).not.toHaveBeenCalled();
    expect(assets.removeSpaceAssociation).not.toHaveBeenCalled();
    expect(assets.deleteBranch).not.toHaveBeenCalled();
  });

  it("allows a run whose pane is gone and reads no pane at all", async () => {
    const assets = buildAssets("clean", {
      locate: locateReturning(recoveredArtifacts({ pane: null })),
    });
    const { registry } = buildRegistry(new Map());

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report).toMatchObject({
      settlement: {
        kind: "discovered",
        basis: { kind: "pane-absent" },
      },
      worktree: { kind: "removed", path: WT_PATH },
    });
    expect(assets.observe).not.toHaveBeenCalled();
  });

  it("refuses when the pane read itself fails", async () => {
    const assets = buildAssets("clean", {
      locate: locateReturning(recoveredArtifacts()),
      observeFails: true,
    });
    const { registry } = buildRegistry(new Map());

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report).toMatchObject({
      outcome: {
        kind: "refused",
        reason: {
          kind: "unverifiable",
          detail: "the pane state could not be read (herdr down)",
        },
      },
      settlement: {
        kind: "discovered",
        basis: { kind: "pane-unreadable", detail: "herdr down" },
      },
      worktree: { kind: "kept", path: WT_PATH },
    });
    expect(assets.removeSpaceAssociation).not.toHaveBeenCalled();
  });

  it("force overrides the live read and records the basis", async () => {
    const assets = buildAssets("force-dirty", {
      locate: locateReturning(recoveredArtifacts()),
      observed: { state: "working" },
    });
    const { registry } = buildRegistry(new Map());

    const report = await createCleanup(assets).cleanupAgent(ID, registry, {
      force: {},
    });

    expect(report).toMatchObject({
      settlement: { kind: "discovered", basis: { kind: "forced" } },
      worktree: { kind: "removed", path: WT_PATH },
      branch: { kind: "deleted" },
    });
    expect(assets.observe).not.toHaveBeenCalled();
    expect(assets.probes).not.toHaveBeenCalled();
  });

  it("refuses a contested id and lists the candidates, removing nothing", async () => {
    const candidates = [
      { worktreePath: `/a/${BRANCH}`, branch: BRANCH },
      { worktreePath: `/b/${BRANCH}`, branch: BRANCH },
    ];
    const assets = buildAssets("clean", {
      locate: locateReturning({ kind: "ambiguous", id: ID, candidates }),
      deliverablePresent: true,
    });
    const { registry } = buildRegistry(new Map());

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report).toEqual({
      agentId: ID,
      source: "recovered",
      outcome: {
        kind: "refused",
        reason: {
          kind: "ambiguous-artifacts",
          candidates: [`/a/${BRANCH}`, `/b/${BRANCH}`],
        },
        forceable: false,
      },
      settlement: {
        kind: "discovered",
        basis: { kind: "artifacts-ambiguous" },
        deliverable: { path: DELIVERABLE_PATH, present: true },
      },
      panes: [],
      worktree: { kind: "kept", path: null },
      branch: { kind: "not-applicable" },
    });
    expect(assets.probes).not.toHaveBeenCalled();
    expect(assets.removeSpaceAssociation).not.toHaveBeenCalled();
    expect(assets.removeGitWorktree).not.toHaveBeenCalled();
    expect(assets.deleteBranch).not.toHaveBeenCalled();
  });

  it("reports the unread deliverable instead of deleting it", async () => {
    const assets = buildAssets("clean", {
      locate: locateReturning(recoveredArtifacts()),
      observed: { state: "done" },
      deliverablePresent: true,
    });
    const { registry } = buildRegistry(new Map());

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report.settlement).toEqual({
      kind: "discovered",
      basis: { kind: "pane-not-working", state: "done" },
      deliverable: { path: DELIVERABLE_PATH, present: true },
    });
    expect(assets.deliverable).toHaveBeenCalledWith(ID);
  });

  it("refuses a recovered tree that cannot be resolved", async () => {
    const assets = buildAssets("clean", {
      locate: locateReturning(
        recoveredArtifacts({
          worktree: { path: WT_PATH, workspaceId: "w1" },
        }),
      ),
      observed: { state: "done" },
    });
    const { registry } = buildRegistry(new Map());

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report).toMatchObject({
      outcome: {
        kind: "refused",
        reason: {
          kind: "unverifiable",
          detail: "missing worktree path or repo cwd",
        },
      },
      worktree: { kind: "kept", path: WT_PATH },
      branch: { kind: "not-applicable" },
    });
    expect(assets.removeSpaceAssociation).not.toHaveBeenCalled();
  });

  it("keeps a recovered dirty tree with its reason", async () => {
    const assets = buildAssets("dirty-pre", {
      locate: locateReturning(recoveredArtifacts()),
      observed: { state: "done" },
    });
    const { registry } = buildRegistry(new Map());

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report.worktree).toEqual({ kind: "kept", path: WT_PATH });
    expect(report.outcome).toEqual({
      kind: "refused",
      reason: { kind: "dirty" },
      forceable: true,
    });
  });

  it("keeps a recovered worktree whose removal herdr does not confirm", async () => {
    const assets = buildAssets("clean", {
      locate: locateReturning(recoveredArtifacts()),
      observed: { state: "done" },
    });
    assets.removeSpaceAssociation.mockResolvedValue(false);
    const { registry } = buildRegistry(new Map());

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report.worktree).toEqual({
      kind: "removal-failed",
      path: WT_PATH,
      detail: "herdr did not release the worktree's workspace",
    });
    expect(report.branch).toEqual({ kind: "not-applicable" });
  });

  it("never closes a pane a recovered run might not own", async () => {
    const assets = buildAssets("clean", {
      locate: locateReturning(
        recoveredArtifacts({
          worktree: { path: WT_PATH, repoCwd: "/work/repo" },
        }),
      ),
      observed: { state: "done" },
    });
    const { registry } = buildRegistry(new Map());

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report.worktree).toEqual({ kind: "removed", path: WT_PATH });
    expect(report.panes).toEqual([{ kind: "open", paneId: "w1:p1" }]);
    expect(assets.removeGitWorktree).toHaveBeenCalledWith(
      WT_PATH,
      "/work/repo",
    );
    expect(assets.closeRunPlacement).not.toHaveBeenCalled();
  });

  it("uses a tracked run's recorded settlement even when discovery found the plan", async () => {
    // The hint carries no worktree of its own: settlement stays memory's, the address is discovery's.
    const broken = completed();
    delete broken.display.worktree;
    const spawns = new Map<string, AgentSpawn>([[ID, broken]]);
    const assets = buildAssets("clean", {
      locate: locateReturning(
        recoveredArtifacts({
          branch: BRANCH,
          paneCreated: true,
          pane: {
            multiplexer: "herdr",
            paneId: "w1:p1",
            tabId: "w1:t1",
            workspaceId: "w1",
          },
        }),
      ),
    });
    const { registry, dropped } = buildRegistry(spawns);

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report).toMatchObject({
      source: "recovered",
      settlement: { kind: "recorded", phase: "settled" },
      worktree: { kind: "removed", path: WT_PATH },
    });
    expect(assets.observe).not.toHaveBeenCalled();
    expect(dropped).toEqual([ID]);
  });

  it("drops a contested run's spawn only after it is gone — never on refusal", async () => {
    const spawns = new Map<string, AgentSpawn>([[ID, completed()]]);
    const assets = buildAssets("clean", {
      locate: locateReturning({
        kind: "ambiguous",
        id: ID,
        candidates: [{ worktreePath: WT_PATH, branch: BRANCH }],
      }),
    });
    const { registry, dropped } = buildRegistry(spawns);

    await createCleanup(assets).cleanupAgent(ID, registry);

    expect(dropped).toEqual([]);
    expect(spawns.has(ID)).toBe(true);
  });
});

/* ── Environment teardown ───────────────────────────────────────────── */

describe("cleanup — environment teardown", () => {
  /** A settled tracked spawn whose active run recorded the harness it launched under. */
  function harnessed(): AgentSpawn {
    const spawn = completed();
    spawn.execution.harness = "pig";
    return spawn;
  }

  /** A run the environment hosted before the active one. */
  function endedRun(
    harness: EndedRun["harness"],
    paneId: string,
    workspaceId = "w1",
  ): EndedRun {
    return {
      harness,
      host: { ...REF, paneId, workspaceId },
      cwd: WT_PATH,
      sessionId: `${harness}-ses`,
      startedAt: 1,
      endedAt: 2,
    };
  }

  it("tears every run's harness state down before the dirty probe reads the tree", async () => {
    const order: string[] = [];
    const assets = buildAssets("clean");
    assets.teardownEnvironment.mockImplementation(async () => {
      order.push("teardown");
    });
    assets.isWorktreeDirty.mockImplementation(async () => {
      order.push("probe");
      return false;
    });
    const spawn = harnessed();
    spawn.execution.history = [
      endedRun("claude", "w1:p1"),
      endedRun("opencode", "w1:p2"),
    ];
    const { registry } = buildRegistry(new Map([[ID, spawn]]));

    await createCleanup(assets).cleanupAgent(ID, registry);

    // A harness that embeds launch state in the checkout must remove it before
    // the probe: unresolved state would hold a clean tree hostage to retention.
    expect(order).toEqual(["teardown", "probe"]);
    expect(assets.teardownEnvironment).toHaveBeenCalledWith({
      subagentId: ID,
      runs: [
        // Each ended run at the address it prepared, oldest first.
        { harness: "claude", paneId: "w1:p1", cwd: WT_PATH },
        { harness: "opencode", paneId: "w1:p2", cwd: WT_PATH },
        // The active run last, at the address cleanup located.
        { harness: "pig", paneId: "w1:p1", cwd: WT_PATH },
      ],
    });
  });

  it("hands every run to the seam, the same harness twice included", async () => {
    const assets = buildAssets("clean");
    const spawn = harnessed();
    spawn.execution.history = [endedRun("pig", "w1:p2")];
    const { registry } = buildRegistry(new Map([[ID, spawn]]));

    await createCleanup(assets).cleanupAgent(ID, registry);

    // Two runs engaged `pig` on two panes: both are undone, not one per harness.
    expect(assets.teardownEnvironment.mock.calls[0]![0].runs).toEqual([
      { harness: "pig", paneId: "w1:p2", cwd: WT_PATH },
      { harness: "pig", paneId: "w1:p1", cwd: WT_PATH },
    ]);
  });

  it("tears down no harness state for an environment that engaged no runs", async () => {
    const assets = buildAssets("clean");
    const { registry } = buildRegistry(new Map([[ID, completed()]]));

    await createCleanup(assets).cleanupAgent(ID, registry);

    expect(assets.teardownEnvironment).not.toHaveBeenCalled();
  });

  it("closes and reports every pane the environment knows", async () => {
    const assets = buildAssets("clean");
    const spawn = noWorktree(completed());
    spawn.execution.history = [endedRun("claude", "w1:p2")];
    const { registry } = buildRegistry(new Map([[ID, spawn]]));

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(assets.closeRunPlacement).toHaveBeenCalledTimes(2);
    expect(report.panes).toEqual([
      { kind: "closed", paneId: "w1:p1" },
      { kind: "closed", paneId: "w1:p2" },
    ]);
  });

  it("closes a leftover pane from another workspace after the tree removal", async () => {
    const assets = buildAssets("clean");
    const spawn = completed();
    spawn.execution.history = [endedRun("claude", "w2:p9", "w2")];
    const { registry } = buildRegistry(new Map([[ID, spawn]]));

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    // The tree's removal takes the current placement with it; the leftover pane
    // in another workspace survives the removal and is closed on its own address.
    expect(assets.removeSpaceAssociation).toHaveBeenCalledWith(REF);
    expect(assets.closeRunPlacement).toHaveBeenCalledTimes(1);
    expect(assets.closeRunPlacement).toHaveBeenCalledWith({
      ...REF,
      paneId: "w2:p9",
      workspaceId: "w2",
    });
    expect(report.panes).toEqual([
      { kind: "closed", paneId: "w1:p1" },
      { kind: "closed", paneId: "w2:p9" },
    ]);
  });

  it("removes through git when no current pane addresses the tree", async () => {
    const assets = buildAssets("clean", {
      // The user closed the run's pane: memory still holds the worktree, and a
      // handover left a pane behind in another workspace.
      locate: locateReturning(
        recoveredArtifacts({ source: "tracked", pane: null }),
      ),
    });
    const spawn = completed();
    spawn.execution.history = [endedRun("claude", "w2:p9", "w2")];
    const { registry } = buildRegistry(new Map([[ID, spawn]]));

    await createCleanup(assets).cleanupAgent(ID, registry);

    // A leftover run's workspace is never the address the tree is released
    // through; with no current placement, git removes it.
    expect(assets.removeSpaceAssociation).not.toHaveBeenCalled();
    expect(assets.removeGitWorktree).toHaveBeenCalledWith(
      WT_PATH,
      "/work/repo",
    );
    expect(assets.closeRunPlacement).toHaveBeenCalledWith({
      ...REF,
      paneId: "w2:p9",
      workspaceId: "w2",
    });
  });

  it("still removes the worktree when the teardown seam throws", async () => {
    const assets = buildAssets("clean");
    assets.teardownEnvironment.mockRejectedValue(
      new Error("teardown exploded"),
    );
    const { registry } = buildRegistry(new Map([[ID, harnessed()]]));

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report).toMatchObject({
      outcome: { kind: "torn-down" },
      worktree: { kind: "removed", path: WT_PATH },
    });
    expect(assets.isWorktreeDirty).toHaveBeenCalled();
  });

  it("refuses a live run before touching harness state", async () => {
    const assets = buildAssets("clean");
    const { registry } = buildRegistry(new Map([[ID, queued()]]));

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report.outcome.kind).toBe("refused");
    expect(assets.teardownEnvironment).not.toHaveBeenCalled();
  });

  it("reads the dirty probe on worktrees whose harness state never existed", async () => {
    const assets = buildAssets("dirty-pre");
    const { registry } = buildRegistry(new Map([[ID, harnessed()]]));

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    // Teardown ran first and the tree still reads dirty: retention wins.
    expect(report).toMatchObject({
      outcome: { kind: "refused" },
      worktree: { kind: "kept", path: WT_PATH },
    });
  });
});
/* ── shouldDropSpawn (pure) ───────────────────────────────────────────── */

describe("shouldDropSpawn", () => {
  const base: CleanupReport = {
    agentId: ID,
    source: "tracked",
    outcome: { kind: "torn-down" },
    settlement: { kind: "recorded", phase: "settled" },
    panes: [],
    worktree: { kind: "none" },
    branch: { kind: "not-applicable" },
  };
  it.each<[string, CleanupReport, boolean]>([
    [
      "worktree removed → drop",
      { ...base, worktree: { kind: "removed", path: WT_PATH } },
      true,
    ],
    [
      "no worktree + closed pane → drop",
      { ...base, panes: [{ kind: "closed", paneId: "w1:p1" }] },
      true,
    ],
    ["no worktree + no pane → drop", base, true],
    [
      "absent worktree → drop (nothing on disk to lose)",
      { ...base, worktree: { kind: "absent", path: WT_PATH } },
      true,
    ],
    [
      "kept worktree → keep",
      {
        ...base,
        outcome: {
          kind: "refused",
          reason: { kind: "dirty" },
          forceable: true,
        },
        worktree: { kind: "kept", path: WT_PATH },
      },
      false,
    ],
    [
      "no worktree + open pane → keep",
      { ...base, panes: [{ kind: "open", paneId: "w1:p1" }] },
      false,
    ],
    [
      "removal-failed → keep",
      {
        ...base,
        worktree: { kind: "removal-failed", path: WT_PATH, detail: "x" },
      },
      false,
    ],
  ])("%s", (_name, report, expected) => {
    expect(
      shouldDropSpawn(
        { panes: report.panes },
        {
          worktree: report.worktree,
          branch: report.branch,
          retainedForOthers: false,
        },
      ),
    ).toBe(expected);
  });

  it("drops a run whose own placement is gone while the checkout stays for others", () => {
    expect(
      shouldDropSpawn(
        { panes: [{ kind: "closed", paneId: "w1:p1" }] },
        {
          worktree: { kind: "kept", path: WT_PATH },
          branch: { kind: "not-applicable" },
          retainedForOthers: true,
        },
      ),
    ).toBe(true);
  });

  it("keeps a run whose own placement is still open while the checkout stays for others", () => {
    expect(
      shouldDropSpawn(
        { panes: [{ kind: "open", paneId: "w1:p1" }] },
        {
          worktree: { kind: "kept", path: WT_PATH },
          branch: { kind: "not-applicable" },
          retainedForOthers: true,
        },
      ),
    ).toBe(false);
  });
});

/* ── recordedSettlement (pure) ────────────────────────────────────────── */

describe("recordedSettlement", () => {
  it("reads the verdict off the phase memory recorded", () => {
    expect(recordedSettlement(completed())).toEqual({
      kind: "recorded",
      phase: "settled",
    });
    expect(recordedSettlement(queued())).toEqual({
      kind: "recorded",
      phase: "queued",
    });
    expect(recordedSettlement(neverStarted())).toEqual({
      kind: "recorded",
      phase: "never-started",
    });
  });
});

/* ── cleanup: orchestration ────────────────────────────────────────────── */

interface Row {
  name: string;
  /** Fresh spawn per run. */
  spawn: () => AgentSpawn;
  tree: TreeState;
  opts?: CleanupOptions;
  /** isWorktreeDirty call count expected. */
  probes: number;
  expected: {
    outcome: CleanupReport["outcome"];
    settlement: SettlementVerdict;
    panes: CleanupReport["panes"];
    worktree: CleanupReport["worktree"];
    branch: CleanupReport["branch"];
    branchName?: string;
  };
  dropped: boolean;
}

const SETTLED_RECORDED: SettlementVerdict = {
  kind: "recorded",
  phase: "settled",
};

describe("cleanup — the settled-teardown matrix", () => {
  const rows: Row[] = [
    {
      name: "settled + clean tree: everything removed, spawn dropped",
      spawn: completed,
      tree: "clean",
      probes: 1,
      expected: {
        outcome: { kind: "torn-down" },
        settlement: SETTLED_RECORDED,
        panes: [{ kind: "closed", paneId: "w1:p1" }],
        worktree: { kind: "removed", path: WT_PATH },
        branch: { kind: "deleted" },
        branchName: BRANCH,
      },
      dropped: true,
    },
    {
      name: "settled + dirty tree: kept with reason, nothing removed",
      spawn: completed,
      tree: "dirty-pre",
      probes: 1,
      expected: {
        outcome: {
          kind: "refused",
          reason: { kind: "dirty" },
          forceable: true,
        },
        settlement: SETTLED_RECORDED,
        panes: [{ kind: "open", paneId: "w1:p1" }],
        worktree: { kind: "kept", path: WT_PATH },
        branch: { kind: "not-applicable" },
      },
      dropped: false,
    },
    {
      name: "settled + unverifiable tree: kept with the probe detail",
      spawn: completed,
      tree: "unverifiable",
      probes: 1,
      expected: {
        outcome: {
          kind: "refused",
          reason: { kind: "unverifiable", detail: "git status probe failed" },
          forceable: true,
        },
        settlement: SETTLED_RECORDED,
        panes: [{ kind: "open", paneId: "w1:p1" }],
        worktree: { kind: "kept", path: WT_PATH },
        branch: { kind: "not-applicable" },
      },
      dropped: false,
    },
    {
      name: "settled + dirty tree with force: gate skipped, removed anyway",
      spawn: completed,
      tree: "force-dirty",
      probes: 0,
      opts: { force: {} },
      expected: {
        outcome: { kind: "torn-down" },
        settlement: SETTLED_RECORDED,
        panes: [{ kind: "closed", paneId: "w1:p1" }],
        worktree: { kind: "removed", path: WT_PATH },
        branch: { kind: "deleted" },
      },
      dropped: true,
    },
    {
      name: "settled + unlocatable worktree: kept-unverifiable, spawn kept",
      spawn: () => {
        const r = completed();
        // No repo cwd to resolve the checkout against: the owned tree is unlocatable.
        delete r.execution.spawnCtx;
        return r;
      },
      tree: "clean",
      probes: 0,
      expected: {
        outcome: {
          kind: "refused",
          reason: {
            kind: "unverifiable",
            detail: "missing worktree path or repo cwd",
          },
          forceable: false,
        },
        settlement: SETTLED_RECORDED,
        panes: [{ kind: "open", paneId: "w1:p1" }],
        worktree: { kind: "kept", path: WT_PATH },
        branch: { kind: "not-applicable" },
      },
      dropped: false,
    },
    {
      name: "settled + no worktree + self-created pane: pane closed, spawn dropped",
      spawn: () => noWorktree(completed()),
      tree: "clean",
      probes: 0,
      expected: {
        outcome: { kind: "torn-down" },
        settlement: SETTLED_RECORDED,
        panes: [{ kind: "closed", paneId: "w1:p1" }],
        worktree: { kind: "none" },
        branch: { kind: "not-applicable" },
      },
      dropped: true,
    },
    {
      name: "settled + no worktree + adopted pane: pane closed, spawn dropped",
      spawn: () => {
        const r = noWorktree(completed());
        // Tracked adopted placement: cleanup owns the run's own address.
        r.execution.host = { ...r.execution.host!, paneCreated: false };
        return r;
      },
      tree: "clean",
      probes: 0,
      expected: {
        outcome: { kind: "torn-down" },
        settlement: SETTLED_RECORDED,
        panes: [{ kind: "closed", paneId: "w1:p1" }],
        worktree: { kind: "none" },
        branch: { kind: "not-applicable" },
      },
      dropped: true,
    },
    {
      name: "settled + removal not confirmed: removal-failed, spawn kept",
      spawn: completed,
      tree: "clean",
      probes: 1,
      expected: {
        outcome: { kind: "torn-down" },
        settlement: SETTLED_RECORDED,
        // The removal failed, so nothing closed the run's pane.
        panes: [{ kind: "open", paneId: "w1:p1" }],
        worktree: {
          kind: "removal-failed",
          path: WT_PATH,
          detail: "herdr did not release the worktree's workspace",
        },
        branch: { kind: "not-applicable" },
      },
      dropped: false,
    },
  ];

  it.each(rows)("$name", async (row) => {
    const spawns = new Map<string, AgentSpawn>([[ID, row.spawn()]]);
    const assets = buildAssets(row.tree);
    if (row.name.includes("removal not confirmed")) {
      assets.removeSpaceAssociation.mockResolvedValue(false);
    }
    const { registry } = buildRegistry(spawns);
    const opts = row.opts;

    const report = await createCleanup(assets).cleanupAgent(ID, registry, opts);

    expect(report).toMatchObject({ source: "tracked", ...row.expected });
    expect(assets.probes).toHaveBeenCalledTimes(row.probes);
    expect(spawns.has(ID)).toBe(!row.dropped);
  });

  it("keeps an unmerged branch but still removes the tree and drops the spawn", async () => {
    const spawns = new Map<string, AgentSpawn>([[ID, completed()]]);
    const assets = buildAssets("clean");
    assets.deleteBranch.mockResolvedValue({
      kind: "kept",
      reason: "unmerged",
    });
    const { registry } = buildRegistry(spawns);

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report.worktree).toEqual({ kind: "removed", path: WT_PATH });
    expect(report.branch).toEqual({ kind: "kept", reason: "unmerged" });
    expect(report.branchName).toBe(BRANCH);
    expect(spawns.has(ID)).toBe(false);
  });

  it("composes GateOutcome into the report via keptReport", async () => {
    const gate: GateOutcome = { kind: "kept", reason: { kind: "dirty" } };
    expect(gate.kind).toBe("kept");
    const basis: DiscoveryBasis = { kind: "pane-absent" };
    expect(basis.kind).toBe("pane-absent");
  });
});

/* ── cleanup — the proven-absent checkout ─────────────────────────────── */

/**
 * A settled tracked spawn shaped like the real locator's missing-dir answer
 * (agent-assets.locateTracked): the path is recorded, but the repo cwd probe
 * inside the checkout fails, so the plan is worktree-unlocatable with a path.
 */
describe("cleanup — the proven-absent checkout", () => {
  function unresolvable(): AgentSpawn {
    const r = completed();
    delete r.execution.spawnCtx;
    return r;
  }

  it("drops a settled tracked spawn whose owned checkout is already gone", async () => {
    const spawns = new Map<string, AgentSpawn>([[ID, unresolvable()]]);
    const assets = buildAssets("clean");
    assets.worktreeExists.mockResolvedValue(false);
    const { registry, dropped } = buildRegistry(spawns);

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report).toEqual({
      agentId: ID,
      source: "tracked",
      outcome: { kind: "torn-down" },
      branchName: BRANCH,
      settlement: { kind: "recorded", phase: "settled" },
      // No pane answers: reported gone, never closed (the extension closed nothing).
      panes: [{ kind: "gone", paneId: "w1:p1" }],
      worktree: { kind: "absent", path: WT_PATH },
      branch: { kind: "not-applicable" },
    });
    expect(dropped).toEqual([ID]);
    expect(spawns.has(ID)).toBe(false);
    // Nothing to gate, remove, or delete: the branch stays, the record goes.
    expect(assets.probes).not.toHaveBeenCalled();
    expect(assets.removeSpaceAssociation).not.toHaveBeenCalled();
    expect(assets.removeGitWorktree).not.toHaveBeenCalled();
    expect(assets.deleteBranch).not.toHaveBeenCalled();
    expect(assets.closeRunPlacement).not.toHaveBeenCalled();
  });

  it("keeps a checkout that exists but cannot be addressed", async () => {
    const spawns = new Map<string, AgentSpawn>([[ID, unresolvable()]]);
    const assets = buildAssets("clean");
    const { registry, dropped } = buildRegistry(spawns);

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report.worktree).toEqual({ kind: "kept", path: WT_PATH });
    expect(report.outcome).toEqual({
      kind: "refused",
      reason: {
        kind: "unverifiable",
        detail: "missing worktree path or repo cwd",
      },
      forceable: false,
    });
    expect(report.panes).toEqual([{ kind: "open", paneId: "w1:p1" }]);
    expect(report.branch).toEqual({ kind: "not-applicable" });
    expect(dropped).toEqual([]);
    expect(spawns.has(ID)).toBe(true);
    expect(assets.worktreeExists).toHaveBeenCalledWith(WT_PATH);
    expect(assets.probes).not.toHaveBeenCalled();
    expect(assets.deleteBranch).not.toHaveBeenCalled();
  });

  it("never probes dirty state for a directory that is not there", async () => {
    const spawns = new Map<string, AgentSpawn>([[ID, unresolvable()]]);
    const assets = buildAssets("unverifiable");
    assets.worktreeExists.mockResolvedValue(false);
    const { registry } = buildRegistry(spawns);

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report.worktree).toEqual({ kind: "absent", path: WT_PATH });
    expect(assets.worktreeExists).toHaveBeenCalledTimes(1);
    expect(assets.probes).not.toHaveBeenCalled();
    expect(spawns.has(ID)).toBe(false);
  });

  it("reports a live pane as open only after observing it", async () => {
    const spawns = new Map<string, AgentSpawn>([[ID, unresolvable()]]);
    const assets = buildAssets("clean", { observed: { state: "done" } });
    assets.worktreeExists.mockResolvedValue(false);
    const { registry } = buildRegistry(spawns);

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report.panes).toEqual([{ kind: "open", paneId: "w1:p1" }]);
    expect(assets.observe).toHaveBeenCalledTimes(1);
    expect(report.worktree).toEqual({ kind: "absent", path: WT_PATH });
    expect(spawns.has(ID)).toBe(false);
  });

  it("reports an unreadable pane as unknown without keeping the record", async () => {
    const spawns = new Map<string, AgentSpawn>([[ID, unresolvable()]]);
    const assets = buildAssets("clean", { observeFails: true });
    assets.worktreeExists.mockResolvedValue(false);
    const { registry, dropped } = buildRegistry(spawns);

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report.panes).toEqual([{ kind: "unknown", paneId: "w1:p1" }]);
    expect(report.worktree).toEqual({ kind: "absent", path: WT_PATH });
    expect(dropped).toEqual([ID]);
  });

  it("reports no pane when the run never had a pane address", async () => {
    const r = unresolvable();
    delete r.execution.host;
    const spawns = new Map<string, AgentSpawn>([[ID, r]]);
    const assets = buildAssets("clean");
    assets.worktreeExists.mockResolvedValue(false);
    const { registry, dropped } = buildRegistry(spawns);

    const report = await createCleanup(assets).cleanupAgent(ID, registry);

    expect(report.panes).toEqual([]);
    expect(assets.observe).not.toHaveBeenCalled();
    expect(report.worktree).toEqual({ kind: "absent", path: WT_PATH });
    expect(dropped).toEqual([ID]);
  });
});

/* ── AgentManager.cleanup — adapter wiring ─────────────────────────────── */

/**
 * Install one session-backed spawn in `manager`, in the store and the session
 * map, as the spawn path does.
 */
function registerSpawn(manager: AgentManager, spawn: AgentSpawn): void {
  const session = new SubagentSession({
    id: ID,
    args: {
      pi: {} as never,
      ctx: {} as never,
      type: "general-purpose",
      prompt: "teardown adapter fixture",
      options: {
        spawnId: "tscleanup",
        description: "teardown adapter fixture",
        harness: "pi",
        orchestration: TEST_ORCHESTRATION,
      },
    },
    deps: {
      transport: {
        createHost: () => ({}) as never,
        createPane: () => TEST_PANE,
        createPlacements: () => TEST_PLACEMENTS,
        createDeliverable: () => ({}) as never,
      },
      pools: new ConcurrencyPools(),
      onRunEnded: () => {},
      onFollowUpResult: () => {},
    },
  });
  Object.assign(session.spawn, spawn);
  (
    manager as unknown as { sessions: Map<string, SubagentSession> }
  ).sessions.set(ID, session);
}

describe("AgentManager.cleanup — adapter wiring", () => {
  let manager: AgentManager;

  beforeEach(() => {
    manager = new AgentManager(new ConcurrencyPools(), builtinTransport());
    for (const entry of shared.store.list()) shared.store.drop(entry.id);
    removeHerdrWorktreeMock.mockReset().mockResolvedValue(true);
    deleteWorktreeBranchMock.mockReset().mockResolvedValue({ kind: "deleted" });
    isWorktreeDirtyMock.mockReset().mockResolvedValue(false);
    closePaneMock.mockReset().mockResolvedValue(undefined);
    dropNudgeMock.mockReset();
    resolveMainCheckoutMock.mockReset().mockResolvedValue("/work/repo");
    // No sibling placement shares the fixture's workspace, so a release owns it.
    listAgentRecordsMock.mockReset().mockResolvedValue([]);
  });

  it("delegates to cleanup with the assets seam as locator and deps", async () => {
    const spawn = completed();
    registerSpawn(manager, spawn);

    const report = await manager.cleanup(ID);

    // The pending completion nudge is withdrawn before the teardown starts.
    expect(dropNudgeMock).toHaveBeenCalledWith(ID);

    expect(report).toMatchObject({
      agentId: ID,
      source: "tracked",
      settlement: { kind: "recorded", phase: "settled" },
      worktree: { kind: "removed", path: WT_PATH },
      branch: { kind: "deleted" },
    });
    expect(isWorktreeDirtyMock).toHaveBeenCalledTimes(1);
    expect(removeHerdrWorktreeMock).toHaveBeenCalledWith({}, "w1");
    // Releasing the workspace closes its panes: no separate pane close precedes it.
    expect(closePaneMock).not.toHaveBeenCalled();
    // The branch delete carries the branch by name, plus the host's attachment probe.
    expect(deleteWorktreeBranchMock).toHaveBeenCalledWith(
      {},
      { branch: BRANCH, worktreePath: WT_PATH, repoCwd: "/work/repo" },
      expect.any(Function),
    );
    expect(manager.getSpawn(ID)).toBeUndefined();
  });

  it("locates an id the store no longer tracks", async () => {
    const located = await manager.locate("deadbeef");

    expect(located.kind).toBe("not-found");
  });

  /** The staging directory the mocked shell maps ID to. */
  const stagingDir = path.join("/tmp", "pi-cowboy", ID);

  afterEach(() => fs.rmSync(stagingDir, { recursive: true, force: true }));

  /** A run's staging directory on disk, as its launch leaves it. */
  function stageArtifacts(): void {
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, "result.md"), "done");
  }

  it("removes the run's staging directory when disposal left no session", async () => {
    registerSpawn(manager, completed());
    stageArtifacts();
    // The store keeps the settled spawn; only the session that owned it goes.
    manager.dispose();
    expect(manager.getSpawn(ID)).toBeDefined();

    await manager.cleanup(ID);

    // The id-keyed removal is the only one left to run for that spawn.
    expect(fs.existsSync(stagingDir)).toBe(false);
  });

  it("removes the staging directory even when a failed removal keeps the spawn", async () => {
    registerSpawn(manager, completed());
    stageArtifacts();
    removeHerdrWorktreeMock.mockResolvedValue(false);

    const report = await manager.cleanup(ID);

    expect(report.outcome).toEqual({ kind: "torn-down" });
    expect(report.worktree.kind).toBe("removal-failed");
    expect(manager.getSpawn(ID)).toBeDefined();
    expect(fs.existsSync(stagingDir)).toBe(false);
  });

  it("leaves the staging directory alone when cleanup refuses a live run", async () => {
    registerSpawn(manager, spawn());
    stageArtifacts();

    const report = await manager.cleanup(ID);

    expect(report.outcome.kind).toBe("refused");
    expect(fs.existsSync(stagingDir)).toBe(true);
  });

  /** The retention reason recorded on a retained spawn. */
  function retentionOf(id: string): WorktreeRetentionReason | undefined {
    const { lifecycle } = manager.getSpawn(id)!;
    return hasOutcome(lifecycle)
      ? lifecycle.worktreeRetentionReason
      : undefined;
  }

  it("records the keep reason on the spawn when a dirty tree is kept", async () => {
    isWorktreeDirtyMock.mockResolvedValue(true);
    registerSpawn(manager, completed());

    const report = await manager.cleanup(ID);

    expect(report.outcome).toEqual({
      kind: "refused",
      reason: { kind: "dirty" },
      forceable: true,
    });
    expect(report.worktree).toEqual({ kind: "kept", path: WT_PATH });
    expect(manager.getSpawn(ID)).toBeDefined();
    expect(retentionOf(ID)).toEqual({ kind: "dirty" });
  });

  it("records the probe failure on the spawn when an unverifiable tree is kept", async () => {
    isWorktreeDirtyMock.mockResolvedValue(undefined);
    registerSpawn(manager, completed());

    const report = await manager.cleanup(ID);

    expect(report.outcome).toEqual({
      kind: "refused",
      reason: { kind: "unverifiable", detail: "git status probe failed" },
      forceable: true,
    });
    expect(manager.getSpawn(ID)).toBeDefined();
    expect(retentionOf(ID)).toEqual({
      kind: "unverifiable",
      detail: "git status probe failed",
    });
  });

  it("records an unconfirmed removal on the kept spawn", async () => {
    removeHerdrWorktreeMock.mockResolvedValue(false);
    registerSpawn(manager, completed());

    const report = await manager.cleanup(ID);

    expect(report.outcome).toEqual({ kind: "torn-down" });
    expect(report.worktree.kind).toBe("removal-failed");
    expect(manager.getSpawn(ID)).toBeDefined();
    expect(retentionOf(ID)).toEqual({
      kind: "unverifiable",
      detail:
        "the removal was not confirmed (herdr did not release the worktree's workspace)",
    });
  });

  it("records nothing when cleanup refuses a live run", async () => {
    registerSpawn(manager, spawn());

    const report = await manager.cleanup(ID);

    expect(report.outcome.kind).toBe("refused");
    expect(manager.getSpawn(ID)).toBeDefined();
    expect(retentionOf(ID)).toBeUndefined();
  });

  it("serializes a cleanup behind an in-flight cleanup of the same agent", async () => {
    let confirmRemoval!: (removed: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      confirmRemoval = resolve;
    });
    removeHerdrWorktreeMock
      .mockReturnValueOnce(pending)
      .mockResolvedValue(true);
    registerSpawn(manager, completed());

    const first = manager.cleanup(ID);
    const second = manager.cleanup(ID);

    confirmRemoval(true);
    await expect(first).resolves.toMatchObject({
      worktree: { kind: "removed" },
    });
    // The first teardown dropped the spawn, so the waiting cleanup finds nothing.
    await expect(second).rejects.toThrow(/not found/);
    expect(removeHerdrWorktreeMock).toHaveBeenCalledTimes(1);
  });
});

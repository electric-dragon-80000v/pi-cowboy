/**
 * agent-manager.test.ts — Fleet spawn → settle plumbing per terminal outcome.
 * A failed launch settles the spawn; a spawned agent is never touched.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  AgentManager,
  DISPOSE_QUEUED_MESSAGE,
  type SpawnOptions,
} from "../src/agents/agent-manager.js";
import type { SupervisorTransport } from "../src/subagent/pane-supervisor.js";
import type {
  ConcurrencyPool,
  ConcurrencyPools,
  PoolReservation,
} from "../src/concurrency-pools.js";
import { HerdrTaskRegistry as HerdrTaskRegistryImpl } from "../src/task-registry.js";
import type { SpawnIntent } from "../src/spawn/spawn-coordinator.js";
import type { OrchestratorConfig } from "../src/templates/orchestrators/types.js";
import { DEFAULT_ORCHESTRATORS } from "../src/templates/orchestrators/default-orchestrators.js";
import type { AgentSpawn, ModelChoice } from "../src/types.js";
import type { AgentHost, AgentHostRef } from "../src/agents/agent-host.js";
import type {
  DeliverableReport,
  DeliverableSource,
} from "../src/subagent/deliverable.js";
import { AgentSpawnStore } from "../src/agents/agent-spawn-store.js";
import { ACTIVE_AGENT_PHASES } from "../src/types.js";
import { nextSpawnId } from "./helpers/spawn-ids.js";
import { TEST_REQUEST } from "./helpers/orchestration.js";
import { TEST_PANE, TEST_PLACEMENTS } from "./helpers/pane-control.js";
import { noMultiplexer } from "./helpers/transport.js";

/** A paired model selection for spawns that opt into concurrency slots. */
function testSelection(): ModelChoice {
  return {
    model: { provider: "test", id: "model" } as unknown as Model<Api>,
    key: "test/model",
    thinking: null,
  };
}

/** Orchestration template: the type carries the whole config. */
const OPS_TEMPLATE: OrchestratorConfig = {
  ...DEFAULT_ORCHESTRATORS.default,
  name: "ops:sprint-4/review",
};

const { getStoreMock, getAgentInfoMock, buildLaunchPlanMock } = vi.hoisted(
  () => ({
    // Partial resolved settings: each suite installs the keys it exercises.
    getStoreMock: vi.fn<() => { agent: Record<string, unknown> }>(() => ({
      agent: { worktreePrefix: "cow-" },
    })),
    getAgentInfoMock: vi.fn(),
    buildLaunchPlanMock: vi.fn(),
  }),
);

vi.mock("../src/agents/agent-runner.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/agents/agent-runner.js")>();
  return { ...actual, buildLaunchPlan: buildLaunchPlanMock };
});

/** The real store the mocked shell hands to every manager. */
const shared = vi.hoisted(() => ({
  store: undefined as unknown as AgentSpawnStore,
}));

vi.mock("../src/shell.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shell.js")>();
  const { AgentSpawnStore: Store } =
    await import("../src/agents/agent-spawn-store.js");
  shared.store = new Store();
  return {
    ...actual,
    getPiInstance: () => ({}),
    getStore: getStoreMock,
    // Tests drive a real store: the whole spawn surface reads this one.
    getAgentSpawns: () => shared.store,
  };
});

/**
 * The plan the stubbed `buildLaunchPlan` answers with: the staged files a launch
 * carries, of which the session reads the result file.
 */
function stubLaunchPlan() {
  return {
    cwd: "/repo",
    initialMessage: "@/tmp/briefing.md",
    piArgs: [],
    launch: {
      family: "pi",
      subagentId: "stub-plan",
      systemPromptFile: "/tmp/system.md",
      taskFile: "/tmp/task.md",
      resultFile: "/tmp/result.md",
      modelKey: null,
      toolSelection: { kind: "default" },
      envFile: null,
      continuation: null,
      thinkingLevel: null,
      forkSessionFile: null,
      skills: { kind: "default" },
      extensions: { kind: "default" },
      projectTrusted: true,
    },
    harness: "pi",
  };
}

/** Each test starts from an empty shell-owned store. */
beforeEach(() => {
  for (const spawn of shared.store.list()) shared.store.drop(spawn.id);
});

describe("AgentManager supervisor launch→watch seam", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    getAgentInfoMock.mockReset().mockResolvedValue({
      state: "working",
      paneId: "w1:p1",
      interactiveReady: true,
    });
    getStoreMock.mockReset().mockReturnValue({
      agent: { harnessType: "pi", worktreePrefix: "cow-" },
    });
  });

  afterEach(() => vi.useRealTimers());

  class ScriptedDeliverable implements DeliverableSource {
    /** Reads served, so a test can show the watch outlives settlement. */
    reads = 0;
    private content: string | null;
    private stamp = 0;

    constructor(kind: "completed" | "none") {
      this.content = kind === "completed" ? "done" : null;
    }

    /** Write a later report, moving its stamp so the watch reads it as news. */
    write(content: string): void {
      this.content = content;
      this.stamp += 1;
    }

    async readDeliverable(): Promise<DeliverableReport | null> {
      this.reads += 1;
      return this.content === null
        ? null
        : { content: this.content, mtime: this.stamp };
    }
  }

  it("releases the placement when supervisor start fails", async () => {
    const pool = { limit: 1, spawned: 0 };
    const pools = {
      admitSpawn: () => ({ kind: "start" as const, reservation: [pool] }),
      reserve: () => {},
      release: async () => {},
      reacquire: () => {},
      clearQueue: () => {},
    };
    const released: Array<{ ref: AgentHostRef; scope: string }> = [];
    const manager = new AgentManager(pools as unknown as ConcurrencyPools, {
      createHost: () =>
        ({
          hostAt: async () => ({
            multiplexer: "herdr",
            name: "cow-seam-01234567",
            paneId: "w1:p1",
            tabId: "w1:t1",
            workspaceId: "w1",
            paneCreated: true,
          }),
          start: async () => {
            throw new Error("start failed");
          },
          release: async (ref: AgentHostRef, scope: string) => {
            released.push({ ref, scope });
            return true;
          },
        }) as unknown as AgentHost,
      createPane: () => TEST_PANE,
      createPlacements: () => TEST_PLACEMENTS,
      createDeliverable: () => new ScriptedDeliverable("completed"),
    });
    buildLaunchPlanMock.mockResolvedValue(stubLaunchPlan());
    const id = manager.spawn(
      {} as never,
      {} as never,
      "general-purpose",
      "do it",
      {
        description: "do it",
        spawnId: nextSpawnId(),
        orchestration: TEST_REQUEST,
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
    const spawn = manager.getSpawn(id)!;
    await expect(spawn.execution.promise).resolves.toBe("");
    expect(spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "error",
    });
    expect(released).toEqual([
      {
        ref: {
          multiplexer: "herdr",
          name: "cow-seam-01234567",
          paneId: "w1:p1",
          tabId: "w1:t1",
          workspaceId: "w1",
          paneCreated: true,
        },
        scope: "placement",
      },
    ]);
    manager.dispose();
  });

  it("forwards the authored guidance into the launch plan options", async () => {
    const pool = { limit: 1, spawned: 0 };
    const pools = {
      admitSpawn: () => ({ kind: "start" as const, reservation: [pool] }),
      reserve: () => {},
      release: async () => {},
      reacquire: () => {},
      clearQueue: () => {},
    };
    const manager = new AgentManager(pools as unknown as ConcurrencyPools, {
      createHost: () =>
        ({
          hostAt: async () => ({
            multiplexer: "herdr",
            name: "cow-seam-01234567",
            paneId: "w1:p1",
            tabId: "w1:t1",
            workspaceId: "w1",
            paneCreated: true,
          }),
          start: async () => {
            throw new Error("start failed");
          },
          release: async () => true,
        }) as unknown as AgentHost,
      createPane: () => TEST_PANE,
      createPlacements: () => TEST_PLACEMENTS,
      createDeliverable: () => new ScriptedDeliverable("completed"),
    });
    buildLaunchPlanMock.mockResolvedValue(stubLaunchPlan());

    buildLaunchPlanMock.mockClear();
    const guidance = "Review your own diff before committing.";
    manager.spawn({} as never, {} as never, "general-purpose", "do it", {
      description: "do it",
      spawnId: nextSpawnId(),
      orchestration: {
        mode: "auto",
        template: { ...OPS_TEMPLATE, guidance },
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();

    expect(buildLaunchPlanMock).toHaveBeenCalledOnce();
    // Template config stays parent-side; only guidance enters the plan.
    expect(buildLaunchPlanMock.mock.calls[0]![4]).toMatchObject({
      agentGuidance: guidance,
    });
    expect(buildLaunchPlanMock.mock.calls[0]![4]).not.toHaveProperty(
      "orchestration",
    );
    manager.dispose();
  });

  it("settles a completed run through launch, report watch, gate, slot release, and nudge", async () => {
    const stopCalls: Array<{ paneId: string }> = [];
    const host = {
      hostAt: async () => ({
        multiplexer: "herdr",
        name: "cow-fix-login-flow-01234567",
        paneId: "w1:p1",
        tabId: "w1:t1",
        workspaceId: "w1",
        paneCreated: true,
      }),
      release: async () => true,
      start: async () => {},
      waitUntilGone: async (ref: AgentHostRef) => {
        stopCalls.push({ paneId: ref.paneId });
        return true;
      },
      // Herdr state never settles: the agent's own report decides.
      observe: async () => ({ state: "working" }),
    } as unknown as AgentHost;
    let deliverable: ScriptedDeliverable | undefined;
    const transport: SupervisorTransport = {
      createHost: () => host,
      createPane: () => TEST_PANE,
      createPlacements: () => TEST_PLACEMENTS,
      createDeliverable: () => {
        deliverable = new ScriptedDeliverable("completed");
        return deliverable;
      },
    };
    const pool = { limit: 1, spawned: 0 };
    const released: string[] = [];
    const pools = {
      admitSpawn: () => ({ kind: "start" as const, reservation: [pool] }),
      reserve: () => {
        pool.spawned++;
      },
      release: async (id: string) => {
        released.push(id);
        pool.spawned--;
      },
      // A launched run already took its slots, so `reacquire` is the no-op the
      // real pool documents; the fake states that rather than omit the method.
      reacquire: () => {},
      clearQueue: () => {},
    };
    const nudges: AgentSpawn[] = [];
    const followUps: Array<{ id: string; deliverable: string }> = [];
    const manager = new AgentManager(
      pools as unknown as ConcurrencyPools,
      transport,
    );
    manager.setOnComplete((spawn) => nudges.push(spawn));
    manager.setOnFollowUp((followedUp, deliverable) =>
      followUps.push({ id: followedUp.id, deliverable }),
    );
    buildLaunchPlanMock.mockResolvedValue(stubLaunchPlan());

    const id = manager.spawn(
      {} as never,
      {} as never,
      "general-purpose",
      "do it",
      {
        description: "do it",
        spawnId: nextSpawnId(),
        modelChoice: testSelection(),
        orchestration: TEST_REQUEST,
      },
    );
    // The report settles on the second poll: the first sighting is held.
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(4_000);
    const spawn = manager.getSpawn(id)!;
    await expect(spawn.execution.promise).resolves.toBe("done");

    expect(spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "completed",
    });
    expect(pool.spawned).toBe(0);
    expect(released).toEqual([id]);
    expect(nudges).toEqual([spawn]);
    expect(followUps).toEqual([]);

    // Settlement does not end the watch: the run's later report reaches the
    // follow-up seam without settling or re-notifying.
    deliverable!.write("and one more thing");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(followUps).toEqual([{ id, deliverable: "and one more thing" }]);
    expect(nudges).toEqual([spawn]);
    expect(stopCalls).toEqual([]);
    manager.dispose();
  });

  it("keeps a spawn whose agent vanished from herdr spawned until an explicit stop", async () => {
    // Report-only: a run that never reports stays live.
    const stopCalls: string[] = [];
    const host = {
      hostAt: async () => ({
        multiplexer: "herdr",
        name: "cow-vanished-01234567",
        paneId: "w1:p1",
        tabId: "w1:t1",
        workspaceId: "w1",
        paneCreated: true,
      }),
      release: async () => true,
      start: async () => {},
      // The registry never knows this agent.
      observe: async () => undefined,
      waitUntilGone: async (ref: AgentHostRef) => {
        stopCalls.push(ref.paneId);
        return true;
      },
    } as unknown as AgentHost;
    let deliverable: ScriptedDeliverable | undefined;
    const transport: SupervisorTransport = {
      createHost: () => host,
      createPane: () => TEST_PANE,
      createPlacements: () => TEST_PLACEMENTS,
      createDeliverable: () => {
        deliverable = new ScriptedDeliverable("none");
        return deliverable;
      },
    };
    const pool = { limit: 1, spawned: 1 };
    const released: string[] = [];
    const pools = {
      admitSpawn: () => ({ kind: "start" as const, reservation: [pool] }),
      reserve: () => {},
      release: async (id: string) => {
        released.push(id);
        pool.spawned--;
      },
      // A launched run already took its slots, so `reacquire` is the no-op the
      // real pool documents; the fake states that rather than omit the method.
      reacquire: () => {},
      clearQueue: () => {},
    };
    const nudges: AgentSpawn[] = [];
    const manager = new AgentManager(
      pools as unknown as ConcurrencyPools,
      transport,
    );
    manager.setOnComplete((spawn) => nudges.push(spawn));
    buildLaunchPlanMock.mockResolvedValue(stubLaunchPlan());

    const id = manager.spawn(
      {} as never,
      {} as never,
      "general-purpose",
      "do it",
      {
        description: "do it",
        spawnId: nextSpawnId(),
        modelChoice: testSelection(),
        orchestration: TEST_REQUEST,
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
    const spawn = manager.getSpawn(id)!;

    // Ten report-less polls settle nothing.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(spawn.lifecycle).toMatchObject({ phase: "running" });
    expect(spawn.lifecycle.phase).toBe("running");
    expect(stopCalls).toEqual([]);
    expect(nudges).toEqual([]);

    // Only the explicit stop ends the run.
    await expect(manager.abort(id, "user")).resolves.toBe(true);
    await expect(spawn.execution.promise).resolves.toBe("");
    expect(spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "stopped",
      stop: { initiator: "user" },
    });
    expect(stopCalls).toEqual(["w1:p1"]);
    expect(released).toEqual([id]);
    manager.dispose();
  });
});

describe("AgentManager.spawn start failure", () => {
  it("releases the reserved slot and drops the spawn when the session start throws", () => {
    const pool = { limit: 1, spawned: 0 };
    let reserved = 0;
    const released: string[] = [];
    // Structural fake: the session's first start step throws, and the sync
    // release lands before the throw reaches the caller.
    const pools = {
      admitSpawn: () => ({ kind: "start" as const, reservation: [pool] }),
      reserve: () => {
        reserved++;
        pool.spawned++;
        throw new Error("start boom");
      },
      release: async (id: string) => {
        released.push(id);
        pool.spawned = Math.max(0, pool.spawned - 1);
      },
    };
    const manager = new AgentManager(
      pools as unknown as ConcurrencyPools,
      noMultiplexer(),
    );

    expect(() =>
      manager.spawn({} as never, {} as never, "general-purpose", "do it", {
        description: "do it",
        spawnId: nextSpawnId(),
        modelChoice: testSelection(),
        orchestration: TEST_REQUEST,
      } as SpawnOptions),
    ).toThrow("start boom");

    // Freed pool: a retry can start. No orphan trips dedup.
    expect(reserved).toBe(1);
    expect(pool.spawned).toBe(0);
    expect(released).toHaveLength(1);
    expect(manager.listAgents()).toEqual([]);
  });
});

describe("AgentManager.spawn orchestration designator", () => {
  /** Queue without launching: off any multiplexer. */
  function makeQueuedManager(): AgentManager {
    const pools = {
      admitSpawn: () => ({ kind: "queue" as const }),
      clearQueue: () => {},
    };
    return new AgentManager(
      pools as unknown as ConcurrencyPools,
      noMultiplexer(),
    );
  }

  it("copies a supplied orchestration onto the spawn's display info", () => {
    const manager = makeQueuedManager();
    const id = manager.spawn(
      {} as never,
      {} as never,
      "general-purpose",
      "do it",
      {
        description: "do it",
        spawnId: nextSpawnId(),
        // Template names are opaque, never normalized.
        orchestration: { mode: "auto", template: OPS_TEMPLATE },
      } as SpawnOptions,
    );

    expect(manager.getSpawn(id)!.display.orchestration).toEqual(OPS_TEMPLATE);
    manager.dispose();
  });

  it("survives the registry's intent → spawn-options handoff", async () => {
    // The registry spreads intent extras into SpawnOptions; orchestration and
    // the requested harness ride along.
    let captured: SpawnOptions | undefined;
    const registry = new HerdrTaskRegistryImpl({
      listAgents: () => [],
      spawn: (_type, _prompt, options) => {
        captured = options;
        return "0123456789abcdef0";
      },
      getSpawn: () => undefined,
      findTaskAttempts: async () => [],
      queuePosition: () => null,
    });
    const intent: SpawnIntent = {
      type: "general-purpose",
      prompt: "do it",
      description: "do it",
      spawnId: nextSpawnId(),
      requestedHarness: "pig",
      runInBackground: true,
      orchestration: { mode: "auto", template: OPS_TEMPLATE },
    };

    await registry.admit(intent);

    expect(captured!.orchestration).toEqual({
      mode: "auto",
      template: OPS_TEMPLATE,
    });
    expect(captured!.requestedHarness).toBe("pig");
  });
});

/** Fleet routing: admission, ordering, clearing, steer, disposal. */
describe("AgentManager fleet routing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    getStoreMock.mockReset().mockReturnValue({
      agent: { harnessType: "pi", worktreePrefix: "cow-" },
    });
    buildLaunchPlanMock.mockReset().mockResolvedValue(stubLaunchPlan());
  });

  afterEach(() => vi.useRealTimers());

  /** Routing suites assert routing, never the file plane. */
  /**
   * A report the test drives. A fixed-content fake would answer the same words
   * forever, so a revived turn could never settle on anything new — which is how a
   * real run behaves: it writes again.
   */
  class FleetScriptedDeliverable implements DeliverableSource {
    private content = "done";
    private stamp = 1;

    /** Write a later report, moving its stamp so the watch reads it as news. */
    write(content: string): void {
      this.content = content;
      this.stamp += 1;
    }

    async readDeliverable(): Promise<DeliverableReport | null> {
      return { content: this.content, mtime: this.stamp };
    }
  }

  /** A host that never materializes a placement: launch stays pending. */
  function hangingTransport(): SupervisorTransport {
    return {
      createHost: () =>
        ({
          hostAt: () => new Promise(() => {}),
        }) as unknown as AgentHost,
      createPane: () => TEST_PANE,
      createPlacements: () => TEST_PLACEMENTS,
      createDeliverable: () => new FleetScriptedDeliverable(),
    };
  }

  /** Pool fake: admits what the test asks, records releases. */
  function recordingPools(
    admission: () => {
      kind: "start" | "queue";
      reservation?: PoolReservation;
    },
  ) {
    const released: string[] = [];
    const cancelled: string[] = [];
    const reacquired: Array<{
      id: string;
      identity: { harness: string; modelKey: string | undefined };
    }> = [];
    let captured: {
      id: string;
      start(reservation: PoolReservation): boolean;
    } | null = null;
    const identities: Array<{
      harness: string;
      modelKey: string | undefined;
    }> = [];
    const pools = {
      admitSpawn: (
        identity: { harness: string; modelKey: string | undefined },
        queued: { id: string; start(reservation: PoolReservation): boolean },
      ) => {
        identities.push(identity);
        captured = queued;
        return admission();
      },
      reserve: () => {},
      reacquire: (
        id: string,
        identity: { harness: string; modelKey: string | undefined },
      ) => {
        reacquired.push({ id, identity });
      },
      release: async (id: string) => {
        released.push(id);
      },
      cancelQueued: (id: string) => {
        cancelled.push(id);
      },
      clearQueue: () => {},
    };
    return {
      pools,
      released,
      cancelled,
      reacquired,
      identities,
      capturedStart: () => captured!,
    };
  }

  function spawnQueued(manager: AgentManager): string {
    return manager.spawn({} as never, {} as never, "general-purpose", "do it", {
      description: "do it",
      spawnId: nextSpawnId(),
      modelChoice: testSelection(),
      orchestration: TEST_REQUEST,
    });
  }

  it("charges the pool to the harness the call requested, before admission", () => {
    const fake = recordingPools(() => ({ kind: "queue" as const }));
    const manager = new AgentManager(
      fake.pools as unknown as ConcurrencyPools,
      noMultiplexer(),
    );

    manager.spawn({} as never, {} as never, "general-purpose", "do it", {
      description: "do it",
      spawnId: nextSpawnId(),
      requestedHarness: "pig",
      orchestration: TEST_REQUEST,
    });

    expect(fake.identities).toEqual([{ harness: "pig", modelKey: undefined }]);
    manager.dispose();
  });

  it("hands the requested harness to the session's launch plan", async () => {
    const fake = recordingPools(() => ({
      kind: "start" as const,
      reservation: [{ limit: 1, spawned: 0 }],
    }));
    const manager = new AgentManager(
      fake.pools as unknown as ConcurrencyPools,
      hangingTransport(),
    );

    manager.spawn({} as never, {} as never, "general-purpose", "do it", {
      description: "do it",
      spawnId: nextSpawnId(),
      requestedHarness: "pig",
      orchestration: TEST_REQUEST,
    });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();

    expect(buildLaunchPlanMock.mock.calls[0]![4]).toMatchObject({
      harness: "pig",
    });
    manager.dispose();
  });

  it("drains a queued spawn through the registry's captured start callback", () => {
    const fake = recordingPools(() => ({ kind: "queue" as const }));
    const manager = new AgentManager(
      fake.pools as unknown as ConcurrencyPools,
      hangingTransport(),
    );

    const id = spawnQueued(manager);
    const spawn = manager.getSpawn(id)!;
    expect(spawn.lifecycle).toMatchObject({ phase: "queued" });

    const pool: ConcurrencyPool = { limit: 1, spawned: 0 };
    expect(fake.capturedStart().start([pool])).toBe(true);

    expect(manager.getSpawn(id)!.lifecycle).toMatchObject({
      phase: "running",
    });
    manager.dispose();
  });

  it("lists agents newest-first by lifecycle start time", () => {
    const fake = recordingPools(() => ({ kind: "queue" as const }));
    const manager = new AgentManager(
      fake.pools as unknown as ConcurrencyPools,
      noMultiplexer(),
    );

    vi.setSystemTime(1_000);
    const first = spawnQueued(manager);
    vi.setSystemTime(2_000);
    const second = spawnQueued(manager);
    vi.setSystemTime(3_000);
    const third = spawnQueued(manager);

    expect(manager.listAgents().map((spawn) => spawn.id)).toEqual([
      third,
      second,
      first,
    ]);
    manager.dispose();
  });

  it("refuses cleanup on a queued session and cleans it once terminal", async () => {
    const fake = recordingPools(() => ({ kind: "queue" as const }));
    const manager = new AgentManager(
      fake.pools as unknown as ConcurrencyPools,
      hangingTransport(),
    );
    const id = spawnQueued(manager);

    const refusal = await manager.cleanup(id);
    expect(refusal.outcome).toEqual({
      kind: "refused",
      reason: { kind: "agent-active", phase: "queued" },
      forceable: false,
    });
    expect(manager.getSpawn(id)).toBeDefined();

    await manager.abort(id, "user");

    // No owned checkout: nothing to tear down, so the spawn drops outright.
    const report = await manager.cleanup(id);
    expect(report.outcome).toEqual({ kind: "torn-down" });
    expect(report.worktree).toEqual({ kind: "none" });
    expect(manager.getSpawn(id)).toBeUndefined();
    expect(fake.cancelled).toEqual([id]);
  });

  it("refuses cleanup on a spawned session", async () => {
    const fake = recordingPools(() => ({
      kind: "start" as const,
      reservation: [{ limit: 1, spawned: 0 }],
    }));
    const manager = new AgentManager(
      fake.pools as unknown as ConcurrencyPools,
      hangingTransport(),
    );
    const id = spawnQueued(manager);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(manager.getSpawn(id)!.lifecycle).toMatchObject({
      phase: "running",
    });

    const report = await manager.cleanup(id);
    expect(report.outcome).toEqual({
      kind: "refused",
      reason: { kind: "agent-active", phase: "running" },
      forceable: false,
    });
    expect(manager.getSpawn(id)).toBeDefined();
    manager.dispose();
  });

  it("routes steer: an unknown id is refused with a reason, a live session is delivered", async () => {
    const ref: AgentHostRef = {
      multiplexer: "herdr",
      name: "cow-fleet-01234567",
      paneId: "w1:p1",
      tabId: "w1:t1",
      workspaceId: "w1",
      paneCreated: true,
    };
    const deliveries: Array<{ paneId: string; message: string }> = [];
    const pane = {
      ...TEST_PANE,
      promptAgent: async (paneId: string, message: string) => {
        deliveries.push({ paneId, message });
        return { kind: "submitted" as const };
      },
    };
    const host = {
      hostAt: async () => ref,
      start: async () => {},
      observe: async () => ({ state: "working" }),
      waitUntilGone: async () => true,
      release: async () => true,
    } as unknown as AgentHost;
    const fake = recordingPools(() => ({
      kind: "start" as const,
      reservation: [{ limit: 1, spawned: 0 }],
    }));
    const manager = new AgentManager(
      fake.pools as unknown as ConcurrencyPools,
      {
        createHost: () => host,
        createPane: () => pane,
        createPlacements: () => TEST_PLACEMENTS,
        createDeliverable: () => new FleetScriptedDeliverable(),
      },
    );
    const liveId = spawnQueued(manager);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    // Unknown id: refused with the reason, not a bare false.
    await expect(manager.steer("0123456789abcdef0", "hello")).resolves.toEqual({
      kind: "refused",
      reason: expect.stringContaining("no live session"),
    });

    await expect(manager.steer(liveId, "hello")).resolves.toEqual({
      kind: "delivered",
    });
    expect(deliveries).toEqual([{ paneId: ref.paneId, message: "hello" }]);
    manager.dispose();
  });

  it("refuses a queued session's steer with the queued reason", async () => {
    const fake = recordingPools(() => ({ kind: "queue" as const }));
    const manager = new AgentManager(
      fake.pools as unknown as ConcurrencyPools,
      noMultiplexer(),
    );
    const id = spawnQueued(manager);

    await expect(manager.steer(id, "hello")).resolves.toEqual({
      kind: "refused",
      reason: expect.stringContaining("queued"),
    });
    manager.dispose();
  });

  it("makes a revived agent live again for dedup and nudges on the second settle", async () => {
    const ref: AgentHostRef = {
      multiplexer: "herdr",
      name: "cow-revive-01234567",
      paneId: "w1:p1",
      tabId: "w1:t1",
      workspaceId: "w1",
      paneCreated: true,
    };
    const host = {
      hostAt: async () => ref,
      start: async () => {},
      observe: async () => ({ state: "working" }),
      waitUntilGone: async () => true,
      release: async () => true,
      deliver: async () => ({ kind: "submitted" as const }),
    } as unknown as AgentHost;
    const fake = recordingPools(() => ({
      kind: "start" as const,
      reservation: [{ limit: 1, spawned: 0 }],
    }));
    const nudges: AgentSpawn[] = [];
    const deliverable = new FleetScriptedDeliverable();
    const manager = new AgentManager(
      fake.pools as unknown as ConcurrencyPools,
      {
        createHost: () => host,
        createPane: () => TEST_PANE,
        createPlacements: () => TEST_PLACEMENTS,
        createDeliverable: () => deliverable,
      },
    );
    manager.setOnComplete((spawn) => nudges.push(spawn));
    const id = spawnQueued(manager);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(4_000);

    expect(nudges).toHaveLength(1);
    expect(shared.store.list(ACTIVE_AGENT_PHASES)).toEqual([]);

    // Owner-only relock targets the per-agent dir, never /tmp itself.
    const reviveDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "cowboy-fleet-revive-"),
    );
    const settledSpawn = manager.getSpawn(id)!;
    const settledLifecycle = settledSpawn.lifecycle;
    if (settledLifecycle.phase !== "settled" || !settledLifecycle.launch) {
      throw new Error("expected a settled run that launched");
    }
    // The revive resumes the run's own report path, so the second turn settles
    // on a report written where the test can read it.
    settledLifecycle.launch.resultFile = path.join(reviveDir, "result.md");

    await expect(manager.steer(id, "one more thing")).resolves.toEqual({
      kind: "delivered",
    });

    // The revived turn is live again, so its pools are charged again. The launch
    // one arming of the watch also asks, and the real pool treats a granted run
    // as a no-op; what this pins is the revive's own charge, not how often the
    // idempotent call is made.
    expect(fake.reacquired.at(-1)).toEqual({
      id,
      identity: { harness: "pi", modelKey: "test/model" },
    });

    // Revived runs look live to dispatch again.
    expect(manager.getSpawn(id)!.lifecycle).toMatchObject({
      phase: "running",
    });
    expect(shared.store.list(ACTIVE_AGENT_PHASES).map((s) => s.id)).toEqual([
      id,
    ]);

    // Second settlement repeats the completion path, on the report the revived
    // turn wrote — the revive cleared the one the first turn had delivered.
    deliverable.write("done again");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(nudges).toHaveLength(2);
    expect(manager.getSpawn(id)!.lifecycle).toMatchObject({
      phase: "settled",
      status: "completed",
    });
    manager.dispose();
    fs.rmSync(reviveDir, { recursive: true, force: true });
  });

  it("dispose projects queued sessions as never-started and leaves spawned panes alone", async () => {
    const stopCalls: string[] = [];
    const host = {
      hostAt: async () => ({
        multiplexer: "herdr",
        name: "cow-fleet-01234567",
        paneId: "w1:p1",
        tabId: "w1:t1",
        workspaceId: "w1",
        paneCreated: true,
      }),
      start: async () => {},
      observe: async () => ({ state: "working" }),
      waitUntilGone: async (ref: AgentHostRef) => {
        stopCalls.push(ref.paneId);
        return true;
      },
      release: async () => true,
    } as unknown as AgentHost;
    let admits = 0;
    const fake = recordingPools(() => {
      admits += 1;
      return admits === 1
        ? { kind: "queue" as const }
        : { kind: "start" as const, reservation: [{ limit: 1, spawned: 0 }] };
    });
    const manager = new AgentManager(
      fake.pools as unknown as ConcurrencyPools,
      {
        createHost: () => host,
        createPane: () => TEST_PANE,
        createPlacements: () => TEST_PLACEMENTS,
        createDeliverable: () => new FleetScriptedDeliverable(),
      },
    );
    const queuedId = spawnQueued(manager);
    const spawnedId = spawnQueued(manager);
    const queuedSpawn = manager.getSpawn(queuedId)!;
    const spawnedSpawn = manager.getSpawn(spawnedId)!;
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(spawnedSpawn.lifecycle).toMatchObject({ phase: "running" });

    manager.dispose();

    await expect(queuedSpawn.execution.promise).resolves.toBe("");
    expect(queuedSpawn.lifecycle).toMatchObject({
      phase: "never-started",
      status: "error",
      error: DISPOSE_QUEUED_MESSAGE,
    });
    // Pane belongs to the run: left running.
    expect(spawnedSpawn.lifecycle).toMatchObject({ phase: "running" });
    await expect(spawnedSpawn.execution.promise).resolves.toBe("");
    expect(stopCalls).toEqual([]);
    // Both spawns stay in the store across replacement; only the live one is in flight.
    expect(manager.getSpawn(queuedId)).toBe(queuedSpawn);
    expect(manager.getSpawn(spawnedId)).toBe(spawnedSpawn);
    expect(manager.listAgents()).toHaveLength(2);
    expect(manager.listAgents(ACTIVE_AGENT_PHASES)).toEqual([spawnedSpawn]);
  });

  it("counts a run active only once its process is, never while it launches", async () => {
    const host = {
      hostAt: async () => ({
        multiplexer: "herdr",
        name: "cow-fleet-01234567",
        paneId: "w1:p1",
        tabId: "w1:t1",
        workspaceId: "w1",
        paneCreated: true,
      }),
      start: async () => {},
      observe: async () => ({ state: "working" }),
      waitUntilGone: async () => true,
      release: async () => true,
    } as unknown as AgentHost;
    const fake = recordingPools(() => ({
      kind: "start" as const,
      reservation: [{ limit: 1, spawned: 0 }],
    }));
    const manager = new AgentManager(
      fake.pools as unknown as ConcurrencyPools,
      {
        createHost: () => host,
        createPane: () => TEST_PANE,
        createPlacements: () => TEST_PLACEMENTS,
        createDeliverable: () => new FleetScriptedDeliverable(),
      },
    );

    const id = spawnQueued(manager);
    // Live to every reader — a launch projects `running` — but the process has
    // not started, so there is no turn for a sweep to watch yet.
    expect(manager.getSpawn(id)!.lifecycle.phase).toBe("running");
    expect(manager.isRunActive(id)).toBe(false);

    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(manager.isRunActive(id)).toBe(true);

    // An id this session does not track has no process it could vouch for.
    expect(manager.isRunActive("unknown")).toBe(false);
    manager.dispose();
  });

  it("refuses a handover for an id no session tracks", async () => {
    const manager = new AgentManager(
      recordingPools(() => ({ kind: "queue" as const }))
        .pools as unknown as ConcurrencyPools,
      noMultiplexer(),
    );

    // A settled spawn whose session a session replacement dropped is still in
    // the store, but nothing can export or relaunch it.
    await expect(
      manager.handover("missing", { harness: "claude" }),
    ).resolves.toEqual({
      kind: "faulted",
      fault: { kind: "agent-unknown" },
    });
  });
});

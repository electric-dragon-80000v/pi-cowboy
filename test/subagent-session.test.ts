/**
 * subagent-session.test.ts — Session invariants, pinned without fleet admission.
 * Runs drive end-to-end via the launch→watch seam; error-settle host touch
 * and retention capture assert on the fake host, never herdr internals.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DISPOSE_QUEUED_MESSAGE,
  SubagentSession,
  buildAgentSpawn,
  type SubagentSessionDeps,
  type SpawnOptions,
} from "../src/agents/subagent-session.js";
import type { SubagentLaunchPlan } from "../src/agents/agent-runner.js";
import { parseHandoverMarker } from "../src/agents/handover.js";
import { formatResultContent } from "../src/agents/protocol.js";
import type {
  AgentHost,
  AgentHostRef,
  AgentMultiplexerKind,
  HostObservation,
  PaneControl,
} from "../src/agents/agent-host.js";
import { createWatchdog } from "../src/agents/watchdog.js";
import { AgentSandbox } from "../src/spawn/sandbox.js";
import type {
  DeliverableReport,
  DeliverableSource,
} from "../src/subagent/deliverable.js";
import { FileDeliverable } from "../src/subagent/deliverable.js";
import type {
  AgentLifecycleState,
  AgentSpawn,
  AgentWorktree,
  ModelChoice,
  SweptAgentSpawn,
} from "../src/types.js";
import {
  ConcurrencyPools,
  type PoolReservation,
} from "../src/concurrency-pools.js";
import type {
  AnyHarnessId,
  ReadHandoverRecords,
  HarnessPrepareRequest,
  HarnessStopRequest,
} from "../src/agents/harness.js";
import type {
  HarnessRegistry,
  RegisteredHarness,
} from "../src/agents/harness/harness-registry.js";
import { TEST_REQUEST } from "./helpers/orchestration.js";
import { TEST_PANE, TEST_PLACEMENTS } from "./helpers/pane-control.js";

/** A paired model selection for the given "provider/modelId" concurrency key. */
function selectionFor(key: string): ModelChoice {
  const [provider, id] = key.split("/");
  return { model: { provider, id } as never, key, thinking: null };
}

/** One pool, so a test can see the reservation a session hands its slots dep. */
function makeReservation(): PoolReservation {
  return [{ limit: 1, spawned: 0 }];
}

const {
  getPiInstanceMock,
  getStoreMock,
  buildLaunchPlanMock,
  resolveMainCheckoutMock,
  harnessForMock,
  registry,
} = vi.hoisted(() => ({
  getPiInstanceMock: vi.fn(() => ({})),
  getStoreMock: vi.fn(() => ({ agent: { worktreePrefix: "cow-" } })),
  buildLaunchPlanMock: vi.fn(),
  resolveMainCheckoutMock: vi.fn(),
  harnessForMock: vi.fn(),
  // The registry's own `require`, for a suite that stands a stub harness in.
  registry: {
    real: undefined as HarnessRegistry["require"] | undefined,
    /** Entries a suite stands in for an id; `get` reads them, `require` stays real. */
    overrides: new Map<AnyHarnessId, RegisteredHarness>(),
  },
}));

/** The revive's result-dir reset, made to fail on demand. */
const { resultDirGate } = vi.hoisted(() => ({
  resultDirGate: { fail: false },
}));

vi.mock("../src/agents/result-file-permissions.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../src/agents/result-file-permissions.js")
    >();
  return {
    ...actual,
    ensureResultDir: (dir: string) => {
      if (resultDirGate.fail) throw new Error("EACCES");
      actual.ensureResultDir(dir);
    },
  };
});

vi.mock("../src/agents/agent-runner.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/agents/agent-runner.js")>();
  return { ...actual, buildLaunchPlan: buildLaunchPlanMock };
});

vi.mock("../src/infrastructure/git-client.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../src/infrastructure/git-client.js")
    >();
  return { ...actual, resolveMainCheckout: resolveMainCheckoutMock };
});

// The resolved harness: the launch reads it off the registry, so the harness
// seam's tests stand one in. The default stays the session's real registry, so
// every other suite in this file sees the true pi/pig/pi-bolt/opencode harnesses.
vi.mock("../src/shell.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shell.js")>();
  const harnesses = actual.getHarnessRegistry();
  registry.real = harnesses.require.bind(harnesses);
  harnessForMock.mockImplementation((id: AnyHarnessId) =>
    harnesses.require(id),
  );
  return {
    ...actual,
    getHarnessRegistry: (): HarnessRegistry => ({
      ...harnesses,
      get: (id) => registry.overrides.get(id) ?? harnesses.get(id),
      require: (id) => harnessForMock(id),
    }),
    getPiInstance: getPiInstanceMock,
    getStore: getStoreMock,
    // Stub store: the session registers at creation; these suites assert none of it.
    getAgentSpawns: () => ({
      add: () => {},
      save: () => {},
      get: () => undefined,
      drop: () => {},
      list: () => [],
    }),
  };
});

/**
 * The settled lifecycle under test. Retention is unrepresentable before
 * settlement, so a read off anything else is a broken test, not a gap.
 */
function settledExecution(
  spawn: AgentSpawn,
): Extract<AgentLifecycleState, { phase: "settled" }> {
  const { lifecycle } = spawn;
  if (lifecycle.phase !== "settled") {
    throw new Error(`expected a settled run, got ${lifecycle.phase}`);
  }
  return lifecycle;
}

/**
 * Scripted deliverable: the report the parent's watcher reads.
 *
 * A bare fixture answers "done", which stands in for the report a launched run
 * writes on its own. `remove` models the revive's deletion of the result file, so a
 * revived turn settles on what it writes next rather than on the words the previous
 * turn already delivered.
 */
class ScriptedDeliverable implements DeliverableSource {
  private stamp = 0;
  private written: string | undefined;
  constructor(script: { deliverable?: string } = {}) {
    this.written = script.deliverable ?? "done";
  }

  /** Write a later report, moving its stamp so the watch reads it as news. */
  write(content: string): void {
    this.written = content;
    this.stamp += 1;
  }

  /** Clear the report, as the revive's `fs.rmSync` clears the result file. */
  remove(): void {
    this.written = undefined;
    this.stamp += 1;
  }

  async readDeliverable(): Promise<DeliverableReport | null> {
    if (this.written === undefined) return null;
    return { content: this.written, mtime: this.stamp };
  }
}

type StopOptions = { timeoutMs?: number };
type StopCall = { ref: AgentHostRef; options?: StopOptions };
type ReleaseScope = "placement" | "worktree-association";
type ReleaseCall = { ref: AgentHostRef; scope: ReleaseScope };

function makeRef(paneCreated = true): AgentHostRef {
  return {
    multiplexer: "herdr",
    name: "cow-fix-login-flow-01234567",
    paneId: "w1:p1",
    tabId: "w1:t1",
    workspaceId: "w1",
    paneCreated,
  };
}

interface FakeHostOptions {
  paneCreated?: boolean;
  observeState?: "done" | "working";
  /** Whether the host confirms a stop; false models a process that survived. */
  stopResult?: boolean;
  /** Registry answer override; undefined models "no herdr agent registered". */
  observeAgent?: () => { state: "done" | "working" } | undefined;
}

/** Recording host: asserts whether the extension touched process or pane. */
function makeFakeHost(options: FakeHostOptions = {}) {
  const ref = makeRef(options.paneCreated ?? true);
  const hostAtCalls: Array<Record<string, unknown>> = [];
  const startCalls: Array<{
    ref: AgentHostRef;
    options: {
      name: string;
      piArgs: string[];
      agentMultiplexerKind: AgentMultiplexerKind;
    };
  }> = [];
  const stopCalls: StopCall[] = [];
  const releaseCalls: ReleaseCall[] = [];
  let observeState = options.observeState ?? "done";
  let observeCalls = 0;
  const host = {
    hostAt: async (hostOptions: Record<string, unknown>) => {
      hostAtCalls.push(hostOptions);
      // The address names the agent the request asked to disambiguate — the
      // real host resolves which spot is free in that placement.
      return typeof hostOptions.name === "string"
        ? { ...ref, name: hostOptions.name }
        : ref;
    },
    start: async (
      startedRef: AgentHostRef,
      startOptions: {
        name: string;
        piArgs: string[];
        agentMultiplexerKind: AgentMultiplexerKind;
      },
    ) => {
      startCalls.push({ ref: startedRef, options: startOptions });
    },
    observe: async () => {
      observeCalls += 1;
      return options.observeAgent
        ? options.observeAgent()
        : { state: observeState };
    },
    waitUntilGone: async (
      stoppedRef: AgentHostRef,
      stopOptions?: StopOptions,
    ) => {
      stopCalls.push({ ref: stoppedRef, options: stopOptions });
      return options.stopResult ?? true;
    },
    release: async (releasedRef: AgentHostRef, scope: ReleaseScope) => {
      releaseCalls.push({ ref: releasedRef, scope });
      return true;
    },
  } as unknown as AgentHost;
  return {
    host,
    ref,
    hostAtCalls,
    startCalls,
    stopCalls,
    releaseCalls,
    observeCalls: () => observeCalls,
    setObserveState: (state: "done" | "working") => {
      observeState = state;
    },
  };
}

interface HarnessOptions {
  id?: string;
  host?: AgentHost;
  /** The session's pane surface; defaults to the recording no-op test pane. */
  pane?: PaneControl;
  /** Overrides the host factory entirely (e.g. a transport that throws). */
  createHost?: (pi: unknown) => AgentHost;
  deliverable?: DeliverableSource;
  hostRef?: AgentHostRef;
  worktree?: AgentWorktree;
  options?: Partial<SpawnOptions>;
  onRunEnded?: (spawn: AgentSpawn) => void;
  /** Reports from a run that already settled, as the manager would hear them. */
  onFollowUpResult?: (spawn: AgentSpawn, deliverable: string) => void;
}

/** Every steer the default pane surface accepted, in call order. */
const steerCalls: Array<{ paneId: string; message: string }> = [];

/**
 * The default pane surface: an agent surface that submits every message, so a
 * run launched under the real built-in harnesses can be steered. Tests that
 * need a refusal pass their own pane.
 */
const STEER_PANE: PaneControl = {
  ...TEST_PANE,
  promptAgent: async (paneId, message) => {
    steerCalls.push({ paneId, message });
    return { kind: "submitted" };
  },
};

function makeSession(options: HarnessOptions = {}) {
  const releasedSlots: string[] = [];
  const cancelledQueued: string[] = [];
  const reacquired: Array<{
    id: string;
    identity: { harness: string; modelKey: string | undefined };
  }> = [];
  const reserved: PoolReservation[] = [];
  const ends: AgentSpawn[] = [];
  // A real limiter, spied so the assertions read the calls the run made.
  const pools = new ConcurrencyPools();
  vi.spyOn(pools, "reserve").mockImplementation((_id, reservation) => {
    reserved.push(reservation);
  });
  vi.spyOn(pools, "reacquire").mockImplementation((id, identity) => {
    reacquired.push({ id, identity });
  });
  vi.spyOn(pools, "release").mockImplementation((id) => {
    releasedSlots.push(id);
  });
  vi.spyOn(pools, "cancelQueued").mockImplementation((id) => {
    cancelledQueued.push(id);
  });
  const deps: SubagentSessionDeps = {
    transport: {
      createHost: options.createHost ?? (() => options.host!),
      createPane: () => options.pane ?? STEER_PANE,
      createPlacements: () => TEST_PLACEMENTS,
      createDeliverable: () => options.deliverable!,
    },
    pools,
    onRunEnded: (spawn) => {
      ends.push(spawn);
      options.onRunEnded?.(spawn);
    },
    onFollowUpResult: (spawn, deliverable) =>
      options.onFollowUpResult?.(spawn, deliverable),
  };
  const session = new SubagentSession({
    id: options.id ?? "session-1",
    args: {
      pi: {} as never,
      ctx: { cwd: "/repo" } as never,
      type: "general-purpose",
      prompt: "test run",
      options: {
        description: "test run",
        spawnId: options.id ?? "session-1",
        harness: "pi",
        orchestration: TEST_REQUEST,
        worktree: options.worktree,
        hostRef: options.hostRef,
        ...options.options,
      },
    },
    deps,
  });
  return {
    session,
    deliverable: options.deliverable as ScriptedDeliverable,
    releasedSlots,
    cancelledQueued,
    reacquired,
    reserved,
    ends,
  };
}

/**
 * The plan the stubbed `buildLaunchPlan` answers with, kept as one object so a
 * test can compare identity with what `prepare` was handed.
 */
let stubPlan: SubagentLaunchPlan;

/** Fake timers plus a per-test result dir: the revive path recreates it on disk. */
let resultDir: string;

beforeEach(() => {
  vi.useFakeTimers();
  resultDir = fs.mkdtempSync(path.join(os.tmpdir(), "cowboy-session-"));
  getPiInstanceMock.mockReset().mockReturnValue({});
  getStoreMock
    .mockReset()
    .mockReturnValue({ agent: { worktreePrefix: "cow-" } });
  resolveMainCheckoutMock.mockReset();
  steerCalls.length = 0;
  stubPlan = {
    cwd: "/repo",
    piArgs: ["--system-prompt", "/tmp/system.md", "--approve", "@task.md"],
    launch: {
      family: "pi",
      subagentId: "session-1",
      systemPromptFile: path.join(resultDir, "system.md"),
      taskFile: path.join(resultDir, "task.md"),
      resultFile: path.join(resultDir, "result.md"),
      modelKey: null,
      toolSelection: { kind: "default" },
      thinking: null,
      envFile: null,
      continuation: null,
      forkSessionFile: null,
      skills: { kind: "default" },
      extensions: { kind: "default" },
      projectTrusted: true,
    },
    harness: "pi",
  };
  buildLaunchPlanMock.mockReset().mockResolvedValue(stubPlan);
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(resultDir, { recursive: true, force: true });
});

async function driveRun(ticksMs: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await Promise.resolve();
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(ticksMs);
}

/** Completed settlement needs two polls (one confirm tick). */
const DRIVE_COMPLETED_MS = 4_000;

/**
 * A completed run reporting "the final answer" on a recording host.
 *
 * The deliverable rides the result: a revive deletes the report, and the next turn
 * has to write its own, so a test that steers a settled run calls `write` again to
 * model that second turn. Nothing reports on its own after a revive.
 */
function completedRun(
  options: { onRunEnded?: (spawn: AgentSpawn) => void } = {},
) {
  const fake = makeFakeHost({ observeState: "done" });
  const deliverable = new ScriptedDeliverable({
    deliverable: "the final answer",
  });
  const harness = makeSession({
    host: fake.host,
    deliverable,
    hostRef: fake.ref,
    onRunEnded: options.onRunEnded,
  });
  return { ...fake, ...harness, deliverable };
}
/** A failed launch settles without waiting for a report. */
const DRIVE_FAILED_MS = 2_000;

describe("SubagentSession", () => {
  it("keeps one mutable AgentSpawn instance and resolves a queued abort", async () => {
    const { session } = makeSession({
      host: makeFakeHost().host,
      deliverable: new ScriptedDeliverable(),
    });
    const spawn = session.spawn;

    expect(session.spawn).toBe(spawn);
    await expect(session.abort("user")).resolves.toBe(true);
    await expect(session.promise).resolves.toBe("");
    expect(session.spawn.lifecycle).toMatchObject({
      phase: "never-started",
      status: "stopped",
    });
    expect(session.spawn.lifecycle.phase).toBe("never-started");
  });

  it("takes no pool when it starts a spawn that is not queued", async () => {
    const fake = makeFakeHost({ observeState: "working" });
    const run = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable(),
      hostRef: fake.ref,
    });
    const reservation = makeReservation();
    run.session.start(reservation);
    await driveRun(0);
    expect(run.reserved).toEqual([reservation]);

    // A second start finds a spawn that is no longer queued: it takes no pool,
    // or the charge would leak with no run to release it.
    run.session.start(makeReservation());
    expect(run.reserved).toHaveLength(1);
  });

  it("projects a queued disposal as the explicit never-started error", async () => {
    const { session } = makeSession({
      host: makeFakeHost().host,
      deliverable: new ScriptedDeliverable(),
    });
    session.settleForDispose();

    await expect(session.promise).resolves.toBe("");
    expect(session.spawn.lifecycle).toMatchObject({
      phase: "never-started",
      status: "error",
      error: "Agent manager disposed before the queued agent could start.",
    });
  });

  it("builds queued spawns without a copied lifecycle projection", () => {
    const spawn = buildAgentSpawn(
      {
        pi: {} as never,
        ctx: {} as never,
        type: "general-purpose",
        prompt: "test run",
        options: {
          description: "test run",
          spawnId: "sess-test-1",
          harness: "pi",
          orchestration: TEST_REQUEST,
        },
      },
      Promise.resolve(""),
    );
    expect(spawn.lifecycle).toMatchObject({ phase: "queued" });
  });
});

/** A launch that throws settles the spawn as failed; nothing else about the run is tracked. */
describe("SubagentSession launch failure", () => {
  it("a throwing transport at launch settles as failed without touching a host", async () => {
    // No host was ever obtained, so the settle touches nothing.
    const createHostCalls: unknown[] = [];
    const harness = makeSession({
      createHost: () => {
        createHostCalls.push(1);
        throw new Error("transport exploded");
      },
      deliverable: new ScriptedDeliverable(),
    });
    harness.session.start();
    await driveRun(DRIVE_FAILED_MS);

    await expect(harness.session.promise).resolves.toBe("");
    expect(harness.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "error",
      error: "transport exploded",
    });
    expect(harness.session.spawn.lifecycle.phase).toBe("settled");
    // One construction (the launch): no kill sequence ran.
    expect(createHostCalls).toHaveLength(1);
  });
});

/**
 * The harness seam: the session records which harness prepared the pane (so
 * cleanup and a failed launch can tear that one down), hands the pane the
 * harness-built argv whole, and never tears harness state down from the
 * session's own synchronous drop.
 */
describe("SubagentSession harness seam", () => {
  const teardownCalls: unknown[] = [];
  const prepareCalls: HarnessPrepareRequest[] = [];
  const stopCalls: HarnessStopRequest[] = [];

  /** Stand in the resolved harness; records the prepare and teardown requests it receives. */
  function stubHarness(
    teardown: (request: never) => Promise<void> = async (request) => {
      teardownCalls.push(request);
    },
  ): void {
    harnessForMock.mockReturnValue({
      id: "pi",
      agentMultiplexerKind: "pi",
      availability: () => ({ status: "available" }),
      prepare: async (request: HarnessPrepareRequest) => {
        prepareCalls.push(request);
      },
      stop: async (request: HarnessStopRequest) => {
        stopCalls.push(request);
      },
      steer: async () => ({ kind: "submitted" }),
      buildArgs: (request: never) => request,
      teardown,
    });
  }

  /** A reporting run on its own recording host, harness stubbed. */
  function stubbedRun() {
    const fake = makeFakeHost({ observeState: "done" });
    const run = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable({
        deliverable: "the final answer",
      }),
      hostRef: fake.ref,
    });
    return { fake, ...run };
  }

  /** A host that fails the agent start itself, after prepare succeeded. */
  function failingStart(fake: ReturnType<typeof makeFakeHost>) {
    return {
      ...fake.host,
      start: async () => {
        throw new Error("agent start refused");
      },
    } as unknown as AgentHost;
  }

  beforeEach(() => {
    teardownCalls.length = 0;
    prepareCalls.length = 0;
    stopCalls.length = 0;
  });

  afterEach(() => {
    // The stub is per-suite: later suites see the real harnesses again.
    harnessForMock.mockImplementation(registry.real!);
  });

  it("records the resolved harness on the spawn before the pane starts", async () => {
    const { fake, session } = stubbedRun();
    stubHarness();
    session.start();
    await driveRun(DRIVE_COMPLETED_MS);

    expect(session.spawn.execution.harness).toBe("pi");
    expect(fake.startCalls).toEqual([
      expect.objectContaining({
        options: expect.objectContaining({ name: expect.any(String) }),
      }),
    ]);
  });

  it("starts the pane with the harness-built argv whole — no appended initial message", async () => {
    const { fake, session } = stubbedRun();
    stubHarness();
    session.start();
    await driveRun(DRIVE_COMPLETED_MS);

    // The plan's argv is handed over verbatim: the harness owns the tail.
    expect(fake.startCalls).toEqual([
      expect.objectContaining({
        options: expect.objectContaining({
          piArgs: [
            "--system-prompt",
            "/tmp/system.md",
            "--approve",
            "@task.md",
          ],
        }),
      }),
    ]);
  });

  it("hands prepare the family launch request the plan built", async () => {
    const { fake, session } = stubbedRun();
    stubHarness();
    session.start();
    await driveRun(DRIVE_COMPLETED_MS);

    // The session re-stages nothing: prepare receives the plan's own request
    // object, family tag and all, not a second copy of its inputs.
    expect(prepareCalls).toEqual([
      expect.objectContaining({
        paneId: fake.ref.paneId,
        cwd: "/repo",
        launch: stubPlan.launch,
      }),
    ]);
    expect(prepareCalls[0]!.launch).toBe(stubPlan.launch);
  });

  it("runs postStart only after the host accepts launch", async () => {
    const { fake, session } = stubbedRun();
    stubHarness();
    const harness = harnessForMock();
    const postStart = vi.fn(async () => {
      expect(fake.startCalls).toHaveLength(1);
    });
    harness.postStart = postStart;
    session.start();
    await driveRun(DRIVE_COMPLETED_MS);
    expect(postStart).toHaveBeenCalledWith(
      expect.objectContaining({
        pane: STEER_PANE,
        paneId: fake.ref.paneId,
        launch: stubPlan.launch,
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("stops and tears down when postStart fails", async () => {
    const { fake, session } = stubbedRun();
    stubHarness();
    harnessForMock().postStart = async () => {
      throw new Error("delivery failed");
    };
    session.start();
    await driveRun(DRIVE_FAILED_MS);
    expect(fake.stopCalls).toHaveLength(1);
    expect(teardownCalls).toHaveLength(1);
    expect(session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "error",
      error: "delivery failed",
    });
  });

  it("hands prepare the session transport's own pane surface", async () => {
    const { session } = stubbedRun();
    stubHarness();
    session.start();
    await driveRun(DRIVE_COMPLETED_MS);

    // The pane a harness prepares through is the one the session's transport
    // mints — the multiplexer's, not a multiplexer picked here.
    expect(prepareCalls[0]!.pane).toBe(STEER_PANE);
  });

  it("stops through the recorded harness's pane surface, then waits for the host", async () => {
    const pane: PaneControl = {
      kind: "test",
      run: async () => {},
      sendKeys: async () => {},
      waitForOutput: async () => {},
    };
    const fake = makeFakeHost({ observeState: "working" });
    stubHarness();
    const run = makeSession({
      pane,
      host: fake.host,
      deliverable: new ScriptedDeliverable(),
      hostRef: fake.ref,
    });
    run.session.start();
    await driveRun(0);

    await expect(run.session.abort("user")).resolves.toBe(true);

    expect(stopCalls).toEqual([
      expect.objectContaining({ pane, paneId: fake.ref.paneId }),
    ]);
    expect(fake.stopCalls).toEqual([
      { ref: fake.ref, options: { timeoutMs: 2_000 } },
    ]);
  });

  it("tears the recorded harness down, guarded, when the launch fails past prepare", async () => {
    const fake = makeFakeHost({ observeState: "done" });
    stubHarness();
    const run = makeSession({
      host: failingStart(fake),
      deliverable: new ScriptedDeliverable(),
      hostRef: fake.ref,
    });
    run.session.start();
    await driveRun(DRIVE_FAILED_MS);

    await expect(run.session.promise).resolves.toBe("");
    expect(run.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "error",
      error: "agent start refused",
    });
    // The recorded harness's teardown runs with the run's identity and its
    // pane's address.
    expect(teardownCalls).toEqual([
      expect.objectContaining({
        subagentId: "session-1",
        paneId: fake.ref.paneId,
        cwd: "/repo",
      }),
    ]);
  });

  it("keeps the launch error when the failure teardown itself throws", async () => {
    const fake = makeFakeHost({ observeState: "done" });
    stubHarness(async () => {
      throw new Error("teardown exploded");
    });
    const run = makeSession({
      host: failingStart(fake),
      deliverable: new ScriptedDeliverable(),
      hostRef: fake.ref,
    });
    run.session.start();
    await driveRun(DRIVE_FAILED_MS);

    // The teardown failure is swallowed; the launch error decides.
    await expect(run.session.promise).resolves.toBe("");
    expect(run.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "error",
      error: "agent start refused",
    });
  });

  it("never tears harness state down from the session's own drop", async () => {
    const { session } = stubbedRun();
    stubHarness();
    session.start();
    await driveRun(DRIVE_COMPLETED_MS);

    session.drop();

    // Teardown belongs to the async cleanup plane; drop stays synchronous.
    expect(teardownCalls).toEqual([]);
  });

  it("tears no harness down when a launch fails before the plan", async () => {
    stubHarness();
    const run = makeSession({
      createHost: () => {
        throw new Error("transport exploded");
      },
      deliverable: new ScriptedDeliverable(),
    });
    run.session.start();
    await driveRun(DRIVE_FAILED_MS);

    expect(teardownCalls).toEqual([]);
    expect(harnessForMock).not.toHaveBeenCalled();
  });
});

/** Report-only: herdr liveness never settles a run; only its own report does. */
describe("SubagentSession report-only launch", () => {
  it("keeps a launch whose pane never registers in herdr spawned until its report lands", async () => {
    const fake = makeFakeHost();
    const report = { deliverable: null as string | null };
    const deliverable: DeliverableSource = {
      readDeliverable: async () =>
        report.deliverable === null
          ? null
          : { content: report.deliverable, mtime: 1 },
    };
    const run = makeSession({
      host: fake.host,
      deliverable,
      hostRef: fake.ref,
    });
    run.session.start();
    await driveRun(0);
    expect(run.session.isActive()).toBe(true);

    // Ten polls of an empty registry settle nothing.
    for (let poll = 0; poll < 10; poll += 1) {
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(run.session.isActive()).toBe(true);
    expect(run.session.spawn.lifecycle).toMatchObject({ phase: "running" });
    expect(fake.stopCalls).toEqual([]);

    report.deliverable = "final report";
    await driveRun(DRIVE_COMPLETED_MS);
    await expect(run.session.promise).resolves.toBe("final report");
    expect(run.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "completed",
      result: "final report",
    });
    expect(fake.stopCalls).toEqual([]);
  });
});

describe("SubagentSession result artifacts", () => {
  it("removes the run's result artifacts when the spawn is dropped", async () => {
    const fake = makeFakeHost({ observeState: "done" });
    const harness = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable(),
      hostRef: fake.ref,
    });
    harness.session.start();
    await driveRun(DRIVE_COMPLETED_MS);
    expect(harness.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
    });
    expect(fs.existsSync(resultDir)).toBe(true);

    harness.session.drop();

    // Dropping the spawn is what releases the run's artifacts.
    expect(fs.existsSync(resultDir)).toBe(false);
  });
});

describe("SubagentSession launch naming", () => {
  const BRANCH = "cow-fix-login-flow-session-1";

  function launchedRun(options: {
    taskSlug?: string;
    worktree?: AgentWorktree;
    hostRef?: AgentHostRef;
  }) {
    const fake = makeFakeHost({ observeState: "done" });
    const harness = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable({ deliverable: "the final answer" }),
      hostRef: options.hostRef,
      worktree: options.worktree,
      options:
        options.taskSlug === undefined
          ? undefined
          : { taskSlug: options.taskSlug },
    });
    harness.session.start();
    return { ...fake, ...harness };
  }

  it("names a parent-cwd pane cow-<task>-<id> for a task-slugged spawn", async () => {
    const run = launchedRun({ taskSlug: "fix-login-flow" });
    await driveRun(DRIVE_COMPLETED_MS);

    expect(run.hostAtCalls).toEqual([
      expect.objectContaining({ name: BRANCH }),
    ]);
    expect(run.startCalls).toEqual([
      expect.objectContaining({
        options: expect.objectContaining({ name: BRANCH }),
      }),
    ]);
  });

  it("names a parent-cwd pane cow-<type>-<id> without a task slug", async () => {
    const run = launchedRun({});
    await driveRun(DRIVE_COMPLETED_MS);

    const name = "cow-general-purpose-session-1";
    expect(run.hostAtCalls).toEqual([expect.objectContaining({ name })]);
    expect(run.startCalls).toEqual([
      expect.objectContaining({
        options: expect.objectContaining({ name }),
      }),
    ]);
  });

  it("adopts the worktree run's pane without hosting a new one", async () => {
    const fake = makeFakeHost({ observeState: "done" });
    const run = launchedRun({
      taskSlug: "fix-login-flow",
      worktree: { kind: "owned", path: "/wt", branch: BRANCH },
      hostRef: fake.ref,
    });
    await driveRun(DRIVE_COMPLETED_MS);

    expect(run.hostAtCalls).toEqual([]);
    // The adopted address already names its agent — the name the placement was
    // minted under, not the branch the checkout is on.
    expect(run.startCalls).toEqual([
      expect.objectContaining({
        options: expect.objectContaining({ name: fake.ref.name }),
      }),
    ]);
  });
});

describe("SubagentSession deferred sandbox allocation", () => {
  const BRANCH = "cow-fix-login-flow-session-1";

  /** A provisioned sandbox as the launch sees it: checkout coordinates plus the adopted pane. */
  function fakeSandbox(ref: AgentHostRef): AgentSandbox {
    return {
      worktree: { path: "/wt", branch: BRANCH },
      hostRef: ref,
    } as unknown as AgentSandbox;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reserves the checkout while queued and settles a queued abort without a host call", async () => {
    const allocate = vi.spyOn(AgentSandbox, "allocate");
    const fake = makeFakeHost();
    const harness = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable(),
      worktree: { kind: "owned", path: "/wt", branch: BRANCH },
    });

    // Queued: nothing is provisioned, not even the sandbox.
    expect(allocate).not.toHaveBeenCalled();

    await expect(harness.session.abort("user")).resolves.toBe(true);

    expect(allocate).not.toHaveBeenCalled();
    expect(harness.session.spawn.lifecycle).toMatchObject({
      phase: "never-started",
      status: "stopped",
    });
    expect(fake.hostAtCalls).toEqual([]);
    expect(fake.startCalls).toEqual([]);
  });

  it("provisions the checkout on start and launches the child into its pane", async () => {
    const fake = makeFakeHost({ observeState: "done" });
    const allocate = vi
      .spyOn(AgentSandbox, "allocate")
      .mockResolvedValue(fakeSandbox(fake.ref));
    const harness = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable({ deliverable: "the final answer" }),
      worktree: { kind: "owned", path: "/wt", branch: BRANCH },
    });

    harness.session.start();
    await driveRun(DRIVE_COMPLETED_MS);

    expect(allocate).toHaveBeenCalledTimes(1);
    expect(allocate.mock.calls[0]![1]).toMatchObject({
      naming: {
        kind: "generated",
        taskSlug: "general-purpose",
        id: "session-1",
      },
      host: fake.host,
    });
    // The sandbox adopted the pane, so the launch hosts no second one.
    expect(fake.hostAtCalls).toEqual([]);
    expect(fake.startCalls).toEqual([
      expect.objectContaining({
        options: expect.objectContaining({ name: fake.ref.name }),
      }),
    ]);
    expect(harness.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "completed",
      result: "the final answer",
    });
  });
});

describe("SubagentSession worktree retention capture", () => {
  const WORKTREE_PATH =
    "/work/.herdr-subagents/repo/cow-fix-login-flow-01234567";
  const WORKTREE_BRANCH = "cow-fix-login-flow-01234567";

  function completedRun(statusStdout: string) {
    getPiInstanceMock.mockReturnValue({
      exec: async (_cmd: string, args: string[]) => {
        if (args[0] === "status") {
          return { code: 0, stdout: statusStdout, stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    } as never);
    const fake = makeFakeHost({ observeState: "done" });
    const harness = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable({
        deliverable: "the final answer",
      }),
      hostRef: fake.ref,
      worktree: { kind: "owned", path: WORKTREE_PATH, branch: WORKTREE_BRANCH },
    });
    // The probe reads the worktree path directly; no captured spawn context is involved.
    return { ...fake, ...harness };
  }

  it("captures why a dirty owned worktree is kept, so the result note is truthful", async () => {
    const run = completedRun(" M desktop/package.json\n");
    run.session.start();
    await driveRun(DRIVE_COMPLETED_MS);

    expect(run.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "completed",
      result: "the final answer",
    });
    expect(settledExecution(run.session.spawn).worktreeRetentionReason).toEqual(
      {
        kind: "dirty",
      },
    );
    const note = formatResultContent(run.session.spawn);
    expect(note).toContain("KEPT: has uncommitted changes");
    expect(note).toContain(`(branch ${WORKTREE_BRANCH})`);
    expect(note).toContain("cleanup_cowboy_agent");
    // Stay-alive: the note says the pane stays, never hints auto-removal.
    expect(note).toContain(
      "The agent process and its herdr pane stay until you call cleanup_cowboy_agent",
    );
    expect(note).not.toMatch(/\bauto/i);
    expect(note).not.toContain("removed by cleanup_cowboy_agent");
  });

  it("records a dirty reason for an owned worktree with no captured spawn context", async () => {
    const run = completedRun(" M desktop/package.json\n");
    // The probe takes the worktree path, so retention reaches the settled
    // execution without a captured spawn context.
    expect(run.session.spawn.execution.spawnCtx).toBeUndefined();
    run.session.start();
    await driveRun(DRIVE_COMPLETED_MS);

    expect(settledExecution(run.session.spawn).worktreeRetentionReason).toEqual(
      {
        kind: "dirty",
      },
    );
  });

  it("keeps the default removal note for a clean merged worktree", async () => {
    const run = completedRun("");
    run.session.start();
    await driveRun(DRIVE_COMPLETED_MS);

    expect(
      settledExecution(run.session.spawn).worktreeRetentionReason,
    ).toBeUndefined();
    const note = formatResultContent(run.session.spawn);
    expect(note).toContain(`(branch ${WORKTREE_BRANCH})`);
    expect(note).toContain("cleanup_cowboy_agent to remove it");
    // Stay-alive: the note says the pane stays, never hints auto-removal.
    expect(note).toContain(
      "The agent process and its herdr pane stay until you call cleanup_cowboy_agent",
    );
    expect(note).not.toMatch(/\bauto/i);
  });

  it("omits the stay-alive consequence for a stopped settle (process gone, pane kept)", () => {
    const spawn = buildAgentSpawn(
      {
        pi: {} as never,
        ctx: {} as never,
        type: "general-purpose",
        prompt: "test run",
        options: {
          description: "test run",
          spawnId: "sess-test-2",
          harness: "pi",
          orchestration: TEST_REQUEST,
          worktree: {
            kind: "owned",
            path: WORKTREE_PATH,
            branch: WORKTREE_BRANCH,
          },
        },
      },
      Promise.resolve(""),
    );
    spawn.lifecycle = {
      phase: "settled",
      startedAt: 1_700_000_000_000,
      status: "stopped",
      completedAt: 1_700_000_010_000,
      stop: { initiator: "user" },
    };
    const note = formatResultContent(spawn);
    // A stopped settle asks the harness to exit: process ends, pane survives.
    expect(note).toContain("cleanup_cowboy_agent to remove it");
    expect(note).not.toContain("agent process");
  });
});

/** Stop, steer, dispose, stats, and start-failure projection. */
describe("SubagentSession routing and projection", () => {
  it("cancels the queue entry on a queued stop and never releases the slot", async () => {
    const fake = makeFakeHost();
    const harness = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable(),
    });

    await expect(harness.session.abort("agent")).resolves.toBe(true);
    await expect(harness.session.promise).resolves.toBe("");
    expect(harness.cancelledQueued).toEqual(["session-1"]);
    expect(harness.releasedSlots).toEqual([]);
    expect(fake.stopCalls).toEqual([]);
    expect(harness.session.spawn.lifecycle).toMatchObject({
      phase: "never-started",
      status: "stopped",
      stop: { initiator: "agent" },
    });
    expect(harness.session.spawn.lifecycle.phase).toBe("never-started");
  });

  it("stops a spawned session, settles it as stopped, and releases the slot", async () => {
    const fake = makeFakeHost({ observeState: "working" });
    const harness = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable(),
      hostRef: fake.ref,
    });
    harness.session.start();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.session.isActive()).toBe(true);

    await expect(harness.session.abort("agent")).resolves.toBe(true);

    await expect(harness.session.promise).resolves.toBe("");
    expect(harness.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "stopped",
      stop: { initiator: "agent" },
    });
    expect(harness.session.spawn.lifecycle.phase).toBe("settled");
    expect(fake.stopCalls).toEqual([
      { ref: fake.ref, options: { timeoutMs: 2_000 } },
    ]);
    expect(harness.releasedSlots).toEqual(["session-1"]);
  });

  it("refuses steer while queued, and delivers to a spawned run as it is", async () => {
    const fake = makeFakeHost({ observeState: "working" });
    const harness = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable({
        deliverable: "the final answer",
      }),
      hostRef: fake.ref,
    });

    await expect(harness.session.steer("queued message")).resolves.toEqual({
      kind: "refused",
      reason: expect.stringContaining("queued"),
    });
    expect(steerCalls).toEqual([]);

    harness.session.start();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
    await expect(harness.session.steer("working message")).resolves.toEqual({
      kind: "delivered",
    });
    expect(steerCalls).toEqual([
      { paneId: fake.ref.paneId, message: "working message" },
    ]);
    // Spawned steer is delivery only.
    expect(harness.session.isActive()).toBe(true);
    expect(fake.startCalls).toHaveLength(1);
  });

  it("refuses steer when the agent's pane is gone", async () => {
    const harness = makeSession({
      host: makeFakeHost().host,
      deliverable: new ScriptedDeliverable(),
    });
    // Queued stop settles without ever obtaining a pane.
    await harness.session.abort("user");
    expect(harness.session.isSettled()).toBe(true);

    await expect(harness.session.steer("anyone there?")).resolves.toEqual({
      kind: "refused",
      reason: expect.stringContaining("never started"),
    });
  });

  it("refuses steer mid-launch without blaming cleanup", async () => {
    const fake = makeFakeHost();
    const harness = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable(),
    });

    // Steering before the launch reaches hostAt: the run is on its way up and
    // its pane does not exist yet, so nothing was cleaned up.
    harness.session.start();
    expect(harness.session.spawn.lifecycle.phase).toBe("running");

    await expect(harness.session.steer("too early")).resolves.toEqual({
      kind: "refused",
      reason: expect.stringContaining("still starting up"),
    });
    expect(steerCalls).toEqual([]);
  });

  it("refuses steer when a settled agent's placement is gone", async () => {
    const run = completedRun();
    run.session.start();
    await driveRun(DRIVE_COMPLETED_MS);
    expect(run.session.isSettled()).toBe(true);
    // Cleanup dropped the placement; the spawn stays listed and cleanable.
    run.session.spawn.execution.host = undefined;

    await expect(run.session.steer("keep going")).resolves.toEqual({
      kind: "refused",
      reason: expect.stringContaining("has no pane"),
    });
    expect(run.session.isSettled()).toBe(true);
    expect(steerCalls).toEqual([]);
  });

  it("refuses steer when the pane refuses the submission", async () => {
    const fake = makeFakeHost({ observeState: "working" });
    const harness = makeSession({
      host: fake.host,
      pane: {
        ...TEST_PANE,
        promptAgent: async () => ({
          kind: "not-submitted",
          detail: "its pane did not accept the message",
        }),
      },
      deliverable: new ScriptedDeliverable(),
      hostRef: fake.ref,
    });
    harness.session.start();
    await driveRun(0);

    // The refusal carries the pane's detail, so the caller can tell which half
    // failed and whether the text is sitting unsubmitted in the pane.
    await expect(harness.session.steer("hello")).resolves.toEqual({
      kind: "refused",
      reason: expect.stringContaining("its pane did not accept the message"),
    });
    expect(harness.session.isActive()).toBe(true);
  });

  it("drop() opens the gate without touching the pane", async () => {
    const fake = makeFakeHost();
    const harness = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable(),
    });

    harness.session.drop();

    await expect(harness.session.promise).resolves.toBe("");
    expect(fake.stopCalls).toEqual([]);
  });

  it("settleForDispose projects a queued session as never-started and never stops a pane", async () => {
    const fake = makeFakeHost();
    const harness = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable(),
    });

    harness.session.settleForDispose();

    await expect(harness.session.promise).resolves.toBe("");
    expect(harness.session.spawn.lifecycle).toMatchObject({
      phase: "never-started",
      status: "error",
      error: DISPOSE_QUEUED_MESSAGE,
    });
    expect(fake.stopCalls).toEqual([]);
  });

  it("settleForDispose opens the gate of a live session without stopping it", async () => {
    const fake = makeFakeHost({ observeState: "working" });
    const harness = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable(),
      hostRef: fake.ref,
    });
    harness.session.start();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.session.isActive()).toBe(true);

    harness.session.settleForDispose();

    // Disposal is not the run's stop: the run stays spawned.
    await expect(harness.session.promise).resolves.toBe("");
    expect(harness.session.spawn.lifecycle).toMatchObject({
      phase: "running",
    });
    expect(fake.stopCalls).toEqual([]);
  });

  it("settleStartFailure from Queued projects a never-started error and retains the slot", async () => {
    const harness = makeSession({
      host: makeFakeHost().host,
      deliverable: new ScriptedDeliverable(),
    });

    harness.session.settleStartFailure(new Error("launch exploded"));

    await expect(harness.session.promise).resolves.toBe("");
    expect(harness.session.spawn.lifecycle).toMatchObject({
      phase: "never-started",
      status: "error",
      error: "launch exploded",
    });
    expect(harness.session.spawn.lifecycle).toHaveProperty("queuedAt");
    expect(harness.session.spawn.lifecycle).not.toHaveProperty("startedAt");
    expect(harness.ends).toEqual([harness.session.spawn]);
    // Asymmetric: the manager's direct-spawn rollback owns the slot release.
    expect(harness.releasedSlots).toEqual([]);
  });

  it("settleStartFailure from Launching settles, not never-started, keeping its start time", async () => {
    const fake = makeFakeHost();
    const harness = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable(),
      hostRef: fake.ref,
    });
    harness.session.start();
    expect(harness.session.isLaunching()).toBe(true);

    harness.session.settleStartFailure(new Error("start boom"));

    await expect(harness.session.promise).resolves.toBe("");
    expect(harness.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "error",
      error: "start boom",
    });
    expect(harness.session.spawn.lifecycle).toHaveProperty("startedAt");
    expect(harness.session.spawn.lifecycle).not.toHaveProperty("queuedAt");
    expect(harness.ends).toEqual([harness.session.spawn]);
    expect(harness.releasedSlots).toEqual([]);
  });
});

/** Disposal ends the supervisor's poll loop too — abandon, not stop. */
describe("SubagentSession settleForDispose abandons the supervisor", () => {
  it("stops polling after disposal while leaving the pane and artifacts alone", async () => {
    const fake = makeFakeHost();
    const deliverable = new ScriptedDeliverable();
    // Count the poll loop through its one external call, the artifact read.
    let reads = 0;
    const read = deliverable.readDeliverable.bind(deliverable);
    deliverable.readDeliverable = async () => {
      reads += 1;
      return read();
    };
    const harness = makeSession({
      host: fake.host,
      deliverable,
      hostRef: fake.ref,
    });
    harness.session.start();
    await driveRun(2_000); // one poll: the report is held for confirmation
    const pollsBefore = reads;
    expect(pollsBefore).toBeGreaterThan(0);
    fs.writeFileSync(path.join(resultDir, "prompt.md"), "task");

    harness.session.settleForDispose();
    await driveRun(20_000); // would settle + keep leaking the interval if not abandoned

    expect(reads).toBe(pollsBefore);
    // No settlement, no stop: the run and its pane survive.
    expect(fake.stopCalls).toEqual([]);
    // Only drop() removes the directory; a revived turn resumes these files.
    expect(fs.existsSync(path.join(resultDir, "prompt.md"))).toBe(true);
    await expect(harness.session.promise).resolves.toBe("");
    expect(harness.session.spawn.lifecycle).toMatchObject({
      phase: "running",
    });
  });
});

/**
 * A settled run keeps its pane, so the same watch keeps reading its report: a
 * later turn settles the run again and announces as a follow-up.
 */
describe("SubagentSession reports after settlement", () => {
  it("re-settles a settled run on its later report and hands it to the follow-up seam", async () => {
    const followUps: Array<{ id: string; deliverable: string }> = [];
    const fake = makeFakeHost({ observeState: "done" });
    const deliverable = new ScriptedDeliverable();
    const harness = makeSession({
      host: fake.host,
      deliverable,
      hostRef: fake.ref,
      onFollowUpResult: (spawn, deliverable) =>
        followUps.push({ id: spawn.id, deliverable }),
    });
    harness.session.start();
    await driveRun(DRIVE_COMPLETED_MS);
    await expect(harness.session.promise).resolves.toBe("done");
    expect(followUps).toEqual([]);

    // The run's pane lives on: the report it writes next settles it again.
    deliverable.write("a second turn");
    await driveRun(DRIVE_COMPLETED_MS);

    expect(followUps).toEqual([
      { id: "session-1", deliverable: "a second turn" },
    ]);
    // The repeat settlement refreshes the settled outcome and leaves the run
    // settled, with the parent notified as a follow-up.
    expect(harness.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "completed",
      result: "a second turn",
    });
  });

  it("stops reporting once the spawn is dropped", async () => {
    const followUps: string[] = [];
    const fake = makeFakeHost({ observeState: "done" });
    const deliverable = new ScriptedDeliverable();
    const harness = makeSession({
      host: fake.host,
      deliverable,
      hostRef: fake.ref,
      onFollowUpResult: (_spawn, deliverable) => followUps.push(deliverable),
    });
    harness.session.start();
    await driveRun(DRIVE_COMPLETED_MS);
    harness.session.drop();

    deliverable.write("too late");
    await driveRun(20_000);

    expect(followUps).toEqual([]);
  });
});

describe("SubagentSession settled run under the watchdog", () => {
  it("keeps a delivered result when the settling turn's pane stays alive and then goes quiet", async () => {
    const run = completedRun();
    run.session.start();
    await driveRun(DRIVE_COMPLETED_MS);
    expect(run.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "completed",
      result: "the final answer",
    });

    let paneState: HostObservation["state"] = "working";
    const watchdog = createWatchdog({
      live: () => [run.session.spawn as SweptAgentSpawn],
      listPlacements: async () => [
        { paneId: run.ref.paneId, state: paneState },
      ],
      readReport: () => run.deliverable.readDeliverable(),
      setPhase: (_id, phase) => run.session.observePhase(phase),
      pollingPeriodSeconds: () => 5,
      stallThresholdMs: () => 30_000,
    });

    // The turn that settled is still finishing in the pane.
    await watchdog.sweep();
    expect(run.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "completed",
      result: "the final answer",
    });

    // It goes quiet without writing a new report: that is rest, not a stall.
    paneState = "idle";
    await vi.advanceTimersByTimeAsync(60_000);
    await watchdog.sweep();
    expect(run.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "completed",
      result: "the final answer",
    });

    // A later report still settles the run again and becomes its result.
    run.deliverable.write("a later answer");
    await driveRun(DRIVE_COMPLETED_MS);
    expect(run.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "completed",
      result: "a later answer",
    });
  });
});

/** Steer on settled revives: adopt the pane, settle again through the same path. */
describe("SubagentSession revive on steer", () => {
  it("revives a settled run into an active one and settles again", async () => {
    const settledRuns: AgentSpawn[] = [];
    const run = completedRun({
      onRunEnded: (spawn) => settledRuns.push(spawn),
    });
    run.session.start();
    await driveRun(DRIVE_COMPLETED_MS);

    expect(settledRuns).toHaveLength(1);
    expect(run.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "completed",
      result: "the final answer",
    });
    expect(run.session.spawn.lifecycle.phase).toBe("settled");

    await expect(run.session.steer("one more thing")).resolves.toEqual({
      kind: "delivered",
    });
    // The revive deleted the first report; the second turn writes its own.
    run.deliverable.write("the second answer");

    // Delivered, then revived off the state snapshotted before the delivery.
    expect(steerCalls.at(-1)).toEqual({
      paneId: run.ref.paneId,
      message: "one more thing",
    });
    // Revived: active again, outcome dropped.
    expect(run.session.isActive()).toBe(true);
    expect(run.session.spawn.lifecycle).toMatchObject({
      phase: "running",
      startedAt: expect.any(Number),
      // The revive resumes the settled turn's own launch.
      launch: expect.objectContaining({ resultFile: expect.any(String) }),
    });
    expect(run.session.isSettled()).toBe(false);
    // No second launch, no interrupt: the pane was adopted.
    expect(run.startCalls).toHaveLength(1);
    expect(run.stopCalls).toEqual([]);

    // Second settlement repeats release + completion nudge, on the report the
    // revived turn wrote — not the one the first turn had already delivered.
    await driveRun(DRIVE_COMPLETED_MS);
    expect(run.session.isSettled()).toBe(true);
    expect(run.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "completed",
      result: "the second answer",
    });
    expect(settledRuns).toHaveLength(2);
    expect(settledRuns[1]).toBe(run.session.spawn);
    expect(run.releasedSlots).toEqual(["session-1", "session-1"]);
  });

  it("charges the run's pools again when a settled turn revives", async () => {
    const fake = makeFakeHost({ observeState: "done" });
    const run = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable({ deliverable: "the final answer" }),
      hostRef: fake.ref,
      options: { modelChoice: selectionFor("acme/fast") },
    });
    run.session.start(makeReservation());
    await driveRun(DRIVE_COMPLETED_MS);

    // Settlement gave the pools back, so the revived turn has to take them again.
    // Arming the launch's watch asked once, which a run that already holds its
    // slots is answered with a no-op, so nothing was charged since.
    expect(run.releasedSlots).toEqual(["session-1"]);
    expect(run.reacquired).toHaveLength(1);

    await expect(run.session.steer("one more thing")).resolves.toEqual({
      kind: "delivered",
    });
    expect(run.session.isActive()).toBe(true);
    // The revive's own charge; arming the launch's watch asked too, and the real
    // pool treats an already-granted run as a no-op.
    expect(run.reacquired.at(-1)).toEqual({
      id: "session-1",
      identity: { harness: "pi", modelKey: "acme/fast" },
    });

    // The second settlement gives the same pools back again, on the report the
    // revived turn wrote (the revive cleared the first one).
    run.deliverable.write("the second answer");
    await driveRun(DRIVE_COMPLETED_MS);
    expect(run.releasedSlots).toEqual(["session-1", "session-1"]);
  });

  it("reports a revive that throws instead of throwing", async () => {
    const run = completedRun();
    run.session.start();
    await driveRun(DRIVE_COMPLETED_MS);
    expect(run.session.isSettled()).toBe(true);

    // The revive's filesystem work fails: the message is already in the pane.
    resultDirGate.fail = true;
    try {
      await expect(run.session.steer("one more thing")).resolves.toEqual({
        kind: "delivered-not-revived",
        reason: expect.stringContaining("EACCES"),
      });
    } finally {
      resultDirGate.fail = false;
    }
    // The message landed, so the run stays settled and nothing is left watching.
    expect(steerCalls.at(-1)?.message).toBe("one more thing");
    expect(run.session.isSettled()).toBe(true);
    // A revive that never happened charges nothing of its own. Arming the launch's
    // watch asked once, which the real pool answers with a no-op for a run that
    // already holds its slots.
    expect(run.reacquired).toHaveLength(1);
  });

  it("clears a retention reason captured by the settled run", async () => {
    const run = completedRun();
    run.session.spawn.display.worktree = {
      kind: "owned",
      path: "/work/repo/cow-fix-login-01234567",
      branch: "cow-fix-login-01234567",
    };
    getPiInstanceMock.mockReturnValue({
      exec: async (_cmd: string, args: string[]) =>
        args[0] === "status"
          ? { code: 0, stdout: " M desktop/package.json\n", stderr: "" }
          : { code: 0, stdout: "", stderr: "" },
    } as never);
    run.session.start();
    await driveRun(DRIVE_COMPLETED_MS);
    expect(settledExecution(run.session.spawn).worktreeRetentionReason).toEqual(
      {
        kind: "dirty",
      },
    );

    await expect(run.session.steer("keep going")).resolves.toEqual({
      kind: "delivered",
    });

    // Stale reason must not survive: the revived run is live again, where no
    // retention reason exists to be stale.
    expect(run.session.spawn.lifecycle.phase).toBe("running");
  });

  it("recreates the result directory so the revived run settles on its NEW report", async () => {
    const fake = makeFakeHost({ observeState: "working" });
    // Real deliverable: the report must come from disk, not a script.
    const resultFile = path.join(resultDir, "result.md");
    const deliverable = new FileDeliverable(resultFile);
    const harness = makeSession({
      host: fake.host,
      deliverable,
      hostRef: fake.ref,
    });
    harness.session.start();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    fs.writeFileSync(resultFile, "FIRST REPORT");
    await driveRun(DRIVE_COMPLETED_MS);
    expect(harness.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "completed",
      result: "FIRST REPORT",
    });

    // The previous run's stale report must not settle the revived run.
    fs.mkdirSync(path.dirname(resultFile), { recursive: true });
    fs.writeFileSync(resultFile, "FIRST REPORT");

    await expect(harness.session.steer("continue")).resolves.toEqual({
      kind: "delivered",
    });

    expect(fs.existsSync(path.dirname(resultFile))).toBe(true);
    expect(fs.existsSync(resultFile)).toBe(false);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(harness.session.isActive()).toBe(true);

    fs.writeFileSync(resultFile, "SECOND REPORT");
    await driveRun(DRIVE_COMPLETED_MS);
    expect(harness.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "completed",
      result: "SECOND REPORT",
    });
  });

  it("re-binds the parent abort signal so a revived run is stoppable", async () => {
    const controller = new AbortController();
    const fake = makeFakeHost({ observeState: "working" });
    const harness = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable({
        deliverable: "the final answer",
      }),
      hostRef: fake.ref,
      options: { signal: controller.signal },
    });
    harness.session.start();
    await driveRun(DRIVE_COMPLETED_MS);
    expect(harness.session.isSettled()).toBe(true);

    await expect(harness.session.steer("keep going")).resolves.toEqual({
      kind: "delivered",
    });
    expect(harness.session.isActive()).toBe(true);

    controller.abort();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "stopped",
      stop: { initiator: "user" },
    });
    expect(fake.stopCalls).toHaveLength(1);
  });

  it("skips re-binding a parent signal that already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const fake = makeFakeHost({ observeState: "working" });
    const harness = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable({
        deliverable: "the final answer",
      }),
      hostRef: fake.ref,
      options: { signal: controller.signal },
    });
    harness.session.start();
    await driveRun(DRIVE_COMPLETED_MS);

    await expect(harness.session.steer("keep going")).resolves.toEqual({
      kind: "delivered",
    });

    // An already-fired parent abort is not re-armed on revive.
    expect(harness.session.isActive()).toBe(true);
    expect(fake.stopCalls).toEqual([]);
  });
});

/** Steer inside the settle pass: the terminal is decided, so the run reads settled. */
describe("SubagentSession steer inside the settle pass", () => {
  const WORKTREE_PATH =
    "/work/.herdr-subagents/repo/cow-fix-login-flow-01234567";
  const WORKTREE_BRANCH = "cow-fix-login-flow-01234567";

  interface HeldProbe {
    release: () => void;
    probeCount: () => number;
  }

  /** The first retention probe hangs until released; later probes answer dirty. */
  function holdFirstProbe(): HeldProbe {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let count = 0;
    getPiInstanceMock.mockReturnValue({
      exec: async (_cmd: string, args: string[]) => {
        if (args[0] === "status") {
          count += 1;
          if (count === 1) await held;
          return {
            code: 0,
            stdout: " M desktop/package.json\n",
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    } as never);
    return {
      release,
      probeCount: () => count,
    };
  }

  function settlingRun(
    options: {
      signal?: AbortSignal;
      onRunEnded?: (spawn: AgentSpawn) => void;
    } = {},
  ) {
    const fake = makeFakeHost({ observeState: "done" });
    const deliverable = new ScriptedDeliverable({
      deliverable: "the final answer",
    });
    const harness = makeSession({
      host: fake.host,
      deliverable,
      hostRef: fake.ref,
      worktree: { kind: "owned", path: WORKTREE_PATH, branch: WORKTREE_BRANCH },
      options: options.signal ? { signal: options.signal } : undefined,
      onRunEnded: options.onRunEnded,
    });
    // The held probe reads the worktree path directly; no captured spawn context is involved.
    return { ...fake, ...harness };
  }

  /** Drive until the first settle pass hangs inside its retention probe. */
  async function driveIntoPass(
    run: Pick<ReturnType<typeof settlingRun>, "session">,
    probe: HeldProbe,
  ): Promise<void> {
    run.session.start();
    await driveRun(DRIVE_COMPLETED_MS);
    expect(probe.probeCount()).toBe(1);
    // The terminal is decided, so the run reads settled while the pass runs.
    expect(run.session.isSettled()).toBe(true);
  }

  it("a steer landing mid-pass delivers settled and revives the next turn", async () => {
    const controller = new AbortController();
    const settledRuns: AgentSpawn[] = [];
    const run = settlingRun({
      signal: controller.signal,
      onRunEnded: (spawn) => {
        settledRuns.push(spawn);
      },
    });
    const probe = holdFirstProbe();
    await driveIntoPass(run, probe);

    await expect(run.session.steer("one more thing")).resolves.toEqual({
      kind: "delivered",
    });

    // Delivered during the settle pass, then revived with a clean slate.
    expect(steerCalls.at(-1)).toEqual({
      paneId: run.ref.paneId,
      message: "one more thing",
    });
    expect(run.session.isActive()).toBe(true);
    expect(run.session.spawn.lifecycle).toMatchObject({
      phase: "running",
      startedAt: expect.any(Number),
      // The revive resumes the settled turn's own launch.
      launch: expect.objectContaining({ resultFile: expect.any(String) }),
    });
    expect(run.session.isSettled()).toBe(false);
    // The revived run's first turn settled nothing, so it holds no retention reason.
    expect(run.session.spawn.lifecycle.phase).toBe("running");

    // Hold the revived run open so the first pass tail lands alone.
    run.setObserveState("working");
    probe.release();
    await driveRun(2_000);

    // The first pass published nothing onto the revived run...
    expect(run.session.isActive()).toBe(true);
    expect(run.session.spawn.lifecycle.phase).toBe("running");
    expect(run.session.spawn.lifecycle.phase).toBe("running");
    // ...while its once-only effects still happened exactly once.
    expect(run.releasedSlots).toEqual(["session-1"]);
    expect(settledRuns).toEqual([run.session.spawn]);
    await expect(run.session.promise).resolves.toBe("the final answer");

    // The revived run's parent binding survived the first pass tail.
    controller.abort();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(run.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "stopped",
      stop: { initiator: "user" },
    });
    expect(run.stopCalls).toHaveLength(1);
  });

  it("the first settlement's once-only effects happen exactly once across the revive", async () => {
    const settledRuns: AgentSpawn[] = [];
    const run = settlingRun({
      onRunEnded: (spawn) => {
        settledRuns.push(spawn);
      },
    });
    const probe = holdFirstProbe();
    await driveIntoPass(run, probe);

    await expect(run.session.steer("one more thing")).resolves.toEqual({
      kind: "delivered",
    });
    run.setObserveState("working");
    probe.release();
    await driveRun(2_000);

    expect(run.releasedSlots).toEqual(["session-1"]);
    expect(settledRuns).toEqual([run.session.spawn]);

    // The revived run settles on its own report: release and nudge repeat once.
    run.setObserveState("done");
    run.deliverable.write("the second answer");
    await driveRun(DRIVE_COMPLETED_MS);

    expect(run.session.isSettled()).toBe(true);
    expect(run.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "completed",
      // The second turn's report, not the one the first turn already delivered.
      result: "the second answer",
    });
    expect(run.releasedSlots).toEqual(["session-1", "session-1"]);
    expect(settledRuns).toEqual([run.session.spawn, run.session.spawn]);
    // The gate keeps the first run's result: it opened once, with the first turn.
    await expect(run.session.promise).resolves.toBe("the final answer");
    expect(run.session.spawn.lifecycle.phase).toBe("settled");
  });

  it("a second settlement waits for the in-flight pass instead of running concurrently", async () => {
    const settledRuns: AgentSpawn[] = [];
    const run = settlingRun({
      onRunEnded: (spawn) => {
        settledRuns.push(spawn);
      },
    });
    const probe = holdFirstProbe();
    await driveIntoPass(run, probe);

    await expect(run.session.steer("one more thing")).resolves.toEqual({
      kind: "delivered",
    });

    // The revived run reports while the first pass is still held: the second
    // settlement must not start its own probe, release, or nudge yet.
    await driveRun(DRIVE_COMPLETED_MS);
    expect(probe.probeCount()).toBe(1);
    expect(run.releasedSlots).toEqual([]);
    expect(settledRuns).toEqual([]);

    probe.release();
    // The revived turn writes its own report: the revive cleared the first one.
    run.deliverable.write("the second answer");
    await driveRun(DRIVE_COMPLETED_MS);

    // The revived turn settles on the report still on disk, then its rewritten
    // report settles the run again: each settlement runs its own pass in turn.
    expect(probe.probeCount()).toBe(3);
    expect(run.releasedSlots).toEqual(["session-1", "session-1", "session-1"]);
    expect(settledRuns).toEqual([run.session.spawn, run.session.spawn]);
    expect(run.session.isSettled()).toBe(true);
    await expect(run.session.promise).resolves.toBe("the final answer");
  });
});

describe("handover", () => {
  /** A registry entry that only has to answer what a handover asks of a harness. */
  function exportingPi(
    readHandoverRecords: ReadHandoverRecords,
  ): RegisteredHarness {
    return {
      id: "pi",
      displayName: "Pi",
      family: "pi",
      agentMultiplexerKind: "pi",
      availability: () => ({ status: "available" }),
      prepare: async () => {},
      buildArgs: () => [],
      teardown: async () => {},
      listModels: async () => ({ kind: "unavailable", notice: "test" }),
      stop: async () => {},
      steer: async () => ({ kind: "submitted" }),
      readHandoverRecords,
    };
  }

  /** A completed run, settled and ready to hand over. */
  async function settledRun() {
    const run = completedRun();
    run.session.start(makeReservation());
    await driveRun(DRIVE_COMPLETED_MS);
    return run;
  }

  it("refuses a run that has not settled, without touching its pane", async () => {
    const fake = makeFakeHost({ observeState: "working" });
    const run = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable(),
      hostRef: fake.ref,
    });
    run.session.start(makeReservation());
    await driveRun(0);

    await expect(run.session.handover({ harness: "pi" })).resolves.toEqual({
      kind: "faulted",
      fault: { kind: "agent-not-settled", status: "running" },
    });
    expect(fake.stopCalls).toEqual([]);
    expect(fake.startCalls).toHaveLength(1);
  });

  it("reports a run stopped before it started as never started", async () => {
    const fake = makeFakeHost();
    const run = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable(),
    });
    // Queued, then stopped: settled, but nothing ever engaged a pane or a harness.
    await run.session.abort("agent");
    await run.session.promise;

    await expect(run.session.handover({ harness: "pi" })).resolves.toEqual({
      kind: "faulted",
      fault: { kind: "never-started" },
    });
    expect(fake.stopCalls).toEqual([]);
    expect(fake.startCalls).toEqual([]);
  });

  it("reports a run whose queued start failed as never started", async () => {
    const run = makeSession({
      host: makeFakeHost().host,
      deliverable: new ScriptedDeliverable(),
    });
    // The launch a queued slot admitted failed: settled, started nowhere.
    run.session.settleStartFailure(new Error("harness unavailable"));

    await expect(run.session.handover({ harness: "pi" })).resolves.toEqual({
      kind: "faulted",
      fault: { kind: "never-started" },
    });
  });

  it("reports a source harness that cannot export its session, changing nothing", async () => {
    const run = await settledRun();
    // The capability is absent on a harness entry, whatever the built-in pi
    // entry carries.
    const withoutExport = {
      ...exportingPi(async () => ({ sessionId: "unused", records: [] })),
    };
    delete withoutExport.readHandoverRecords;
    registry.overrides.set("pi", withoutExport);

    try {
      const outcome = await run.session.handover({ harness: "pi" });

      expect(outcome).toEqual({
        kind: "faulted",
        fault: { kind: "harness-cannot-export-session", harness: "pi" },
      });
    } finally {
      registry.overrides.delete("pi");
    }

    // Nothing failed and nothing was stopped: the run is left exactly as it was.
    expect(run.stopCalls).toEqual([]);
    expect(run.startCalls).toHaveLength(1);
    expect(run.session.spawn.execution.history).toEqual([]);
  });

  it("stops the ended run, exports its session, and launches the next run", async () => {
    const run = await settledRun();
    registry.overrides.set(
      "pi",
      exportingPi(async () => ({
        sessionId: "ses_1",
        records: [
          { kind: "user", content: "fix it" },
          { kind: "assistant", content: "fixed" },
        ],
      })),
    );
    const staleReport = stubPlan.launch.resultFile;
    fs.writeFileSync(staleReport, "FIRST REPORT");

    try {
      await expect(run.session.handover({ harness: "pi" })).resolves.toEqual({
        kind: "handed-over",
        from: "pi",
        to: "pi",
      });
    } finally {
      registry.overrides.delete("pi");
    }

    // The ended run keeps its own address and span; the next run engages the
    // environment after it.
    expect(run.session.spawn.execution.history).toEqual([
      {
        harness: "pi",
        host: run.ref,
        cwd: "/repo",
        sessionId: "ses_1",
        startedAt: expect.any(Number),
        endedAt: expect.any(Number),
      },
    ]);
    // The next run hosts its own placement, so it names its own agent; the
    // pane, tab and workspace are the run's own address either way.
    expect(run.session.spawn.execution.host).toMatchObject({
      multiplexer: run.ref.multiplexer,
      paneId: run.ref.paneId,
      tabId: run.ref.tabId,
      workspaceId: run.ref.workspaceId,
    });
    expect(run.session.spawn.execution.harness).toBe("pi");

    // The old process is stopped at the run's own pane before the next starts.
    expect(run.stopCalls).toEqual([
      { ref: run.ref, options: { timeoutMs: 12_000 } },
    ]);

    // The next run is an ordinary launch whose task quotes the session.
    expect(buildLaunchPlanMock).toHaveBeenCalledTimes(2);
    const continuation = buildLaunchPlanMock.mock.calls[1]![3] as string;
    expect(continuation).toContain(
      "This task was previously handled by another agent harness (Pi).",
    );
    expect(continuation).toContain(
      'The previous run\'s session id is "ses_1".',
    );
    expect(continuation).toContain(
      "## User\n\nfix it\n\n## Assistant\n\nfixed\n",
    );
    expect(run.startCalls).toHaveLength(2);

    // A settle released the ended run's slots; the next run takes them again.
    // Arming the first launch's watch asked once too, which a run holding its
    // slots is answered with a no-op.
    expect(run.reacquired.at(-1)).toEqual({
      id: "session-1",
      identity: { harness: "pi", modelKey: undefined },
    });
    expect(run.reacquired.length).toBeGreaterThanOrEqual(2);
    // The ended run's report cannot settle the next one.
    expect(fs.existsSync(staleReport)).toBe(false);
  });

  it("hands over a run that a stop ended first", async () => {
    const fake = makeFakeHost({ observeState: "working" });
    const run = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable(),
      hostRef: fake.ref,
    });
    run.session.start(makeReservation());
    await driveRun(0);
    expect(run.session.isActive()).toBe(true);

    // The stop that ends the run aborts its controller; the handover's launch
    // must not reuse that spent signal.
    await expect(run.session.abort("user")).resolves.toBe(true);
    expect(run.session.isSettled()).toBe(true);

    registry.overrides.set(
      "pi",
      exportingPi(async () => ({
        sessionId: "ses_1",
        records: [
          { kind: "user", content: "fix it" },
          { kind: "assistant", content: "fixed" },
        ],
      })),
    );
    try {
      await expect(run.session.handover({ harness: "pi" })).resolves.toEqual({
        kind: "handed-over",
        from: "pi",
        to: "pi",
      });
    } finally {
      registry.overrides.delete("pi");
    }

    expect(fake.startCalls).toHaveLength(2);
    expect(run.session.isActive()).toBe(true);
  });

  it("hands the whole chain on, not just the run it replaced", async () => {
    const run = await settledRun();
    // The state one earlier handover leaves: the run it ended is archived, and
    // the run in hand was launched from that run's exported session.
    run.session.spawn.execution.history.push({
      harness: "claude",
      host: run.ref,
      cwd: "/repo",
      sessionId: "ses_claude",
      startedAt: 1,
      endedAt: 2,
    });
    registry.overrides.set(
      "pi",
      exportingPi(async () => ({
        sessionId: "ses_2",
        records: [{ kind: "user", content: "still going" }],
      })),
    );
    try {
      await expect(
        run.session.handover({ harness: "pi" }),
      ).resolves.toMatchObject({ kind: "handed-over" });
    } finally {
      registry.overrides.delete("pi");
    }

    const task = buildLaunchPlanMock.mock.calls[1]![3] as string;
    expect(parseHandoverMarker(task)).toEqual([
      { harness: "claude", sessionId: "ses_claude" },
      { harness: "pi", sessionId: "ses_2" },
    ]);
    expect(
      run.session.spawn.execution.history.map(({ sessionId }) => sessionId),
    ).toEqual(["ses_claude", "ses_2"]);
  });

  it("carries the ended run's own environment into the run that continues it", async () => {
    const run = await settledRun();
    const readEnv = vi.fn(async () => ({ FREEBUFF_CONFIG_DIR: "/store" }));
    registry.overrides.set("pi", {
      ...exportingPi(async () => ({
        sessionId: "ses_1",
        records: [{ kind: "user", content: "go on" }],
      })),
      readEnv,
    });
    try {
      await expect(
        run.session.handover({ harness: "pi" }),
      ).resolves.toMatchObject({ kind: "handed-over" });
    } finally {
      registry.overrides.delete("pi");
    }

    // The environment is the source run's, read at its own address before its
    // process was stopped: the run that continues it resumes that session.
    expect(readEnv).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: "/repo", paneId: expect.any(String) }),
    );
    const options = buildLaunchPlanMock.mock.calls[1]![4] as {
      readonly continuation?: unknown;
    };
    expect(options.continuation).toEqual({
      sessionId: "ses_1",
      env: { FREEBUFF_CONFIG_DIR: "/store" },
    });
  });

  it("refuses a handover whose run environment cannot be read, stopping nothing", async () => {
    const run = await settledRun();
    registry.overrides.set("pi", {
      ...exportingPi(async () => ({
        sessionId: "ses_1",
        records: [{ kind: "user", content: "go on" }],
      })),
      readEnv: async () => {
        throw new Error("no store");
      },
    });
    try {
      await expect(run.session.handover({ harness: "pi" })).resolves.toEqual({
        kind: "faulted",
        fault: {
          kind: "session-export-failed",
          harness: "pi",
          detail: "the run's own environment could not be read back: no store",
        },
      });
    } finally {
      registry.overrides.delete("pi");
    }

    expect(run.session.spawn.execution.history).toEqual([]);
    expect(buildLaunchPlanMock).toHaveBeenCalledTimes(1);
  });

  it("gives the next run its own pane instead of the placement it ends", async () => {
    const fake = makeFakeHost({ observeState: "done" });
    const run = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable({ deliverable: "done" }),
      // The spawn wizard's placement: the first launch adopts it, and no
      // later run may adopt it again.
      hostRef: fake.ref,
      worktree: { kind: "owned", path: "/repo/wt", branch: "cow-fix-x" },
    });
    run.session.start(makeReservation());
    await driveRun(DRIVE_COMPLETED_MS);
    expect(fake.hostAtCalls).toEqual([]);

    resolveMainCheckoutMock.mockResolvedValue("/repo");
    registry.overrides.set(
      "pi",
      exportingPi(async () => ({
        sessionId: "ses_1",
        records: [{ kind: "user", content: "go on" }],
      })),
    );
    try {
      await expect(run.session.handover({ harness: "pi" })).resolves.toEqual({
        kind: "handed-over",
        from: "pi",
        to: "pi",
      });
    } finally {
      registry.overrides.delete("pi");
    }

    // The next run opens its own pane, but adopts the same checkout so Herdr
    // keeps the tab associated with the worktree's workspace.
    expect(fake.hostAtCalls).toHaveLength(1);
    expect(fake.hostAtCalls[0]).toMatchObject({
      cwd: "/repo",
      name: "cow-fix-x",
      checkout: {
        path: "/repo/wt",
        repoCwd: "/repo",
        branch: "cow-fix-x",
      },
    });
    // The ended run is archived at the checkout it actually ran in.
    expect(run.session.spawn.execution.history[0]).toMatchObject({
      cwd: "/repo/wt",
    });
  });

  it("re-binds the parent signal so the next run is stoppable", async () => {
    const controller = new AbortController();
    const fake = makeFakeHost({ observeState: "done" });
    const run = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable({ deliverable: "done" }),
      hostRef: fake.ref,
      options: { signal: controller.signal },
    });
    run.session.start(makeReservation());
    await driveRun(DRIVE_COMPLETED_MS);

    registry.overrides.set(
      "pi",
      exportingPi(async () => ({
        sessionId: "ses_1",
        records: [{ kind: "user", content: "go on" }],
      })),
    );
    try {
      await expect(
        run.session.handover({ harness: "pi" }),
      ).resolves.toMatchObject({ kind: "handed-over" });
    } finally {
      registry.overrides.delete("pi");
    }
    expect(run.session.isActive()).toBe(true);

    controller.abort();
    await driveRun(DRIVE_COMPLETED_MS);

    expect(run.session.spawn.lifecycle).toMatchObject({
      phase: "settled",
      status: "stopped",
    });
  });

  it("refuses to hand over a checkout whose process did not confirm it was gone", async () => {
    const fake = makeFakeHost({ observeState: "done", stopResult: false });
    const run = makeSession({
      host: fake.host,
      deliverable: new ScriptedDeliverable({ deliverable: "done" }),
      hostRef: fake.ref,
    });
    run.session.start(makeReservation());
    await driveRun(DRIVE_COMPLETED_MS);
    expect(run.session.isSettled()).toBe(true);

    const readHandoverRecords = vi.fn(async () => ({
      sessionId: "ses_1",
      records: [
        {
          kind: "user" as const,
          content: "go on",
        },
      ],
    }));
    registry.overrides.set("pi", exportingPi(readHandoverRecords));
    try {
      await expect(run.session.handover({ harness: "pi" })).resolves.toEqual({
        kind: "faulted",
        fault: {
          kind: "stop-failed",
          detail: "the source process did not confirm it was gone",
        },
      });
    } finally {
      registry.overrides.delete("pi");
    }

    // Two agents must never share one checkout: nothing was archived or
    // launched, and the run stays exactly as it was.
    expect(run.session.spawn.execution.history).toEqual([]);
    expect(fake.startCalls).toHaveLength(1);
    expect(buildLaunchPlanMock).toHaveBeenCalledTimes(1);
  });

  it("faults an export that throws, archiving nothing", async () => {
    const run = await settledRun();
    registry.overrides.set(
      "pi",
      exportingPi(async () => {
        throw new Error("no session file");
      }),
    );
    try {
      await expect(run.session.handover({ harness: "pi" })).resolves.toEqual({
        kind: "faulted",
        fault: {
          kind: "session-export-failed",
          harness: "pi",
          detail: "no session file",
        },
      });
    } finally {
      registry.overrides.delete("pi");
    }
    expect(run.session.spawn.execution.history).toEqual([]);
    expect(run.startCalls).toHaveLength(1);
  });

  it("faults an empty session rather than launch a run with nothing to hand over", async () => {
    const run = await settledRun();
    registry.overrides.set(
      "pi",
      exportingPi(async () => ({
        sessionId: "ses_1",
        records: [{ kind: "other", unmappedKind: "empty", content: "empty" }],
      })),
    );
    try {
      await expect(run.session.handover({ harness: "pi" })).resolves.toEqual({
        kind: "faulted",
        fault: { kind: "session-empty", harness: "pi" },
      });
    } finally {
      registry.overrides.delete("pi");
    }
    expect(run.session.spawn.execution.history).toEqual([]);
    expect(run.startCalls).toHaveLength(1);
  });

  it("faults the next run when its launch fails, with the ended run archived", async () => {
    const run = await settledRun();
    registry.overrides.set(
      "pi",
      exportingPi(async () => ({
        sessionId: "ses_1",
        records: [{ kind: "user", content: "keep going" }],
      })),
    );
    buildLaunchPlanMock.mockRejectedValueOnce(new Error("boom"));
    try {
      await expect(run.session.handover({ harness: "pi" })).resolves.toEqual({
        kind: "faulted",
        fault: { kind: "launch-failed", detail: "boom" },
      });
    } finally {
      registry.overrides.delete("pi");
    }
    expect(run.session.spawn.execution.history).toHaveLength(1);
  });

  describe("exportHandover", () => {
    it("prepares the artifact without stopping, archiving, or relaunching", async () => {
      const run = await settledRun();
      registry.overrides.set(
        "pi",
        exportingPi(async () => ({
          sessionId: "ses_1",
          records: [
            { kind: "user", content: "fix it" },
            { kind: "assistant", content: "fixed" },
          ],
        })),
      );

      let outcome: Awaited<ReturnType<typeof run.session.exportHandover>>;
      try {
        outcome = await run.session.exportHandover();
      } finally {
        registry.overrides.delete("pi");
      }

      expect(outcome).toMatchObject({
        kind: "prepared",
        defaultPath: `/tmp/main-${run.session.spawn.id}-pi-ses_1.md`,
        sessionId: "ses_1",
      });
      const text = outcome.kind === "prepared" ? outcome.text : "";
      expect(text).toContain(
        "This task was previously handled by another agent harness (Pi).",
      );
      expect(text).toContain('The previous run\'s session id is "ses_1".');
      expect(text).toContain("## User\n\nfix it\n\n## Assistant\n\nfixed\n");

      // An export is read-only: nothing is stopped, archived, released, or launched.
      expect(run.stopCalls).toEqual([]);
      expect(run.startCalls).toHaveLength(1);
      // Only the one arming of the launch's own watch asked, and the real pool
      // answers a run that already holds its slots with a no-op.
      expect(run.reacquired).toHaveLength(1);
      expect(run.session.spawn.execution.history).toEqual([]);
      expect(run.session.isSettled()).toBe(true);
    });

    it("names the worktree's directory when the run had one", async () => {
      const fake = makeFakeHost({ observeState: "done" });
      const run = makeSession({
        host: fake.host,
        deliverable: new ScriptedDeliverable({ deliverable: "done" }),
        worktree: {
          kind: "owned",
          path: "/repo/worktrees/cow-fix-x",
          branch: "cow-fix-x",
        },
        hostRef: fake.ref,
      });
      resolveMainCheckoutMock.mockResolvedValue("/repo");
      run.session.start(makeReservation());
      await driveRun(DRIVE_COMPLETED_MS);
      registry.overrides.set(
        "pi",
        exportingPi(async () => ({
          sessionId: "ses_1",
          records: [{ kind: "user", content: "go on" }],
        })),
      );

      try {
        await expect(run.session.exportHandover()).resolves.toMatchObject({
          kind: "prepared",
          defaultPath: "/tmp/cow-fix-x-pi-ses_1.md",
        });
      } finally {
        registry.overrides.delete("pi");
      }
    });

    it("exports a run that is still working, from the session it is writing", async () => {
      const readHandoverRecords = vi.fn(async () => ({
        sessionId: "ses_live",
        records: [
          {
            kind: "user" as const,
            content: "still going",
          },
        ],
      }));
      registry.overrides.set("pi", exportingPi(readHandoverRecords));

      try {
        const fake = makeFakeHost({ observeState: "working" });
        const run = makeSession({
          host: fake.host,
          deliverable: new ScriptedDeliverable(),
          hostRef: fake.ref,
        });
        run.session.start(makeReservation());
        await driveRun(0);

        await expect(run.session.exportHandover()).resolves.toMatchObject({
          kind: "prepared",
          defaultPath: `/tmp/main-${run.session.spawn.id}-pi-ses_live.md`,
          sessionId: "ses_live",
        });
        expect(readHandoverRecords).toHaveBeenCalledTimes(1);
        // The run keeps running: nothing was stopped, archived, or relaunched.
        expect(run.session.isActive()).toBe(true);
        expect(fake.stopCalls).toEqual([]);
        expect(fake.startCalls).toHaveLength(1);
      } finally {
        registry.overrides.delete("pi");
      }
    });

    it("survives a steer that revives the run while it reads", async () => {
      const run = await settledRun();
      registry.overrides.set(
        "pi",
        exportingPi(async () => {
          // A user's steer lands mid-read: the run is active again, and the
          // export only snapshots the text it already read.
          await run.session.steer("keep going");
          return {
            sessionId: "ses_1",
            records: [{ kind: "user", content: "go on" }],
          };
        }),
      );

      try {
        await expect(run.session.exportHandover()).resolves.toMatchObject({
          kind: "prepared",
          sessionId: "ses_1",
        });
      } finally {
        registry.overrides.delete("pi");
      }
      expect(run.session.isActive()).toBe(true);
    });

    it("reports a run stopped before it started as never started", async () => {
      const fake = makeFakeHost();
      const run = makeSession({
        host: fake.host,
        deliverable: new ScriptedDeliverable(),
      });
      await run.session.abort("agent");
      await run.session.promise;

      await expect(run.session.exportHandover()).resolves.toEqual({
        kind: "faulted",
        fault: { kind: "never-started" },
      });
    });

    it("reports a source harness that cannot export its session", async () => {
      const run = await settledRun();
      const withoutExport = {
        ...exportingPi(async () => ({ sessionId: "unused", records: [] })),
      };
      delete withoutExport.readHandoverRecords;
      registry.overrides.set("pi", withoutExport);

      try {
        await expect(run.session.exportHandover()).resolves.toEqual({
          kind: "faulted",
          fault: { kind: "harness-cannot-export-session", harness: "pi" },
        });
      } finally {
        registry.overrides.delete("pi");
      }
      expect(run.session.spawn.execution.history).toEqual([]);
    });

    it("faults an empty session instead of writing an empty artifact", async () => {
      const run = await settledRun();
      registry.overrides.set(
        "pi",
        exportingPi(async () => ({
          sessionId: "ses_1",
          records: [{ kind: "other", unmappedKind: "empty", content: "empty" }],
        })),
      );

      try {
        await expect(run.session.exportHandover()).resolves.toEqual({
          kind: "faulted",
          fault: { kind: "session-empty", harness: "pi" },
        });
      } finally {
        registry.overrides.delete("pi");
      }
    });
  });
});

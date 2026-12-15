/**
 * watchdog.test.ts — the sweep that keeps live runs' phases current.
 *
 * The stall-threshold cases move a faked system clock between sweeps; the
 * scheduling cases advance faked timers, because they are about when a sweep
 * runs, not what it decides.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentHostRef,
  HostObservation,
  PlacementRecord,
} from "../src/agents/agent-host.js";
import {
  DEFAULT_WATCHDOG_POLLING_PERIOD_SECONDS,
  STALL_THRESHOLD_MS,
  createWatchdog,
  nextPhase,
  paneReading,
} from "../src/agents/watchdog.js";
import type {
  AgentLaunchState,
  LiveAgentSpawn,
  LivePhase,
  SweptAgentSpawn,
} from "../src/types.js";
import type { DeliverableReport } from "../src/subagent/deliverable.js";
import {
  WATCHDOG_POLLING_OFF,
  type WatchdogPollingPeriod,
} from "../src/config/watchdog-polling.js";

const HOST: AgentHostRef = {
  multiplexer: "herdr",
  name: "cow-task",
  paneId: "w1:p1",
  workspaceId: "w1",
  paneCreated: true,
};

const STARTED_AT = 1_000;
const RESULT_FILE = "/tmp/agents/AAAAAAAA/result.md";

/** A live spawn: only the id, the lifecycle and the pane are ever read. */
function spawn(
  id: string,
  phase: LivePhase = "running",
  host: AgentHostRef | undefined = HOST,
  launch: AgentLaunchState = { resultFile: RESULT_FILE },
  startedAt: number = STARTED_AT,
): LiveAgentSpawn {
  return {
    id,
    lifecycle: {
      phase,
      startedAt,
      launch,
    },
    execution: { host },
  } as unknown as LiveAgentSpawn;
}

/**
 * A settled spawn whose process is still supervised: quiet is not a stall, but a
 * pane that starts working again is a new turn.
 */
function settled(id: string, host: AgentHostRef = HOST): SweptAgentSpawn {
  return {
    id,
    lifecycle: {
      phase: "settled",
      startedAt: STARTED_AT,
      status: "completed",
      result: "done",
      completedAt: STARTED_AT + 1,
      launch: { resultFile: RESULT_FILE },
    },
    execution: { host },
  } as unknown as SweptAgentSpawn;
}

/** The same spawn with no pane recorded: in flight, unreachable. */
function unrouted(id: string): LiveAgentSpawn {
  return {
    ...spawn(id),
    execution: { host: undefined },
  } as unknown as LiveAgentSpawn;
}

interface Fakes {
  readonly phases: Map<string, LivePhase>;
  readonly readReports: string[];
  /** How many times the fleet was read: a sweep reads it once, not once per run. */
  fleetReads: number;
}

/**
 * A watchdog over a fixed set of runs, with every probe scripted.
 *
 * `paneState` answers for one pane — a state, or `"gone"` for a pane the
 * multiplexer does not list — so a case can give two runs different answers
 * while the whole fleet still arrives in one read. `fleet` replaces that read
 * outright, for a read that throws.
 */
function harness(
  runs: readonly LiveAgentSpawn[],
  options: {
    paneState?: (paneId: string) => HostObservation["state"] | "gone";
    fleet?: () => Promise<readonly PlacementRecord[]>;
    /** The report the file holds, or absent for a file with no words in it. */
    report?: { readonly mtime: number };
    interval?: WatchdogPollingPeriod;
    /** The silence a stall is declared after; the default threshold when absent. */
    thresholdMs?: number;
  } = {},
) {
  const fakes: Fakes = {
    phases: new Map(
      runs.map((run) => [run.id, run.lifecycle.phase as LivePhase]),
    ),
    readReports: [],
    fleetReads: 0,
  };
  const watchdog = createWatchdog({
    live: () => runs,
    listPlacements: async () => {
      fakes.fleetReads += 1;
      if (options.fleet !== undefined) return options.fleet();
      const state = options.paneState ?? (() => "working" as const);
      return runs.flatMap((run) => {
        const paneId = run.execution.host?.paneId;
        if (paneId === undefined) return [];
        const answer = state(paneId);
        return answer === "gone" ? [] : [{ paneId, state: answer }];
      });
    },
    readReport: async (resultFile) => {
      fakes.readReports.push(resultFile);
      return options.report === undefined
        ? null
        : { content: "done", mtime: options.report.mtime };
    },
    setPhase: (id, phase) => {
      fakes.phases.set(id, phase);
    },
    pollingPeriodSeconds: () =>
      options.interval ?? DEFAULT_WATCHDOG_POLLING_PERIOD_SECONDS,
    stallThresholdMs: () => options.thresholdMs ?? STALL_THRESHOLD_MS,
  });
  return { watchdog, fakes };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("nextPhase", () => {
  it("reads a working pane as running, whatever the report file holds", () => {
    expect(nextPhase("working", false, 0, STALL_THRESHOLD_MS)).toEqual({
      kind: "phase",
      phase: "running",
    });
    expect(
      nextPhase("working", true, STALL_THRESHOLD_MS * 10, STALL_THRESHOLD_MS),
    ).toEqual({
      kind: "phase",
      phase: "running",
    });
  });

  it("reads a blocked pane as blocked, with no stall threshold", () => {
    expect(nextPhase("blocked", false, 0, STALL_THRESHOLD_MS)).toEqual({
      kind: "phase",
      phase: "blocked",
    });
    expect(
      nextPhase("blocked", false, STALL_THRESHOLD_MS * 10, STALL_THRESHOLD_MS),
    ).toEqual({
      kind: "phase",
      phase: "blocked",
    });
  });

  it.each(["idle", "done", "error"] as const)(
    "reads a quiet pane with a report as running (%s)",
    (state) => {
      expect(
        nextPhase(state, true, STALL_THRESHOLD_MS * 10, STALL_THRESHOLD_MS),
      ).toEqual({
        kind: "phase",
        phase: "running",
      });
    },
  );

  it.each(["idle", "done", "error"] as const)(
    "protects a quiet pane with no report inside the stall threshold (%s)",
    (state) => {
      expect(
        nextPhase(state, false, STALL_THRESHOLD_MS - 1, STALL_THRESHOLD_MS),
      ).toEqual({
        kind: "phase",
        phase: "running",
      });
    },
  );

  it.each(["idle", "done", "error"] as const)(
    "calls a quiet pane with no report stalled once the stall threshold is over (%s)",
    (state) => {
      expect(
        nextPhase(state, false, STALL_THRESHOLD_MS, STALL_THRESHOLD_MS),
      ).toEqual({
        kind: "phase",
        phase: "stalled",
      });
    },
  );

  it("leaves the phase alone when the pane is unreadable", () => {
    expect(
      nextPhase("unknown", false, STALL_THRESHOLD_MS * 10, STALL_THRESHOLD_MS),
    ).toEqual({
      kind: "leave",
    });
  });
});

describe("paneReading", () => {
  it.each([
    ["working", "alive"],
    ["blocked", "alive"],
    ["idle", "quiet"],
    ["done", "quiet"],
    ["error", "quiet"],
    ["unknown", "unreadable"],
  ] as const)("reads %s as %s", (state, reading) => {
    expect(paneReading(state)).toBe(reading);
  });
});

describe("watchdog sweep", () => {
  it("reads the whole fleet once and applies each run's phase", async () => {
    const { watchdog, fakes } = harness(
      [spawn("A"), spawn("B", "running", { ...HOST, paneId: "w1:p2" })],
      {
        paneState: (paneId) => (paneId === "w1:p1" ? "blocked" : "working"),
      },
    );

    await watchdog.sweep();

    // Two runs, one round trip.
    expect(fakes.fleetReads).toBe(1);
    expect(fakes.phases.get("A")).toBe("blocked");
    expect(fakes.phases.get("B")).toBe("running");
  });

  it.each([
    ["no live runs", [] as readonly LiveAgentSpawn[]],
    ["a run that names no pane", [unrouted("A")]],
    ["a fleet of runs that name no pane", [unrouted("A"), unrouted("B")]],
  ])("reads no fleet at all with %s", async (_name, runs) => {
    const { watchdog, fakes } = harness(runs);

    await watchdog.sweep();

    expect(fakes.fleetReads).toBe(0);
  });

  it("sweeps only the runs that name a pane", async () => {
    const { watchdog, fakes } = harness(
      [unrouted("A"), spawn("B", "running", { ...HOST, paneId: "w1:p2" })],
      { paneState: () => "blocked" },
    );

    await watchdog.sweep();

    expect(fakes.fleetReads).toBe(1);
    expect(fakes.phases.get("A")).toBe("running");
    expect(fakes.phases.get("B")).toBe("blocked");
  });

  it("does not promote a settled run whose pane is still alive after settlement", async () => {
    const setPhase = vi.fn();
    const watchdog = createWatchdog({
      stallThresholdMs: () => STALL_THRESHOLD_MS,
      live: () => [settled("A")],
      listPlacements: async () => [{ paneId: "w1:p1", state: "working" }],
      readReport: async () => null,
      setPhase,
      pollingPeriodSeconds: () => 5,
    });

    await watchdog.sweep();

    expect(setPhase).not.toHaveBeenCalled();
  });

  it.each(["working", "blocked"] as const)(
    "resumes a settled run when its pane comes back alive after a quiet interlude (%s)",
    async (alive) => {
      const setPhase = vi.fn();
      let state: HostObservation["state"] = "idle";
      const watchdog = createWatchdog({
        stallThresholdMs: () => STALL_THRESHOLD_MS,
        live: () => [settled("A")],
        listPlacements: async () => [{ paneId: "w1:p1", state }],
        readReport: async () => null,
        setPhase,
        pollingPeriodSeconds: () => 5,
      });

      await watchdog.sweep();
      expect(setPhase).not.toHaveBeenCalled();
      state = alive;
      await watchdog.sweep();

      expect(setPhase).toHaveBeenCalledWith(
        "A",
        alive === "blocked" ? "blocked" : "running",
      );
    },
  );

  it.each(["idle", "done", "error"] as const)(
    "leaves a settled run settled on a quiet pane (%s)",
    async (state) => {
      const setPhase = vi.fn();
      const watchdog = createWatchdog({
        stallThresholdMs: () => STALL_THRESHOLD_MS,
        live: () => [settled("A")],
        listPlacements: async () => [{ paneId: "w1:p1", state }],
        readReport: async () => null,
        setPhase,
        pollingPeriodSeconds: () => 5,
      });

      await watchdog.sweep();

      expect(setPhase).not.toHaveBeenCalled();
    },
  );

  it("commits nothing when the reading matches the phase the run already has", async () => {
    const setPhase = vi.fn();
    const watchdog = createWatchdog({
      stallThresholdMs: () => STALL_THRESHOLD_MS,
      live: () => [spawn("A", "running")],
      listPlacements: async () => [{ paneId: "w1:p1", state: "working" }],
      readReport: async () => null,
      setPhase,
      pollingPeriodSeconds: () => 5,
    });

    await watchdog.sweep();

    expect(setPhase).not.toHaveBeenCalled();
  });

  it("leaves every phase alone when the fleet read throws", async () => {
    const runs = (["w1:p1", "w1:p2", "w1:p3"] as const).map((paneId, index) =>
      spawn(`S${index}`, "running", { ...HOST, paneId }),
    );
    const { watchdog, fakes } = harness(runs, {
      fleet: async () => {
        throw new Error("herdr down");
      },
    });

    await watchdog.sweep();

    expect([...fakes.phases.values()]).toEqual([
      "running",
      "running",
      "running",
    ]);
  });

  it("leaves the phase alone for a pane the fleet omits and one it cannot read", async () => {
    const runs = (["w1:p1", "w1:p2"] as const).map((paneId, index) =>
      spawn(`S${index}`, "running", { ...HOST, paneId }),
    );
    const { watchdog, fakes } = harness(runs, {
      paneState: (paneId) => (paneId === "w1:p1" ? "gone" : "unknown"),
    });

    await watchdog.sweep();

    expect([...fakes.phases.values()]).toEqual(["running", "running"]);
  });

  it("gives a run it has just met the whole stall threshold", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);
    const { watchdog, fakes } = harness([spawn("A")], {
      paneState: () => "idle",
    });

    await watchdog.sweep();
    expect(fakes.phases.get("A")).toBe("running");

    vi.setSystemTime(1_000 + STALL_THRESHOLD_MS - 1);
    await watchdog.sweep();
    expect(fakes.phases.get("A")).toBe("running");

    vi.setSystemTime(1_000 + STALL_THRESHOLD_MS);
    await watchdog.sweep();
    expect(fakes.phases.get("A")).toBe("stalled");
  });

  it("keeps a recorded stall on its first sight instead of spending a new threshold", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);
    const { watchdog, fakes } = harness([spawn("A", "stalled")], {
      paneState: () => "idle",
    });

    await watchdog.sweep();

    expect(fakes.phases.get("A")).toBe("stalled");
  });

  it.each(["unknown", "gone"] as const)(
    "writes nothing for a recorded stall whose pane reads %s",
    async (answer) => {
      const commits: string[] = [];
      const watchdog = createWatchdog({
        stallThresholdMs: () => STALL_THRESHOLD_MS,
        live: () => [spawn("A", "stalled")],
        listPlacements: async () =>
          answer === "gone" ? [] : [{ paneId: "w1:p1", state: answer }],
        readReport: async () => null,
        setPhase: (id, phase) => commits.push(`${id}:${phase}`),
        pollingPeriodSeconds: () => 5,
      });

      await watchdog.sweep();

      expect(commits).toEqual([]);
    },
  );

  it("replaces a recorded stall with what the pane says now", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);
    const working = harness([spawn("A", "stalled")], {
      paneState: () => "working",
    });

    await working.watchdog.sweep();

    expect(working.fakes.phases.get("A")).toBe("running");

    // A report the parent was never shown is the turn finishing, not silence.
    const reported = harness([spawn("B", "stalled")], {
      paneState: () => "idle",
      report: { mtime: 1_000 },
    });

    await reported.watchdog.sweep();

    expect(reported.fakes.phases.get("B")).toBe("running");
  });

  it("uses the configured threshold instead of the default", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);
    let state: HostObservation["state"] = "working";
    const { watchdog, fakes } = harness([spawn("A")], {
      paneState: () => state,
      thresholdMs: 10_000,
    });

    await watchdog.sweep();
    state = "idle";
    vi.setSystemTime(1_000 + 9_999);
    await watchdog.sweep();
    expect(fakes.phases.get("A")).toBe("running");

    vi.setSystemTime(1_000 + 10_000);
    await watchdog.sweep();
    expect(fakes.phases.get("A")).toBe("stalled");
  });

  it("restarts the stall threshold from the last time the run was seen working", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);
    let state: HostObservation["state"] = "working";
    const { watchdog, fakes } = harness([spawn("A")], {
      paneState: () => state,
    });

    await watchdog.sweep();
    // Working for a long time protects the run as well as a fresh launch does.
    const lastWorkingAt = 1_000 + STALL_THRESHOLD_MS * 5;
    vi.setSystemTime(lastWorkingAt);
    await watchdog.sweep();
    state = "idle";
    vi.setSystemTime(lastWorkingAt + 1);
    await watchdog.sweep();
    expect(fakes.phases.get("A")).toBe("running");

    vi.setSystemTime(lastWorkingAt + 1 + STALL_THRESHOLD_MS);
    await watchdog.sweep();
    expect(fakes.phases.get("A")).toBe("stalled");
  });

  it("gives the quiet that follows a block its own stall threshold", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);
    let state: HostObservation["state"] = "working";
    const commits: string[] = [];
    const watchdog = createWatchdog({
      stallThresholdMs: () => STALL_THRESHOLD_MS,
      live: () => [spawn("A")],
      listPlacements: async () => [{ paneId: "w1:p1", state }],
      readReport: async () => null,
      setPhase: (id, phase) => commits.push(`${id}:${phase}`),
      pollingPeriodSeconds: () => 5,
    });

    await watchdog.sweep();
    // Blocked on a prompt for longer than the threshold the last turn left behind.
    state = "blocked";
    const blockedUntil = 1_000 + STALL_THRESHOLD_MS * 3;
    vi.setSystemTime(blockedUntil);
    await watchdog.sweep();
    expect(commits).toEqual(["A:blocked"]);

    // The prompt is answered and the run goes quiet: the silence dates from the
    // block, not from the turn before it, so nothing turns the run stalled.
    state = "idle";
    vi.setSystemTime(blockedUntil + 1);
    await watchdog.sweep();
    expect(commits).toEqual(["A:blocked"]);
  });

  it("reads the report file only for a quiet run", async () => {
    const { watchdog, fakes } = harness([spawn("A")], {
      paneState: () => "working",
      report: { mtime: 1 },
    });

    await watchdog.sweep();

    expect(fakes.readReports).toEqual([]);
  });

  it("reads a quiet run's report from the file its launch names", async () => {
    const { watchdog, fakes } = harness([spawn("A")], {
      paneState: () => "done",
      report: { mtime: 1 },
    });

    await watchdog.sweep();

    expect(fakes.readReports).toEqual([RESULT_FILE]);
    expect(fakes.phases.get("A")).toBe("running");
  });

  it("holds a run out of the stall only for a report the parent has not been shown", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);
    // The file still holds the words this launch already delivered, so they
    // belong to an earlier turn and the quiet since then is the stall the
    // stall threshold measures.
    const delivered = harness(
      [
        spawn("A", "running", HOST, {
          resultFile: RESULT_FILE,
          reportDeliveredAt: 1_000,
        }),
      ],
      { paneState: () => "done", report: { mtime: 1_000 } },
    );
    await delivered.watchdog.sweep();
    vi.setSystemTime(1_000 + STALL_THRESHOLD_MS);
    await delivered.watchdog.sweep();
    expect(delivered.fakes.phases.get("A")).toBe("stalled");

    // A later write on the same file is news: this turn's report, which the
    // supervisor settles. The watchdog leaves the run running for it.
    const news = harness(
      [
        spawn("B", "running", HOST, {
          resultFile: RESULT_FILE,
          reportDeliveredAt: 1_000,
        }),
      ],
      { paneState: () => "done", report: { mtime: 1_001 } },
    );
    await news.watchdog.sweep();
    vi.setSystemTime(1_001 + STALL_THRESHOLD_MS * 2);
    await news.watchdog.sweep();
    expect(news.fakes.phases.get("B")).toBe("running");
  });

  it("keeps sweeping when one run's report read or phase save throws", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);
    const readFails = "/tmp/agents/AAAAAAAA/result.md";
    const saveFails = "/tmp/agents/BBBBBBBB/result.md";
    const fine = "/tmp/agents/CCCCCCCC/result.md";
    const runs = [
      spawn(
        "A",
        "running",
        { ...HOST, paneId: "w1:p1" },
        {
          resultFile: readFails,
        },
      ),
      spawn(
        "B",
        "running",
        { ...HOST, paneId: "w1:p2" },
        {
          resultFile: saveFails,
        },
      ),
      spawn(
        "C",
        "running",
        { ...HOST, paneId: "w1:p3" },
        {
          resultFile: fine,
        },
      ),
    ];
    const phases = new Map<string, LivePhase>([
      ["A", "running"],
      ["B", "running"],
      ["C", "running"],
    ]);
    const watchdog = createWatchdog({
      stallThresholdMs: () => STALL_THRESHOLD_MS,
      live: () => runs,
      listPlacements: async () => [
        { paneId: "w1:p1", state: "idle" },
        { paneId: "w1:p2", state: "idle" },
        { paneId: "w1:p3", state: "idle" },
      ],
      readReport: async (resultFile) => {
        if (resultFile === readFails) throw new Error("unreadable file");
        return null;
      },
      setPhase: (id, phase) => {
        if (id === "B") throw new Error("save failed");
        phases.set(id, phase);
      },
      pollingPeriodSeconds: () => 5,
    });

    await watchdog.sweep();
    vi.setSystemTime(1_000 + STALL_THRESHOLD_MS);
    await watchdog.sweep();

    expect(phases.get("A")).toBe("running");
    expect(phases.get("B")).toBe("running");
    expect(phases.get("C")).toBe("stalled");
  });

  it("writes nothing when the watchdog stops while the fleet is read", async () => {
    let release: (() => void) | undefined;
    const setPhase = vi.fn();
    const watchdog = createWatchdog({
      stallThresholdMs: () => STALL_THRESHOLD_MS,
      live: () => [spawn("A")],
      listPlacements: () =>
        new Promise<readonly PlacementRecord[]>((resolve) => {
          release = () => resolve([{ paneId: "w1:p1", state: "blocked" }]);
        }),
      readReport: async () => null,
      setPhase,
      pollingPeriodSeconds: () => 5,
    });

    const swept = watchdog.sweep();
    watchdog.stop();
    release?.();
    await swept;

    expect(setPhase).not.toHaveBeenCalled();
  });

  it("writes nothing when the watchdog stops while a report is read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);
    let reads = 0;
    let resolveRead: ((report: DeliverableReport | null) => void) | undefined;
    const pendingRead = new Promise<DeliverableReport | null>((resolve) => {
      resolveRead = resolve;
    });
    const setPhase = vi.fn();
    const watchdog = createWatchdog({
      stallThresholdMs: () => STALL_THRESHOLD_MS,
      live: () => [spawn("A")],
      listPlacements: async () => [{ paneId: "w1:p1", state: "idle" }],
      readReport: () => (reads++ === 0 ? Promise.resolve(null) : pendingRead),
      setPhase,
      pollingPeriodSeconds: () => 5,
    });

    await watchdog.sweep();
    vi.setSystemTime(1_000 + STALL_THRESHOLD_MS);
    const swept = watchdog.sweep();
    // The run has been quiet past its threshold; the watchdog goes away mid-read.
    watchdog.stop();
    resolveRead?.(null);
    await swept;

    expect(setPhase).not.toHaveBeenCalled();
  });

  it("gives a revived turn its own stall threshold", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);
    let startedAt = STARTED_AT;
    let phase: LivePhase = "running";
    const watchdog = createWatchdog({
      stallThresholdMs: () => STALL_THRESHOLD_MS,
      live: () => [
        spawn("A", phase, HOST, { resultFile: RESULT_FILE }, startedAt),
      ],
      listPlacements: async () => [{ paneId: "w1:p1", state: "idle" }],
      readReport: async () => null,
      setPhase: (_id, reading) => {
        phase = reading;
      },
      pollingPeriodSeconds: () => 5,
    });

    await watchdog.sweep();
    vi.setSystemTime(1_000 + STALL_THRESHOLD_MS);
    await watchdog.sweep();
    expect(phase).toBe("stalled");

    // The run is revived between two sweeps: same id, a new turn's start time.
    startedAt = 1_000 + STALL_THRESHOLD_MS * 3;
    phase = "running";
    vi.setSystemTime(startedAt);
    await watchdog.sweep();
    expect(phase).toBe("running");

    vi.setSystemTime(startedAt + STALL_THRESHOLD_MS);
    await watchdog.sweep();
    expect(phase).toBe("stalled");
  });

  it("forgets the stall threshold of a run that is no longer live", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    let runs = [spawn("A"), spawn("B")];
    const commits: string[] = [];
    const watchdog = createWatchdog({
      stallThresholdMs: () => STALL_THRESHOLD_MS,
      live: () => runs,
      listPlacements: async () => [
        { paneId: "w1:p1", state: "idle" },
        { paneId: "w1:p2", state: "idle" },
      ],
      readReport: async () => null,
      setPhase: (id, phase) => commits.push(`${id}:${phase}`),
      pollingPeriodSeconds: () => 5,
    });

    await watchdog.sweep();
    vi.setSystemTime(STALL_THRESHOLD_MS);
    await watchdog.sweep();
    expect(commits).toEqual(["A:stalled", "B:stalled"]);

    // B leaves the store, and the clock it carried goes with it.
    runs = [spawn("A")];
    vi.setSystemTime(STALL_THRESHOLD_MS * 11);
    await watchdog.sweep();

    // A run reusing B's id starts its own threshold rather than inheriting B's, so
    // it is not called stalled on the very sweep that meets it.
    runs = [spawn("A"), spawn("B")];
    vi.setSystemTime(STALL_THRESHOLD_MS * 11 + 1);
    await watchdog.sweep();

    expect(commits.filter((commit) => commit.startsWith("B:"))).toEqual([
      "B:stalled",
    ]);
  });
});

describe("watchdog scheduling", () => {
  it("sweeps on the configured polling period and keeps going", async () => {
    vi.useFakeTimers();
    const listPlacements = vi.fn(async (): Promise<PlacementRecord[]> => [
      { paneId: "w1:p1", state: "working" },
    ]);
    const watchdog = createWatchdog({
      stallThresholdMs: () => STALL_THRESHOLD_MS,
      live: () => [spawn("A")],
      listPlacements,
      readReport: async () => null,
      setPhase: () => {},
      pollingPeriodSeconds: () => 5,
    });

    watchdog.start();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(listPlacements).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(listPlacements).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(listPlacements).toHaveBeenCalledTimes(2);
    watchdog.stop();
  });

  it("stops sweeping when it is stopped", async () => {
    vi.useFakeTimers();
    const listPlacements = vi.fn(async (): Promise<PlacementRecord[]> => [
      { paneId: "w1:p1", state: "working" },
    ]);
    const watchdog = createWatchdog({
      stallThresholdMs: () => STALL_THRESHOLD_MS,
      live: () => [spawn("A")],
      listPlacements,
      readReport: async () => null,
      setPhase: () => {},
      pollingPeriodSeconds: () => 5,
    });

    watchdog.start();
    await vi.advanceTimersByTimeAsync(5_000);
    watchdog.stop();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(listPlacements).toHaveBeenCalledTimes(1);
  });

  it("picks up a changed polling period before the next sweep", async () => {
    vi.useFakeTimers();
    let seconds = 5;
    const listPlacements = vi.fn(async (): Promise<PlacementRecord[]> => [
      { paneId: "w1:p1", state: "working" },
    ]);
    const watchdog = createWatchdog({
      stallThresholdMs: () => STALL_THRESHOLD_MS,
      live: () => [spawn("A")],
      listPlacements,
      readReport: async () => null,
      setPhase: () => {},
      pollingPeriodSeconds: () => seconds,
    });

    watchdog.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(listPlacements).toHaveBeenCalledTimes(1);

    // The timer already armed keeps the old period; the sweep it fires reads the
    // new one and re-arms at that, so a change lands one sweep later.
    seconds = 1;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(listPlacements).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(listPlacements).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(listPlacements.mock.calls.length).toBeGreaterThanOrEqual(12);
    watchdog.stop();
  });

  it("arms no timer at all while polling is off, and rearming starts it", async () => {
    vi.useFakeTimers();
    let seconds: WatchdogPollingPeriod = WATCHDOG_POLLING_OFF;
    const listPlacements = vi.fn(async (): Promise<PlacementRecord[]> => [
      { paneId: "w1:p1", state: "working" },
    ]);
    const watchdog = createWatchdog({
      stallThresholdMs: () => STALL_THRESHOLD_MS,
      live: () => [spawn("A")],
      listPlacements,
      readReport: async () => null,
      setPhase: () => {},
      pollingPeriodSeconds: () => seconds,
    });

    watchdog.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listPlacements).not.toHaveBeenCalled();

    seconds = 0.5;
    watchdog.rearm();
    await vi.advanceTimersByTimeAsync(500);
    expect(listPlacements).toHaveBeenCalledTimes(1);
    watchdog.stop();
  });

  it("arms no timer while no run has a pane, and starts when one appears", async () => {
    vi.useFakeTimers();
    let runs: LiveAgentSpawn[] = [];
    const listPlacements = vi.fn(async (): Promise<PlacementRecord[]> => [
      { paneId: "w1:p1", state: "working" },
    ]);
    const watchdog = createWatchdog({
      stallThresholdMs: () => STALL_THRESHOLD_MS,
      live: () => runs,
      listPlacements,
      readReport: async () => null,
      setPhase: () => {},
      pollingPeriodSeconds: () => 5,
    });

    watchdog.start();
    await vi.advanceTimersByTimeAsync(60_000);
    // Nothing to read: no timer was armed, so not even the fleet is asked for.
    expect(listPlacements).not.toHaveBeenCalled();

    // A spawn registers before its pane exists: still nothing to read.
    runs = [unrouted("A")];
    watchdog.rearm();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listPlacements).not.toHaveBeenCalled();

    // The pane is placed: the rearm the store triggers starts the sweep.
    runs = [spawn("A")];
    watchdog.rearm();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(listPlacements).toHaveBeenCalledTimes(1);

    // The last run ends: the armed sweep finds nothing and arms no successor.
    runs = [];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(listPlacements).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listPlacements).toHaveBeenCalledTimes(1);
    watchdog.stop();
  });

  it("re-arms on demand, so a lowered period need not wait out the armed timer", async () => {
    vi.useFakeTimers();
    let seconds = 3_600;
    const listPlacements = vi.fn(async (): Promise<PlacementRecord[]> => [
      { paneId: "w1:p1", state: "working" },
    ]);
    const watchdog = createWatchdog({
      stallThresholdMs: () => STALL_THRESHOLD_MS,
      live: () => [spawn("A")],
      listPlacements,
      readReport: async () => null,
      setPhase: () => {},
      pollingPeriodSeconds: () => seconds,
    });

    watchdog.start();
    seconds = 0.5;
    watchdog.rearm();
    await vi.advanceTimersByTimeAsync(500);
    expect(listPlacements).toHaveBeenCalledTimes(1);
    watchdog.stop();
  });

  it("stops polling when rearmed with polling off", async () => {
    vi.useFakeTimers();
    let seconds: WatchdogPollingPeriod = 0.5;
    const listPlacements = vi.fn(async (): Promise<PlacementRecord[]> => [
      { paneId: "w1:p1", state: "working" },
    ]);
    const watchdog = createWatchdog({
      stallThresholdMs: () => STALL_THRESHOLD_MS,
      live: () => [spawn("A")],
      listPlacements,
      readReport: async () => null,
      setPhase: () => {},
      pollingPeriodSeconds: () => seconds,
    });

    watchdog.start();
    await vi.advanceTimersByTimeAsync(500);
    expect(listPlacements).toHaveBeenCalledTimes(1);

    seconds = WATCHDOG_POLLING_OFF;
    watchdog.rearm();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listPlacements).toHaveBeenCalledTimes(1);
    watchdog.stop();
  });
});

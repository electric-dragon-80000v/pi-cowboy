/**
 * run-state.ts — One subagent run's state, and the spawn projections derived from it.
 *
 * The value holds two statuses with plain names. `process` is how far the
 * subagent run itself got; `shell` is what the parent session still does for
 * it. A run that has taken its terminal outcome carries it in `terminal`
 * (the settlement: completed, stopped, or failed). Timestamps ride in as
 * arguments, so this module does no I/O.
 */

import type {
  AgentLaunchState,
  AgentLifecycleState,
  LivePhase,
  StopInitiator,
  WorktreeRetentionReason,
} from "../types.js";

/** The settled arm's shape: a started run, whatever ended it. */
type SettledLifecycleState = Extract<AgentLifecycleState, { phase: "settled" }>;

/** The never-started arm's shape: a run that ended without ever launching. */
type NeverStartedLifecycleState = Extract<
  AgentLifecycleState,
  { phase: "never-started" }
>;

/** Exact projection for a queued session forgotten during parent disposal. */
export const DISPOSE_QUEUED_MESSAGE =
  "Agent manager disposed before the queued agent could start.";

/** How a run ended: a report, an explicit stop, or a launch/start failure. */
type RunTerminal =
  | { kind: "completed"; result: string }
  | { kind: "stopped"; initiator: StopInitiator }
  | { kind: "failed"; error: string };

/** Terminals reachable without the run ever starting: no report can exist. */
type RunNeverStartedTerminal =
  | { kind: "stopped"; initiator: StopInitiator }
  | { kind: "failed"; error: string };

/**
 * Where the current turn's work came from. A turn assigned by a launch or a
 * steer owns its outcome; a turn the sweep resumed after a settlement only
 * continues that settlement, so a quiet end restores the outcome it resumed
 * instead of declaring the turn stalled.
 */
type TurnOrigin =
  | { kind: "assigned" }
  | { kind: "continued"; terminal: RunTerminal; completedAt: number };

/**
 * How far the subagent run itself got. An active run also says which live
 * phase it is in: one `active` kind refined by a field, so the nine
 * transitions that test the process kind never have to decide what a steer,
 * a report or a stop does to a blocked run.
 */
type ProcessStatus =
  | { kind: "queued"; queuedAt: number }
  | { kind: "launching"; queuedAt: number; startedAt: number }
  | {
      kind: "active";
      queuedAt: number;
      startedAt: number;
      phase: LivePhase;
      turn: TurnOrigin;
    }
  | {
      kind: "settling";
      queuedAt: number;
      startedAt: number;
      terminal: RunTerminal;
      completedAt: number;
    }
  | {
      kind: "settled";
      queuedAt: number;
      started: false;
      terminal: RunNeverStartedTerminal;
      completedAt: number;
    }
  | {
      kind: "settled";
      queuedAt: number;
      startedAt: number;
      started: true;
      terminal: RunTerminal;
      completedAt: number;
    };

/** Process statuses with a live process behind them. */
type LiveProcessStatus = Extract<
  ProcessStatus,
  { kind: "launching" | "active" }
>;

/**
 * What the parent session still does for the run. `held` is normal tracking
 * next to any process. `disposed` is a discarded parent (gate opened, poll
 * abandoned, pane left alive) next to a still-live process only. `dropped`
 * is a discarded session holding the frozen lifecycle, so dropping never
 * rewrites it — a drop mid-settle cannot move a settled lifecycle backwards.
 */
export type RunState =
  | { process: ProcessStatus; shell: "held" }
  | { process: LiveProcessStatus; shell: "disposed" }
  | { shell: "dropped"; lifecycle: AgentLifecycleState };

/** A no-op transition returns its input, so callers can tell it did nothing. */
function unchanged(state: RunState): RunState {
  return state;
}

/** The initial state for a spawn queued at the given time. */
export function createRun(queuedAt: number): RunState {
  return {
    process: { kind: "queued", queuedAt },
    shell: "held",
  };
}

/** queued -> launching. Anything else is already underway or over. */
export function startRun(state: RunState, startedAt: number): RunState {
  if (state.shell !== "held" || state.process.kind !== "queued")
    return unchanged(state);
  return {
    process: {
      kind: "launching",
      queuedAt: state.process.queuedAt,
      startedAt,
    },
    shell: state.shell,
  };
}

/**
 * launching -> active. A disposal in flight stays a disposal: the process
 * moves but the gate stays open and the poll stays abandoned.
 */
export function activateRun(state: RunState): RunState {
  if (state.shell === "dropped") return unchanged(state);
  if (state.process.kind !== "launching") return unchanged(state);
  return {
    process: {
      kind: "active",
      queuedAt: state.process.queuedAt,
      startedAt: state.process.startedAt,
      phase: "running",
      turn: { kind: "assigned" },
    },
    shell: state.shell,
  };
}

/**
 * The watchdog's reading of a run. Only an active process carries a live
 * phase: a queued run has no pane to read, and a stalled reading never moves
 * a settled run. A settled run takes a new turn on a live reading the sweep
 * reports after seeing its pane quiet; the settlement it leaves stays on the
 * turn so a quiet end can restore it instead of stalling that turn. A reading
 * the run already has is a no-op, so a sweep that finds nothing new commits
 * nothing.
 */
export function observeRunPhase(state: RunState, phase: LivePhase): RunState {
  if (state.shell === "dropped") return unchanged(state);
  if (state.process.kind === "settled") {
    if (!state.process.started || phase === "stalled") return unchanged(state);
    return {
      process: {
        kind: "active",
        queuedAt: state.process.queuedAt,
        startedAt: state.process.startedAt,
        phase,
        turn: {
          kind: "continued",
          terminal: state.process.terminal,
          completedAt: state.process.completedAt,
        },
      },
      shell: state.shell,
    };
  }
  if (state.process.kind !== "active") return unchanged(state);
  if (state.process.phase === phase) return unchanged(state);
  // A continued turn keeps its carried settlement while it is live, so a later
  // report is still processed as a follow-up/revised completion. A stall is an
  // observed live phase like any other, not a restoration of the settlement.
  return {
    process: { ...state.process, phase },
    shell: state.shell,
  };
}

/** queued -> settled stopped, never started: the queue entry is cancelled. */
export function abortQueuedRun(
  state: RunState,
  initiator: StopInitiator,
  completedAt: number,
): RunState {
  if (state.shell !== "held" || state.process.kind !== "queued")
    return unchanged(state);
  return {
    process: {
      kind: "settled",
      queuedAt: state.process.queuedAt,
      started: false,
      terminal: { kind: "stopped", initiator },
      completedAt,
    },
    shell: state.shell,
  };
}

/**
 * A start that never became a run. Queued stays never-started; launching keeps
 * its start time, since the slot was taken and the launch was attempted.
 */
export function failStart(
  state: RunState,
  error: string,
  completedAt: number,
): RunState {
  if (state.shell !== "held") return unchanged(state);
  if (state.process.kind === "queued")
    return {
      process: {
        kind: "settled",
        queuedAt: state.process.queuedAt,
        started: false,
        terminal: { kind: "failed", error },
        completedAt,
      },
      shell: state.shell,
    };
  if (state.process.kind === "launching")
    return {
      process: {
        kind: "settled",
        queuedAt: state.process.queuedAt,
        startedAt: state.process.startedAt,
        started: true,
        terminal: { kind: "failed", error },
        completedAt,
      },
      shell: state.shell,
    };
  return unchanged(state);
}

/**
 * A live process takes its terminal and enters the settle pass. The outcome
 * ends a disposal: shell returns to held so the settlement reports normally.
 * A started run already at rest settles again when its deliverable is
 * rewritten; only the report that rewrote it can do that.
 */
export function enterSettling(
  state: RunState,
  terminal: RunTerminal,
  completedAt: number,
): RunState {
  if (state.shell === "dropped") return unchanged(state);
  if (state.process.kind === "settled") {
    if (!state.process.started || terminal.kind !== "completed")
      return unchanged(state);
  } else if (
    state.process.kind !== "launching" &&
    state.process.kind !== "active"
  ) {
    return unchanged(state);
  }
  return {
    process: {
      kind: "settling",
      queuedAt: state.process.queuedAt,
      startedAt: state.process.startedAt,
      terminal,
      completedAt,
    },
    shell: "held",
  };
}

/** The settle pass ran its effects; the terminal it carried is the outcome. */
export function finishSettling(state: RunState): RunState {
  if (state.shell !== "held" || state.process.kind !== "settling")
    return unchanged(state);
  return {
    process: {
      kind: "settled",
      queuedAt: state.process.queuedAt,
      startedAt: state.process.startedAt,
      started: true,
      terminal: state.process.terminal,
      completedAt: state.process.completedAt,
    },
    shell: state.shell,
  };
}

/**
 * A settled run hands over to the next run, launched under its replacement
 * harness in the same environment. The queue time is not re-earned; the
 * terminal does not survive, because the next run settles on its own report.
 * Any other state is already underway or over, and is left untouched.
 */
export function handoverRun(state: RunState, startedAt: number): RunState {
  if (state.shell !== "held" || state.process.kind !== "settled")
    return unchanged(state);
  return {
    process: {
      kind: "launching",
      queuedAt: state.process.queuedAt,
      startedAt,
    },
    shell: state.shell,
  };
}

/**
 * A delivered steer returns a settling or settled run to active with a fresh
 * start time. The terminal — decided or carried — does not survive: the
 * revived run settles again on its own report. Settling revives too, since a
 * steer can land while the settle pass still awaits its probes.
 */
export function reviveRun(state: RunState, startedAt: number): RunState {
  if (state.shell !== "held") return unchanged(state);
  if (state.process.kind !== "settling" && state.process.kind !== "settled")
    return unchanged(state);
  return {
    process: {
      kind: "active",
      queuedAt: state.process.queuedAt,
      startedAt,
      phase: "running",
      turn: { kind: "assigned" },
    },
    shell: state.shell,
  };
}

/**
 * The run a recorded lifecycle stands for. Every spawn a session adopts came
 * from a record, so this is the one way an adopted session finds its state: an
 * in-flight run starts active, and an ended one starts with the outcome the
 * record carries.
 *
 * A recorded live phase restores as itself: it is the last observation the
 * previous process made, and the watch replaces it with the first reading the
 * new one takes.
 *
 * A started run has no recorded queue time, so its start stands in for one —
 * that field is only read on the never-started arm.
 */
export function restoreRun(
  lifecycle: AgentLifecycleState,
): RunState | undefined {
  switch (lifecycle.phase) {
    case "queued":
      return createRun(lifecycle.queuedAt);
    case "running":
    case "blocked":
    case "stalled":
      // The run was in flight before this session met it, so it is active from
      // its first moment and nothing here waits on a launch.
      return {
        process: {
          kind: "active",
          queuedAt: lifecycle.startedAt,
          startedAt: lifecycle.startedAt,
          phase: lifecycle.phase,
          turn: { kind: "assigned" },
        },
        shell: "held",
      };
    case "settled": {
      const terminal: RunTerminal =
        lifecycle.status === "completed"
          ? { kind: "completed", result: lifecycle.result }
          : lifecycle.status === "error"
            ? { kind: "failed", error: lifecycle.error }
            : { kind: "stopped", initiator: lifecycle.stop.initiator };
      return {
        process: {
          kind: "settled",
          queuedAt: lifecycle.startedAt,
          startedAt: lifecycle.startedAt,
          started: true,
          terminal,
          completedAt: lifecycle.completedAt,
        },
        shell: "held",
      };
    }
    case "never-started": {
      const terminal: RunNeverStartedTerminal =
        lifecycle.status === "error"
          ? { kind: "failed", error: lifecycle.error }
          : { kind: "stopped", initiator: lifecycle.stop.initiator };
      return {
        process: {
          kind: "settled",
          queuedAt: lifecycle.queuedAt,
          started: false,
          terminal,
          completedAt: lifecycle.completedAt,
        },
        shell: "held",
      };
    }
  }
}

/** A queued run the parent discarded never started; its error says so. */
export function disposeQueuedRun(
  state: RunState,
  completedAt: number,
): RunState {
  if (state.shell !== "held" || state.process.kind !== "queued")
    return unchanged(state);
  return {
    process: {
      kind: "settled",
      queuedAt: state.process.queuedAt,
      started: false,
      terminal: { kind: "failed", error: DISPOSE_QUEUED_MESSAGE },
      completedAt,
    },
    shell: state.shell,
  };
}

/**
 * A live run the parent discarded keeps running under a disposal: the gate is
 * open and the poll is abandoned, but the pane and process survive.
 */
export function disposeLiveRun(state: RunState): RunState {
  if (state.shell !== "held") return unchanged(state);
  if (state.process.kind !== "launching" && state.process.kind !== "active")
    return unchanged(state);
  return {
    process: state.process,
    shell: "disposed",
  };
}

/**
 * A discarded session keeps the lifecycle it had: dropping snapshots the
 * projection instead of deriving a new one.
 */
export function dropRun(state: RunState, artifacts: RunArtifacts): RunState {
  if (state.shell === "dropped") return unchanged(state);
  return { shell: "dropped", lifecycle: projectLifecycle(state, artifacts) };
}

/**
 * What the session holds for the run and the projection reads: the launch the
 * run produced, and why its owned worktree was kept. Both outlive the process
 * (a revive resumes the launch) so they ride the lifecycle rather than a
 * second projection that would have to be kept in step with it.
 */
export interface RunArtifacts {
  launch?: AgentLaunchState;
  retention?: WorktreeRetentionReason;
}

/** A launched run's settled projection: its terminal, plus what the launch and the settle pass left behind. */
function settledStartedOutcome(
  startedAt: number,
  terminal: RunTerminal,
  completedAt: number,
  { launch, retention }: RunArtifacts,
): SettledLifecycleState {
  const shared = {
    phase: "settled" as const,
    startedAt,
    ...(launch === undefined ? {} : { launch }),
    ...(retention === undefined ? {} : { worktreeRetentionReason: retention }),
  };
  switch (terminal.kind) {
    case "completed":
      return {
        ...shared,
        status: "completed",
        result: terminal.result,
        completedAt,
      };
    case "failed":
      return { ...shared, status: "error", error: terminal.error, completedAt };
    case "stopped":
      return {
        ...shared,
        status: "stopped",
        completedAt,
        stop: { initiator: terminal.initiator },
      };
  }
}

/** A run that ended before launching: its terminal, and the queue time it never left. A never-launched run holds no launch. */
function settledNeverStartedOutcome(
  queuedAt: number,
  terminal: RunNeverStartedTerminal,
  completedAt: number,
  { retention }: RunArtifacts,
): NeverStartedLifecycleState {
  const shared = {
    phase: "never-started" as const,
    queuedAt,
    ...(retention === undefined ? {} : { worktreeRetentionReason: retention }),
  };
  switch (terminal.kind) {
    case "failed":
      return { ...shared, status: "error", error: terminal.error, completedAt };
    case "stopped":
      return {
        ...shared,
        status: "stopped",
        completedAt,
        stop: { initiator: terminal.initiator },
      };
  }
}

function projectProcess(
  process: ProcessStatus,
  artifacts: RunArtifacts,
): AgentLifecycleState {
  switch (process.kind) {
    case "queued":
      return { phase: "queued", queuedAt: process.queuedAt };
    case "launching":
      return {
        phase: "running",
        startedAt: process.startedAt,
        ...(artifacts.launch === undefined ? {} : { launch: artifacts.launch }),
      };
    case "active":
      return {
        phase: process.phase,
        startedAt: process.startedAt,
        ...(artifacts.launch === undefined ? {} : { launch: artifacts.launch }),
      };
    case "settling":
      return settledStartedOutcome(
        process.startedAt,
        process.terminal,
        process.completedAt,
        artifacts,
      );
    case "settled":
      return process.started
        ? settledStartedOutcome(
            process.startedAt,
            process.terminal,
            process.completedAt,
            artifacts,
          )
        : settledNeverStartedOutcome(
            process.queuedAt,
            process.terminal,
            process.completedAt,
            artifacts,
          );
  }
}

/**
 * The one derivation of the spawn's lifecycle from the run. A settling process
 * already projects settled — the run is not settled until the pass ends, but
 * its outcome is decided. A disposal projects its live process; a drop returns
 * the frozen lifecycle it stored.
 */
export function projectLifecycle(
  state: RunState,
  artifacts: RunArtifacts,
): AgentLifecycleState {
  if (state.shell === "dropped") return state.lifecycle;
  return projectProcess(state.process, artifacts);
}

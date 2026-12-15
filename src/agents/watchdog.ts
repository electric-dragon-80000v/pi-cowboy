/**
 * watchdog.ts — the sweep that keeps every live run's phase current.
 *
 * Nothing else in the extension reads the pane of a run that is not settling.
 * The sweep reads every live run, foreground or background, and every settled
 * run whose process is still supervised, since the phase belongs to the run and
 * not to whoever is waiting for it. It reads the whole
 * fleet of panes in one multiplexer call and writes what it saw back through
 * the run state. It never steers, stops or starts anything.
 *
 * It is the only producer of `blocked` and `stalled`. It never answers
 * `error`, even when the multiplexer reports one: a failed turn is a turn that
 * ended, so it starts the quiet the stall threshold measures, and the terminal
 * stays the settle path's to record. The process is still in the pane, and a
 * later turn can still write the report.
 *
 * An unreadable pane is never evidence. A pane that reports `unknown`, a run
 * whose pane the fleet does not list, and a fleet read that throws all leave
 * the phase as it was, so a working run is never turned into a stalled one.
 */

import type { DeliverableReport } from "../subagent/deliverable.js";
import type { AgentLaunchState, LivePhase, SweptAgentSpawn } from "../types.js";
import { createLogger } from "../logger.js";
import { errorMessage } from "../utils.js";
import {
  WATCHDOG_POLLING_OFF,
  type WatchdogPollingPeriod,
} from "../config/watchdog-polling.js";
import type {
  AgentHostRef,
  HostObservation,
  PlacementRecord,
} from "./agent-host.js";
import { isUndeliveredReport } from "./result-reconciliation.js";

const log = createLogger("watchdog");

/** Seconds between sweeps unless `agent.watchdogInterval` says otherwise. */
export const DEFAULT_WATCHDOG_POLLING_PERIOD_SECONDS = 5;

/** The stall threshold's default: 60 seconds of quiet. */
export const DEFAULT_STALL_THRESHOLD_SECONDS = 60;

/** That default in the unit a sweep compares with. */
export const STALL_THRESHOLD_MS = DEFAULT_STALL_THRESHOLD_SECONDS * 1_000;

/**
 * What one pane observation means for the sweep: the run is alive, it is quiet,
 * or the observation is no reading at all. Every state is classified here once,
 * so a new multiplexer word cannot be alive in one place and quiet in another.
 */
export type PaneReading = "alive" | "quiet" | "unreadable";

export function paneReading(state: HostObservation["state"]): PaneReading {
  switch (state) {
    case "working":
    case "blocked":
      return "alive";
    case "idle":
    case "done":
    case "error":
      return "quiet";
    case "unknown":
    case "unparseable":
      return "unreadable";
  }
}

/** What one pane observation says the run's phase is, or that it says nothing. */
export type WatchdogReading =
  | { readonly kind: "phase"; readonly phase: LivePhase }
  | { readonly kind: "leave" };

/**
 * The phase one observation implies. `done` and `idle` both mean quiet; whether
 * a person has looked at the pane does not matter here. A report the parent has
 * not been shown outranks the quiet either way, because that report is this
 * turn's deliverable and settling the run is the supervisor's job. A report the
 * parent already has does not stop the clock: the turn that wrote it ended, and
 * the silence since is what the stall threshold measures.
 *
 * The threshold is measured from the last time a sweep saw the run alive, never
 * from launch, so a run that works for a long time and then stops gets the same
 * protection as one that has not started yet.
 */
export function nextPhase(
  state: HostObservation["state"],
  hasUnseenReport: boolean,
  quietForMs: number,
  stallThresholdMs: number,
): WatchdogReading {
  switch (state) {
    case "working":
      return { kind: "phase", phase: "running" };
    case "blocked":
      return { kind: "phase", phase: "blocked" };
    case "idle":
    case "done":
    case "error":
      if (hasUnseenReport) return { kind: "phase", phase: "running" };
      return {
        kind: "phase",
        phase: quietForMs >= stallThresholdMs ? "stalled" : "running",
      };
    case "unknown":
    case "unparseable":
      return { kind: "leave" };
  }
}

export interface WatchdogDeps {
  /**
   * Every run whose process is active: a live run, or a settled one still
   * supervised. A run still launching has a pane but no turn yet, and is left
   * to its launch.
   */
  live(): readonly SweptAgentSpawn[];
  /**
   * Every placement the multiplexer reports, read once for the whole fleet, so
   * a sweep costs one call whatever the number of runs. A throw means the fleet
   * is unreadable, never empty.
   */
  listPlacements(): Promise<readonly PlacementRecord[]>;
  /** The run's report, or null while it holds no words. */
  readReport(resultFile: string): Promise<DeliverableReport | null>;
  /**
   * Apply a sweep's reading to one run. A run that is not active takes none,
   * except a settled run the sweep read alive after seeing its pane quiet.
   */
  setPhase(spawnId: string, phase: LivePhase): void;
  /** Seconds between sweeps, or the off value. Read each time the timer is armed. */
  pollingPeriodSeconds(): WatchdogPollingPeriod;
  /**
   * The silence a stall is declared after. Read each sweep, so a new threshold
   * applies to runs already being watched.
   */
  stallThresholdMs(): number;
}

export interface Watchdog {
  /** One poll: observe every live run and commit the phase it is in. */
  sweep(): Promise<void>;
  /** Begin sweeping. */
  start(): void;
  stop(): void;
  /** Re-read the interval now, instead of when the armed timer fires. */
  rearm(): void;
}

/** The launch a run carries, or undefined before it placed a result file. */
function launchOf(spawn: SweptAgentSpawn): AgentLaunchState | undefined {
  const { lifecycle } = spawn;
  return "launch" in lifecycle ? lifecycle.launch : undefined;
}

/**
 * When a turn's quiet began, with the turn it belongs to. A revive and a
 * handover keep the id and stamp a new start time, so the start time is what
 * tells one turn from the turn it replaced.
 */
interface QuietStart {
  readonly startedAt: number;
  readonly at: number;
}

export function createWatchdog(deps: WatchdogDeps): Watchdog {
  /**
   * When each live run was last seen working, or when a sweep first saw a turn
   * it had not seen before. Keyed by id and forgotten with the run, so the
   * table never grows. For a settled run, a start time at or after the
   * settlement means its quiet pane was seen after the settlement.
   */
  const lastWorking = new Map<string, QuietStart>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = true;
  /**
   * Bumped by `stop()`. A sweep reads the multiplexer and the report files
   * asynchronously and can outlive the watchdog that started it, so the epoch
   * it began under keeps it from writing into whatever session replaced the one
   * it swept for.
   */
  let epoch = 0;

  /**
   * Whether the run's file holds a report the parent has not been shown yet.
   * The file outlives the turn that wrote it, so words alone prove nothing: a
   * delivered report belongs to an earlier turn, and reading it as this turn's
   * would hide every silence that follows a delivery.
   */
  const reportIsNews = async (spawn: SweptAgentSpawn): Promise<boolean> => {
    const launch = launchOf(spawn);
    if (launch === undefined) return false;
    const report = await deps.readReport(launch.resultFile);
    return report !== null && isUndeliveredReport(launch, report);
  };

  const sweepRun = async (
    spawn: SweptAgentSpawn,
    state: HostObservation["state"],
    at: number,
    runEpoch: number,
  ): Promise<void> => {
    const seen = paneReading(state);
    // A pane the multiplexer cannot read is not evidence of anything.
    if (seen === "unreadable") return;
    const thresholdMs = deps.stallThresholdMs();
    // A settled run has already delivered its result, so its silence is not a
    // stall: it is at rest. A pane that is still alive right after the
    // settlement belongs to the turn that settled it — the agent may still be
    // typing or rewriting its report. Its quiet clock starts at the first
    // quiet reading after the settlement, and an alive reading after that is
    // a new turn.
    if (spawn.lifecycle.phase === "settled") {
      const { startedAt, completedAt } = spawn.lifecycle;
      const quiet = lastWorking.get(spawn.id);
      const quietAfterSettle =
        quiet !== undefined &&
        quiet.startedAt === startedAt &&
        quiet.at >= completedAt;
      if (seen === "quiet") {
        if (!quietAfterSettle) lastWorking.set(spawn.id, { startedAt, at });
        return;
      }
      if (!quietAfterSettle) return;
      lastWorking.delete(spawn.id);
      const reading = nextPhase(state, false, 0, thresholdMs);
      if (epoch !== runEpoch) return;
      if (reading.kind === "phase") deps.setPhase(spawn.id, reading.phase);
      return;
    }
    // A turn the sweep has not seen before — a first sight, or a run revived or
    // handed over — starts its own threshold, so the turn it replaced cannot
    // spend it. A run seen alive restarts it, so the silence after an answer
    // gets its own threshold instead of the block's having spent it.
    const startedAt = spawn.lifecycle.startedAt;
    const quietStart = lastWorking.get(spawn.id);
    if (quietStart?.startedAt !== startedAt || seen === "alive") {
      // A restored record that already says stalled was quiet for a whole
      // threshold before this process existed, so its clock starts spent and
      // the first sweep keeps that reading instead of holding the same silence
      // for another threshold as if it were new.
      const quietSince =
        seen !== "alive" && spawn.lifecycle.phase === "stalled"
          ? at - thresholdMs
          : at;
      lastWorking.set(spawn.id, { startedAt, at: quietSince });
    }
    const reading = nextPhase(
      state,
      seen === "quiet" ? await reportIsNews(spawn) : false,
      at - (lastWorking.get(spawn.id)?.at ?? at),
      thresholdMs,
    );
    // The watchdog may have stopped while the report was read; a sweep that
    // outlived it writes nothing.
    if (epoch !== runEpoch) return;
    // A reading the run already has is not news: nothing is committed, so the
    // journal stays quiet between state changes.
    if (reading.kind === "phase" && spawn.lifecycle.phase !== reading.phase) {
      deps.setPhase(spawn.id, reading.phase);
    }
  };

  /**
   * One run's sweep, guarded: a read or a save that throws is that run's missed
   * observation, never the rest of the sweep's.
   */
  const sweepOne = async (
    spawn: SweptAgentSpawn,
    state: HostObservation["state"],
    at: number,
    runEpoch: number,
  ): Promise<void> => {
    try {
      await sweepRun(spawn, state, at, runEpoch);
    } catch (error) {
      log.warn("sweep of one run failed", {
        spawnId: spawn.id,
        detail: errorMessage(error),
      });
    }
  };

  /**
   * The live runs a sweep can read. A run that has not placed its pane yet has
   * nothing to observe, so it is neither read nor a reason to poll. The schedule
   * and the sweep both use this definition.
   */
  const readableRuns = (): readonly {
    spawn: SweptAgentSpawn;
    ref: AgentHostRef;
  }[] =>
    deps.live().flatMap((spawn) => {
      const ref = spawn.execution.host;
      return ref === undefined ? [] : [{ spawn, ref }];
    });

  const sweep = async (): Promise<void> => {
    const runEpoch = epoch;
    const at = Date.now();
    // Only a run that names a pane can be read. With none there is nothing to
    // watch, and the multiplexer is not called.
    const runs = readableRuns();
    if (runs.length === 0) {
      lastWorking.clear();
      return;
    }
    let panes: ReadonlyMap<string, HostObservation["state"]>;
    try {
      panes = new Map(
        (await deps.listPlacements()).map((record) => [
          record.paneId,
          record.state,
        ]),
      );
    } catch (error) {
      // The fleet is unreadable as a whole, so no run is judged and none is
      // treated as gone. The next sweep reads again.
      log.warn("fleet read failed", { detail: errorMessage(error) });
      return;
    }
    // A stop while the fleet was read ends this sweep: its reader is gone.
    if (epoch !== runEpoch) return;
    const live = new Set<string>();
    for (const { spawn, ref } of runs) {
      if (epoch !== runEpoch) return;
      live.add(spawn.id);
      // A pane the multiplexer does not list is one the extension cannot read.
      const state = panes.get(ref.paneId);
      if (state === undefined) continue;
      await sweepOne(spawn, state, at, runEpoch);
    }
    // A run that is no longer live has no quiet start to remember.
    for (const id of lastWorking.keys()) {
      if (!live.has(id)) lastWorking.delete(id);
    }
  };

  const schedule = (): void => {
    if (stopped) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    const seconds = deps.pollingPeriodSeconds();
    // Polling is off, so no timer is armed and no pane is read.
    if (seconds === WATCHDOG_POLLING_OFF) return;
    // Nothing to watch: no timer is armed, so an idle session never wakes. A
    // spawn appearing or changing phase re-arms this through the store, which
    // the shell binds to `rearm`.
    if (readableRuns().length === 0) return;
    timer = setTimeout(() => void tick(), seconds * 1_000);
    // A sweep never holds the process open.
    timer.unref();
  };

  const tick = async (): Promise<void> => {
    try {
      await sweep();
    } catch (error) {
      // One failed sweep is one missed observation; the next one reads again.
      log.warn("sweep failed", { detail: errorMessage(error) });
    }
    schedule();
  };

  return {
    sweep,
    start(): void {
      if (!stopped) return;
      stopped = false;
      schedule();
    },
    stop(): void {
      stopped = true;
      epoch += 1;
      // A session's quiet starts are its own: the next one starts its clock.
      lastWorking.clear();
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
    rearm(): void {
      if (stopped) return;
      schedule();
    },
  };
}

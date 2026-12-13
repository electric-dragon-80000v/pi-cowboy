/**
 * watchdog-launch.ts — the watchdog's binding to the shell's session state.
 *
 * The sweep itself is shell-free (see agents/watchdog.ts). This is the one
 * place that names the store, the session's manager and the multiplexer's host
 * on its behalf. The watchdog is built with the shell and started and stopped
 * by the session lifecycle, so every dependency reads the current session
 * instead of capturing one.
 */

import { createWatchdog, type Watchdog } from "./agents/watchdog.js";
import type { AgentManager } from "./agents/agent-manager.js";
import type { ExecutionRuntime } from "./agents/execution-runtime.js";
import type { ConfigStore } from "./config/config-store.js";
import { FileDeliverable } from "./subagent/deliverable.js";

/**
 * The shell state a sweep reads through; every field is read when a sweep needs
 * it. A sweep only runs between a session start and its shutdown, which is when
 * these reads have a session to answer for.
 */
export interface WatchdogSession {
  readonly manager: () => AgentManager;
  readonly store: () => ConfigStore;
  readonly runtime: () => ExecutionRuntime;
}

export function createSessionWatchdog(session: WatchdogSession): Watchdog {
  return createWatchdog({
    // A run still launching has a pane but no turn to watch yet, so its setup
    // time must not spend the stall threshold the turn will need. A settled run
    // whose process is still supervised is swept too: a new turn can start after
    // it delivers.
    live: () => session.manager().watchedAgents(),
    listPlacements: () => session.runtime().placements.listPlacements(),
    readReport: (resultFile) =>
      new FileDeliverable(resultFile).readDeliverable(),
    setPhase: (id, phase) => session.manager().applyObservedPhase(id, phase),
    pollingPeriodSeconds: () => session.store().agent.watchdogInterval,
    stallThresholdMs: () => session.store().agent.stallThreshold * 1_000,
  });
}

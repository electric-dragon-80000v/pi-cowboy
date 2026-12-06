/**
 * events.ts — session lifecycle wiring.
 * session_start loads the config, brings the session runtime up (plugins included),
 * and — when a multiplexer can host the process — scans the templates, wires the
 * manager + coordinator, then puts the active set and the presence marker in line
 * with the switch; the tool_call listener injects resolved models.
 */

import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";
import { agentDir, projectDirName } from "./paths.js";
import {
  registerAgents,
  setAgentScanDirs,
  scanAndMerge,
} from "./templates/agents/agent-types.js";
import {
  registerOrchestrators,
  setOrchestratorScanDirs,
  scanAndMergeOrchestrators,
} from "./templates/orchestrators/orchestrator-types.js";
import {
  AgentManager,
  createAgentManagerTransport,
} from "./agents/agent-manager.js";
import type { ExecutionRuntime } from "./agents/execution-runtime.js";
import { ConcurrencyPools } from "./concurrency-pools.js";
import { ACTIVE_AGENT_PHASES } from "./types.js";
import { SpawnCoordinator } from "./spawn/spawn-coordinator.js";
import { toolCallListener } from "./agents/tool-execution.js";
import { activateExtension, deactivateExtension } from "./registration.js";
import { startCowSupportProbe } from "./cow-support-launch.js";
import { type LoadedPlugins } from "./plugin/loader.js";
import {
  startSessionRuntime,
  type SessionSpawnJournal,
} from "./session-runtime.js";
import { isExtensionEnabled } from "./extension-toggle.js";
import { hideExtensionIndicator } from "./ui/indicator.js";
import {
  createSessionTemplates,
  getIndicatorMount,
  getManagerOrNull,
  getCoordinatorOrNull,
  getRuntime,
  getStore,
  setSessionCtx,
  setManager,
  setCoordinator,
  setRuntime,
  setSessionTemplates,
} from "./shell.js";

/**
 * Wire the fleet controller and the spawn coordinator from the session's one
 * runtime: the manager's transport is built from it (see
 * createAgentManagerTransport), so a spawn reuses the multiplexer's host, view and
 * pane instead of building a second multiplexer per call. Idempotent — safe to call
 * on every session_start.
 */
function wireManagerAndCoordinator(runtime: ExecutionRuntime): void {
  if (!getManagerOrNull()) {
    const newManager = new AgentManager(
      new ConcurrencyPools(getStore().concurrency),
      createAgentManagerTransport(runtime),
    );
    setManager(newManager);
    // Config side-effect target: concurrency setters call setConcurrency.
    getStore().setDeps({ manager: newManager });

    const coordinator = new SpawnCoordinator(newManager);
    setCoordinator(coordinator);

    newManager.setOnComplete((spawn) => {
      coordinator.onAgentComplete(spawn);
    });
    newManager.setOnFollowUp((spawn, deliverable) => {
      coordinator.onAgentFollowUp(spawn, deliverable);
    });
  }
}

async function scanAndRegisterAgents(ctx: ExtensionContext): Promise<void> {
  const agentDirPath = agentDir();
  const userAgentDir = path.join(agentDirPath, "agents");
  const projectTrusted = ctx.isProjectTrusted();
  const sharedAgentDir = projectTrusted
    ? path.join(ctx.cwd, ".agents", "agents")
    : "";
  const projectAgentDir = projectTrusted
    ? path.join(ctx.cwd, projectDirName(), "agents")
    : "";

  // Scan dirs persist for on-demand discovery later in the session.
  setAgentScanDirs(userAgentDir, projectAgentDir, sharedAgentDir);

  const disableDefaults = getStore().agent.disableDefaultAgents;

  const scanned = await scanAndMerge({
    disableDefaultAgents: disableDefaults,
    // The sink makes skipped malformed files visible.
    notify: (message, kind) => {
      ctx.ui.notify(message, kind);
    },
    // A registered name, or a template file used when that name registers nothing.
    configured: getStore().agent.defaultAgentType,
  });

  registerAgents(scanned.merged, {
    disableDefaultAgents: disableDefaults,
    fallback: scanned.fallback,
  });
}

async function scanAndRegisterOrchestrators(
  ctx: ExtensionContext,
): Promise<void> {
  const agentDirPath = agentDir();
  const userOrchestratorDir = path.join(agentDirPath, "orchestrators");
  const projectTrusted = ctx.isProjectTrusted();
  const sharedOrchestratorDir = projectTrusted
    ? path.join(ctx.cwd, ".agents", "orchestrators")
    : "";
  const projectOrchestratorDir = projectTrusted
    ? path.join(ctx.cwd, projectDirName(), "orchestrators")
    : "";

  // Scan dirs persist for on-demand discovery later in the session.
  setOrchestratorScanDirs(
    userOrchestratorDir,
    projectOrchestratorDir,
    sharedOrchestratorDir,
  );

  const scanned = await scanAndMergeOrchestrators({
    // The sink makes skipped malformed files visible.
    notify: (message, kind) => {
      ctx.ui.notify(message, kind);
    },
    // A registered name, or a template file used when that name registers nothing.
    configured: getStore().agent.defaultOrchestrator,
  });

  registerOrchestrators(scanned.merged, { fallback: scanned.fallback });
}

/**
 * Config: everything the runtime needs to resolve the session's plugins and its
 * multiplexer. The template scans wait for the host decision (see
 * session_start), and the manager is wired later still (see
 * wireManagerAndCoordinator).
 */
async function loadSessionConfig(ctx: ExtensionContext): Promise<void> {
  // Fresh registries before the scan: a session never serves the templates registered by the session it replaced.
  setSessionTemplates(createSessionTemplates());
  // Mirrors the agents scan-dir trust gate.
  const projectDir = ctx.isProjectTrusted()
    ? path.join(ctx.cwd, projectDirName())
    : undefined;
  // The session's first read of the config files: the project layer is only
  // read once the trust gate above has decided which directory it is.
  getStore().setProjectDir(projectDir);
  getStore().reload();
}

/** Scan the agent and orchestrator templates a hosted session offers. */
async function scanSessionTemplates(ctx: ExtensionContext): Promise<void> {
  await scanAndRegisterAgents(ctx);
  await scanAndRegisterOrchestrators(ctx);
}

export function setupEventListeners(pi: ExtensionAPI): void {
  pi.on("tool_call", toolCallListener);

  // The one plugin load of this process; disposed and forgotten at shutdown so a
  // later session re-imports it.
  let plugins: LoadedPlugins | null = null;
  // The spawn store's session mirror, taken down with the session that bound it.
  let journal: SessionSpawnJournal | null = null;

  pi.on("session_start", async (_event: unknown, ctx: ExtensionContext) => {
    setSessionCtx(ctx);
    await loadSessionConfig(ctx);
    // Plugins, the configured multiplexer, and the harness probe — in the order the
    // runtime depends on (see session-runtime.ts).
    const boot = await startSessionRuntime(pi, ctx);
    plugins = boot.plugins;
    if (boot.kind === "hosted") journal = boot.journal;
    if (boot.kind === "unhosted") {
      // Nothing here can launch a pane: leave the registered tools inactive. The
      // template scans and the probes would only describe work this session
      // cannot do. A session whose switch is off is the user's own decision, so
      // the reason is only worth saying while the extension would otherwise run.
      deactivateExtension(ctx.ui);
      if (ctx.hasUI && isExtensionEnabled()) {
        ctx.ui.notify(boot.reason, "warning");
      }
      return;
    }
    // The templates a hosted session offers; the scans wait for the host decision
    // so a session that can launch no agent reads nothing for one.
    await scanSessionTemplates(ctx);
    wireManagerAndCoordinator(boot.runtime);
    // Under watch from the first turn, not from the first stop: a run in flight
    // whose pane still works must report on its own, which is the whole reason it
    // was kept. Ended runs get a session too, so a handover, export or steer can
    // still address the id the branch restored. Sends nothing and stops nothing —
    // this only attaches what the store already records.
    getManagerOrNull()?.attachSpawns();
    // A report recovered from the branch had no coordinator to arrive through
    // until the session was wired: deliver it now, on the ordinary path.
    if (journal) getCoordinatorOrNull()?.deliverReconciled(journal.owedReports);
    // Awaited: one small clone (~100ms), and awaiting is what guarantees the
    // probe's `finally rm` runs — a fire-and-forget probe orphaned its
    // `.cow-probe-*` directory whenever a quick session exited mid-probe.
    await startCowSupportProbe(pi);
    if (isExtensionEnabled()) {
      activateExtension(ctx.ui);
    } else {
      // A session that replaced an enabled one can still hold the registered tools.
      deactivateExtension(ctx.ui);
      if (ctx.hasUI) {
        ctx.ui.notify(
          "Cowboy extension is disabled — its tools are not loaded. Run /cowboy enable to turn it back on.",
          "info",
        );
      }
    }
  });

  pi.on(
    "session_shutdown",
    async (event: SessionShutdownEvent, ctx: ExtensionContext) => {
      const currentManager = getManagerOrNull();
      if (currentManager) {
        // Active phases only: only in-flight work is a pane left running.
        const active = currentManager.listAgents(ACTIVE_AGENT_PHASES);
        if (active.length > 0 && ctx.hasUI) {
          ctx.ui.notify(
            `${active.length} subagent pane(s) left running in their panes (tracking stopped for the previous session)`,
            "warning",
          );
        }
      }
      // Everything but the plugins goes down synchronously, before the first
      // await: a session_start that lands while a plugin disposer runs must find a
      // clean shell (no manager, no coordinator, no store) to wire its own into.
      // Panes keep running in herdr — they are independent processes; only
      // tracking stops.
      getCoordinatorOrNull()?.dispose();
      setCoordinator(null);
      getStore().dispose();
      currentManager?.dispose();
      setManager(null);
      // After the manager, whose disposal is what settles a queued run into the
      // ended disposition a reload must find; before the first await, so no settle
      // pass outlives the runtime its journal writes through.
      const dyingJournal = journal;
      journal = null;
      dyingJournal?.dispose();
      // The marker polls the spawn store on a timer, so it goes with the runtime
      // that owns that store; a reload mounts a fresh one in its place. A quit
      // shutdown runs after the terminal UI has stopped, and PiG answers an
      // overlay hide only from that UI, so asking there would block forever: the
      // handles are dropped, and the dying screen takes them with it.
      // A screen still open at shutdown never closes, so its hold on the ui is
      // dropped here rather than waited for.
      getIndicatorMount().clearSuspension();
      hideExtensionIndicator(event.reason === "quit" ? "discard" : "hide");
      // Then the plugins, while the session's runtime is still recorded so a
      // disposer that wants the multiplexer can still reach it. Disposal also drops
      // this load's registrations, so the next session starts clean. Only a
      // runtime this shutdown still owns is cleared: one a replacement session has
      // already set is not ours to take away.
      // Captured and cleared *before* the await: a replacement session's start can
      // land while the disposers run, and the handle it sets there must survive
      // this shutdown finishing.
      const dying = plugins;
      plugins = null;
      const runtime = getRuntime();
      await dying?.dispose();
      if (getRuntime() === runtime) setRuntime(null);
      // The session's registries are not cleared here: disposal already undid this
      // load's registrations, and the next session_start installs its own.
    },
  );

  // Ensure the terminal cursor and buffer are ALWAYS restored when exiting
  process.on("exit", () => {
    try {
      // \x1b[?2026l = End synchronized output mode (unfreezes buffered output)
      // \x1b[?25h   = Show hardware cursor (DECTCSR)
      // \x1b[0m     = Reset colors & text attributes (SGR reset)
      process.stderr.write("\x1b[?2026l\x1b[?25h\x1b[0m");
    } catch {
      // Ignore if streams are already closed
    }
  });
}

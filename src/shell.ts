/**
 * shell.ts — the single mutable container for all per-session state.
 * Handler modules read via getter functions — no module-level mutable globals.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  getSupportedThinkingLevels,
  type Api,
  type Model,
} from "@earendil-works/pi-ai";
import type { AgentManager } from "./agents/agent-manager.js";
import type { Watchdog } from "./agents/watchdog.js";
import type { ExecutionRuntime } from "./agents/execution-runtime.js";
import type { AgentConfig } from "./agents/types.js";
import type { OrchestratorConfig } from "./templates/orchestrators/types.js";
import type { SpawnCoordinator } from "./spawn/spawn-coordinator.js";
import { RepoLock } from "./spawn/repo-lock.js";
import {
  resolveWorktreeMaterialization,
  type WorktreeMaterialization,
} from "./spawn/worktree-policy.js";
import type { AnyHarnessId, ModelCatalog } from "./agents/harness.js";
import {
  createHarnessRegistry,
  type HarnessRegistry,
} from "./agents/harness/harness-registry.js";
import type { HarnessModelCatalog } from "./agents/harness/model-list-catalog.js";
import { createHarnessModelCatalog } from "./agents/harness/model-list-catalog.js";
import { fileModelListCache } from "./agents/harness/model-list-cache.js";
import {
  createMultiplexerRegistry,
  type MultiplexerRegistry,
} from "./agents/multiplexer-registry.js";
import { unprobed, type Availability } from "./availability.js";
import type { MenuSession } from "./ui/menu/menu-session.js";
import { EventBus } from "./ui/ui-events.js";
import { AgentSpawnStore } from "./agents/agent-spawn-store.js";
import { ConfigStore } from "./config/config-store.js";
import { IndicatorMount } from "./indicator-mount.js";
import { SUBAGENT_TOKEN_PREFIX } from "./paths.js";
import { createSessionWatchdog } from "./watchdog-launch.js";

/** Directories a session's template registries scan; "" leaves that layer off. */
interface TemplateScanDirs {
  readonly user: string;
  readonly project: string;
  readonly shared: string;
}

/** The agent templates a session registered, plus the dirs later discovery scans. */
export interface AgentTemplateRegistry {
  agents: Map<string, AgentConfig>;
  /** A configured template file's own entries, consulted only when no name answers. */
  fallback: Map<string, AgentConfig>;
  scanDirs: TemplateScanDirs;
}

/** The orchestrator templates a session registered, plus the dirs discovery scans. */
export interface OrchestratorTemplateRegistry {
  orchestrators: Map<string, OrchestratorConfig>;
  /** A configured template file's own entries, consulted only when no name answers. */
  fallback: Map<string, OrchestratorConfig>;
  scanDirs: TemplateScanDirs;
}

/** The template registries one session scans into. */
export interface SessionTemplates {
  readonly agents: AgentTemplateRegistry;
  readonly orchestrators: OrchestratorTemplateRegistry;
}

const NO_SCAN_DIRS: TemplateScanDirs = { user: "", project: "", shared: "" };

/** Empty registries — the state every session starts from. */
export function createSessionTemplates(): SessionTemplates {
  return {
    agents: {
      agents: new Map(),
      fallback: new Map(),
      scanDirs: NO_SCAN_DIRS,
    },
    orchestrators: {
      orchestrators: new Map(),
      fallback: new Map(),
      scanDirs: NO_SCAN_DIRS,
    },
  };
}

interface Shell {
  pi: ExtensionAPI | null;
  sessionCtx: ExtensionContext | null;
  manager: AgentManager | null;
  /** The sweep keeping live runs' phases current; started and stopped by each session. */
  watchdog: Watchdog;
  store: ConfigStore;
  coordinator: SpawnCoordinator | null;
  runtime: ExecutionRuntime | null;
  agentSpawns: AgentSpawnStore;
  repoLock: RepoLock;
  sessionTemplates: SessionTemplates;
  indicator: IndicatorMount;
  /** The extension's own events: the screens that take the ui and give it back. */
  eventBus: EventBus;
  /** The session's harness vocabulary; replaced by every session start. */
  harnesses: HarnessRegistry;
  /** The session's multiplexers; replaced by every session start. */
  multiplexers: MultiplexerRegistry;
  cowAvailability: Availability<WorktreeMaterialization>;
  /** Which probe may write `cowAvailability`: the claim number of the newest one started. */
  cowAvailabilityClaim: number;
  harnessAvailability: Availability<AnyHarnessId>;
  /** Deferred, shared lists for the harnesses this session can run. */
  harnessModelCatalog: HarnessModelCatalog | null;
  /** The newest ui flow; each command context carries the claim it began under. */
  uiFlowClaim: number;
  uiFlows: WeakMap<object, number>;
  /** The menu each command context is showing, while its stack is open. */
  menus: WeakMap<object, MenuSession>;
}

const shell: Shell = {
  // Bound by the extension factory / session_start, in that order.
  pi: null,
  sessionCtx: null,
  manager: null,
  watchdog: createSessionWatchdog({
    manager: getManager,
    store: () => shell.store,
    runtime: getRuntime,
  }),
  store: new ConfigStore(),
  coordinator: null,
  runtime: null,
  agentSpawns: new AgentSpawnStore(),
  repoLock: new RepoLock(),
  sessionTemplates: createSessionTemplates(),
  indicator: new IndicatorMount(),
  eventBus: new EventBus(),
  harnesses: createHarnessRegistry(),
  multiplexers: createMultiplexerRegistry(),
  cowAvailability: unprobed(),
  cowAvailabilityClaim: 0,
  harnessAvailability: unprobed(),
  harnessModelCatalog: null,
  uiFlowClaim: 0,
  uiFlows: new WeakMap(),
  menus: new WeakMap(),
};

// A spawn appearing, moving phase or being dropped re-arms the sweep: with no
// run whose pane can be read the watchdog arms no timer, so this is what starts
// it the moment there is a run to watch, and quiets it when the last one ends.
shell.agentSpawns.onChange(() => shell.watchdog.rearm());

export function getPiInstance(): ExtensionAPI {
  if (shell.pi === null) {
    throw new Error("pi instance read before the extension factory bound it");
  }
  return shell.pi;
}

export function getSessionCtx(): ExtensionContext {
  if (shell.sessionCtx === null) {
    throw new Error("session context read before session_start fired");
  }
  return shell.sessionCtx;
}

/**
 * The session's manager. A tool only runs in a session whose start bound one,
 * so a read outside that window is a bug to name, not a state to branch on.
 */
export function getManager(): AgentManager {
  if (shell.manager === null) {
    throw new Error("agent manager read outside a live session");
  }
  return shell.manager;
}

/**
 * The manager when a live session has bound one — for lifecycle and menu paths
 * that must degrade instead of running.
 */
export function getManagerOrNull(): AgentManager | null {
  return shell.manager;
}

export function getStore(): ConfigStore {
  return shell.store;
}

/**
 * The session's watchdog, for the settings row that changes its interval: the
 * armed timer carries the old value, so the row re-arms it.
 */
export function getWatchdog(): Watchdog {
  return shell.watchdog;
}

/**
 * The menu a command context is showing, while its level stack is open. One
 * menu per invocation: every screen it reaches is a level on that stack.
 */
export function getMenuSession(ctx: object): MenuSession | null {
  return shell.menus.get(ctx) ?? null;
}

/** Bind, or unbind, the menu a command context is showing. */
export function setMenuSession(ctx: object, session: MenuSession | null): void {
  if (session === null) shell.menus.delete(ctx);
  else shell.menus.set(ctx, session);
}

export function getIndicatorMount(): IndicatorMount {
  return shell.indicator;
}

/** The extension's event bus: what a screen announces itself on. */
export function getEventBus(): EventBus {
  return shell.eventBus;
}

/**
 * Deliberately never reset — not by setManager, not by shutdown — so spawns
 * outlive a same-process session replacement (/new, /resume, /fork) and stay
 * listed and cleanable. Rebuilt empty by a /reload, which re-imports this module.
 */
export function getAgentSpawns(): AgentSpawnStore {
  return shell.agentSpawns;
}

/**
 * The session's one repository lock, shared by every worktree-creating flow so two
 * spawns cannot both hold it. Deliberately never reset: a run holding it must keep
 * excluding the runs queued behind it, even across a session replacement.
 */
export function getRepoLock(): RepoLock {
  return shell.repoLock;
}

/**
 * The session's coordinator. A spawn only happens inside a live session, whose
 * start bound one, so a read outside that window is a bug to name.
 */
export function getCoordinator(): SpawnCoordinator {
  if (shell.coordinator === null) {
    throw new Error("spawn coordinator read outside a live session");
  }
  return shell.coordinator;
}

/**
 * The coordinator when a live session has bound one — for lifecycle paths that
 * must degrade instead of running.
 */
export function getCoordinatorOrNull(): SpawnCoordinator | null {
  return shell.coordinator;
}

/** Which materializations the worktree volume can honor; unknown until the probe lands. */
export function getCowAvailability(): Availability<WorktreeMaterialization> {
  return shell.cowAvailability;
}

/**
 * A probe's claim on the `cowAvailability` slot. Probes are fire-and-forget and
 * can finish out of order, so a verdict is only worth anything together with the
 * claim it was taken under: the volume it describes is the one the newest probe
 * asked about.
 */
export type CowAvailabilityClaim = number;

/**
 * Open a claim for a probe that is starting. Every claim opened earlier is now
 * stale, so a slower one cannot land on top of this one.
 */
export function beginCowAvailabilityProbe(): CowAvailabilityClaim {
  shell.cowAvailabilityClaim += 1;
  return shell.cowAvailabilityClaim;
}

/** Record a verdict, but only under the current claim. Answers whether it was recorded. */
export function setCowAvailability(
  claim: CowAvailabilityClaim,
  availability: Availability<WorktreeMaterialization>,
): boolean {
  if (claim !== shell.cowAvailabilityClaim) return false;
  shell.cowAvailability = availability;
  return true;
}

/** The session's harness vocabulary: built-ins plus the plugins this session loaded. */
export function getHarnessRegistry(): HarnessRegistry {
  return shell.harnesses;
}

/**
 * pi's registry in the shape a harness reads. The harness layer never imports
 * pi-ai or pi's registry type — the levels are pi's, and this is the one place
 * they are read into the contract's catalog.
 */
export function piModelCatalog(registry: {
  getAvailable(): readonly Model<Api>[];
}): ModelCatalog {
  return {
    getAvailable: () =>
      registry.getAvailable().map((model) => ({
        provider: model.provider,
        id: model.id,
        thinkingLevels: getSupportedThinkingLevels(model),
      })),
  };
}

/** The session's multiplexers: the built-in plus the plugins this session loaded. */
export function getMultiplexerRegistry(): MultiplexerRegistry {
  return shell.multiplexers;
}

/**
 * Install the registries of the session that is starting, and hand them back to
 * the caller that brings the session up — a handler or a menu has no constructor
 * to receive them through, which is why the shell keeps them (see the getters
 * above), while the startup path uses the objects it just installed.
 *
 * Fresh is the point: the plugin entries a previous session registered live in
 * the objects it installed, so replacing them is what keeps a stale harness or
 * multiplexer from answering for a session that never loaded it.
 */
export function installSessionRegistries(): {
  readonly harnesses: HarnessRegistry;
  readonly multiplexers: MultiplexerRegistry;
} {
  const harnesses = createHarnessRegistry();
  const multiplexers = createMultiplexerRegistry();
  shell.harnesses = harnesses;
  shell.multiplexers = multiplexers;
  shell.harnessModelCatalog = null;
  return { harnesses, multiplexers };
}

/** Which harnesses this machine can launch; unknown until the launch probe lands. */
export function getHarnessAvailability(): Availability<AnyHarnessId> {
  return shell.harnessAvailability;
}

export function setHarnessAvailability(
  availability: Availability<AnyHarnessId>,
): void {
  shell.harnessAvailability = availability;
}

export function getHarnessModelCatalogOrNull(): HarnessModelCatalog | null {
  return shell.harnessModelCatalog;
}

export function getHarnessModelCatalog(): HarnessModelCatalog {
  shell.harnessModelCatalog ??= createHarnessModelCatalog({
    registry: shell.harnesses,
    availability: shell.harnessAvailability,
    cache: fileModelListCache(),
    request: {
      pi: getPiInstance(),
      modelCatalog: piModelCatalog(getSessionCtx().modelRegistry),
    },
  });
  return shell.harnessModelCatalog;
}

export function setHarnessModelCatalog(catalog: HarnessModelCatalog): void {
  shell.harnessModelCatalog = catalog;
}

/**
 * The materialization this session's spawns use: the setting, narrowed to what
 * the worktree volume can actually do. Every reader goes through this, so the
 * menu, the wizard and the launcher cannot disagree.
 */
export function getWorktreeMaterialization(): WorktreeMaterialization {
  return resolveWorktreeMaterialization(
    shell.store.agent.worktreeMaterialization,
    shell.cowAvailability,
  );
}

/**
 * Claim the ui for the flow a command starts. pi has one screen slot, so a
 * command's screens replace whatever is mounted; a newer command's claim is what
 * keeps a flow the user has left behind from mounting over the screen they are
 * looking at instead.
 */
export function beginUiFlow(ctx: object): void {
  shell.uiFlowClaim += 1;
  shell.uiFlows.set(ctx, shell.uiFlowClaim);
}

/**
 * Whether this context's flow still owns the ui. A context nothing claimed (a
 * screen opened outside a command) is its own flow.
 */
export function ownsUiFlow(ctx: object): boolean {
  const claim = shell.uiFlows.get(ctx);
  return claim === undefined || claim === shell.uiFlowClaim;
}

/**
 * The harness this session's spawns use: the setting, narrowed to what this
 * machine can launch. Every reader goes through the spawn defaults, so the menu
 * and a spawn cannot disagree.
 */
export function getHarnessType(): string {
  return shell.harnesses.resolve(
    shell.store.agent.harnessType,
    shell.harnessAvailability,
  );
}

/**
 * The session's runtime. Like `getManager`, a reader that runs only inside a live
 * session names a read outside one as a bug; lifecycle paths that must degrade
 * ask `getRuntimeOrNull`.
 */
export function getRuntime(): ExecutionRuntime {
  if (shell.runtime === null) {
    throw new Error("execution runtime read outside a live session");
  }
  return shell.runtime;
}

/** The runtime when a live session has bound one, for paths that degrade instead of running. */
export function getRuntimeOrNull(): ExecutionRuntime | null {
  return shell.runtime;
}

export function getSessionTemplates(): SessionTemplates {
  return shell.sessionTemplates;
}

export function setPiInstance(pi: ExtensionAPI): void {
  shell.pi = pi;
}

export function setSessionCtx(ctx: ExtensionContext): void {
  shell.sessionCtx = ctx;
}

export function setManager(m: AgentManager | null): void {
  shell.manager = m;
}

export function setCoordinator(c: SpawnCoordinator | null): void {
  shell.coordinator = c;
}

export function setRuntime(r: ExecutionRuntime | null): void {
  shell.runtime = r;
}

/**
 * Installs a session's template registries. A session start installs empty ones,
 * so a session that replaced another can never read the replaced one's templates.
 */
export function setSessionTemplates(next: SessionTemplates): void {
  shell.sessionTemplates = next;
}

/** The token within one argv entry; the id is a spawn id or an agent name. */
const SUBAGENT_TOKEN = new RegExp(`${SUBAGENT_TOKEN_PREFIX}([A-Za-z0-9_-]+)`);

/**
 * Agent id from our argv's subagent token, or undefined in a root session. The
 * marker is written by `subagentTokenFor`; this is its only reader.
 */
export function detectSubagentSpawn(
  argv: readonly string[] = process.argv,
): string | undefined {
  for (const arg of argv) {
    const match = SUBAGENT_TOKEN.exec(arg);
    if (match) return match[1];
  }
  return undefined;
}

/**
 * shell-mock.ts — composition-root shell faked for UI tests (vi.mock over src/shell.js).
 * Only the getters the menu layer calls; a new one fails loudly, never silently real.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ConfigStore } from "../../src/config/config-store.js";
import type {
  CowAvailabilityClaim,
  SessionTemplates,
} from "../../src/shell.js";
import { AgentSpawnStore } from "../../src/agents/agent-spawn-store.js";
import {
  createHarnessRegistry,
  type HarnessRegistry,
} from "../../src/agents/harness/harness-registry.js";
import {
  resolveWorktreeMaterialization,
  type WorktreeMaterialization,
} from "../../src/spawn/worktree-policy.js";
import { unprobed, type Availability } from "../../src/availability.js";
import { RepoLock } from "../../src/spawn/repo-lock.js";
import { IndicatorMount } from "../../src/indicator-mount.js";
import { EventBus } from "../../src/ui/ui-events.js";
import type { ModelList } from "../../src/agents/harness.js";
import type { HarnessModelCatalog } from "../../src/agents/harness/model-list-catalog.js";

/** Empty template registries — the state a fresh shell starts from. */
function emptyTemplates(): SessionTemplates {
  return {
    agents: {
      agents: new Map(),
      fallback: new Map(),
      scanDirs: { user: "", project: "", shared: "" },
    },
    orchestrators: {
      orchestrators: new Map(),
      fallback: new Map(),
      scanDirs: { user: "", project: "", shared: "" },
    },
  };
}

/** Mutable per-test shell state; resetShell() clears it. */
export const shellState = {
  store: undefined as unknown as ConfigStore,
  session: undefined as ExtensionContext | undefined,
  pi: undefined as unknown,
  coordinator: null as unknown,
  manager: null as unknown,
  watchdog: null as unknown,
  runtime: null as unknown,
  sessionTemplates: emptyTemplates(),
  agentSpawns: new AgentSpawnStore(),
  indicator: new IndicatorMount(),
  eventBus: new EventBus(),
  repoLock: new RepoLock(),
  cowAvailability: unprobed() as Availability<WorktreeMaterialization>,
  cowAvailabilityClaim: 0,
  harnessAvailability: unprobed() as Availability<string>,
  /** Lists a deferred picker resolves through; unset reads as "no models". */
  harnessModelLists: new Map<string, ModelList | Promise<ModelList>>(),
  harnesses: createHarnessRegistry(),
  uiFlowClaim: 0,
  uiFlows: new WeakMap<object, number>(),
  menus: new WeakMap<object, unknown>(),
};

export function setStore(store: ConfigStore): void {
  shellState.store = store;
}

export function setCoordinator(coordinator: unknown): void {
  shellState.coordinator = coordinator;
}

export function setManager(manager: unknown): void {
  shellState.manager = manager;
}

export function setPi(pi: unknown): void {
  shellState.pi = pi;
}

export function setSession(session: ExtensionContext | undefined): void {
  shellState.session = session;
}

export function setRuntime(runtime: unknown): void {
  shellState.runtime = runtime;
}

export function resetShell(): void {
  shellState.store = undefined as unknown as ConfigStore;
  shellState.session = undefined;
  shellState.pi = undefined;
  shellState.coordinator = null;
  shellState.manager = null;
  shellState.watchdog = {
    start() {},
    stop() {},
    rearm() {},
    sweep: async () => {},
  };
  shellState.runtime = null;
  shellState.sessionTemplates = emptyTemplates();
  shellState.agentSpawns = new AgentSpawnStore();
  shellState.indicator = new IndicatorMount();
  // A new bus per case, so nothing a previous case bound answers this one.
  shellState.eventBus = new EventBus();
  shellState.repoLock = new RepoLock();
  // A session teardown invalidates any probe still in flight, exactly as a new
  // probe does: a verdict from the previous test must not land in this one.
  shellState.cowAvailabilityClaim += 1;
  shellState.cowAvailability = unprobed();
  shellState.harnessAvailability = unprobed();
  shellState.harnessModelLists = new Map();
  // A new session's vocabulary starts at the built-ins, so nothing a previous
  // case registered is still answerable.
  shellState.harnesses = createHarnessRegistry();
  // Every case's command contexts claim the ui afresh.
  shellState.uiFlowClaim = 0;
  shellState.uiFlows = new WeakMap<object, number>();
}

// Getters mirroring src/shell.js.
export const getStore = (): ConfigStore => shellState.store;
export const getSessionCtx = (): ExtensionContext | undefined =>
  shellState.session;
export const getPiInstance = (): unknown => shellState.pi;
export const getCoordinator = (): unknown => shellState.coordinator;
export const getCoordinatorOrNull = (): unknown => shellState.coordinator;
export const getManager = (): unknown => shellState.manager;
export const getManagerOrNull = (): unknown => shellState.manager;
export const getWatchdog = (): unknown => shellState.watchdog;
export const getRuntime = (): unknown => shellState.runtime;
export const getRuntimeOrNull = (): unknown => shellState.runtime;
export const getSessionTemplates = (): SessionTemplates =>
  shellState.sessionTemplates;
export const getAgentSpawns = (): AgentSpawnStore => shellState.agentSpawns;
export const getIndicatorMount = (): IndicatorMount => shellState.indicator;
export const getEventBus = (): EventBus => shellState.eventBus;
export const getRepoLock = (): RepoLock => shellState.repoLock;
export const getCowAvailability = (): Availability<WorktreeMaterialization> =>
  shellState.cowAvailability;
export const beginCowAvailabilityProbe = (): CowAvailabilityClaim => {
  shellState.cowAvailabilityClaim += 1;
  return shellState.cowAvailabilityClaim;
};
export const setCowAvailability = (
  claim: CowAvailabilityClaim,
  availability: Availability<WorktreeMaterialization>,
): boolean => {
  if (claim !== shellState.cowAvailabilityClaim) return false;
  shellState.cowAvailability = availability;
  return true;
};
export const getWorktreeMaterialization = (): string =>
  resolveWorktreeMaterialization(
    shellState.store.agent.worktreeMaterialization,
    shellState.cowAvailability,
  );
export const getHarnessRegistry = (): HarnessRegistry => shellState.harnesses;
export const getHarnessAvailability = (): Availability<string> =>
  shellState.harnessAvailability;
export const setHarnessAvailability = (
  availability: Availability<string>,
): void => {
  shellState.harnessAvailability = availability;
};
export const getHarnessType = (): string =>
  shellState.harnesses.resolve(
    shellState.store.agent.harnessType,
    shellState.harnessAvailability,
  );
export const getHarnessModelCatalog = (): HarnessModelCatalog => {
  const answer = async (harness: string): Promise<ModelList> =>
    (await shellState.harnessModelLists.get(harness)) ?? {
      kind: "unavailable",
      notice: `Could not list the ${harness} models (no list in this test).`,
    };
  return {
    options: new Map(),
    notices: () => [],
    list: answer,
    warm: () => {},
    loadOptions: async (harness) => {
      const list = await answer(harness);
      return list.kind === "listed" ? list.entries : [];
    },
  };
};
export const getMenuSession = (ctx: object): unknown =>
  shellState.menus.get(ctx) ?? null;

export const setMenuSession = (ctx: object, session: unknown): void => {
  if (session === null) shellState.menus.delete(ctx);
  else shellState.menus.set(ctx, session);
};

export const beginUiFlow = (ctx: object): void => {
  shellState.uiFlowClaim += 1;
  shellState.uiFlows.set(ctx, shellState.uiFlowClaim);
};
export const ownsUiFlow = (ctx: object): boolean => {
  const claim = shellState.uiFlows.get(ctx);
  return claim === undefined || claim === shellState.uiFlowClaim;
};

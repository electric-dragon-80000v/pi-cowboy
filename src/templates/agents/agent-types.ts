/**
 * agent-types.ts — Unified agent type registry.
 *
 * Precedence: default < extension < user < shared < project. Hidden agents
 * stay registered but are excluded from spawning.
 *
 * The registry is session state; it lives in the shell and is read and written
 * here through the shell getters.
 */

import { EXTENSION_AGENTS_DIR } from "../../paths.js";
import {
  configuredTemplateFallback,
  resolveTemplateName,
  type TemplateNameResolution,
} from "../configured-template.js";
import type { TemplateNotify } from "../template-files.js";
import { DEFAULT_AGENT_TYPE } from "../../types.js";
import {
  getHarnessRegistry,
  getSessionTemplates,
  type AgentTemplateRegistry,
} from "../../shell.js";
import type { AgentConfig } from "../../agents/types.js";
import {
  readAgentFile,
  scanAgentFilesInDir,
  mergeAgents,
  templateConfig,
  type AgentTemplateFile,
} from "./agent-discovery.js";
import { DEFAULT_AGENTS } from "./default-agents.js";

function registry(): AgentTemplateRegistry {
  return getSessionTemplates().agents;
}

interface RegisterAgentsOptions {
  disableDefaultAgents?: boolean;
  /** A configured template file's own entries, consulted only when no name answers. */
  fallback?: ReadonlyMap<string, AgentConfig>;
}

/**
 * Why a template's `harness_type` is unusable this session: an id no harness
 * registered — a typo, or a plugin this session did not load. The scan skips
 * the file, so the value never silently degrades to pi. Registration is the
 * test, not availability: a registered harness this machine cannot launch is
 * the template-and-config fallback case, not a typo.
 */
function unregisteredHarness(template: AgentTemplateFile): string | undefined {
  const id = template.harness_type;
  if (id === undefined) return undefined;
  const harnesses = getHarnessRegistry();
  if (harnesses.get(id) !== undefined) return undefined;
  return `harness_type "${id}" names no harness this session registered (registered: ${harnesses.ids().join(", ")})`;
}

export function registerAgents(
  userAgents: Map<string, AgentConfig>,
  options?: RegisterAgentsOptions,
): void {
  const agents = new Map<string, AgentConfig>();

  if (!options?.disableDefaultAgents) {
    for (const [name, config] of DEFAULT_AGENTS) {
      agents.set(name, config);
    }
  }

  for (const [name, config] of userAgents) {
    agents.set(name, config);
  }

  const state = registry();
  state.agents = agents;
  state.fallback = new Map(options?.fallback ?? []);
}

export function setAgentScanDirs(
  userDir: string,
  projectDir: string,
  sharedDir?: string,
): void {
  registry().scanDirs = {
    user: userDir,
    project: projectDir,
    shared: sharedDir ?? "",
  };
}

/** A session's scanned agents: the merged names, and the configured file's own. */
export interface ScannedAgents {
  readonly merged: Map<string, AgentConfig>;
  /** Keyed by the configured value; empty when that value names a registered agent. */
  readonly fallback: Map<string, AgentConfig>;
}

export async function scanAndMerge(options?: {
  disableDefaultAgents?: boolean;
  notify?: TemplateNotify;
  /** `agent.defaultAgentType`: a name, or a template file used when that name registers nothing. */
  configured?: string;
}): Promise<ScannedAgents> {
  const disableDefaults = options?.disableDefaultAgents === true;
  const notify = options?.notify;
  const scanDirs = registry().scanDirs;
  const [extensionAgents, userAgents, sharedAgents, projectAgents] =
    await Promise.all([
      disableDefaults
        ? Promise.resolve<AgentTemplateFile[]>([])
        : scanAgentFilesInDir(
            EXTENSION_AGENTS_DIR,
            notify,
            unregisteredHarness,
          ),
      scanAgentFilesInDir(scanDirs.user, notify, unregisteredHarness),
      scanAgentFilesInDir(scanDirs.shared, notify, unregisteredHarness),
      scanAgentFilesInDir(scanDirs.project, notify, unregisteredHarness),
    ]);
  const defaults = disableDefaults
    ? new Map<string, AgentConfig>()
    : DEFAULT_AGENTS;
  // First override layer, so default < extension < user < shared < project.
  const withExtension = mergeAgents(defaults, extensionAgents, [], []);
  const merged = mergeAgents(
    withExtension,
    userAgents,
    sharedAgents,
    projectAgents,
  );
  return {
    merged,
    fallback: await configuredTemplateFallback({
      configured: options?.configured,
      names: merged,
      label: "agent type",
      fileNoun: "agent",
      fallbackName: DEFAULT_AGENT_TYPE,
      read: readAgentFile,
      // A template naming a harness this session never registered is skipped
      // by the directory scan too, and for the same reason: a typo stays loud.
      refuse: (template) => {
        const refused = unregisteredHarness(template);
        return refused === undefined ? undefined : `was skipped: ${refused}`;
      },
      config: templateConfig,
      notify,
    }),
  };
}
/** Worktree agents follow the parent project's uniqueness rules. */
export async function discoverNewAgents(
  worktreeDir?: string,
  options?: { disableDefaultAgents?: boolean; notify?: TemplateNotify },
): Promise<number> {
  const { merged } = await scanAndMerge(options);
  const { agents } = registry();

  let count = 0;
  for (const [name, config] of merged) {
    if (!agents.has(name)) {
      agents.set(name, config);
      count++;
    }
  }

  if (worktreeDir) {
    const worktreeAgents = await scanAgentFilesInDir(
      worktreeDir,
      options?.notify,
      unregisteredHarness,
    );
    const wtMerged = mergeAgents(new Map(), [], [], worktreeAgents);
    for (const [name, config] of wtMerged) {
      if (!agents.has(name)) {
        agents.set(name, config);
        count++;
      }
    }
  }

  return count;
}

/**
 * Result of resolving a type name against the registry.
 *
 * - resolved: exact match, or one case-insensitive match (key is canonical).
 * - ambiguous: several names differ only by case; never a silent pick.
 * - not-found: nothing matches, even after case folding.
 *
 * Only registered names resolve (displayName is display-only). Hidden agents
 * still resolve by name.
 */
type TypeResolution = TemplateNameResolution;

export function resolveType(name: string): TypeResolution {
  if (!name) return { kind: "not-found" };
  const { agents, fallback } = registry();
  // Every registered name first: the configured file answers only when none does.
  const registered = resolveTemplateName(agents, name);
  return registered.kind === "not-found"
    ? resolveTemplateName(fallback, name)
    : registered;
}

/** Resolve a type, discovering from worktreeDir on miss. Trust/validation checks stay in the caller. */
export async function resolveTypeOrDiscover(
  type: string,
  worktreeDir?: string,
  notify?: TemplateNotify,
): Promise<TypeResolution> {
  let resolution = resolveType(type);
  if (resolution.kind === "not-found") {
    await discoverNewAgents(worktreeDir, { notify });
    resolution = resolveType(type);
  }
  return resolution;
}

export function getAgentConfig(name: string): AgentConfig | undefined {
  const resolution = resolveType(name);
  if (resolution.kind !== "resolved") return undefined;
  const { agents, fallback } = registry();
  return agents.get(resolution.key) ?? fallback.get(resolution.key);
}

export function getAvailableTypes(): string[] {
  return [...registry().agents.entries()]
    .filter(([_, config]) => config.hidden !== true)
    .map(([name]) => name);
}

export function getAllTypes(): string[] {
  return [...registry().agents.keys()];
}

export interface ResolvedAgentConfig {
  displayName: string;
  description: string;
  extensions: true | string[] | false;
  skills: true | string[] | false;
}

/** undefined means "not explicitly set" → resolve from the global default. */
function applyGlobalDefaults(
  skills: true | string[] | false | undefined,
  extensions: true | string[] | false | undefined,
  loadSkillsImplicitly: boolean,
  loadExtensionsImplicitly: boolean,
): { skills: true | string[] | false; extensions: true | string[] | false } {
  return {
    skills: skills ?? loadSkillsImplicitly,
    extensions: extensions ?? loadExtensionsImplicitly,
  };
}

export function getConfig(
  type: string,
  loadSkillsImplicitly: boolean = true,
  loadExtensionsImplicitly: boolean = true,
): ResolvedAgentConfig {
  const config = getAgentConfig(type);
  if (config) {
    const { skills, extensions, ...rest } = config;
    const defaults = applyGlobalDefaults(
      skills,
      extensions,
      loadSkillsImplicitly,
      loadExtensionsImplicitly,
    );
    return {
      displayName: rest.displayName ?? rest.name,
      description: rest.description,
      ...defaults,
    };
  }

  const defaults = applyGlobalDefaults(
    undefined,
    undefined,
    loadSkillsImplicitly,
    loadExtensionsImplicitly,
  );
  return {
    displayName: "Agent",
    description: "General-purpose agent for complex, multi-step tasks",
    ...defaults,
  };
}

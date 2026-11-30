/**
 * orchestrator-types.ts — Unified orchestrator template registry.
 *
 * Embedded defaults overlaid with TOML templates. Precedence: default <
 * extension < user < shared < project; the code `default` is the per-cue base
 * for every registered name.
 *
 * `agent.defaultOrchestrator` may also name a template file. A name always
 * wins: the file is loaded only when the value registers nothing and its path
 * exists, into a separate map consulted after every name, so it never competes
 * with one.
 *
 * The registry is session state; it lives in the shell and is read and written
 * here through the shell getters.
 */

import { EXTENSION_ORCHESTRATORS_DIR } from "../../paths.js";
import { DEFAULT_ORCHESTRATOR_NAME } from "../../types.js";
import {
  getSessionTemplates,
  type OrchestratorTemplateRegistry,
} from "../../shell.js";
import {
  configuredTemplateFallback,
  resolveTemplateName,
} from "../configured-template.js";
import { directoryLayer, type TemplateLayer } from "../layers.js";
import type { TemplateNotify } from "../template-files.js";
import { DEFAULT_ORCHESTRATORS } from "./default-orchestrators.js";
import {
  overlayOrchestrators,
  readOrchestratorFile,
  scanOrchestratorFilesInDir,
  templateConfig,
  type OrchestratorTemplateFile,
} from "./orchestrator-discovery.js";
import type { OrchestratorConfig } from "./types.js";

function registry(): OrchestratorTemplateRegistry {
  return getSessionTemplates().orchestrators;
}

interface RegisterOrchestratorsOptions {
  /** When true, skip the built-in DEFAULT_ORCHESTRATORS. */
  disableDefaultOrchestrators?: boolean;
  /** A configured template file's own entries, consulted only when no name answers. */
  fallback?: ReadonlyMap<string, OrchestratorConfig>;
}

export function registerOrchestrators(
  loaded: ReadonlyMap<string, OrchestratorConfig>,
  options?: RegisterOrchestratorsOptions,
): void {
  const orchestrators = new Map<string, OrchestratorConfig>();

  if (!options?.disableDefaultOrchestrators) {
    for (const [name, config] of Object.entries(DEFAULT_ORCHESTRATORS)) {
      orchestrators.set(name, config);
    }
  }

  for (const [name, config] of loaded) {
    orchestrators.set(name, config);
  }

  const state = registry();
  state.orchestrators = orchestrators;
  state.fallback = new Map(options?.fallback ?? []);
}

export function setOrchestratorScanDirs(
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

/** A session's scanned orchestrators: the merged names, and the configured file's own. */
export interface ScannedOrchestrators {
  readonly merged: Map<string, OrchestratorConfig>;
  /** Keyed by the configured value; empty when that value names an orchestrator. */
  readonly fallback: Map<string, OrchestratorConfig>;
}

/** Scan every orchestrator directory and merge it over the code defaults. */
export async function scanAndMergeOrchestrators(options?: {
  disableDefaultOrchestrators?: boolean;
  notify?: TemplateNotify;
  /** `agent.defaultOrchestrator`: a name, or a template file used when that name registers nothing. */
  configured?: string;
}): Promise<ScannedOrchestrators> {
  const disableDefaults = options?.disableDefaultOrchestrators === true;
  const notify = options?.notify;
  const scanDirs = registry().scanDirs;
  const scan = (dir: string) => scanOrchestratorFilesInDir(dir, notify);
  const layers: TemplateLayer<OrchestratorTemplateFile>[] = [
    ...(disableDefaults
      ? []
      : [
          directoryLayer<OrchestratorTemplateFile>(
            EXTENSION_ORCHESTRATORS_DIR,
            scan,
          ),
        ]),
    directoryLayer(scanDirs.user, scan),
    directoryLayer(scanDirs.shared, scan),
    directoryLayer(scanDirs.project, scan),
  ];

  const merged = await overlayOrchestrators(
    disableDefaults ? {} : DEFAULT_ORCHESTRATORS,
    layers,
  );
  return {
    merged,
    fallback: await configuredTemplateFallback({
      configured: options?.configured,
      names: merged,
      label: "orchestrator",
      fileNoun: "orchestrator",
      fallbackName: DEFAULT_ORCHESTRATOR_NAME,
      read: readOrchestratorFile,
      config: templateConfig,
      notify,
    }),
  };
}

/**
 * The key a name answers with: a registered orchestrator's canonical name, or
 * the setting's own value when it named a configured file.
 */
export function resolveOrchestratorKey(name: string): string | undefined {
  if (!name) return undefined;
  const { orchestrators, fallback } = registry();
  // Every name first: the configured file answers only when none does.
  return resolvedKey(orchestrators, name) ?? resolvedKey(fallback, name);
}

/** Exact, then one case-insensitive match; an ambiguous name is no answer. */
function resolvedKey(
  entries: ReadonlyMap<string, unknown>,
  name: string,
): string | undefined {
  const resolution = resolveTemplateName(entries, name);
  return resolution.kind === "resolved" ? resolution.key : undefined;
}

/** Resolve a name to its config: exact match wins, then a single case-insensitive one. `undefined` when nothing matches — including a case-ambiguous name, where picking one would be a guess. */
export function resolveOrchestrator(
  name: string,
): OrchestratorConfig | undefined {
  const key = resolveOrchestratorKey(name);
  if (key === undefined) return undefined;
  const { orchestrators, fallback } = registry();
  return orchestrators.get(key) ?? fallback.get(key);
}

export function getOrchestrator(name: string): OrchestratorConfig | undefined {
  return resolveOrchestrator(name);
}

/** Registered orchestrator names, in registration order. A configured file is the value in force, not an entry discovery offers. */
export function getAvailableOrchestrators(): string[] {
  return [...registry().orchestrators.values()].map((config) => config.name);
}

/**
 * orchestrator-discovery.ts — Orchestrator file discovery, parsing, and merging.
 *
 * Scans `~/.pi/agent/orchestrators/`, `<project>/.agents/orchestrators/`, and
 * `<project>/.pi/orchestrators/` for `*.toml` (`name`, `display_name`,
 * `guidance`, `[cues]`). `guidance` is subagent-facing prose
 * copied verbatim into the child prompt — never rendered as a cue — defaulted
 * from the base template when omitted.
 *
 * Merging is per cue over the code `default` base; `display_name` / `guidance`
 * are replaced wholesale by the highest layer.
 */

import {
  parseTemplateToml,
  readNamedTemplateFile,
  scanTemplateFilesInDir,
  type TemplateFileRead,
  type TemplateNotify,
  type TemplateScanWarning,
} from "../template-files.js";
import { overlayLayers, type TemplateLayer } from "../layers.js";
import { DEFAULT_ORCHESTRATORS } from "./default-orchestrators.js";
import {
  OrchestratorTemplateSchema,
  type OrchestratorTemplate,
} from "./orchestrator-template.js";
import type { OrchestratorConfig } from "./types.js";

// --- Types ---

/** One parsed orchestrator template. */
export type OrchestratorTemplateFile = OrchestratorTemplate;

const ORCHESTRATOR_SCAN_WARNING: TemplateScanWarning = {
  label: "Orchestrator",
  problem: "is not a valid orchestrator template and was skipped",
};

// --- parseOrchestratorFile ---

/** Parse one orchestrator template file. Shape and cue-variable failures throw here and become the scanner's one-line skip warning. */
export function parseOrchestratorFile(
  content: string,
): OrchestratorTemplateFile {
  return OrchestratorTemplateSchema.parse(parseTemplateToml(content));
}

// --- scanOrchestratorFilesInDir ---

/** Scan a directory for `.toml` orchestrators (empty array when missing). A nameless file is skipped; an invalid one is skipped with a one-line warning via `notify`. */
export async function scanOrchestratorFilesInDir(
  dirPath: string,
  notify?: TemplateNotify,
): Promise<OrchestratorTemplateFile[]> {
  return scanTemplateFilesInDir(
    dirPath,
    parseOrchestratorFile,
    (orchestrator) => orchestrator.name,
    notify,
    ORCHESTRATOR_SCAN_WARNING,
  );
}

// --- overlayOrchestrators ---

/**
 * Merge layers over `base` (highest to lowest: project > shared > user >
 * extension > defaults). Every name starts from the code `default` base; a
 * loaded template replaces only the cue events it defines.
 */
export async function overlayOrchestrators(
  base: Readonly<Record<string, OrchestratorConfig>>,
  layers: readonly TemplateLayer<OrchestratorTemplateFile>[],
): Promise<Map<string, OrchestratorConfig>> {
  const perCueBase = base["default"] ?? DEFAULT_ORCHESTRATORS.default;
  return overlayLayers(base, layers, {
    name: (template) => template.name,
    seed: (name) => namedBase(name, perCueBase),
    apply: applyOverride,
  });
}

/**
 * The base a name that is not registered yet starts from: the `default`
 * template's cues and guidance, carried under this name — whose own name is
 * its display name, since only an explicit `display_name` names it otherwise.
 */
function namedBase(
  name: string,
  defaultConfig: OrchestratorConfig,
): OrchestratorConfig {
  return { ...defaultConfig, name, displayName: name };
}

function applyOverride(
  base: OrchestratorConfig,
  template: OrchestratorTemplateFile,
): OrchestratorConfig {
  return {
    ...base,
    name: template.name ?? base.name,
    displayName: template.display_name ?? base.displayName,
    cues: { ...base.cues, ...template.cues },
    guidance: template.guidance ?? base.guidance,
  };
}

/** One template as a config of its own, on the code `default` base. */
export function templateConfig(
  template: NamedOrchestratorTemplate,
): OrchestratorConfig {
  return applyOverride(
    namedBase(template.name, DEFAULT_ORCHESTRATORS.default),
    template,
  );
}

// --- readOrchestratorFile ---

/** A template whose `name` the reader confirmed, so it can be addressed. */
export type NamedOrchestratorTemplate = OrchestratorTemplateFile & {
  readonly name: string;
};

/** One named file read by the discovery rules: a valid, named template or why it cannot be used. */
export type OrchestratorFileRead = TemplateFileRead<NamedOrchestratorTemplate>;

export async function readOrchestratorFile(
  file: string,
): Promise<OrchestratorFileRead> {
  return readNamedTemplateFile(file, "orchestrator", parseOrchestratorFile);
}

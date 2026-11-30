/**
 * agent-discovery.ts — Agent file discovery, parsing, and config merging.
 *
 * Scans user, shared, and project `*.toml` dirs through
 * AgentTemplateSchema into AgentConfigs. Per-field precedence:
 * default < user < shared < project.
 */

import {
  compactDefined,
  parseTemplateToml,
  readNamedTemplateFile,
  scanTemplateFilesInDir,
  type TemplateFileRead,
  type TemplateNotify,
  type TemplateRefusal,
  type TemplateScanWarning,
} from "../template-files.js";
import type { HarnessFamily } from "../../agents/harness.js";
import { mergeEnv } from "../../agents/harness/env-overrides.js";
import type {
  AgentConfig,
  EnvByFamily,
  ModelsByFamily,
  ThinkingByFamily,
  ToolsByFamily,
} from "../../agents/types.js";
import { AgentTemplateSchema, type AgentTemplate } from "./agent-template.js";

/** One parsed agent template. */
export type AgentTemplateFile = AgentTemplate;

/** Shape failures throw; the scanner turns that into a one-line skip warning. */
export function parseAgentFile(content: string): AgentTemplateFile {
  return AgentTemplateSchema.parse(parseTemplateToml(content));
}

// --- readAgentFile ---

/** A template whose `name` the reader confirmed, so it can be addressed. */
export type NamedAgentTemplate = AgentTemplateFile & { readonly name: string };

/** One named file read by the discovery rules: a valid, named template or why it cannot be used. */
export type AgentFileRead = TemplateFileRead<NamedAgentTemplate>;

export async function readAgentFile(file: string): Promise<AgentFileRead> {
  return readNamedTemplateFile(file, "agent", parseAgentFile);
}

const AGENT_SCAN_WARNING: TemplateScanWarning = {
  label: "Agent",
  problem: "is not a valid agent template and was skipped",
};

/**
 * Empty array when the directory doesn't exist. Stays shell-free: `notify` and
 * `refuse` are injected, so the session's rules — which harness ids this
 * session runs — are the caller's, not this module's.
 */
export async function scanAgentFilesInDir(
  dirPath: string,
  notify?: TemplateNotify,
  refuse?: TemplateRefusal<AgentTemplateFile>,
): Promise<AgentTemplateFile[]> {
  return scanTemplateFilesInDir(
    dirPath,
    parseAgentFile,
    (agent) => agent.name,
    notify,
    AGENT_SCAN_WARNING,
    refuse,
  );
}

/** Per-field precedence: project > shared > user > extension > defaults. A set field wins; undefined falls through. */
export function mergeAgents(
  defaults: Map<string, AgentConfig>,
  userAgents: AgentTemplateFile[],
  sharedAgents: AgentTemplateFile[],
  projectAgents: AgentTemplateFile[],
): Map<string, AgentConfig> {
  const result = new Map<string, AgentConfig>();

  for (const [name, config] of defaults) {
    result.set(name, { ...config });
  }

  mergeAgentOverrides(result, userAgents);
  mergeAgentOverrides(result, sharedAgents);
  mergeAgentOverrides(result, projectAgents);

  return result;
}

function mergeAgentOverrides(
  result: Map<string, AgentConfig>,
  agents: AgentTemplateFile[],
): void {
  for (const template of agents) {
    if (!template.name) continue;
    const existing = result.get(template.name);
    if (existing) {
      // display_name and description identify this file's agent, so a same-named
      // override replaces them rather than inheriting an earlier layer's values.
      const identity: Partial<AgentConfig> = {
        displayName: template.display_name,
        description: template.description ?? "",
      };
      const incoming = fromTemplate(template);
      const modelsByFamily = mergeModelsByFamily(
        existing.modelsByFamily,
        incoming.modelsByFamily,
      );
      const toolsByFamily = mergeToolsByFamily(
        existing.toolsByFamily,
        incoming.toolsByFamily,
      );
      const thinkingByFamily = mergeThinkingByFamily(
        existing.thinkingByFamily,
        incoming.thinkingByFamily,
      );
      const envByFamily = mergeEnvByFamily(
        existing.envByFamily,
        incoming.envByFamily,
      );
      result.set(template.name, {
        ...existing,
        ...incoming,
        ...(modelsByFamily ? { modelsByFamily } : {}),
        ...(toolsByFamily ? { toolsByFamily } : {}),
        ...(thinkingByFamily ? { thinkingByFamily } : {}),
        ...(envByFamily ? { envByFamily } : {}),
        ...identity,
      });
    } else {
      result.set(template.name, {
        ...BASE_DEFAULTS,
        ...fromTemplate(template),
      });
    }
  }
}

/**
 * Per-family merge of the layers' model keys: a later layer's key for one
 * family replaces that family's and leaves every other family's intact, the
 * same per-field precedence the rest of the config follows.
 */
function mergeModelsByFamily(
  existing: ModelsByFamily | undefined,
  incoming: ModelsByFamily | undefined,
): ModelsByFamily | undefined {
  const merged = { ...existing, ...incoming };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Per-family merge of the layers' tool filters: a later layer's slice for one
 * family replaces that family's and leaves every other family's intact, the
 * same per-field precedence the rest of the config follows.
 */
function mergeToolsByFamily(
  existing: ToolsByFamily | undefined,
  incoming: ToolsByFamily | undefined,
): ToolsByFamily | undefined {
  const merged = { ...existing, ...incoming };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Per-family merge of the layers' thinking tokens: a later layer's token for
 * one family replaces that family's and leaves every other family's intact.
 */
function mergeThinkingByFamily(
  existing: ThinkingByFamily | undefined,
  incoming: ThinkingByFamily | undefined,
): ThinkingByFamily | undefined {
  const merged = { ...existing, ...incoming };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Per-family, per-variable merge of the layers' env tables: a variable in a later
 * layer replaces that variable while leaving other variables in the family intact,
 * allowing an override to add to a family's environment without restating the rest.
 */
function mergeEnvByFamily(
  existing: EnvByFamily | undefined,
  incoming: EnvByFamily | undefined,
): EnvByFamily | undefined {
  const merged: EnvByFamily = { ...existing };
  for (const [family, env] of Object.entries(incoming ?? {})) {
    const key = family as HarnessFamily;
    merged[key] = mergeEnv(merged[key], env);
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Only explicitly-set fields (undefined falls through). An empty `inlined_skills` list is a set value,
 * so a higher layer clears inlining with it.
 */
function fromTemplate(template: AgentTemplateFile): Partial<AgentConfig> {
  const { harness } = template;
  const obj: Record<string, unknown> = {
    name: template.name,
    displayName: template.display_name,
    description: template.description,
    harnessType: template.harness_type,
    toolsByFamily: harness?.toolsByFamily,
    extensions: harness?.extensions,
    skills: harness?.skills,
    inlinedSkills: harness?.inlined_skills,
    modelsByFamily: harness?.modelsByFamily,
    thinkingByFamily: harness?.thinkingByFamily,
    envByFamily: harness?.envByFamily,
    hidden: template.hidden,
    fork: harness?.fork,
    includeContextFiles: harness?.include_context_files,
    worktreeCheckoutType: template.worktree_checkout_type,
    systemPrompt: template.system_prompt,
  };
  return compactDefined(obj) as Partial<AgentConfig>;
}

/** One agent template as a config of its own, on the same base a new name starts from. */
export function templateConfig(template: NamedAgentTemplate): AgentConfig {
  return { ...BASE_DEFAULTS, ...fromTemplate(template) };
}

const BASE_DEFAULTS: AgentConfig = {
  name: "unknown",
  description: "",
  // extensions and skills intentionally omitted — resolved by global default
  inlinedSkills: [],
  systemPrompt: "",
};

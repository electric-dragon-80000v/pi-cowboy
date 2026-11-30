/**
 * spawn-defaults.ts — what an omitted cowboy_agent param resolves to, read at
 * call time over the live config store.
 *
 * - agent type: explicit `agent_type` → configured `defaultAgentType` →
 *   built-in `general-purpose`;
 * - orchestrator: configured `defaultOrchestrator` → built-in `default`,
 *   resolved at spawn time by every spawn path;
 * - worktree dirty-checkout policy: the agent template's key → the config
 *   setting;
 * - harness: explicit `harness_type` (validated at parse against this
 *   session's registry, used as-is) → the agent template's `harness_type` → the
 *   config setting, then narrowed to the harnesses this machine can launch.
 *
 * A configured value that no longer resolves degrades to the built-in
 * fallback instead of failing the spawn, and the fallback is reported through
 * the caller's notify sink. Only an explicit `harness_type` refuses: it names a
 * harness the caller chose, so the config path's pi fallback stays out of it.
 */

import { configuredDefault } from "../templates/configured-template.js";
import type { TemplateNotify } from "../templates/template-files.js";
import { DEFAULT_AGENT_TYPE, DEFAULT_ORCHESTRATOR_NAME } from "../types.js";
import { isAvailable, selectable } from "../availability.js";
import {
  getHarnessAvailability,
  getHarnessRegistry,
  getStore,
} from "../shell.js";
import { DEFAULT_ORCHESTRATORS } from "../templates/orchestrators/default-orchestrators.js";
import {
  resolveOrchestrator,
  resolveOrchestratorKey,
} from "../templates/orchestrators/orchestrator-types.js";
import type { OrchestratorConfig } from "../templates/orchestrators/types.js";
import type { WorktreeCheckoutType } from "../spawn/worktree-policy.js";
import {
  getAgentConfig,
  resolveType,
} from "../templates/agents/agent-types.js";
import type { AnyHarnessId } from "./harness.js";

/** A configured string trimmed; undefined when unset, blank, or not a string. */
function configuredValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** Configured `defaultAgentType` → built-in fallback. Returns the canonical registered key, and reports the value it could not resolve. */
export function resolveDefaultAgentType(notify?: TemplateNotify): string {
  return configuredDefault({
    configured: configuredValue(getStore().agent.defaultAgentType),
    resolve: (value) => {
      const resolution = resolveType(value);
      return resolution.kind === "resolved" ? resolution.key : undefined;
    },
    fallback: DEFAULT_AGENT_TYPE,
    label: "agent type",
    fallbackName: DEFAULT_AGENT_TYPE,
    notify,
  });
}

/**
 * The `defaultOrchestrator` key in force: a registered canonical name, the
 * setting's own value when it named a configured file, or the built-in `default`.
 */
export function resolveDefaultOrchestratorName(): string {
  const configured = configuredValue(getStore().agent.defaultOrchestrator);
  if (configured === undefined) return DEFAULT_ORCHESTRATOR_NAME;
  return resolveOrchestratorKey(configured) ?? DEFAULT_ORCHESTRATOR_NAME;
}

/** Explicit non-empty `agent_type` wins verbatim; anything else falls back to the configured default. Shared with the `tool_call` listener so both halves see the same type. */
export function resolveAgentTypeParam(
  raw: unknown,
  notify?: TemplateNotify,
): string {
  return typeof raw === "string" && raw !== ""
    ? raw
    : resolveDefaultAgentType(notify);
}

/**
 * Configured default → its own config, else the code `default`. Pure registry
 * lookup — call before any worktree resolution. A selected value that resolves
 * nothing is reported as it falls back, so no spawn changes template silently.
 */
export function resolveDefaultOrchestrator(
  notify?: TemplateNotify,
): OrchestratorConfig {
  const fallback =
    resolveOrchestrator(DEFAULT_ORCHESTRATOR_NAME) ??
    DEFAULT_ORCHESTRATORS[DEFAULT_ORCHESTRATOR_NAME];
  return configuredDefault({
    configured: configuredValue(getStore().agent.defaultOrchestrator),
    resolve: resolveOrchestrator,
    fallback,
    label: "orchestrator",
    fallbackName: fallback.name,
    notify,
  });
}

/** Whether a dirty parent's WIP starts in this agent's worktree: the agent template's key wins over the config setting, read at call time like the other spawn defaults. */
export function resolveWorktreeCheckoutType(
  agentType: string,
): WorktreeCheckoutType {
  return (
    getAgentConfig(agentType)?.worktreeCheckoutType ??
    getStore().agent.worktreeCheckoutType
  );
}

/** The caller's value when it is a non-blank string; `null`, blank, and non-strings are the unset shape an optional param arrives as. */
function harnessParam(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() !== "" ? raw : undefined;
}

/**
 * The caller's explicit `harness_type` when it names a harness this session
 * registered and this machine can launch, else undefined. The `tool_call`
 * listener reads raw input and must not throw, so an unknown or unlaunchable
 * value is left alone here — `resolveRequestedHarness` raises it at parse.
 */
export function requestedHarnessId(raw: unknown): AnyHarnessId | undefined {
  const id = harnessParam(raw);
  if (id === undefined) return undefined;
  if (getHarnessRegistry().get(id) === undefined) return undefined;
  return isAvailable(id, getHarnessAvailability()) ? id : undefined;
}

/**
 * Validate a caller-supplied `harness_type` at parse. An id no harness
 * registered and one this machine cannot launch are both refusals: an explicit
 * request has no fallback, unlike the template and config path. Returns the id
 * when usable, and undefined when the caller left it unset.
 */
export function resolveRequestedHarness(
  raw: unknown,
): AnyHarnessId | undefined {
  const value = harnessParam(raw);
  if (value === undefined) return undefined;

  const harnesses = getHarnessRegistry();
  if (harnesses.get(value) === undefined) {
    throw new Error(
      `Unknown harness_type "${value}": valid harnesses are ${harnesses.ids().join(", ")}. Nothing was spawned. Omit \`harness_type\` to use the agent template's harness, then the configured default.`,
    );
  }

  const availability = getHarnessAvailability();
  if (!isAvailable(value, availability)) {
    throw new Error(
      `Harness "${value}" cannot be launched on this machine — this machine can launch ${selectable(harnesses.ids(), availability).join(", ")}. Nothing was spawned. Omit \`harness_type\` to use the agent template's harness, then the configured default.`,
    );
  }

  return value;
}

/** Which harness launches this agent: the caller's `harness_type` wins, then the agent template's `harness_type`, then the config setting, read at call time like the other spawn defaults. An explicit value is validated at parse and used as-is; a configured or template harness this machine cannot launch falls back to pi. */
export function resolveHarnessType(
  agentType: string,
  requested?: AnyHarnessId,
): AnyHarnessId {
  if (requested !== undefined) return requested;
  const configured =
    getAgentConfig(agentType)?.harnessType ?? getStore().agent.harnessType;
  return getHarnessRegistry().resolve(configured, getHarnessAvailability());
}

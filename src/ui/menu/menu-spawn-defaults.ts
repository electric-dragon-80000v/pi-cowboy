/**
 * menu-spawn-defaults.ts — the spawn-defaults rows the topmost agents menu hosts:
 * the default agent type and the default orchestrator, each with its picker.
 *
 * A row shows the value in force: one that resolves nothing reads as the
 * built-in fallback a spawn uses, which the session already reported when it
 * loaded the templates. A pick pre-selects that value and persists through the
 * store, so the row's host repaints from the store rather than from the
 * picker's return.
 */

import type { SettingItem } from "@earendil-works/pi-tui";
import type { Theme } from "../types.js";
import {
  getAgentConfig,
  getAvailableTypes,
} from "../../templates/agents/agent-types.js";
import { getAvailableOrchestrators } from "../../templates/orchestrators/orchestrator-types.js";
import {
  resolveDefaultAgentType,
  resolveDefaultOrchestratorName,
} from "../../agents/spawn-defaults.js";
import { DEFAULT_ORCHESTRATORS } from "../../templates/orchestrators/default-orchestrators.js";
import { DEFAULT_AGENT_TYPE, DEFAULT_ORCHESTRATOR_NAME } from "../../types.js";
import { SearchableSelectDialog } from "../searchable-select.js";
import { getStore } from "../../shell.js";
import { type Notify, type SubmenuFactory } from "./helpers.js";

/** Picker over registered agent types (current default carries ✓); applies to the next spawn. */
function createAgentTypeSubmenu(
  store: ReturnType<typeof getStore>,
  notify: Notify,
  theme: Theme,
  current: string,
): SubmenuFactory {
  return (_currentValue, done) => {
    const names = getAvailableTypes();
    // An empty registry has nothing to pick; a stand-in default would persist a type no spawn can resolve.
    if (names.length === 0) notify("No agent types available", "error");
    const items = names.map((name) => ({
      value: name,
      label: name,
      provider: getAgentConfig(name)?.description ?? "",
    }));
    return new SearchableSelectDialog(
      items,
      current,
      {
        onSelect: (value) => {
          if (value != null) {
            store.mutate.agent.setDefaultAgentType(value);
            notify(`Agent set to ${value}`, "info");
          }
          done(value ?? undefined);
        },
        onCancel: () => done(),
      },
      theme,
    );
  };
}

/** Picker over registered orchestrators (code defaults when the registry is empty); current default carries ✓. */
function createOrchestratorSubmenu(
  store: ReturnType<typeof getStore>,
  notify: Notify,
  theme: Theme,
  current: string,
): SubmenuFactory {
  return (_currentValue, done) => {
    const available = getAvailableOrchestrators();
    const names =
      available.length > 0 ? available : Object.keys(DEFAULT_ORCHESTRATORS);
    const items = names.map((name) => ({ value: name, label: name }));
    return new SearchableSelectDialog(
      items,
      current,
      {
        onSelect: (value) => {
          if (value != null) {
            store.mutate.agent.setDefaultOrchestrator(value);
            notify(`Default orchestrator set to ${value}`, "info");
          }
          done(value ?? undefined);
        },
        onCancel: () => done(),
      },
      theme,
    );
  };
}

/** What a spawn-defaults row needs from its host menu. */
export interface SpawnDefaultsRowOptions {
  store: ReturnType<typeof getStore>;
  notify: Notify;
  theme: Theme;
}

/**
 * The Agent row: the configured type's key in force, else the code
 * `general-purpose`. Silent — the session reported the fallback when it loaded
 * the templates, and a row must not repeat it every time the menu opens.
 */
export function buildDefaultAgentTypeRow(
  options: SpawnDefaultsRowOptions,
): SettingItem {
  const current = resolveDefaultAgentType();
  return {
    id: "defaultAgentType",
    label: "Agent",
    currentValue: current,
    submenu: createAgentTypeSubmenu(
      options.store,
      options.notify,
      options.theme,
      current,
    ),
    description: `Agent type used when cowboy_agent omits \`agent_type\`. Default: ${DEFAULT_AGENT_TYPE}.`,
  };
}

/**
 * The Orchestrator row: the configured value's key in force, else the code
 * `default`. Silent for the same reason as the agent row.
 */
export function buildDefaultOrchestratorRow(
  options: SpawnDefaultsRowOptions,
): SettingItem {
  const current = resolveDefaultOrchestratorName();
  return {
    id: "defaultOrchestrator",
    label: "Orchestrator",
    currentValue: current,
    submenu: createOrchestratorSubmenu(
      options.store,
      options.notify,
      options.theme,
      current,
    ),
    description: `Orchestration template used for every cowboy_agent spawn; the tool accepts no per-call orchestrator input. Default: ${DEFAULT_ORCHESTRATOR_NAME}.`,
  };
}

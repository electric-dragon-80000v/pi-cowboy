/**
 * menu-agent-settings.ts — the spawn-options screen: spawn defaults, delivery,
 * worktrees, and tools.
 *
 * SettingsList keeps cursor state internally (ctx.ui.select resets it).
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Input, type SettingItem } from "@earendil-works/pi-tui";
import type { Theme } from "../types.js";
import { defaultWorktreeRoot } from "../../paths.js";
import {
  HARNESS_IDS,
  parseHarnessId,
  type AnyHarnessId,
} from "../../agents/harness.js";
import {
  isAvailable,
  selectable,
  type Availability,
} from "../../availability.js";
import {
  DEFAULT_WORKTREE_PREFIX,
  isWorktreePrefix,
  parseWorktreeCheckoutType,
  parseWorktreeMaterialization,
  VALID_WORKTREE_CHECKOUT_TYPES,
  VALID_WORKTREE_MATERIALIZATIONS,
  WORKTREE_PREFIX_MAX_LENGTH,
} from "../../spawn/worktree-policy.js";
import {
  getCowAvailability,
  getHarnessAvailability,
  getHarnessRegistry,
  getHarnessType,
  getPiInstance,
  getStore,
  getWatchdog,
  getWorktreeMaterialization,
} from "../../shell.js";
import { refreshCowSupportProbe } from "../../cow-support-launch.js";
import {
  PollingPeriodSecondsSchema,
  STALL_THRESHOLD_EXPECTED,
  StallThresholdSecondsSchema,
  WATCHDOG_POLLING_PERIOD_EXPECTED,
  WATCHDOG_POLLING_OFF,
  type WatchdogPollingPeriod,
} from "../../config/watchdog-polling.js";
import { createSchemaSubmenu } from "./submenus/numeric-input.js";
import { SettingsListWrapper } from "./wrappers/settings-list.js";
import { menuSettingsList, MenuSession } from "./menu-session.js";
import type { MenuLevel } from "./menu-levels.js";
import { SEPARATOR_ID, buildSettingsListTheme, headerItem } from "./helpers.js";

/** The row's rendering of the polling period: seconds, or `off` when polling is disabled. */
function watchdogPollingPeriodText(period: WatchdogPollingPeriod): string {
  return period === WATCHDOG_POLLING_OFF ? "Off" : `${period}s`;
}

/**
 * The harness row's description. Narrows with the row: an unlaunchable harness is
 * named as missing rather than silently absent from the values.
 */
function harnessDescription(availability: Availability<AnyHarnessId>): string {
  const base =
    "Harness that launches agents whose template omits harness_type. pi = the real pi binary; pig and pi-bolt = pi-compatible binaries launched through a shell function in the agent's own pane; opencode and codex = binaries of their own launched as their interactive UIs in the agent's own pane.";
  const missing = HARNESS_IDS.filter(
    (id) => id !== "pi" && !isAvailable(id, availability),
  );
  const withMissing =
    missing.length === 0 ? base : `${base} Not on PATH: ${missing.join(", ")}.`;
  const harnesses = getHarnessRegistry();
  // A plugin's harness is as launchable a default as a built-in's; name the ones
  // this machine registered so the row lists everything the value can carry.
  const plugins = offerableHarnesses().filter(
    (id) => parseHarnessId(id) === undefined,
  );
  return plugins.length === 0
    ? withMissing
    : `${withMissing} Plugin harnesses: ${plugins.map((id) => harnesses.displayName(id)).join(", ")}.`;
}

/** The harnesses the row offers: registered and launchable here. */
function offerableHarnesses(): AnyHarnessId[] {
  return [...selectable(getHarnessRegistry().ids(), getHarnessAvailability())];
}

export function spawnOptionsLevel(ctx: ExtensionCommandContext): MenuLevel {
  const store = getStore();

  const buildItems = (theme: Theme): SettingItem[] => {
    return [
      headerItem(theme, "Spawn defaults"),
      { id: SEPARATOR_ID, label: " ", currentValue: "" },
      {
        id: "harnessType",
        label: "Default harness",
        currentValue: getHarnessType(),
        values: offerableHarnesses(),
        description: harnessDescription(getHarnessAvailability()),
      },
      {
        id: "watchdogInterval",
        label: "Watchdog polling period",
        currentValue: watchdogPollingPeriodText(store.agent.watchdogInterval),
        submenu: (_initialValue: string, done: (value?: string) => void) =>
          createSchemaSubmenu(ctx, {
            schema: PollingPeriodSecondsSchema,
            expected: WATCHDOG_POLLING_PERIOD_EXPECTED,
            onValid: (seconds) => {
              store.mutate.agent.setWatchdogPollingPeriod(seconds);
              getWatchdog().rearm();
              ctx.ui.notify(
                `Watchdog polling period set to ${seconds}s`,
                "info",
              );
            },
            empty: {
              kind: "clear",
              onEmpty: () => {
                store.mutate.agent.setWatchdogPollingPeriod(
                  WATCHDOG_POLLING_OFF,
                );
                getWatchdog().rearm();
                ctx.ui.notify("Watchdog polling off", "info");
              },
            },
          })(
            store.agent.watchdogInterval === WATCHDOG_POLLING_OFF
              ? ""
              : String(store.agent.watchdogInterval),
            (value) =>
              done(
                value === undefined
                  ? undefined
                  : watchdogPollingPeriodText(store.agent.watchdogInterval),
              ),
          ),
        description:
          "How often live agents' panes are read to keep each run's reported phase current. Blank turns polling off.",
      },
      {
        id: "stallThreshold",
        label: "Stall threshold",
        currentValue: `${store.agent.stallThreshold}s`,
        submenu: (_initialValue: string, done: (value?: string) => void) =>
          createSchemaSubmenu(ctx, {
            schema: StallThresholdSecondsSchema,
            expected: STALL_THRESHOLD_EXPECTED,
            onValid: (seconds) => {
              store.mutate.agent.setStallThreshold(seconds);
              ctx.ui.notify(`Stall threshold set to ${seconds}s`, "info");
            },
            empty: { kind: "refuse" },
          })(String(store.agent.stallThreshold), (value) =>
            done(
              value === undefined
                ? undefined
                : `${store.agent.stallThreshold}s`,
            ),
          ),
        description:
          "How long a live agent may look quiet with no undelivered report waiting before its phase reads stalled. At least 5 seconds.",
      },
      { id: SEPARATOR_ID, label: " ", currentValue: "" },
      headerItem(theme, "Worktrees"),
      {
        id: "worktreeRoot",
        label: "Worktree root",
        currentValue: store.agent.worktreeRoot ?? "(default)",
        submenu: (initialValue: string, done: (value?: string) => void) => {
          const input = new Input();
          input.setValue(initialValue === "(default)" ? "" : initialValue);
          input.onSubmit = (value: string) => {
            const trimmed = value.trim();
            store.mutate.agent.setWorktreeRoot(trimmed || undefined);
            // The new root may sit on another volume; the launch probe answered
            // for the old one, and nothing else refreshes it. Not awaited: the
            // interactive session outlives this ~100ms probe, so its cleanup runs.
            void refreshCowSupportProbe(getPiInstance());
            ctx.ui.notify(
              trimmed
                ? `Worktree root set to ${trimmed}`
                : "Worktree root cleared (default)",
              "info",
            );
            done(trimmed || "(default)");
          };
          input.onEscape = () => done();
          return input;
        },
        description: `Where worktrees are created. Blank = ${defaultWorktreeRoot()}.`,
      },
      {
        id: "worktreePrefix",
        label: "Worktree prefix",
        currentValue: store.agent.worktreePrefix || "(none)",
        submenu: (initialValue: string, done: (value?: string) => void) => {
          const input = new Input();
          input.setValue(initialValue === "(none)" ? "" : initialValue);
          input.onSubmit = (value: string) => {
            const prefix = value.trim();
            if (!isWorktreePrefix(prefix)) {
              ctx.ui.notify(
                `Invalid prefix: up to ${WORKTREE_PREFIX_MAX_LENGTH} letters, digits, "_" or "-", not starting with "-".`,
                "error",
              );
              return;
            }
            store.mutate.agent.setWorktreePrefix(prefix);
            ctx.ui.notify(
              prefix === ""
                ? "Worktree prefix cleared (generated names carry none)"
                : `Worktree prefix set to "${prefix}"`,
              "info",
            );
            done(prefix || "(none)");
          };
          input.onEscape = () => done();
          return input;
        },
        description: `Prefix on a generated worktree's branch, directory, and agent name. Blank = no prefix. Default: ${DEFAULT_WORKTREE_PREFIX}`,
      },
      {
        id: "worktreeMaterialization",
        label: "Worktree materialization",
        currentValue: getWorktreeMaterialization(),
        values: [
          ...selectable(VALID_WORKTREE_MATERIALIZATIONS, getCowAvailability()),
        ],
        description: isAvailable("copy-on-write", getCowAvailability())
          ? "Copy-on-write = clone of the parent working tree (shares node_modules, .env). checkout = git's classic checkout, nothing shared."
          : "This volume cannot clone, so copy-on-write is unavailable and new worktrees use git's classic checkout.",
      },
      {
        id: "worktreeCheckoutType",
        label: "Worktree checkout",
        currentValue: store.agent.worktreeCheckoutType,
        values: [...VALID_WORKTREE_CHECKOUT_TYPES],
        description:
          "Where a new worktree's checkout starts when the parent has uncommitted work. clean = the worktree starts at HEAD: under copy-on-write, only ignored files like node_modules and .env are copied in; under checkout, it is git's plain checkout. dirty = the parent's work rides along: copy-on-write clones its edits and untracked files too, while checkout applies only its tracked changes, leaving untracked files behind. A clean parent starts at HEAD either way.",
      },
      { id: SEPARATOR_ID, label: " ", currentValue: "" },
      headerItem(theme, "Tools"),
      {
        id: "disableDefaultAgents",
        label: "Disable default agents",
        currentValue: store.agent.disableDefaultAgents ? "ON" : "OFF",
        values: ["ON", "OFF"],
        description:
          "Skip auto-loading built-in agent types next session; only .pi/agents types load.",
      },
    ];
  };

  const onChange = (id: string, newValue: string) => {
    switch (id) {
      case "worktreeRoot":
      case "worktreePrefix":
      case "watchdogInterval":
      case "stallThreshold":
        break;
      case "worktreeMaterialization": {
        const materialization = parseWorktreeMaterialization(newValue);
        if (materialization !== undefined) {
          store.mutate.agent.setWorktreeMaterialization(materialization);
          ctx.ui.notify(
            `Worktree materialization set to ${materialization}`,
            "info",
          );
        }
        break;
      }
      case "worktreeCheckoutType": {
        const policy = parseWorktreeCheckoutType(newValue);
        if (policy !== undefined) {
          store.mutate.agent.setWorktreeCheckoutType(policy);
          ctx.ui.notify(`Worktree checkout set to ${policy}`, "info");
        }
        break;
      }
      case "harnessType": {
        // The picker offers every registered harness, built-in or plugin, so the
        // value is written as chosen.
        store.mutate.agent.setHarnessType(newValue);
        ctx.ui.notify(`Default harness set to ${newValue}`, "info");
        break;
      }
      case "disableDefaultAgents":
        store.mutate.agent.setDisableDefaultAgents(newValue === "ON");
        ctx.ui.notify(
          `Disable default agents ${newValue} (takes effect on next session)`,
          "info",
        );
        break;
    }
  };

  return ({ theme, nav }) => {
    let rebuild: ((items: SettingItem[]) => void) | undefined;
    const items = buildItems(theme);
    const triggerRebuild = () => rebuild?.(buildItems(theme));
    const settingsList = menuSettingsList(
      items,
      10,
      buildSettingsListTheme(theme),
      (id, newValue) => {
        onChange(id, newValue);
        // Submenu rows rebuild to refresh value + tag; toggle rows update in place (a rebuild would reset the cursor).
        if (items.some((i) => i.id === id && i.submenu)) triggerRebuild();
      },
      () => nav.back(),
      nav,
      "Agent settings",
    );
    return new SettingsListWrapper(settingsList, {
      title: "Agent settings",
      theme,
      onCancel: () => nav.back(),
      onRebuild: (r) => {
        rebuild = r;
      },
    });
  };
}

export async function showSpawnOptionsMenu(
  ctx: ExtensionCommandContext,
): Promise<void> {
  await new MenuSession(ctx).run(spawnOptionsLevel(ctx));
}

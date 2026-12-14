/**
 * menu-spawn-worktree.ts — the spawn wizard's worktree step: the repo's
 * worktrees, the row that picks one, and the name field a new worktree is shown
 * after Spawn.
 *
 * The git questions belong to `src/infrastructure/git/git-worktree.ts`, reached
 * through the `git-client` facade; this module only decides what the wizard
 * offers and how a choice reads. The picker is a submenu, so it renders in place
 * of the options rows rather than opening a screen of its own.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SettingItem } from "@earendil-works/pi-tui";
import type { Theme } from "../types.js";
import {
  isGitRepo,
  listGitBranches,
  listGitWorktrees,
  type GitWorktreeEntry,
} from "../../infrastructure/git-client.js";
import {
  worktreeBranchOf,
  type WorktreeSelection,
} from "../../spawn/worktree-policy.js";
import { truncatePath } from "../format.js";
import { createSearchableSelect, type Notify } from "./helpers.js";
import { ScreenHost } from "./screen-host.js";
import { createWorktreeNameInput } from "./submenus/worktree-name.js";
import { SettingsListWrapper } from "./wrappers/settings-list.js";

/** Picker sentinels: not produced by `git worktree list`, so they cannot collide with a path. */
const INHERIT_WORKTREE_VALUE = "__inherit_worktree__";
const CREATE_NEW_WORKTREE_VALUE = "__create_new_worktree__";

/** Picker sentinel for the default base; no ref is spelled this way. */
const DEFAULT_BASE_VALUE = "__default_base_branch__";

/** Real paths are shown by this much of their tail; the row still carries the whole path. */
const WORKTREE_PATH_TRUNCATE_LEN = 60;

/**
 * The Worktree row's choice: the same vocabulary the cowboy_agent tool
 * accepts. `new` has no name yet, because the name field comes after Spawn.
 */
export type WorktreePick = WorktreeSelection;

/** The Worktree row's summary for a pick. */
function pickLabel(pick: WorktreePick): string {
  switch (pick.kind) {
    case "inherit":
      return "Inherits parent cwd";
    case "picked":
      return pick.branch;
    case "new":
      return "New worktree";
  }
}

/** The picker's rows: a new worktree, the parent cwd, then one per existing worktree. */
function pickerItems(worktrees: readonly GitWorktreeEntry[]) {
  return [
    { value: CREATE_NEW_WORKTREE_VALUE, label: "New worktree" },
    { value: INHERIT_WORKTREE_VALUE, label: "Inherits parent cwd" },
    ...worktrees.map((entry) => ({
      value: entry.path,
      label: truncatePath(entry.path, WORKTREE_PATH_TRUNCATE_LEN),
      provider: entry.isDetached ? "detached" : (entry.branch ?? "detached"),
    })),
  ];
}

/**
 * The worktrees a spawn can pick from, or null when this session has no repo to
 * offer one (no cwd, or a cwd outside git). A repo whose listing fails still
 * offers the picker, with only the new and inherit choices.
 */
export async function loadWorktreeChoices(
  pi: ExtensionAPI,
  cwd: string | null,
): Promise<GitWorktreeEntry[] | null> {
  if (cwd === null) return null;
  if (!(await isGitRepo(pi, cwd))) return null;
  return (await listGitWorktrees(pi, cwd)) ?? [];
}

export interface WorktreeRowOptions {
  /** The pick in force, for the row's summary. */
  current: WorktreePick;
  theme: Theme;
  /** Record the pick; the summary is the picker's own `done` value. */
  onPick: (pick: WorktreePick) => void;
}

/** The Worktree row, whose picker lists the repo's checkouts. */
export function buildWorktreeRow(
  worktrees: readonly GitWorktreeEntry[],
  options: WorktreeRowOptions,
): SettingItem {
  return {
    id: "worktree",
    label: "Worktree",
    currentValue: pickLabel(options.current),
    description:
      "Run in a linked git worktree instead of parent cwd; a new one is named after Spawn",
    submenu: (_value: string, done: (value?: string) => void) => {
      const record = (pick: WorktreePick): void => {
        options.onPick(pick);
        done(pickLabel(pick));
      };
      return createSearchableSelect(
        pickerItems(worktrees),
        {
          onSelect: (value) => {
            if (value === CREATE_NEW_WORKTREE_VALUE) {
              record({ kind: "new" });
              return;
            }
            if (value === INHERIT_WORKTREE_VALUE) {
              record({ kind: "inherit" });
              return;
            }
            const entry = worktrees.find((wt) => wt.path === value);
            if (entry) {
              record({
                kind: "picked",
                path: entry.path,
                branch: worktreeBranchOf(entry),
              });
            }
          },
          onCancel: () => done(),
        },
        options.theme,
      );
    },
  };
}

/** The branches a new worktree can start from, and the one it starts from by default. */
export interface BranchChoices {
  /** Every local branch, alphabetically. */
  readonly branches: readonly string[];
  /** The branch the main checkout has checked out: what an unset base means. */
  readonly mainBranch: string | undefined;
}

/**
 * The branches a spawn can start from, or null where no worktree is offered at
 * all (no cwd, or a cwd outside git). A repo whose listing fails still answers,
 * with the default base alone.
 */
export async function loadBranchChoices(
  pi: ExtensionAPI,
  cwd: string | null,
  worktrees: readonly GitWorktreeEntry[] | null,
): Promise<BranchChoices | null> {
  if (cwd === null || worktrees === null) return null;
  return {
    branches: (await listGitBranches(pi, cwd)) ?? [],
    // `git worktree list` names the main checkout first.
    mainBranch: worktrees[0]?.branch ?? undefined,
  };
}

/** What the row says when no base was picked: the branch the spawn would use anyway. */
export function defaultBaseLabel(choices: BranchChoices): string {
  return choices.mainBranch === undefined
    ? "Default (main checkout HEAD)"
    : `Default (${choices.mainBranch})`;
}

export interface BaseBranchRowOptions {
  /** The picked base, or undefined for the default. */
  current: string | undefined;
  theme: Theme;
  /** Record the pick; undefined restores the default. */
  onPick: (base: string | undefined) => void;
}

/** The Base branch row, whose picker lists the repo's local branches. */
export function buildBaseBranchRow(
  choices: BranchChoices,
  options: BaseBranchRowOptions,
): SettingItem {
  return {
    id: "baseBranch",
    label: "Base branch",
    currentValue: options.current ?? defaultBaseLabel(choices),
    description:
      "Branch a new worktree starts from; the default is the main checkout's current branch",
    submenu: (_value: string, done: (value?: string) => void) => {
      const record = (base: string | undefined, label: string): void => {
        options.onPick(base);
        done(label);
      };
      return createSearchableSelect(
        [
          { value: DEFAULT_BASE_VALUE, label: defaultBaseLabel(choices) },
          ...choices.branches.map((branch) => ({
            value: branch,
            label: branch,
          })),
        ],
        {
          onSelect: (value) => {
            // Nothing on the list carries no value at all.
            if (value === null) return;
            if (value === DEFAULT_BASE_VALUE) {
              record(undefined, defaultBaseLabel(choices));
              return;
            }
            record(value, value);
          },
          onCancel: () => done(),
        },
        options.theme,
      );
    },
  };
}

/**
 * The Worktree Name screen: one screen, opened with `prefill` and resolved with
 * the accepted name, or undefined when the user left without one.
 */
export async function showWorktreeNameStep(
  host: ScreenHost,
  notify: Notify,
  prefill: string,
): Promise<string | undefined> {
  return await host.open<string>(
    ({ theme, close }) =>
      new SettingsListWrapper(
        createWorktreeNameInput({
          prefill,
          notify,
          onDone: (name) => close(name),
          onCancel: () => close(),
        }),
        { title: "Worktree Name", theme, passthroughKeys: true },
      ),
  );
}

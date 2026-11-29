/**
 * helpers.ts — menu theme builders, numeric validation, model options,
 * separator-skip, and the searchable pick-list factory.
 */
import type {
  Component,
  SelectItem,
  SettingItem,
  SettingsListTheme,
} from "@earendil-works/pi-tui";
import type { Theme } from "../types.js";
import type { ActionNotify } from "../action-report.js";
import {
  SearchableSelectDialog,
  type SelectOption,
} from "../searchable-select.js";
import { parseModelKey } from "../../utils.js";
import {
  isPiFamilyHarness,
  TRANSCRIPT_EXTRA_KINDS,
  type AnyHarnessId,
  type TranscriptExtraKind,
} from "../../agents/harness.js";
import { asListFields, type NavigableList } from "./list-fields.js";
import { SwappableView } from "./swappable-view.js";

export { actionReport } from "../action-report.js";

/** A SettingItem submenu factory, pinned to the library's own contract. */
export type SubmenuFactory = NonNullable<SettingItem["submenu"]>;

/** Notification sink (ctx.ui.notify), so row builders skip the full context. */
export type Notify = ActionNotify;

/** Group header marker. */
const GROUP_HEADER_KIND = "group-header";
type GroupHeaderItem = SettingItem & { kind: typeof GROUP_HEADER_KIND };

/** Create a non-selectable group header row for SettingsList. */
export function headerItem(theme: Theme, label: string): GroupHeaderItem {
  return {
    id: SEPARATOR_ID,
    kind: GROUP_HEADER_KIND,
    label: theme.bold(theme.fg("accent", label)),
    currentValue: "",
  };
}

/** Separator/section-header row id; installSeparatorSkip keeps the cursor off these. */
export const SEPARATOR_ID = "__sep__";

/**
 * Separator-skip row shape: a separator is a SelectOption `value` or
 * SettingItem `id` of SEPARATOR_ID (covers group headers, which carry it as id).
 */
interface NavigableItem {
  /** SelectOption value or SettingItem id that marks a separator row. */
  id?: string;
  value?: string;
}

/** Real selectedIndex storage, off the list's own properties (see NavigableList). */
const rawIndexes = new WeakMap<object, number>();

/**
 * Keep navigation off SEPARATOR_ID rows by overriding selectedIndex with a
 * get/set pair (raw index in rawIndexes). pi-tui writes the index directly
 * on up/down, so the setter intercepts every move: travel direction first,
 * then the opposite, else stay put. Reads list.items (no caller filters).
 * The construction index is sanitized the same way, so a menu starting on a
 * header opens on the first selectable row.
 */
export function installSeparatorSkip<T extends NavigableItem>(
  list: NavigableList<T>,
): void {
  if (!Array.isArray(list.items)) return;
  const isSep = (item: T | undefined) =>
    item?.value === SEPARATOR_ID || item?.id === SEPARATOR_ID;
  // First non-separator past `start` in `step` direction, else out of bounds.
  const firstNonSepFrom = (
    items: readonly T[],
    start: number,
    step: number,
  ): number => {
    let next = start + step;
    while (next >= 0 && next < items.length && isSep(items[next])) next += step;
    return next;
  };
  const inBounds = (items: readonly T[], i: number) =>
    i >= 0 && i < items.length;
  // Seed only: first selectable at or after `start`, else nearest before, else 0.
  const seedIndex = (items: readonly T[], start: number): number => {
    const clamped = Math.max(0, Math.min(start, items.length - 1));
    for (let i = clamped; i < items.length; i += 1) {
      if (!isSep(items[i])) return i;
    }
    for (let i = clamped - 1; i >= 0; i -= 1) {
      if (!isSep(items[i])) return i;
    }
    return 0;
  };
  // Read before defineProperty: after it, the getter returns the unseeded WeakMap entry.
  const initialIndex = list.selectedIndex ?? 0;
  Object.defineProperty(list, "selectedIndex", {
    get() {
      return rawIndexes.get(list);
    },
    set(idx: number) {
      const items = list.items;
      const cur = rawIndexes.get(list) ?? 0;
      const clamped = Math.max(0, Math.min(idx, items.length - 1));
      if (!isSep(items[clamped])) {
        rawIndexes.set(list, clamped);
        return;
      }
      // Landed on a separator: travel direction first, then the opposite.
      const step = idx > cur ? 1 : -1;
      const fwd = firstNonSepFrom(items, clamped, step);
      const back = firstNonSepFrom(items, clamped, -step);
      if (inBounds(items, fwd)) rawIndexes.set(list, fwd);
      else if (inBounds(items, back)) rawIndexes.set(list, back);
      else rawIndexes.set(list, clamped);
    },
    configurable: true,
  });
  rawIndexes.set(list, seedIndex(list.items, initialIndex));
}

/**
 * How each record kind reads as a row. Keyed by the kind union, so a kind added
 * to the vocabulary fails to compile until it has a row.
 */
const TRANSCRIPT_EXTRA_LABELS: Readonly<
  Record<
    TranscriptExtraKind,
    { readonly label: string; readonly description: string }
  >
> = {
  thinking: {
    label: "Include thinking",
    description: "Add the model's reasoning to the transcript",
  },
  "tool-call": {
    label: "Include tool calls",
    description: "Add each tool call and its result to the transcript",
  },
};

/** A toggle row's value: the kind it flips, behind one fixed prefix. */
const TOGGLE_VALUE_PREFIX = "include:";

/** The checkbox a row shows for a kind in `selected`. */
function transcriptToggleLabel(
  kind: TranscriptExtraKind,
  selected: readonly TranscriptExtraKind[],
): string {
  return `${selected.includes(kind) ? "[x]" : "[ ]"} ${TRANSCRIPT_EXTRA_LABELS[kind].label}`;
}

/**
 * The rows that choose what the transcript carries, in the one order they read
 * in. Each is an ordinary SelectList row: the list has no checkbox of its own,
 * so the box lives in the label and the selection stays the caller's.
 */
export function transcriptToggleRows(
  selected: readonly TranscriptExtraKind[],
): SelectItem[] {
  return TRANSCRIPT_EXTRA_KINDS.map((kind) => ({
    value: `${TOGGLE_VALUE_PREFIX}${kind}`,
    label: transcriptToggleLabel(kind, selected),
    description: TRANSCRIPT_EXTRA_LABELS[kind].description,
  }));
}

/** The kind a row flips, or undefined for a row that does something else. */
export function transcriptToggleKindOf(item: {
  readonly value: string;
}): TranscriptExtraKind | undefined {
  if (!item.value.startsWith(TOGGLE_VALUE_PREFIX)) return undefined;
  const name = item.value.slice(TOGGLE_VALUE_PREFIX.length);
  return TRANSCRIPT_EXTRA_KINDS.find((kind) => kind === name);
}

/** `selected` with one kind flipped, in the vocabulary's own order. */
export function flipTranscriptExtra(
  selected: readonly TranscriptExtraKind[],
  kind: TranscriptExtraKind,
): readonly TranscriptExtraKind[] {
  const flipped = new Set(selected);
  if (!flipped.delete(kind)) flipped.add(kind);
  return TRANSCRIPT_EXTRA_KINDS.filter((candidate) => flipped.has(candidate));
}

/**
 * Repaint the toggle rows already in `list` for `selected`. The rows never move
 * or change count, so the cursor stays on the row just flipped; the keypress's
 * own frame carries the repaint.
 */
export function repaintTranscriptToggles(
  list: Component,
  selected: readonly TranscriptExtraKind[],
): void {
  const fields = asListFields<SelectItem>(list);
  for (const item of fields.items) {
    const kind = transcriptToggleKindOf(item);
    if (kind === undefined) continue;
    item.label = transcriptToggleLabel(kind, selected);
  }
  // The list renders the filtered rows, so both must be the same array.
  fields.filteredItems = fields.items;
}
/**
 * SelectOptions from "provider/model-id" strings, (none) row first.
 * With currentModel/mergedModels: current, then merged, then the rest.
 *
 * `mergedModels` is the picker's own offering beside its harness's list — pi's
 * configured models, on pi's rows. It is required so every caller states what
 * it merges; a row that has nothing to merge passes an empty list.
 */
export function buildModelOptions(
  rawOptions: readonly string[],
  currentModel: string | null,
  mergedModels: readonly string[],
): SelectOption[] {
  const items: SelectOption[] = [
    { value: null, label: "(none)", provider: "" },
  ];

  const parsed: SelectOption[] = [];
  for (const opt of rawOptions) {
    const parsedKey = parseModelKey(opt);
    if (!parsedKey) continue;
    parsed.push({
      value: opt,
      label: parsedKey.modelId,
      provider: parsedKey.provider,
    });
  }

  if (currentModel === null && mergedModels.length === 0) {
    items.push(...parsed);
    return items;
  }

  const current: SelectOption[] = [];
  const merged: SelectOption[] = [];
  const remaining: SelectOption[] = [];

  const added = new Set<string>();

  if (currentModel) {
    const currentParsed = parseModelKey(currentModel);
    if (currentParsed) {
      current.push({
        value: currentModel,
        label: currentParsed.modelId,
        provider: currentParsed.provider,
      });
      added.add(currentModel);
    }
  }

  for (const modelId of mergedModels) {
    if (added.has(modelId)) continue;
    const parsedKey = parseModelKey(modelId);
    if (parsedKey) {
      merged.push({
        value: modelId,
        label: parsedKey.modelId,
        provider: parsedKey.provider,
      });
      added.add(modelId);
    }
  }

  for (const item of parsed) {
    if (item.value != null && !added.has(item.value)) {
      remaining.push(item);
    }
  }

  items.push(...current, ...merged, ...remaining);
  return items;
}

/** Deduplicated configured model ids (default + per-type overrides). */
export function extractConfiguredModels(
  agentConfig: Readonly<{
    default: string | null;
    [agentType: string]:
      | string
      | null
      | undefined
      | boolean
      | number
      | Record<string, string | null>;
  }>,
): string[] {
  const models: string[] = [];

  if (agentConfig.default && typeof agentConfig.default === "string") {
    models.push(agentConfig.default);
  }

  for (const [key, value] of Object.entries(agentConfig)) {
    if (key !== "default" && typeof value === "string" && value.includes("/")) {
      models.push(value);
    }
  }

  return [...new Set(models)];
}

/**
 * The configured keys a picker may merge ahead of its harness's list. Only pi's
 * own rows do: the pi family shares pi's configuration and pi's catalog, while
 * every other harness's list is the whole offering, so its picker must show no
 * key that harness would not launch.
 */
export function mergedModelsForHarness(
  harnessId: AnyHarnessId,
  configuredModels: readonly string[],
): readonly string[] {
  return isPiFamilyHarness(harnessId) ? configuredModels : [];
}

/** Build a SettingsListTheme from a pi-coding-agent Theme. */
export function buildSettingsListTheme(theme: {
  fg(color: string, text: string): string;
  bold(text: string): string;
}): SettingsListTheme {
  return {
    label: (text, selected) => (selected ? theme.fg("accent", text) : text),
    value: (text, selected) =>
      selected ? theme.fg("accent", text) : theme.fg("muted", text),
    description: (text) => theme.fg("dim", text),
    // "→ " matches the 2-space non-selected prefix, so rows don't shift under the cursor.
    cursor: theme.fg("accent", "→ "),
    hint: (text) => theme.fg("dim", text),
  };
}

/**
 * Pure numeric validation. Returns parsed number ≥ min, or undefined.
 */
export function validateNumeric(
  value: string,
  min: number,
): number | undefined {
  const trimmed = value.trim();
  // Accept integers and decimals (e.g. 0.5 for 30 seconds)
  if (!/^\d*\.?\d+$/.test(trimmed)) return undefined;
  const parsed = parseFloat(trimmed);
  if (parsed < min) return undefined;
  return parsed;
}

/** Vim navigation keys, as the arrows pi-tui's lists bind. */
const VIM_ARROWS = new Map<string, string>([
  ["k", "\x1b[A"],
  ["j", "\x1b[B"],
]);

/**
 * j/k as list navigation. pi-tui's lists bind arrows only, so this decorates a
 * list in place (handleInput on the instance; instanceof and plain field reads
 * are untouched): a key goes verbatim to an open submenu — whatever is focused
 * there decides what it means — and becomes an arrow only while this list
 * itself is the focused control.
 */
export function withVimKeys<T extends Component>(list: T): T {
  const inner = list as T & { submenuComponent?: Component | null };
  const handle = inner.handleInput?.bind(inner);
  if (!handle) return list;
  inner.handleInput = (data: string) => {
    const arrow = inner.submenuComponent ? undefined : VIM_ARROWS.get(data);
    handle(arrow ?? data);
  };
  return list;
}

/**
 * Space as a second key for rows that flip a choice. pi-tui's lists bind only
 * arrows, confirm and cancel, so a SelectList has no Space of its own and a
 * toggle row could otherwise be flipped only with the confirm key it shares
 * with every committing row. `toggleFocusedRow` says whether the row under the
 * cursor was one: a row it declines leaves the key to the list, and an open
 * submenu keeps its own keys.
 */
export function withSpaceToggle<T extends Component>(
  list: T,
  toggleFocusedRow: () => boolean,
): T {
  const inner = list as T & {
    submenuComponent?: Component | null;
    handleInput?: (data: string) => void;
  };
  const handle = inner.handleInput?.bind(inner);
  if (!handle) return list;
  inner.handleInput = (data: string) => {
    if (data === " " && !inner.submenuComponent && toggleFocusedRow()) return;
    handle(data);
  };
  return list;
}

/** SelectListTheme matching buildSettingsListTheme's style. */
export function buildSelectListTheme(theme: {
  fg(color: string, text: string): string;
  bold(text: string): string;
}): import("@earendil-works/pi-tui").SelectListTheme {
  return {
    selectedPrefix: () => theme.fg("accent", "→ "),
    selectedText: (text) => theme.fg("accent", text),
    description: (text) => theme.fg("muted", text),
    scrollInfo: (text) => theme.fg("dim", text),
    noMatch: (text) => theme.fg("dim", text),
  };
}

/**
 * Searchable pick-list submenu over a flat option list. onSelect may return
 * a Component to chain into; returning void leaves closing to done().
 */
export function createSearchableSelect(
  items: SelectOption[],
  callbacks: {
    onSelect: (value: string | null) => Component | void;
    onCancel: () => void;
  },
  theme: Theme,
): Component {
  let view: SwappableView;
  const selector = new SearchableSelectDialog(
    items,
    null,
    {
      onSelect: (value) => {
        const next = callbacks.onSelect(value);
        if (next) view.activate(next);
      },
      onCancel: callbacks.onCancel,
    },
    theme,
  );
  view = new SwappableView(selector);
  return view;
}

/** How the status menu's off-menu actions name the ids they were handed. */
export function agentSubject(ids: readonly string[]): string {
  return ids.length === 1 ? `agent ${ids[0]}` : `${ids.length} agent(s)`;
}

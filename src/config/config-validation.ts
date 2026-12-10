/**
 * config-validation.ts — load-time validation for config files.
 * Invalid values are dropped so built-in defaults apply; file bytes are
 * untouched and each drop warns once with file, key, got, and expected.
 * Values are kept as written: nothing here trims or rewrites one. The schemas
 * are Zod, and the layer they return is typed from the config shape, so no
 * reader below this boundary handles `unknown`.
 */
import { z } from "zod";
import { HARNESS_IDS, type AnyHarnessId } from "../agents/harness.js";
import {
  sanitizeEnv,
  type EnvOverrides,
  type EnvProblem,
} from "../agents/harness/env-overrides.js";
import type { SubagentsConfig } from "../models/model-precedence.js";
import { isRecord } from "../predicates.js";
import { parsePoolKey } from "../concurrency-pools.js";
import {
  isWorktreePrefix,
  WORKTREE_PREFIX_MAX_LENGTH,
} from "../spawn/worktree-policy.js";
import {
  DEFAULT_MODEL_BY_HARNESS_KEY,
  DEFAULT_THINKING_BY_HARNESS_KEY,
  THINKING_BY_TYPE_KEY,
} from "./types.js";
import type { RawConfig } from "./config-io.js";
import {
  CONCURRENCY_LIMIT_EXPECTED,
  isConcurrencyLimit,
} from "./concurrency-limit.js";
import {
  CONFIGURED_WATCHDOG_POLLING_PERIOD_EXPECTED,
  STALL_THRESHOLD_EXPECTED,
  StallThresholdSecondsSchema,
  WatchdogPollingPeriodSchema,
} from "./watchdog-polling.js";

/** One agent key's schema, and the wording a warning names its expected shape with. */
interface KeySpec {
  schema: z.ZodType<string | boolean | number | null>;
  expected: string;
  /** How the warning says the key is fixed; the menu's wording unless the key has no row. */
  fix?: string;
}

/** How a value is fixed when the `/cowboy` menu carries a row for its key. */
const MENU_FIX =
  "Set it again in the /cowboy menu, or edit or delete the file to fix it.";

/** How a value is fixed when no menu row carries its key. */
export const FILE_FIX = "Edit or delete the key in that file to fix it.";

/** A share of records, zero to one. */
const RATIO: KeySpec = {
  schema: z.number().min(0).max(1),
  expected: "a number from 0 to 1",
  fix: FILE_FIX,
};
/** A poll period: seconds with millisecond precision, or `"off"` for no polling. */
const WATCHDOG_POLLING_PERIOD: KeySpec = {
  schema: WatchdogPollingPeriodSchema,
  expected: CONFIGURED_WATCHDOG_POLLING_PERIOD_EXPECTED,
};
/** A stall threshold: seconds with millisecond precision, from five. */
const STALL_THRESHOLD: KeySpec = {
  schema: StallThresholdSecondsSchema,
  expected: STALL_THRESHOLD_EXPECTED,
};

const MODEL_KEY: KeySpec = {
  schema: z.union([z.string(), z.null()]),
  expected: "string or null",
};
const BOOL: KeySpec = { schema: z.boolean(), expected: "boolean" };
const SYSTEM_PROMPT_MODE: KeySpec = {
  schema: z.enum(["replace", "inherit", "custom"]),
  expected: '"replace" | "inherit" | "custom"',
};
const THINKING: KeySpec = {
  schema: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
  expected: '"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"',
};
const WORKTREE_MATERIALIZATION: KeySpec = {
  schema: z.enum(["copy-on-write", "checkout"]),
  expected: '"copy-on-write" | "checkout"',
};
const WORKTREE_CHECKOUT_TYPE: KeySpec = {
  schema: z.enum(["dirty", "clean"]),
  expected: '"dirty" | "clean"',
};
/**
 * A generated-name prefix. Empty is a real value (the name starts at the task
 * slug); otherwise it must stay inside what a git branch and a herdr agent name
 * accept, and short enough that the prefix plus a minimal name fits.
 */
const WORKTREE_PREFIX: KeySpec = {
  schema: z.string().refine(isWorktreePrefix),
  expected: `a string of up to ${WORKTREE_PREFIX_MAX_LENGTH} letters, digits, "_" or "-", not starting with "-"; empty for no prefix`,
};
/** A non-empty string with a non-space character; ids and paths are read exactly as written. */
const NON_BLANK_STRING = z
  .string()
  .min(1)
  .refine((value) => /\S/.test(value));
/** The same rule where an agent key table names its expected shape. */
const NON_BLANK: KeySpec = {
  schema: NON_BLANK_STRING,
  expected: "non-empty string",
};
/** Built from the harness vocabulary, so a newly added harness is configurable without touching this file. */
const HARNESS_EXPECTED = HARNESS_IDS.map((id) => `"${id}"`).join(" | ");
/**
 * The per-harness default models. Validated per entry rather than as one value:
 * a key that is not a non-empty harness id is dropped with a warning while every
 * other entry survives, the way a concurrency map is cleaned. The vocabulary is
 * open — a plugin harness's own id is as valid a key as a built-in's — so the
 * check is "a non-empty string", not membership in `HARNESS_IDS`.
 */
const HARNESS_DEFAULT_MODELS_EXPECTED = `an object keyed by a harness id (${HARNESS_EXPECTED} or a plugin's), with string or null values`;
/** A thinking token is non-blank in whatever vocabulary names it; the harness that reads it is what decides whether it means anything. */
const HARNESS_DEFAULT_THINKING_EXPECTED = `an object keyed by a harness id (${HARNESS_EXPECTED} or a plugin's), with a non-empty thinking token or null per entry`;
const THINKING_BY_TYPE_EXPECTED =
  "an object keyed by an agent type, with a non-empty thinking token or null per entry";
const THINKING_TOKEN_EXPECTED = "non-empty string or null";

/** A per-entry value naming a model key: any string, or null for "none at this layer". */
const isModelKeyOrNull = (value: unknown): value is string | null =>
  typeof value === "string" || value === null;

/** A per-entry value naming a thinking token: a non-blank string, or null for "none at this layer". */
const isThinkingTokenOrNull = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && /\S/.test(value));

/** An agent key outside the table is a per-type model key. */
const AGENT_KEY_SPECS: Record<string, KeySpec> = {
  default: MODEL_KEY,
  defaultAgentType: NON_BLANK,
  defaultOrchestrator: NON_BLANK,
  systemPromptMode: SYSTEM_PROMPT_MODE,
  includeContextFiles: BOOL,
  defaultThinking: THINKING,
  loadSkillsImplicitly: BOOL,
  loadExtensionsImplicitly: BOOL,
  disableDefaultAgents: BOOL,
  extensionEnabled: BOOL,
  showActiveIndicator: BOOL,
  grazingEnabled: BOOL,
  worktreeRoot: NON_BLANK,
  worktreePrefix: WORKTREE_PREFIX,
  worktreeMaterialization: WORKTREE_MATERIALIZATION,
  worktreeCheckoutType: WORKTREE_CHECKOUT_TYPE,
  handoverMaxExcludedRatio: RATIO,
  watchdogInterval: WATCHDOG_POLLING_PERIOD,
  stallThreshold: STALL_THRESHOLD,
  // The harness setting takes any harness id — a built-in's or a plugin's — and
  // so does `harness_type`, on a template and in a tool call. Config cannot
  // check registration (it loads before any plugin does), so the value is shape
  // only here; the session's registry is what decides an id exists.
  harnessType: NON_BLANK,
};

function describeValue(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  if (typeof value === "object") return "object";
  return typeof value;
}

/** The one wording every incompatible-value warning uses. */
export function incompatibleWarning(
  filePath: string,
  keyPath: string,
  value: unknown,
  expected: string,
  fix: string,
): string {
  return (
    `[subagents] Incompatible value in ${filePath}: "${keyPath}" is ${describeValue(value)}, ` +
    `expected ${expected}. ${fix}`
  );
}

function warnIncompatible(
  filePath: string,
  keyPath: string,
  value: unknown,
  expected: string,
  fix: string = MENU_FIX,
): void {
  console.warn(incompatibleWarning(filePath, keyPath, value, expected, fix));
}

const EXPECTED_OBJECT = "object";

/** Validate one file layer, dropping invalid values. Never throws: bad input reads as empty. */
export function validateRawLayer(raw: unknown, filePath: string): RawConfig {
  const cleaned: RawConfig = {};
  if (!isRecord(raw)) {
    warnIncompatible(filePath, "(config)", raw, EXPECTED_OBJECT);
    return cleaned;
  }

  if (raw.agent !== undefined) {
    if (!isRecord(raw.agent)) {
      warnIncompatible(filePath, "agent", raw.agent, EXPECTED_OBJECT);
    } else {
      const agent = cleanAgentEntries(raw.agent, filePath);
      if (Object.keys(agent).length > 0) cleaned.agent = agent;
    }
  }

  if (raw.concurrency !== undefined) {
    const concurrency = cleanConcurrencySection(raw.concurrency, filePath);
    if (Object.keys(concurrency).length > 0) cleaned.concurrency = concurrency;
  }

  if (raw.harness !== undefined) {
    const harness = cleanHarnessSections(raw.harness, filePath);
    if (harness !== undefined) cleaned.harness = harness;
  }

  // Machine-level, so it sits at the top of the file rather than under `agent`.
  if (raw.multiplexer !== undefined) {
    const parsed = NON_BLANK_STRING.safeParse(raw.multiplexer);
    if (parsed.success) {
      cleaned.multiplexer = parsed.data;
    } else {
      warnIncompatible(
        filePath,
        "multiplexer",
        raw.multiplexer,
        NON_BLANK.expected,
      );
    }
  }

  return cleaned;
}

/**
 * Validates the structure of the `harness` configuration map. Each entry must be
 * an object. Unrecognized harness IDs are retained so plugins can claim them
 * after loading.
 */
function cleanHarnessSections(
  value: unknown,
  filePath: string,
): Record<string, Record<string, unknown>> | undefined {
  if (!isRecord(value)) {
    console.warn(
      incompatibleWarning(
        filePath,
        "harness",
        value,
        EXPECTED_OBJECT,
        FILE_FIX,
      ),
    );
    return undefined;
  }
  const kept: Record<string, Record<string, unknown>> = {};
  for (const [id, slice] of Object.entries(value)) {
    if (slice === undefined) continue;
    if (!isRecord(slice)) {
      console.warn(
        incompatibleWarning(
          filePath,
          `harness.${id}`,
          slice,
          EXPECTED_OBJECT,
          FILE_FIX,
        ),
      );
      continue;
    }
    kept[id] = cleanHarnessSlice(slice, id, filePath);
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/**
 * One harness section with its `env` table cleaned. Each variable is dropped on
 * its own, so one bad entry costs only itself. The names a harness owns are not
 * checked here: they are keyed by family, which this layer does not resolve, so
 * the launch drops them with a warning once the harness is known.
 */
function cleanHarnessSlice(
  slice: Record<string, unknown>,
  id: string,
  filePath: string,
): Record<string, unknown> {
  if (slice.env === undefined) return slice;
  const env = cleanHarnessEnv(slice.env, id, filePath);
  const rest: Record<string, unknown> = { ...slice };
  delete rest.env;
  return env === undefined ? rest : { ...rest, env };
}

/** What a warning names as expected, per reason an entry was refused. */
const ENV_PROBLEM_EXPECTED: Record<EnvProblem, string> = {
  name: "a valid environment variable name",
  reserved: "a variable that is not reserved",
  "not-string": "string",
  control: "a value without control characters",
};

/** A harness's env overrides: a map from a variable name to the value a launch carries. */
function cleanHarnessEnv(
  value: unknown,
  id: string,
  filePath: string,
): EnvOverrides | undefined {
  if (!isRecord(value)) {
    warnIncompatible(filePath, `harness.${id}.env`, value, EXPECTED_OBJECT);
    return undefined;
  }
  const env = sanitizeEnv(value, {
    // The family is not resolved at this layer, so only the universal names
    // apply here; the launch refuses a family's own names once it knows them.
    reserved: [],
    report: (name, problem, candidate) => {
      // A refused name is reported as the name; a refused value as the value.
      const aboutName = problem === "name" || problem === "reserved";
      warnIncompatible(
        filePath,
        `harness.${id}.env.${name}`,
        aboutName ? name : candidate,
        ENV_PROBLEM_EXPECTED[problem],
      );
    },
  });
  return Object.keys(env).length > 0 ? env : undefined;
}

/** An agent key outside the table is a per-type model key. */
function cleanAgentEntries(
  agent: Record<string, unknown>,
  filePath: string,
): Partial<SubagentsConfig["agent"]> {
  const kept: Partial<SubagentsConfig["agent"]> = {};
  for (const [key, value] of Object.entries(agent)) {
    if (value === undefined) continue;
    if (key === DEFAULT_MODEL_BY_HARNESS_KEY) {
      const entries = cleanEntryMap(value, filePath, {
        keyPath: `agent.${key}`,
        expected: HARNESS_DEFAULT_MODELS_EXPECTED,
        valueExpected: MODEL_KEY.expected,
        accepts: isModelKeyOrNull,
      });
      if (entries !== undefined) kept[key] = entries;
      continue;
    }
    if (
      key === DEFAULT_THINKING_BY_HARNESS_KEY ||
      key === THINKING_BY_TYPE_KEY
    ) {
      const entries = cleanEntryMap(value, filePath, {
        keyPath: `agent.${key}`,
        expected:
          key === DEFAULT_THINKING_BY_HARNESS_KEY
            ? HARNESS_DEFAULT_THINKING_EXPECTED
            : THINKING_BY_TYPE_EXPECTED,
        valueExpected: THINKING_TOKEN_EXPECTED,
        accepts: isThinkingTokenOrNull,
      });
      if (entries !== undefined) kept[key] = entries;
      continue;
    }
    const spec = AGENT_KEY_SPECS[key] ?? MODEL_KEY;
    const parsed = spec.schema.safeParse(value);
    if (parsed.success) kept[key] = parsed.data;
    else
      warnIncompatible(
        filePath,
        `agent.${key}`,
        value,
        spec.expected,
        spec.fix,
      );
  }
  return kept;
}

/** One per-entry map's shape, so its warnings can name its own keys and values. */
interface EntryMapShape {
  /** The path warnings name, e.g. `agent.thinking`. */
  keyPath: string;
  /** What the whole value must be, for the warning a non-object draws. */
  expected: string;
  /** What a rejected entry's value must have been. */
  valueExpected: string;
  accepts: (value: unknown) => value is string | null;
}

/**
 * Per-entry validation of a map from an id or an agent type to one value: a
 * blank key, or a value the map does not accept, warns and is dropped while
 * every other entry survives. An empty result reads as absent, so no layer of
 * the chain sees an empty table. Never throws.
 */
function cleanEntryMap(
  value: unknown,
  filePath: string,
  { keyPath, expected, valueExpected, accepts }: EntryMapShape,
): Record<string, string | null> | undefined {
  if (!isRecord(value)) {
    warnIncompatible(filePath, keyPath, value, expected);
    return undefined;
  }
  const kept: Record<string, string | null> = {};
  for (const [entry, candidate] of Object.entries(value)) {
    if (candidate === undefined) continue;
    if (!/\S/.test(entry)) {
      warnIncompatible(filePath, `${keyPath}.${entry}`, entry, "non-empty key");
      continue;
    }
    if (accepts(candidate)) kept[entry] = candidate;
    else
      warnIncompatible(
        filePath,
        `${keyPath}.${entry}`,
        candidate,
        valueExpected,
      );
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/** Zod-checked: a concurrency limit is a positive integer. */
function cleanConcurrencySection(
  concurrency: unknown,
  filePath: string,
): NonNullable<RawConfig["concurrency"]> {
  const kept: NonNullable<RawConfig["concurrency"]> = {};
  if (!isRecord(concurrency)) {
    warnIncompatible(filePath, "concurrency", concurrency, EXPECTED_OBJECT);
    return kept;
  }
  if (concurrency.default !== undefined) {
    if (isConcurrencyLimit(concurrency.default))
      kept.default = concurrency.default;
    else
      warnIncompatible(
        filePath,
        "concurrency.default",
        concurrency.default,
        CONCURRENCY_LIMIT_EXPECTED,
      );
  }

  const harnesses = concurrency.harnesses;
  if (harnesses !== undefined) {
    if (!isRecord(harnesses)) {
      warnIncompatible(
        filePath,
        "concurrency.harnesses",
        harnesses,
        EXPECTED_OBJECT,
      );
    } else {
      const keptHarnesses: Partial<Record<AnyHarnessId, number>> = {};
      for (const [key, value] of Object.entries(harnesses)) {
        if (!/\S/.test(key)) {
          warnIncompatible(
            filePath,
            `concurrency.harnesses.${key}`,
            key,
            "non-empty harness id",
          );
          continue;
        }
        if (isConcurrencyLimit(value)) keptHarnesses[key] = value;
        else
          warnIncompatible(
            filePath,
            `concurrency.harnesses.${key}`,
            value,
            CONCURRENCY_LIMIT_EXPECTED,
          );
      }
      if (Object.keys(keptHarnesses).length > 0) kept.harnesses = keptHarnesses;
    }
  }

  const sections = {
    providers: {
      // A provider pool key is "<harness>:<provider>"; a bare key means pi.
      level: "provider",
      expected: 'a provider key "provider" or "<harness>:<provider>"',
    },
    models: {
      // A model pool key is "<harness>:<provider>/<model>"; a bare key means pi.
      level: "model",
      expected:
        'a model key "provider/model" or "<harness>:<provider>/<model>"',
    },
  } as const;
  for (const section of ["providers", "models"] as const) {
    const entries = concurrency[section];
    if (entries === undefined) continue;
    if (!isRecord(entries)) {
      warnIncompatible(
        filePath,
        `concurrency.${section}`,
        entries,
        EXPECTED_OBJECT,
      );
      continue;
    }
    const { level, expected } = sections[section];
    const keptEntries: Record<string, number> = {};
    for (const [key, value] of Object.entries(entries)) {
      // A malformed key drops only its own entry: the rest of the map survives.
      if (parsePoolKey(key)?.kind !== level) {
        warnIncompatible(
          filePath,
          `concurrency.${section}.${key}`,
          key,
          expected,
        );
        continue;
      }
      if (isConcurrencyLimit(value)) keptEntries[key] = value;
      else
        warnIncompatible(
          filePath,
          `concurrency.${section}.${key}`,
          value,
          CONCURRENCY_LIMIT_EXPECTED,
        );
    }
    if (Object.keys(keptEntries).length > 0) kept[section] = keptEntries;
  }
  return kept;
}

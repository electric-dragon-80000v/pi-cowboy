/**
 * configured-template.ts — the one rule for a setting that names a template.
 *
 * `agent.defaultAgentType` and `agent.defaultOrchestrator` both hold a name
 * first: a value the session's registry already answers is used as it is.
 * Failing that, the value may name an existing `.toml` file, injected as a
 * fallback entry of its own so it never competes with a registered name. When
 * neither answers, the built-in default is used and the fallback is reported,
 * so no spawn changes template silently.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { expandTilde } from "../paths.js";
import type { TemplateFileRead, TemplateNotify } from "./template-files.js";

const TEMPLATE_EXTENSION = ".toml";

/**
 * The configured value as a template file this session can inject: `~/`
 * expanded, absolute, `.toml`, and existing. Anything else — a bare name, a
 * relative path, a missing file — names no file.
 */
export async function configuredTemplatePath(
  value: string,
): Promise<string | undefined> {
  const expanded = expandTilde(value);
  if (!path.isAbsolute(expanded) || !expanded.endsWith(TEMPLATE_EXTENSION)) {
    return undefined;
  }
  try {
    return (await fs.promises.stat(expanded)).isFile() ? expanded : undefined;
  } catch {
    return undefined;
  }
}

/** A name lookup's outcome: the key it answers, the keys it cannot choose between, or nothing. */
export type TemplateNameResolution =
  | { readonly kind: "resolved"; readonly key: string }
  | { readonly kind: "ambiguous"; readonly candidates: string[] }
  | { readonly kind: "not-found" };

/**
 * A registry's answer for one name: exact, then a single case-insensitive
 * match. A name two entries differ on only by case is no answer — picking one
 * would be a guess.
 */
export function resolveTemplateName(
  entries: ReadonlyMap<string, unknown>,
  name: string,
): TemplateNameResolution {
  if (entries.has(name)) return { kind: "resolved", key: name };

  const lower = name.toLowerCase();
  const candidates: string[] = [];
  for (const key of entries.keys()) {
    if (key.toLowerCase() === lower) candidates.push(key);
  }
  if (candidates.length === 1) {
    return { kind: "resolved", key: candidates[0] };
  }
  return candidates.length > 1
    ? { kind: "ambiguous", candidates }
    : { kind: "not-found" };
}

/** The value a name answers with, or undefined when it names nothing unambiguous. */
export function findTemplate<C>(
  entries: ReadonlyMap<string, C>,
  name: string,
): C | undefined {
  const resolution = resolveTemplateName(entries, name);
  return resolution.kind === "resolved"
    ? entries.get(resolution.key)
    : undefined;
}

/** What one registry provides to the configured-value pipeline. */
export interface ConfiguredTemplateFallbackOptions<T, C> {
  /** The setting's value; undefined when unset. Trimmed here, so blank is unset. */
  readonly configured: string | undefined;
  /** The names this session registered; a value that answers one is a name, not a file. */
  readonly names: ReadonlyMap<string, C>;
  /** What the setting selects, in the warning's words: "agent type", "orchestrator". */
  readonly label: string;
  /** The file noun a refusal names: "agent", "orchestrator". */
  readonly fileNoun: string;
  /** The built-in name a value that resolves nothing falls back to. */
  readonly fallbackName: string;
  /** Reads one file into its template, or says why it cannot be used. */
  readonly read: (file: string) => Promise<TemplateFileRead<T>>;
  /** A registry's own acceptance rule, returning the refusal clause it would report. */
  readonly refuse?: (template: T) => string | undefined;
  /** The config one addressable template defines. */
  readonly config: (template: T) => C;
  readonly notify?: TemplateNotify;
}

/**
 * The configured value as its own fallback entry, keyed by the value the
 * setting holds. A name always wins: the file is read only when no registered
 * name answers. A value that names an existing file this registry cannot use
 * is reported with that reason, once; anything else that resolves nothing is
 * reported as the built-in fallback taking over. Blank is unset.
 */
export async function configuredTemplateFallback<T, C>(
  options: ConfiguredTemplateFallbackOptions<T, C>,
): Promise<Map<string, C>> {
  const { notify, names } = options;
  const value = options.configured?.trim();
  if (value === undefined || value === "") return new Map();
  if (findTemplate(names, value) !== undefined) return new Map();

  const reportFallback = (): Map<string, C> => {
    if (value !== options.fallbackName) {
      notify?.(
        configuredFallbackWarning(options.label, value, options.fallbackName),
        "warning",
      );
    }
    return new Map();
  };

  const file = await configuredTemplatePath(value);
  if (file === undefined) return reportFallback();

  const reportRefusal = (reason: string): Map<string, C> => {
    notify?.(
      `[cowboy] Default ${options.fileNoun} file ${file} ${reason}; spawns use "${options.fallbackName}".`,
      "warning",
    );
    return new Map();
  };

  const read = await options.read(file);
  if (read.kind === "refused") return reportRefusal(read.reason);
  const refused = options.refuse?.(read.template);
  if (refused !== undefined) return reportRefusal(refused);

  return new Map([[value, options.config(read.template)]]);
}

/** The warning a configured default reports when it cannot be resolved: the value it read and the fallback it took. */
export function configuredFallbackWarning(
  label: string,
  configured: string,
  fallbackName: string,
): string {
  return `Selected ${label} "${configured}" could not be found. Falling back to ${fallbackName}.`;
}

/** What a configured default needs to answer, and to report the fallback it took. */
export interface ConfiguredDefaultOptions<C> {
  /** The setting's value; undefined when unset or blank. */
  readonly configured: string | undefined;
  /** The configured value's own answer, when this session has one. */
  readonly resolve: (value: string) => C | undefined;
  /** The built-in answer, used when nothing was configured or nothing resolved. */
  readonly fallback: C;
  /** What the setting selects, in the warning's words: "orchestrator", "agent type". */
  readonly label: string;
  /** The name the warning gives `fallback`. */
  readonly fallbackName: string;
  readonly notify?: TemplateNotify;
}

/**
 * The answer a configured default puts in force: the selected value's own,
 * else the built-in fallback, which is reported through `notify`. A value that
 * is the fallback's own name is the fallback, not a miss.
 */
export function configuredDefault<C>(options: ConfiguredDefaultOptions<C>): C {
  const { configured, resolve, fallback, notify } = options;
  if (configured === undefined || configured === options.fallbackName) {
    return fallback;
  }

  const resolved = resolve(configured);
  if (resolved !== undefined) return resolved;

  notify?.(
    configuredFallbackWarning(options.label, configured, options.fallbackName),
    "warning",
  );
  return fallback;
}

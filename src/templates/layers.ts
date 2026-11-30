/**
 * layers.ts — template layers as data.
 *
 * A layer is a source of already-parsed template files and nothing else: it
 * knows no precedence and does no merging. Which fold to run over a stack is
 * the caller's decision; `overlayLayers` stacks a value by precedence.
 */

/** One source of parsed template files. */
export interface TemplateLayer<T> {
  /** The templates this layer offers now; empty when it has nothing. */
  load(): Promise<readonly T[]>;
}

/** A directory scan; a blank dir leaves the layer off. */
export function directoryLayer<T>(
  dir: string,
  scan: (dir: string) => Promise<readonly T[]>,
): TemplateLayer<T> {
  return { load: () => (dir === "" ? Promise.resolve([]) : scan(dir)) };
}

/** Templates already in hand — tests, and callers holding configs rather than a file. */
export function memoryLayer<T>(templates: readonly T[]): TemplateLayer<T> {
  return { load: async () => templates };
}

/** How an overlay fold reads one template. */
export interface OverlayRules<T, C> {
  /** The key a template defines; a blank or missing one skips it. */
  name(template: T): string | undefined | null;
  /** The config a key starts from before any layer defines it. */
  seed(name: string): C;
  /** How one template joins the config already held for its key. */
  apply(lower: C, template: T): C;
}

/**
 * Precedence fold, low → high. Every layer loads at once; the templates apply
 * in layer order, so a later layer joins what an earlier one defined.
 */
export async function overlayLayers<T, C>(
  base: Readonly<Record<string, C>>,
  layers: readonly TemplateLayer<T>[],
  rules: OverlayRules<T, C>,
): Promise<Map<string, C>> {
  const out = new Map<string, C>(Object.entries(base));
  const loaded = await Promise.all(layers.map((layer) => layer.load()));
  for (const templates of loaded) {
    for (const template of templates) {
      const name = rules.name(template);
      if (!name) continue;
      out.set(name, rules.apply(out.get(name) ?? rules.seed(name), template));
    }
  }
  return out;
}

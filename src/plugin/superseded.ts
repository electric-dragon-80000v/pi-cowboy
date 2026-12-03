/**
 * superseded.ts — installed plugin packages the built-in multiplexers replaced.
 *
 * A package is matched by its name and skipped before its module is imported:
 * importing it is what the skip exists to prevent. Its multiplexer registration
 * would be refused (a built-in owns the id), while everything else it registers
 * — a harness decoration, for one — would still land, so the base would win the
 * id but not the session. The built-in is what must win, so the whole package
 * is skipped.
 *
 * A skipped package stays installed: pi's package list is pi's, and the notice
 * names the package and the `pi uninstall` argument rather than editing that
 * list from here.
 */

import { HERDR_APP, type HostMultiplexer } from "../host-multiplexer.js";

/** One superseded package: the built-in multiplexer that answers for it now. */
export interface SupersededPlugin {
  readonly multiplexer: HostMultiplexer;
  /** The argument `pi uninstall` takes for this package, spelled as it was installed. */
  readonly uninstall: string;
}

/** The packages the base builds itself, by package name. */
const SUPERSEDED_PLUGINS: ReadonlyMap<string, SupersededPlugin> = new Map([
  [
    "pi-cowboy-exp-herdr-app",
    { multiplexer: HERDR_APP, uninstall: "npm:pi-cowboy-exp-herdr-app" },
  ],
]);

/** The built-in that replaced a package, or undefined for a package still its own. */
export function supersededPlugin(name: string): SupersededPlugin | undefined {
  return SUPERSEDED_PLUGINS.get(name);
}

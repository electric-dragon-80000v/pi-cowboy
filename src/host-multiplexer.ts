/**
 * host-multiplexer.ts — which execution multiplexer this process is running inside.
 *
 * The extension has panes to launch subagents into only when something hosts it.
 * Which built-in multiplexer does, is answered here rather than by a boolean
 * about one of them: a second built-in adds a member to `HOST_MULTIPLEXERS` and a
 * branch to the detector below, and every reader follows without a second list to
 * keep in step. A plugin multiplexer never appears here: the session resolves it
 * from the registry once plugins have loaded (see session-runtime.ts).
 *
 * Detection is environment-only and per-multiplexer — a built-in multiplexer that
 * cannot announce itself cannot host a session — and the answer is `undefined`
 * outside every built-in multiplexer rather than a default, so "not hosted at
 * all" stays distinct from "hosted by the built-in".
 */

import { assertNever } from "./utils.js";

/** The herdr multiplexer: the built-in multiplexer this package ships, and the id its addresses carry. */
export const HERDR = "herdr";

/** Herdr App's multiplexer: the terminal core behind Herdr Desktop, and the id its addresses carry. */
export const HERDR_APP = "herdr-app";

/** Rex's multiplexer: sessions of windows of layers, and the id its addresses carry. */
export const REX = "rex";

/**
 * Every multiplexer this process can be detected to run inside, in detection order.
 * The union derives from this list, so a member added here is a `HostMultiplexer`
 * everywhere at once. Each member is also a valid `AgentMultiplexer` id (see
 * agents/agent-host.ts): the multiplexer a process runs inside is one the extension
 * can register a runtime for.
 */
export const HOST_MULTIPLEXERS = [HERDR, HERDR_APP, REX] as const;

/** One member of `HOST_MULTIPLEXERS`. */
export type HostMultiplexer = (typeof HOST_MULTIPLEXERS)[number];

/** The variable herdr sets in every process it starts. */
const HERDR_ENV_VAR = "HERDR_ENV";

/**
 * The variables Rex sets in every terminal it starts: the session the terminal
 * belongs to, and the terminal's own block. Detection needs both — a session id
 * alone names nothing this process can be placed in.
 */
const REX_SESSION_VAR = "REX_SESSION";
const REX_BLOCK_VAR = "REX_BLOCK";

/** The variable Herdr App's terminal core sets in every terminal it runs: that terminal's own address. */
const HC_TERMINAL_ID_VAR = "HC_TERMINAL_ID";

/** The address of the Herdr App terminal this process runs in, or undefined outside one. */
export function hcTerminalId(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const value = env[HC_TERMINAL_ID_VAR];
  return value === undefined || value === "" ? undefined : value;
}

/** Whether an environment variable Rex sets carries a value, not merely a name. */
function rexMark(name: string): boolean {
  const value = process.env[name];
  return value !== undefined && value !== "";
}

/**
 * Whether `multiplexer` announces itself in a process it started. One branch per
 * multiplexer, exhaustive over `HostMultiplexer`: a new member fails to compile here until
 * it says how it is detected, so "we added a multiplexer" and "we can detect that
 * multiplexer" can never drift apart.
 */
function isHosting(multiplexer: HostMultiplexer): boolean {
  switch (multiplexer) {
    case HERDR:
      return process.env[HERDR_ENV_VAR] === "1";
    case HERDR_APP:
      // A herdr pane opened inside a Herdr App terminal carries both marks, and
      // the herdr session is the nearer host: its panes stay filed under the
      // session rather than under the desktop terminal beneath it.
      return process.env[HERDR_ENV_VAR] !== "1" && hcTerminalId() !== undefined;
    case REX:
      // Rex runs a terminal in a session, and both ids are what a placement needs:
      // the session to create a layer in and the block whose window it joins.
      // Rex is listed last, so a terminal nested inside another multiplexer's
      // terminal resolves to the nearer host, as herdr-app does above.
      return rexMark(REX_SESSION_VAR) && rexMark(REX_BLOCK_VAR);
    default:
      return assertNever(multiplexer);
  }
}

/**
 * Which multiplexer hosts this process, or `undefined` when none does. herdr marks
 * the processes in its panes with `HERDR_ENV=1`; a multiplexer added later detects
 * itself the same way, in this one place.
 */
/** Whether `multiplexer` announces itself in this process; one answer per built-in. */
export function multiplexerHosts(multiplexer: HostMultiplexer): boolean {
  return isHosting(multiplexer);
}

export function getHostMultiplexer(): HostMultiplexer | undefined {
  return HOST_MULTIPLEXERS.find(multiplexerHosts);
}

/**
 * Why a session runs no agents: no registered multiplexer detects itself as
 * hosting this process. A plugin multiplexer answers that question for itself
 * (see multiplexer-registry.ts), so a session inside one never reaches this
 * reason.
 */
export const NO_HOST_REASON =
  "Warning: pi-cowboy is disabled. Run pi inside herdr, Herdr App or Rex (or a compatible multiplexer plugin you have installed)";

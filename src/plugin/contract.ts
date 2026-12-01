/**
 * contract.ts — what a pi-cowboy plugin is handed and what it may register.
 *
 * A plugin is a plain pi package that declares a `pi-cowboy` key in its
 * package.json (see manifest.ts). pi-cowboy discovers it through pi's own
 * package manager (see discovery.ts) and calls its factory once, before the
 * session's first spawn, handing it an api. The factory registers harnesses and
 * execution multiplexers through that api and may return a disposer.
 *
 * The api is id-keyed and data-passed: a plugin package never shares a module
 * instance with pi-cowboy (pi packages share no dependency instances), so
 * registrations travel as plain data and every type here is structural. A plugin
 * imports these types from the `pi-cowboy/plugin` subpath — never from a
 * pi-cowboy internal path — so that subpath is the whole of the contract and a
 * plugin never reaches inside the extension.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MultiplexerRegistration } from "../agents/multiplexer-registry.js";
import type { RegisteredHarness } from "../agents/harness/harness-registry.js";
import type {
  HarnessDerivation,
  HarnessLayer,
} from "../agents/harness/harness-decoration.js";
import type { PluginHarness } from "../agents/harness.js";

export type { PluginHarness } from "../agents/harness.js";
export type { MultiplexerRegistration as PluginMultiplexer } from "../agents/multiplexer-registry.js";

/**
 * What a plugin registers through. `pi` is the same extension api pi-cowboy
 * itself holds, so a plugin reaches sessions and events; `cwd` is the project
 * root the session loaded, for the user's paths only — a plugin's own files
 * resolve against its module (`import.meta.url`), never against `cwd`.
 */
export interface CowboyPluginApi {
  readonly pi: ExtensionAPI;
  /** The user's project root, not the plugin package's directory. */
  readonly cwd: string;
  /**
   * Register one harness. The first registration for an id is kept: a plugin
   * that claims a built-in's id, or an id another plugin already claimed in this
   * load, is refused with a warning. Plugins load in package-name order and a
   * load starts from a clean registry, so which plugin wins an id is the same
   * one every session.
   */
  registerHarness(harness: PluginHarness): boolean;
  /**
   * Register a variant of an existing harness: the base's implementation, this
   * variant's environment defaults, and its own host-side hooks. The variant is
   * an ordinary harness id from here on — its own config section, model and
   * thinking defaults, concurrency pools and `harness_type` value — so nothing
   * above this call needs to know it was derived.
   *
   * The base is resolved when the variant is used, not here, so a plugin may
   * register a variant of a harness another plugin registers later. A base that
   * never registers leaves the variant unavailable with a notice naming it.
   */
  deriveHarness(derivation: HarnessDerivation): boolean;
  /**
   * Lay behaviour over a harness this session already registered, under its own
   * id: a built-in stays its own `harness_type`, label, configuration section
   * and model tables, and what the plugin adds travels with it everywhere that
   * id is used. The vocabulary is `deriveHarness`'s — environment defaults,
   * host-side hooks, and the process-side members it takes over — so the
   * difference between the two calls is identity, not what may be declared.
   *
   * Refused with a warning when nothing is registered under the id at the
   * moment of the call: decorate a built-in, or a harness a plugin that loads
   * before this one registered.
   */
  decorateHarness(id: string, layer: HarnessLayer): boolean;
  /**
   * The harness registered under one id, or undefined when this session has
   * none. It answers for what has registered so far — plugins load in
   * package-name order — and is a read-only view: `deriveHarness` takes its base
   * by id, so a wrapper never needs to look one up first.
   */
  getHarness(id: string): RegisteredHarness | undefined;
  /**
   * Register one execution multiplexer. Its `hosts()` decides whether this
   * process runs inside it, which is both what makes a session run at all and
   * what makes the `multiplexer` config key able to prefer it.
   */
  registerMultiplexer(multiplexer: MultiplexerRegistration): boolean;
}

/** Undoes what a plugin's factory set up; run when the process unloads. */
export type CowboyPluginDisposer = () => void | Promise<void>;

/**
 * A plugin module's default export: registers through the api and may leave a
 * disposer behind, or nothing when it has nothing to undo. The two arms are the
 * two shapes a module writes — `export default (api) => {…}` and
 * `export default async (api) => {…}` — so whether setup is asynchronous is a
 * property of the module, never of the branch a particular call happens to take.
 */
export type CowboyPluginFactory =
  | ((api: CowboyPluginApi) => CowboyPluginDisposer | void)
  | ((api: CowboyPluginApi) => Promise<CowboyPluginDisposer | void>);

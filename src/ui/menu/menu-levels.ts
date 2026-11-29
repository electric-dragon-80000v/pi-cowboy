/**
 * menu-levels.ts — the levels one /cowboy menu shows, as a stack.
 *
 * The whole menu is a single `ui.custom` call: every screen it can reach — an
 * agent's actions, a pick-list, a confirmation, the spawn wizard's next step —
 * is a level on this stack, never a screen of its own. Entering is `push`,
 * going back is `pop` (or `back`, when the level below reads live state), and
 * the stack empties only when the menu is done, so "one level up" is the same
 * gesture wherever the user is.
 *
 * A level is a builder rather than a built body: the body it mounted is kept
 * while it sits below the top (pushing and popping shows exactly the view the
 * user left), and `refresh` is the explicit way to read its state again. A
 * builder that awaits can land after the user moved on, so nothing is scoped
 * to "whatever is on top": the steps a level is handed act on that level and
 * stop answering once it is no longer the top one.
 *
 * `back` is the way up for a level whose state may have moved on: it shows the
 * one below rebuilt rather than as it was left, but keeps the leaving body on
 * the screen until that rebuild mounts, so the kept body is never shown stale.
 */

import type {
  Component,
  KeybindingsManager,
  TUI,
} from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";

/** The parts of the screen a level draws into. */
export interface MenuScreen {
  tui: TUI;
  theme: Theme;
  keybindings: KeybindingsManager;
}

/** One screen: the ui.custom arguments, plus the callback that ends it. */
export interface Screen<T> extends MenuScreen {
  /** Leave this screen with a result; leaving with none is a cancel. */
  close: (result?: T) => void;
}

/** Builds the component one screen renders until it closes. */
export type ScreenBuilder<T> = (screen: Screen<T>) => Component;

/**
 * What a level can do with the stack. Every step acts on the level it was
 * handed to and does nothing once that level is not the top one, so a handler
 * or a settled flow can call it without asking where the user went. `close` is
 * the menu's own step, and closes wherever the user is.
 */
export interface MenuNavigation {
  /** Enter `level`: it becomes the view, the one below it is kept as it is. */
  push(level: MenuLevel): void;
  /** Leave this level: the one below shows, and the menu closes at the root. */
  pop(): void;
  /**
   * Leave this level and show the one below rebuilt from the state it reads
   * now. The leaving body stays up until that rebuild mounts, so the body kept
   * for the way back is never shown stale.
   */
  back(): void;
  /** Show this level again, rebuilt from the state it reads now. */
  refresh(): void;
  /** Leave the whole menu, whatever is below. */
  close(): void;
}

/** What a level is handed when it is built. */
export interface LevelSteps extends MenuScreen {
  /**
   * Show `body` in place of this level's own — a dialog the level asks
   * something with. False once this level is not the top of the stack.
   */
  show: (body: Component) => boolean;
  /** Put the level's own body back; false once this level is not the top. */
  restore: () => boolean;
  nav: MenuNavigation;
}

/** One level of the menu: a builder, so `refresh` reads its state again. */
export type MenuLevel = (steps: LevelSteps) => Component | Promise<Component>;

/** What `pop` finds when there is nothing below — the menu is already gone. */
export const NO_LEVEL = Symbol("no-level");
export type NoLevel = typeof NO_LEVEL;

/** A body that shows nothing, until a level builds its own. */
const EMPTY_BODY: Component = {
  invalidate() {},
  render: (): string[] => [],
  handleInput: () => {},
};

/** What the stack needs from the one screen that renders its top level. */
export interface LevelHost {
  /** Render `body` as the menu. */
  show(body: Component): void;
  /** The stack emptied: the menu is finished. */
  done(): void;
}

interface Entry {
  readonly build: MenuLevel;
  /** The body this level showed last, kept for the way back. */
  body: Component | undefined;
  /** Ends whatever awaits this level (a pushed `open`). */
  readonly onLeave: () => void;
}

/** A menu's levels, deepest last, the root level always at the bottom. */
export class LevelStack {
  private entries: Entry[] = [];

  constructor(
    private readonly host: LevelHost,
    private readonly screen: MenuScreen,
    root: MenuLevel,
  ) {
    this.push(root);
  }

  /** How many levels are on the stack; the menu is open exactly while this is not zero. */
  get depth(): number {
    return this.entries.length;
  }

  /** Put `level` on top and show it. */
  push(level: MenuLevel, onLeave: () => void = () => {}): void {
    const entry: Entry = { build: level, body: undefined, onLeave };
    this.entries.push(entry);
    this.run(entry);
  }

  /**
   * Take the top level off and show the one below it, as the user left it.
   * Returns `NoLevel` when there was nothing to pop.
   */
  pop(): MenuLevel | NoLevel {
    const popped = this.entries.pop();
    if (popped === undefined) return NO_LEVEL;
    popped.onLeave();
    const below = this.entries.at(-1);
    if (below === undefined) {
      this.host.done();
      return popped.build;
    }
    // A level whose builder has not returned yet has no body to show; building
    // it now is the only way back to it.
    if (below.body === undefined) this.run(below);
    else this.host.show(below.body);
    return popped.build;
  }

  /**
   * Take the top level off, then rebuild the one below it in its place. The
   * below entry is top by the time its builder runs, so a rebuild that awaits
   * mounts under the same rule as any other; until it mounts, the leaving
   * body is still the one on screen.
   */
  back(): void {
    if (this.entries.length < 2) {
      this.pop();
      return;
    }
    this.entries.pop()?.onLeave();
    this.refresh();
  }

  /** Show the top level again, rebuilt from the current state. */
  refresh(): void {
    const top = this.entries.at(-1);
    if (top === undefined) return;
    // A fresh entry, so the run it replaces can no longer mount over this one.
    const fresh: Entry = {
      build: top.build,
      body: undefined,
      onLeave: top.onLeave,
    };
    this.entries[this.entries.length - 1] = fresh;
    this.run(fresh);
  }

  /** Leave the whole menu: every level is dropped and the screen closes. */
  close(): void {
    const dropped = this.entries;
    this.entries = [];
    for (const entry of dropped) entry.onLeave();
    this.host.done();
  }

  private run(entry: Entry): void {
    const onTop = (): boolean => this.entries.at(-1) === entry;
    let own: Component = EMPTY_BODY;
    /**
     * Show `body` as this level's body. What is showing is what `pop` brings
     * back to; a level the user left changes nothing.
     */
    const swap = (body: Component): boolean => {
      if (!onTop()) return false;
      entry.body = body;
      this.host.show(body);
      this.screen.tui.requestRender();
      return true;
    };
    const steps: LevelSteps = {
      ...this.screen,
      show: swap,
      restore: () => swap(own),
      nav: this.navigationFor(entry),
    };
    const mount = (body: Component): void => {
      // A level replaced by `refresh`, popped, or dropped by `close` must not
      // take the frame from the one showing now.
      if (!onTop()) return;
      own = body;
      swap(body);
    };
    // A synchronous builder mounts now: an in-place submenu used to appear on
    // the keypress that opened it, and a level does the same.
    const built = entry.build(steps);
    if (built instanceof Promise) void built.then(mount);
    else mount(built);
  }

  /**
   * The navigation handed to `entry`: each step acts on that level, and does
   * nothing once it is no longer the top one, so a callback that outlives its
   * screen cannot step someone else's.
   */
  private navigationFor(entry: Entry): MenuNavigation {
    const onTop = <T>(act: () => T, otherwise: T): T =>
      this.entries.at(-1) === entry ? act() : otherwise;
    return {
      push: (level) => onTop(() => this.push(level), undefined),
      pop: () => onTop(() => this.pop(), undefined),
      back: () => onTop(() => this.back(), undefined),
      refresh: () => onTop(() => this.refresh(), undefined),
      close: () => this.close(),
    };
  }
}

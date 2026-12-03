/**
 * herdr-app.ts — Herdr Desktop's window, typed.
 *
 * herdr-core runs terminals; the window is where the person sees them, and a
 * space is its unit of work: a folder, the tabs made in it, and the terminals
 * in those tabs. Only `herdr-app` reports the spaces that exist and creates
 * new ones, and a terminal it creates is a core terminal like any other —
 * Herdr labels it with its space and tab, and `hc` addresses it.
 *
 * A window that is not running is an `AppError`, which callers read as "this
 * placement cannot be shown in a space".
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** The program this surface runs. */
const APP_BINARY = "herdr-app";
/** A command acts on the running window and can wait on a slow frame. */
const TIMEOUT_MS = 30_000;
const ERROR_TEXT_LIMIT = 500;

/** herdr-app could not be read, or refused a command. */
export class AppError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AppError";
  }
}

/** One terminal of a tab, as `herdr-app ls` reports it. */
export interface AppTerminal {
  /** The herdr-core terminal address (`t7`), the handle `hc` takes. */
  readonly address: string;
  /** The pane the window shows it in; absent when the window reports none. */
  readonly pane: string | undefined;
  /** The status its program reports (OSC 7501), or null when it reports none. */
  readonly status: string | null;
}

/** One tab of a space. */
export interface AppTab {
  readonly id: string;
  readonly name: string;
  readonly terminals: readonly AppTerminal[];
}

/** One space as `herdr-app ls` reports it. */
export interface AppSpace {
  readonly id: string;
  /** The window's name for it; a person may rename it at any time. */
  readonly name: string;
  /** The folder its terminals start in; undefined when the window reports none. */
  readonly folder: string | undefined;
  readonly tabs: readonly AppTab[];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function parseTerminal(value: unknown): AppTerminal | undefined {
  const raw = record(value);
  const address = str(raw?.terminal);
  return address === undefined
    ? undefined
    : { address, pane: str(raw?.pane), status: str(raw?.status) ?? null };
}

function parseTab(value: unknown): AppTab | undefined {
  const raw = record(value);
  const id = str(raw?.id);
  if (raw === undefined || id === undefined) return undefined;
  const terminals: AppTerminal[] = [];
  if (Array.isArray(raw.terminals)) {
    for (const entry of raw.terminals) {
      const terminal = parseTerminal(entry);
      if (terminal !== undefined) terminals.push(terminal);
    }
  }
  return { id, name: str(raw.name) ?? "", terminals };
}

function parseSpace(value: unknown): AppSpace | undefined {
  const raw = record(value);
  const id = str(raw?.id);
  if (raw === undefined || id === undefined) return undefined;
  const tabs: AppTab[] = [];
  if (Array.isArray(raw.tabs)) {
    for (const entry of raw.tabs) {
      const tab = parseTab(entry);
      if (tab !== undefined) tabs.push(tab);
    }
  }
  return { id, name: str(raw.name) ?? "", folder: str(raw.folder), tabs };
}

/** The one entry of `after` that `before` does not have; undefined for none or several. */
function newly<T>(
  after: readonly T[],
  before: readonly T[],
  id: (entry: T) => string,
): T | undefined {
  const known = new Set(before.map(id));
  const fresh = after.filter((entry) => !known.has(id(entry)));
  return fresh.length === 1 ? fresh[0] : undefined;
}

/** Commands against Herdr Desktop's window. Throws AppError unless a method says otherwise. */
export class HerdrApp {
  constructor(private readonly pi: ExtensionAPI) {}

  /** Every space the window shows, in its order. */
  async ls(): Promise<readonly AppSpace[]> {
    const printed = await this.run(["ls"]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(printed);
    } catch {
      throw new AppError(
        `herdr-app ls printed no JSON: ${printed.slice(0, ERROR_TEXT_LIMIT)}`,
      );
    }
    const spaces = record(parsed)?.spaces;
    if (!Array.isArray(spaces)) {
      throw new AppError(
        `herdr-app ls printed no spaces: ${printed.slice(0, ERROR_TEXT_LIMIT)}`,
      );
    }
    const out: AppSpace[] = [];
    for (const entry of spaces) {
      const space = parseSpace(entry);
      if (space !== undefined) out.push(space);
    }
    return out;
  }

  /**
   * Make a space, shown without taking the person's focus. Its first tab holds a
   * terminal running the machine's own shell, as a Herdr Desktop tab does. The
   * reply names the ids, but they are read back from the window: a space is only
   * placed once `ls` shows it.
   */
  async createSpace(request: {
    readonly name: string;
    readonly folder: string;
    readonly tab?: string;
  }): Promise<AppSpace> {
    const before = await this.ls();
    await this.command("space.new", [
      "--name",
      request.name,
      "--folder",
      request.folder,
      ...(request.tab === undefined ? [] : ["--tab", request.tab]),
      "--focus",
      "false",
    ]);
    const created = newly(await this.ls(), before, (space) => space.id);
    if (created === undefined) {
      throw new AppError(
        `herdr-app made no single space for ${request.folder}`,
      );
    }
    return created;
  }

  /** Make a tab of its own in `space`, holding a terminal that runs the machine's own shell. */
  async createTab(request: {
    readonly space: string;
    readonly name: string;
    readonly folder: string;
  }): Promise<AppTab> {
    const before = (await this.ls()).find(
      (space) => space.id === request.space,
    );
    if (before === undefined) {
      throw new AppError(`herdr-app has no space ${request.space}`);
    }
    await this.command("tab.new", [
      "--space",
      request.space,
      "--name",
      request.name,
      "--folder",
      request.folder,
      "--focus",
      "false",
    ]);
    const after = (await this.ls()).find((space) => space.id === request.space);
    const created =
      after === undefined
        ? undefined
        : newly(after.tabs, before.tabs, (tab) => tab.id);
    if (created === undefined) {
      throw new AppError(
        `herdr-app made no single tab in space ${request.space}`,
      );
    }
    return created;
  }

  /** Name a tab, as Herdr names the tab of the pane it adopts for an agent. */
  async renameTab(id: string, name: string): Promise<void> {
    await this.command("tab.rename", ["--id", id, "--name", name]);
  }

  /** Name a pane, as Herdr names the pane it adopts for an agent. */
  async renamePane(pane: string, name: string): Promise<void> {
    await this.command("pane.rename", ["--pane", pane, "--name", name]);
  }

  /** Show a tab, as `herdr tab focus` shows the tab an agent lives in. */
  async selectTab(id: string): Promise<void> {
    await this.command("tab.select", ["--id", id]);
  }

  /** Show an agent wherever it is shown, a tab of its own space or under its parent. */
  async focusAgent(terminal: string): Promise<void> {
    await this.command("agent.focus", ["--terminal", terminal]);
  }

  /**
   * Close a space and end its terminals. A space Herdr already closed — the
   * last tab closing closes it — is nothing to report.
   */
  async closeSpace(id: string): Promise<void> {
    try {
      await this.command("space.close", ["--id", id, "--confirmed", "true"]);
    } catch (err) {
      const spaces = await this.ls().catch(() => undefined);
      if (spaces !== undefined && !spaces.some((space) => space.id === id)) {
        return;
      }
      throw err;
    }
  }

  /** One command the window exposes, addressed as `herdr-app do <name>`. */
  private async command(
    name: string,
    args: readonly string[],
  ): Promise<unknown> {
    const printed = await this.run(["do", name, ...args]);
    if (printed === "") return undefined;
    try {
      return JSON.parse(printed) as unknown;
    } catch {
      throw new AppError(
        `herdr-app ${name} printed no JSON: ${printed.slice(0, ERROR_TEXT_LIMIT)}`,
      );
    }
  }

  private async run(args: readonly string[]): Promise<string> {
    const result = await this.pi.exec(APP_BINARY, [...args], {
      timeout: TIMEOUT_MS,
    });
    if (result.code !== 0) {
      const printed = (result.stderr.trim() || result.stdout.trim()).slice(
        0,
        ERROR_TEXT_LIMIT,
      );
      throw new AppError(
        `herdr-app ${args.join(" ")} exited with code ${result.code}${printed === "" ? "" : `: ${printed}`}`,
      );
    }
    return result.stdout.trim();
  }
}

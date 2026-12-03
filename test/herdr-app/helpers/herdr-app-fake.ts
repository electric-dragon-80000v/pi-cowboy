/**
 * herdr-app-fake.ts — an in-memory Herdr Desktop window for the space suites.
 *
 * Answers `pi.exec("herdr-app", …)` the way the CLI does: `ls` reports the
 * spaces that exist, `do` makes or closes them. Every terminal a command
 * creates is added to the core fake carrying Herdr's own space and tab labels,
 * so `hc get` reads the terminal the window made.
 */

import type { FakeHc } from "./hc-fake.js";

interface Answer {
  code: number;
  stdout: string;
  stderr: string;
}

export interface FakeAppTab {
  id: string;
  name: string;
  /** Terminal addresses, in the tab's pane order. */
  terminals: string[];
}

export interface FakeAppSpace {
  id: string;
  name: string;
  folder: string;
  tabs: FakeAppTab[];
}

export class FakeApp {
  readonly spaces: FakeAppSpace[] = [];
  /** Every command the runtime issued, with its arguments. */
  readonly calls: { command: string; args: string[] }[] = [];
  /** Program status per terminal address, as the window reports what an agent is doing. */
  readonly status = new Map<string, string>();
  /** When true, every call fails the way a window that is not running does. */
  down = false;
  private next = 1;

  constructor(private readonly hc: FakeHc) {}

  readonly exec = async (cmd: string, args: string[]): Promise<Answer> => {
    if (cmd !== "herdr-app") return { code: 0, stdout: "", stderr: "" };
    this.calls.push({ command: args[0] ?? "", args: args.slice(1) });
    if (this.down) return { code: 1, stdout: "", stderr: "no window" };
    if (args[0] === "ls") {
      return ok({
        recent: [],
        spaces: this.spaces.map((space) => viewOf(space, this.status)),
      });
    }
    if (args[0] !== "do") return ok({});
    const [command, ...rest] = args.slice(1);
    const flags = parseFlags(rest);
    switch (command) {
      case "space.new":
        return ok(this.spaceNew(flags));
      case "tab.new":
        return ok(this.tabNew(flags));
      case "tab.rename":
        return this.tabRename(flags);
      case "pane.rename":
        return ok({ pane: flags.get("--pane") ?? "" });
      case "tab.select":
        return ok({ tab: flags.get("--id") ?? "" });
      case "space.close":
        return this.spaceClose(flags.get("--id") ?? "");
      case "agent.focus":
        return ok({});
      default:
        return { code: 1, stdout: "", stderr: `unknown command ${command}` };
    }
  };

  private spaceNew(flags: Map<string, string>): unknown {
    const space: FakeAppSpace = {
      id: `sp${this.next++}`,
      name: flags.get("--name") ?? "space",
      folder: flags.get("--folder") ?? "/",
      tabs: [],
    };
    this.spaces.push(space);
    const tab = this.newTab(space, flags.get("--tab"), flags.get("--argv"));
    return { space: space.id, tab: tab.id, terminal: tab.terminals[0] };
  }

  private tabNew(flags: Map<string, string>): unknown {
    const space = this.spaces.find(
      (entry) => entry.id === flags.get("--space"),
    );
    if (space === undefined) {
      return { error: `no space ${flags.get("--space")}` };
    }
    const tab = this.newTab(
      space,
      flags.get("--name"),
      flags.get("--argv"),
      flags.get("--folder"),
    );
    return { space: space.id, tab: tab.id, terminal: tab.terminals[0] };
  }

  private newTab(
    space: FakeAppSpace,
    name: string | undefined,
    argvJson: string | undefined,
    folder?: string,
  ): FakeAppTab {
    const tab: FakeAppTab = {
      id: `tb${this.next++}`,
      name: name ?? String(space.tabs.length + 1),
      terminals: [],
    };
    const argv =
      argvJson === undefined ? ["bash"] : (JSON.parse(argvJson) as string[]);
    const terminal = this.hc.add({
      cwd: folder ?? space.folder,
      argv,
      labels: {
        "herdr.space": space.id,
        "herdr.tab": tab.id,
        where: `${space.name} / ${tab.name}`,
      },
    });
    tab.terminals.push(terminal.address);
    space.tabs.push(tab);
    return tab;
  }

  private tabRename(flags: Map<string, string>): Answer {
    const id = flags.get("--id");
    const name = flags.get("--name");
    for (const space of this.spaces) {
      for (const tab of space.tabs) {
        if (tab.id !== id) continue;
        tab.name = name ?? "";
        return ok({ tab: tab.id });
      }
    }
    return { code: 1, stdout: "", stderr: `no tab ${id ?? ""}` };
  }

  private spaceClose(id: string): Answer {
    const at = this.spaces.findIndex((entry) => entry.id === id);
    if (at < 0) {
      return {
        code: 1,
        stdout: "",
        stderr: JSON.stringify({
          error: { kind: "not_found", message: `no space ${id}` },
        }),
      };
    }
    const space = this.spaces.splice(at, 1).at(0);
    for (const tab of space?.tabs ?? []) {
      for (const address of tab.terminals) {
        this.hc.terminals.delete(address);
      }
    }
    return ok({ closed: id });
  }
}

function ok(value: unknown): Answer {
  return { code: 0, stdout: JSON.stringify(value), stderr: "" };
}

function viewOf(
  space: FakeAppSpace,
  status: ReadonlyMap<string, string>,
): unknown {
  return {
    id: space.id,
    name: space.name,
    folder: space.folder,
    machine: null,
    active: false,
    tabs: space.tabs.map((tab) => ({
      id: tab.id,
      name: tab.name,
      active: true,
      settled: false,
      terminals: tab.terminals.map((address) => ({
        terminal: address,
        pane: `p${address}`,
        status: status.get(address) ?? null,
        app: null,
        name: null,
        sub_agents: [],
      })),
    })),
  };
}

/** `--key value` pairs; every command argument this fake answers takes a value. */
function parseFlags(args: readonly string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args.at(index);
    if (key === undefined || !key.startsWith("--")) continue;
    flags.set(key, args[index + 1] ?? "");
  }
  return flags;
}

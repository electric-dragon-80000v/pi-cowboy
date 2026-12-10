/**
 * rex-host.test.ts — the Rex runtime against fakes.
 *
 * The fake answers `pi.exec("rex", ["api", "call", METHOD, JSON])` with the
 * method's result as JSON, and `pi.exec("rex", ["block", "send-key", …])`
 * with a refusal for a key name it does not know — the CLI's own validation,
 * which runs before any key is pressed. Every assertion is about the calls the
 * runtime makes, since that is
 * the whole of what it owns — where a placement goes, what it types, and what
 * it will not type into.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentHostRef } from "../src/agents/agent-host.js";
import {
  HOST_MULTIPLEXERS,
  getHostMultiplexer,
  multiplexerHosts,
} from "../src/host-multiplexer.js";
import { createRexRuntime } from "../src/infrastructure/rex-host.js";

const SESSION = "session:s1";
const PARENT = "block:parent";
const WINDOW = "window:w1";

type Call = { method: string; args: Record<string, unknown> };

/** One `rex block send-key` the runtime made. */
type Press = { sessionId: string; blockId: string; keys: string[] };

/** The key names the fake Rex accepts, in the spelling the CLI's own keys use. */
const REX_KEYS = new Set([
  "enter",
  "tab",
  "shift+tab",
  "space",
  "esc",
  "escape",
  "backspace",
  "delete",
  "insert",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "pageup",
  "pagedown",
  "ctrl+space",
  "ctrl+[",
  "ctrl+\\",
  "ctrl+]",
]);

function knownKey(key: string): boolean {
  return REX_KEYS.has(key) || /^ctrl\+[a-z]$/.test(key);
}

/** A refusal the runtime must read as Rex's own. */
class Failure {
  constructor(
    readonly message: string,
    readonly kind?: string,
  ) {}
}

interface FakeRex {
  calls: Call[];
  presses: Press[];
  pi: {
    exec: (
      command: string,
      args: string[],
      options?: unknown,
    ) => Promise<{ code: number; stdout: string; stderr: string }>;
  };
  /** Answer one method (bespoke block methods by their short name). */
  on(method: string, handler: (args: Record<string, unknown>) => unknown): void;
  /** Answer one `git` invocation by its argument list; `null` is a git failure. */
  gitOn(args: string, handler: () => string | null): void;
}

function fakeRex(): FakeRex {
  const calls: Call[] = [];
  const presses: Press[] = [];
  const handlers = new Map<
    string,
    (args: Record<string, unknown>) => unknown
  >();
  const gitAnswers = new Map<string, () => string | null>();
  // The session the parent runs in: one parent block, plus the placement a test
  // takes. A test overrides whatever it is actually asserting about.
  handlers.set("session.list", () => ({ sessions: [{ session_id: SESSION }] }));
  handlers.set("session.list_blocks", () => ({
    blocks: [
      {
        block_id: PARENT,
        label: "shell",
        flavor: "com.superlogical.terminal.shell",
        placement: "placed",
      },
      {
        block_id: "block:new",
        label: "🐄 steer",
        flavor: "com.superlogical.terminal.shell",
        placement: "placed",
      },
    ],
  }));
  handlers.set("session.view", () => viewOf({}));
  return {
    calls,
    presses,
    pi: {
      exec: async (command, args) => {
        if (command === "git") {
          const answer = gitAnswers.get(args.join(" "));
          if (answer === undefined) {
            return {
              code: 128,
              stdout: "",
              stderr: `git: no fake for ${args.join(" ")}`,
            };
          }
          const stdout = answer();
          return stdout === null
            ? { code: 128, stdout: "", stderr: "fatal: git failed" }
            : { code: 0, stdout, stderr: "" };
        }
        expect(command).toBe("rex");
        if (args[0] === "block" && args[1] === "send-key") {
          const at = (flag: string): string => args[args.indexOf(flag) + 1]!;
          const keys = args.slice(args.indexOf("-b") + 2);
          const unknown = keys.find((key) => !knownKey(key));
          if (unknown !== undefined) {
            return {
              code: 2,
              stdout: "",
              stderr: `Error: invalid key "${unknown}": unknown key "${unknown}"\n`,
            };
          }
          presses.push({
            sessionId: at("-s"),
            blockId: at("-b"),
            keys,
          });
          return { code: 0, stdout: "", stderr: "" };
        }
        expect(args[0]).toBe("api");
        expect(args[1]).toBe("call");
        const method = args[2]!;
        const parsed = JSON.parse(args[3] ?? "{}") as Record<string, unknown>;
        calls.push({ method, args: parsed });
        const handler = handlers.get(method);
        if (handler === undefined) {
          return {
            code: 2,
            stdout: "",
            stderr: `Error: no fake for ${method}`,
          };
        }
        try {
          return {
            code: 0,
            stdout: JSON.stringify(handler(parsed)),
            stderr: "",
          };
        } catch (err) {
          if (err instanceof Failure) {
            return {
              code: 2,
              stdout: "",
              stderr: `Error: ${err.message}${err.kind === undefined ? "" : ` (status=400 code=${err.kind})`}\n`,
            };
          }
          throw err;
        }
      },
    },
    on: (method, handler) => {
      handlers.set(method, handler);
    },
    gitOn: (args, handler) => {
      gitAnswers.set(args, handler);
    },
  };
}

/** The parent session's layout: one window, one tiled layer holding the parent's block. */
function viewOf(options: {
  floating?: readonly {
    layerId: string;
    bounds?: readonly number[];
    blocks: readonly { blockId: string; label?: string }[];
  }[];
}): unknown {
  return {
    session_id: SESSION,
    active_window_id: WINDOW,
    revision: 3,
    windows: [
      {
        window_id: WINDOW,
        label: "work",
        layers: [
          {
            layer_id: "layer:tiled",
            kind: "tiled",
            bounds: [0, 0, 1, 1],
            blocks: [{ block_id: PARENT, label: "shell" }],
          },
          ...(options.floating ?? []).map((layer) => ({
            layer_id: layer.layerId,
            kind: "floating",
            bounds: layer.bounds ?? [0.03, 0.03, 0.46, 0.43],
            blocks: layer.blocks.map((block) => ({
              block_id: block.blockId,
              label: block.label,
            })),
          })),
        ],
      },
    ],
  };
}

/**
 * A terminal's process tree in the shape rex reports it: `child` is the program
 * the terminal started (`login` on macOS, which starts the login shell as its
 * own child), the shell is pid 101, and `foreground` is that shell unless a test
 * names another program. `ancestors` is nearest first and ends at `child`.
 */
function processOf(options: {
  foreground?: { pid: number; name: string; cwd?: string };
  child?: { pid: number; name: string };
  ancestors?: readonly { pid: number; name: string }[];
}): unknown {
  const child = options.child ?? { pid: 100, name: "login" };
  const shell = { pid: 101, name: "zsh", cwd: "/tmp" };
  const foreground = options.foreground ?? shell;
  const ancestors =
    options.ancestors ??
    (foreground.pid === child.pid
      ? undefined
      : foreground.pid === shell.pid
        ? [child]
        : [shell, child]);
  return { last_exit: null, child, ancestors, foreground };
}

const RUNTIME_OPTIONS = {
  pollIntervalMs: 1,
  startReadyMs: 50,
  goneTimeoutMs: 50,
  runShellWaitMs: 50,
  minimizeDelayMs: 0,
};

function runtimeOf(rex: FakeRex) {
  return createRexRuntime(rex.pi as never, RUNTIME_OPTIONS);
}

/** The calls the runtime made to one method. */
function callsTo(rex: FakeRex, method: string): Call[] {
  return rex.calls.filter((call) => call.method === method);
}

const originalEnv = { ...process.env };

beforeEach(() => {
  process.env.REX_SESSION = SESSION;
  process.env.REX_BLOCK = PARENT;
  delete process.env.HERDR_ENV;
  delete process.env.HC_TERMINAL_ID;
});

afterEach(() => {
  process.env = { ...originalEnv };
});

describe("rex detection", () => {
  it("hosts a process carrying both Rex marks, and is the last built-in", () => {
    expect(multiplexerHosts("rex")).toBe(true);
    expect(getHostMultiplexer()).toBe("rex");
    expect(HOST_MULTIPLEXERS.at(-1)).toBe("rex");
  });

  it("stays off when only one mark is present", () => {
    delete process.env.REX_BLOCK;
    expect(multiplexerHosts("rex")).toBe(false);
  });

  it("yields to a multiplexer nested inside it: the nearer host wins", () => {
    process.env.HC_TERMINAL_ID = "t7";
    expect(getHostMultiplexer()).toBe("herdr-app");
    expect(multiplexerHosts("rex")).toBe(true);
  });

  it("refuses to build a runtime with no session to place into", () => {
    delete process.env.REX_SESSION;
    const rex = fakeRex();
    expect(() => runtimeOf(rex)).toThrow(/no REX_SESSION/);
  });

  it("declares the opencode steering layer its panes need, and only that", () => {
    const layers = runtimeOf(fakeRex()).harnessLayers;
    expect(layers?.map((binding) => binding.id)).toEqual(["opencode"]);
    expect(layers?.[0]?.layer.steer).toBeTypeOf("function");
  });
});

describe("rex hostAt", () => {
  it("creates one floating layer in the parent's window, without focus", async () => {
    const rex = fakeRex();
    rex.on("session.view", () => viewOf({}));
    rex.on("session.new_layer", () => ({
      layer_id: "layer:new",
      block_ids: ["block:new"],
      revision: 4,
    }));
    rex.on("session.set_layer_state", () => ({ revision: 5 }));

    const ref = await runtimeOf(rex).host.hostAt({
      unit: "pane",
      cwd: "/tmp/work",
      label: "fix-login",
      name: "cow-fix-login-abcdefgh",
    });

    const [request] = callsTo(rex, "session.new_layer");
    expect(request!.args).toMatchObject({
      session_id: SESSION,
      window_id: WINDOW,
      layout: {
        block: {
          flavor: "com.superlogical.terminal.shell",
          label: "🐄 fix-login",
          options: { cwd: "/tmp/work" },
        },
      },
      focus: false,
    });
    expect(ref).toEqual({
      multiplexer: "rex",
      name: "cow-fix-login-abcdefgh",
      paneId: "block:new",
      workspaceId: "layer:new",
      paneCreated: true,
    });
  });

  it("takes a rectangle no floating layer occupies", async () => {
    const rex = fakeRex();
    rex.on("session.view", () =>
      viewOf({
        floating: [
          { layerId: "layer:one", blocks: [{ blockId: "block:one" }] },
        ],
      }),
    );
    rex.on("session.new_layer", () => ({
      layer_id: "layer:new",
      block_ids: ["block:new"],
      revision: 4,
    }));

    await runtimeOf(rex).host.hostAt({
      unit: "pane",
      cwd: "/tmp",
      label: "second",
    });

    const [request] = callsTo(rex, "session.new_layer");
    expect(request!.args.bounds).not.toEqual([0.03, 0.03, 0.46, 0.43]);
  });

  it("minimizes the layer after the delay, never the block", async () => {
    const rex = fakeRex();
    rex.on("session.view", () => viewOf({}));
    rex.on("session.new_layer", () => ({
      layer_id: "layer:new",
      block_ids: ["block:new"],
      revision: 4,
    }));
    rex.on("session.set_layer_state", () => ({ revision: 5 }));

    const ref = await runtimeOf(rex).host.hostAt({
      unit: "pane",
      cwd: "/tmp",
      label: "quiet",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(
      callsTo(rex, "session.set_layer_state").map((call) => call.args),
    ).toEqual([
      { session_id: SESSION, layer_id: ref.workspaceId, state: "minimized" },
    ]);
  });

  it("serializes concurrent placements so two never take one rectangle", async () => {
    const rex = fakeRex();
    let layers = 0;
    // The view reflects what has been created, as Rex's does: a serialized
    // second placement therefore sees the first one's rectangle taken.
    rex.on("session.view", () =>
      viewOf({
        floating: Array.from({ length: layers }, (_, index) => ({
          layerId: `layer:new${index + 1}`,
          bounds: [0.03, 0.03, 0.46, 0.43],
          blocks: [{ blockId: `block:new${index + 1}` }],
        })),
      }),
    );
    rex.on("session.new_layer", () => {
      layers += 1;
      return {
        layer_id: `layer:new${layers}`,
        block_ids: [`block:new${layers}`],
        revision: 4,
      };
    });

    const rt = runtimeOf(rex);
    await Promise.all([
      rt.host.hostAt({ unit: "pane", cwd: "/tmp", label: "a" }),
      rt.host.hostAt({ unit: "pane", cwd: "/tmp", label: "b" }),
    ]);

    const bounds = callsTo(rex, "session.new_layer").map(
      (call) => call.args.bounds,
    );
    expect(bounds).toHaveLength(2);
    expect(bounds[0]).not.toEqual(bounds[1]);
  });
});

describe("rex host.start", () => {
  it("types the kind and its arguments, quoted, into the prepared shell", async () => {
    const rex = fakeRex();
    rex.on("session.view", () => viewOf({}));
    rex.on("session.new_layer", () => ({
      layer_id: "layer:new",
      block_ids: ["block:new"],
      revision: 4,
    }));
    rex.on("block.method", (args) => {
      if (args.method === "write") return { bytes_written: 1 };
      if (args.method === "process") {
        // Once the command is typed, the program holds the foreground.
        return callsTo(rex, "block.method").some(
          (call) => call.args.method === "write",
        )
          ? processOf({ foreground: { pid: 900, name: "pi", cwd: "/tmp" } })
          : processOf({});
      }
      throw new Failure("unknown method");
    });

    const rt = runtimeOf(rex);
    const ref = await rt.host.hostAt({
      unit: "pane",
      cwd: "/tmp",
      label: "launch",
    });
    await rt.host.start(ref, {
      name: "launch",
      piArgs: ["--system-prompt", "/tmp/it's.md", "@task.md"],
      agentMultiplexerKind: "pi",
    });

    const writes = callsTo(rex, "block.method").filter(
      (call) => call.args.method === "write",
    );
    expect(writes[0]!.args.args).toEqual({
      data: `'pi' '--system-prompt' '/tmp/it'\\''s.md' '@task.md'\r`,
    });
  });

  it("spends the launch budget on the prompt, not a shell command's", async () => {
    const rex = fakeRex();
    rex.on("session.new_layer", () => ({
      layer_id: "layer:new",
      block_ids: ["block:new"],
      revision: 4,
    }));
    let reads = 0;
    const typed = (): boolean =>
      callsTo(rex, "block.method").some((call) => call.args.method === "write");
    rex.on("block.method", (args) => {
      if (args.method === "write") return { bytes_written: 1 };
      if (args.method !== "process") throw new Failure("unknown method");
      reads += 1;
      if (typed()) {
        return processOf({
          foreground: { pid: 900, name: "pi", cwd: "/tmp" },
        });
      }
      // A program the prepared shell started holds the prompt for longer than
      // a command's wait allows.
      return reads < 20
        ? processOf({ foreground: { pid: 700, name: "probe" } })
        : processOf({});
    });

    const rt = createRexRuntime(rex.pi as never, {
      ...RUNTIME_OPTIONS,
      runShellWaitMs: 5,
      startReadyMs: 400,
    });
    const ref = await rt.host.hostAt({
      unit: "pane",
      cwd: "/tmp",
      label: "launch",
    });

    await expect(
      rt.host.start(ref, {
        name: "launch",
        piArgs: [],
        agentMultiplexerKind: "pi",
      }),
    ).resolves.toBeUndefined();
    expect(reads).toBeGreaterThanOrEqual(20);
    expect(
      callsTo(rex, "block.method").filter(
        (call) => call.args.method === "write",
      ),
    ).toHaveLength(1);
  });
});

describe("rex observation", () => {
  const ref: AgentHostRef = {
    multiplexer: "rex",
    name: "cow-fix-login-abcdefgh",
    paneId: "block:new",
    workspaceId: "layer:new",
    paneCreated: true,
  };

  function observed(
    process: unknown,
    records: readonly { state: string; ownerPid?: number }[] = [],
  ): FakeRex {
    const rex = fakeRex();
    rex.on("block.method", (args) => {
      if (args.method === "process") {
        if (process === undefined) throw new Failure("no block", "not_found");
        return process;
      }
      if (args.method === "program_status") {
        return { records: records.map((record) => ({ state: record.state })) };
      }
      throw new Failure("unknown method");
    });
    return rex;
  }

  it("reads no agent while the placement's shell is in front", async () => {
    await expect(
      runtimeOf(observed(processOf({}))).host.observe(ref),
    ).resolves.toBeUndefined();
  });

  it("reads a closed block as gone", async () => {
    await expect(
      runtimeOf(observed(undefined)).host.observe(ref),
    ).resolves.toBeUndefined();
  });

  it("maps the program's own report", async () => {
    const working = observed(
      processOf({ foreground: { pid: 900, name: "pi" } }),
      [{ state: "working" }],
    );
    await expect(runtimeOf(working).host.observe(ref)).resolves.toEqual({
      state: "working",
    });
    const blocked = observed(
      processOf({ foreground: { pid: 900, name: "pi" } }),
      [{ state: "blocked" }],
    );
    await expect(runtimeOf(blocked).host.observe(ref)).resolves.toEqual({
      state: "blocked",
    });
  });

  it("reports an errored turn as error, never idle", async () => {
    const rex = observed(
      processOf({ foreground: { pid: 900, name: "node" } }),
      [{ state: "error" }],
    );
    await expect(runtimeOf(rex).host.observe(ref)).resolves.toEqual({
      state: "error",
    });
  });

  it("reads a program whose name is a shell as a program, not a prompt", async () => {
    // The name says `sh`; the pid says it is not the shell this terminal started.
    const rex = observed(processOf({ foreground: { pid: 900, name: "sh" } }), [
      { state: "working" },
    ]);
    await expect(runtimeOf(rex).host.observe(ref)).resolves.toEqual({
      state: "working",
    });
  });

  it("reads a nested shell as a program, as herdr-app does", async () => {
    const rex = observed(processOf({ foreground: { pid: 910, name: "zsh" } }));
    await expect(runtimeOf(rex).host.observe(ref)).resolves.toEqual({
      state: "unknown",
    });
  });

  it("reads a terminal that started its shell directly as a prompt", async () => {
    // Where the terminal's own program is the shell, there is no wrapper under it.
    const rex = observed(processOf({ child: { pid: 101, name: "bash" } }));
    await expect(runtimeOf(rex).host.observe(ref)).resolves.toBeUndefined();
  });

  it("claims no shell when the process chain does not reach the terminal's program", async () => {
    // rex leaves `ancestors` out above sixteen levels or once a link has exited;
    // without the chain up to `child` the shell is unproven, so a program in
    // front stays a program in front.
    const rex = observed(
      processOf({
        foreground: { pid: 900, name: "pi" },
        ancestors: [{ pid: 700, name: "somewhere" }],
      }),
    );
    await expect(runtimeOf(rex).host.observe(ref)).resolves.toEqual({
      state: "unknown",
    });
  });

  it("confirms the process gone once its shell is back", async () => {
    const rex = observed(processOf({}));
    await expect(
      runtimeOf(rex).host.waitUntilGone(ref, { timeoutMs: 30 }),
    ).resolves.toBe(true);
  });
});

describe("rex release", () => {
  const ref: AgentHostRef = {
    multiplexer: "rex",
    name: "cow-fix-login-abcdefgh",
    paneId: "block:new",
    workspaceId: "layer:new",
    paneCreated: true,
  };

  it("closes the block and its layer for the placement scope", async () => {
    const rex = fakeRex();
    rex.on("block.close", () => ({ block_id: "block:new", revision: 6 }));
    rex.on("session.close_layer", () => ({ revision: 6 }));
    rex.on("session.view", () => viewOf({}));
    rex.on("block.method", () => {
      throw new Failure("no block", "not_found");
    });

    await expect(runtimeOf(rex).host.release(ref, "placement")).resolves.toBe(
      true,
    );
    expect(callsTo(rex, "block.close")[0]!.args).toEqual({
      session_id: SESSION,
      block_id: "block:new",
    });
    const order = rex.calls
      .filter(
        (call) =>
          call.method === "block.close" ||
          call.method === "session.close_layer",
      )
      .map((call) => call.method);
    expect(order).toEqual(["block.close", "session.close_layer"]);
  });

  it("closes the block before the layer for the association scope, and removes no checkout", async () => {
    const rex = fakeRex();
    rex.on("block.close", () => ({ block_id: "block:new", revision: 6 }));
    rex.on("session.close_layer", () => ({ revision: 6 }));
    rex.on("session.view", () => viewOf({}));
    rex.on("block.method", () => {
      throw new Failure("no block", "not_found");
    });

    await expect(
      runtimeOf(rex).host.release(ref, "worktree-association"),
    ).resolves.toBe(true);
    // The block goes first: Rex moves a block out of a closed layer instead of
    // ending it, and a terminal left behind must not be reported released.
    const order = rex.calls
      .filter(
        (call) =>
          call.method === "block.close" ||
          call.method === "session.close_layer",
      )
      .map((call) => call.method);
    expect(order).toEqual(["block.close", "session.close_layer"]);
    expect(callsTo(rex, "session.close_layer")[0]!.args).toEqual({
      session_id: SESSION,
      layer_id: "layer:new",
    });
  });

  it("reports the association unreleased while its block survives", async () => {
    const rex = fakeRex();
    rex.on("block.close", () => ({ block_id: "block:new", revision: 6 }));
    rex.on("session.close_layer", () => ({ revision: 6 }));
    rex.on("session.view", () => viewOf({}));
    rex.on("block.method", () =>
      processOf({ foreground: { pid: 900, name: "pi", cwd: "/tmp" } }),
    );

    await expect(
      runtimeOf(rex).host.release(ref, "worktree-association"),
    ).resolves.toBe(false);
    expect(callsTo(rex, "session.close_layer")).toHaveLength(0);
  });

  it("leaves a placement it did not create open", async () => {
    const rex = fakeRex();
    await expect(
      runtimeOf(rex).host.release({ ...ref, paneCreated: false }, "placement"),
    ).resolves.toBe(true);
    expect(rex.calls).toHaveLength(0);
  });
});

describe("rex pane", () => {
  /** One runtime with a placement in it, so the block's session is the cached one. */
  async function placed(rex: FakeRex): Promise<{
    rt: ReturnType<typeof runtimeOf>;
    ref: AgentHostRef;
  }> {
    rex.on("session.new_layer", () => ({
      layer_id: "layer:new",
      block_ids: ["block:new"],
      revision: 4,
    }));
    const rt = runtimeOf(rex);
    const ref = await rt.host.hostAt({
      unit: "pane",
      cwd: "/tmp",
      label: "steer",
    });
    return { rt, ref };
  }

  function writes(rex: FakeRex): unknown[] {
    return callsTo(rex, "block.method")
      .filter((call) => call.args.method === "write")
      .map((call) => (call.args.args as { data: string }).data);
  }

  it("refuses the agent surface at a shell prompt", async () => {
    const rex = fakeRex();
    const { rt, ref: hostRef } = await placed(rex);
    rex.on("block.method", (args) => {
      if (args.method === "process") return processOf({});
      if (args.method === "program_status") return { records: [] };
      return { bytes_written: 0 };
    });

    await expect(
      rt.pane.promptAgent!(hostRef.paneId, "do the thing"),
    ).resolves.toEqual({
      kind: "not-submitted",
      detail: `block ${hostRef.paneId} is at its shell prompt, not an agent; nothing was submitted.`,
    });
    expect(writes(rex)).toEqual([]);
  });

  it("refuses an agent waiting on an approval", async () => {
    const rex = fakeRex();
    const { rt, ref: hostRef } = await placed(rex);
    rex.on("block.method", (args) => {
      if (args.method === "process")
        return processOf({ foreground: { pid: 900, name: "pi" } });
      if (args.method === "program_status")
        return { records: [{ state: "blocked" }] };
      return { bytes_written: 0 };
    });

    await expect(
      rt.pane.promptAgent!(hostRef.paneId, "do the thing"),
    ).resolves.toEqual({
      kind: "not-submitted",
      detail: `the agent in block ${hostRef.paneId} is waiting on an approval; nothing was submitted.`,
    });
  });

  it("refuses a program that reports no status", async () => {
    const rex = fakeRex();
    const { rt, ref: hostRef } = await placed(rex);
    rex.on("block.method", (args) => {
      if (args.method === "process")
        return processOf({ foreground: { pid: 900, name: "node" } });
      if (args.method === "program_status") return { records: [] };
      return { bytes_written: 0 };
    });

    await expect(
      rt.pane.promptAgent!(hostRef.paneId, "do the thing"),
    ).resolves.toEqual({
      kind: "not-submitted",
      detail: `the program in block ${hostRef.paneId} reports no status, so an approval dialog cannot be ruled out; nothing was submitted.`,
    });
    expect(writes(rex)).toEqual([]);
  });

  it("writes to an agent whose last turn ended in error", async () => {
    const rex = fakeRex();
    const { rt, ref: hostRef } = await placed(rex);
    rex.on("block.method", (args) => {
      if (args.method === "process")
        return processOf({ foreground: { pid: 900, name: "pi" } });
      if (args.method === "program_status")
        return { records: [{ state: "error" }] };
      return { bytes_written: 1 };
    });

    await expect(
      rt.pane.promptAgent!(hostRef.paneId, "tighten the loop"),
    ).resolves.toEqual({ kind: "submitted" });
    expect(writes(rex)).toEqual(["tighten the loop\r"]);
  });

  it("names the program a write would reach, and nothing at a prompt", async () => {
    const rex = fakeRex();
    const { rt, ref: hostRef } = await placed(rex);
    let process = processOf({
      foreground: { pid: 900, name: "pi", cwd: "/tmp" },
    });
    rex.on("block.method", () => process);

    await expect(rt.pane.foregroundPid!(hostRef.paneId)).resolves.toBe(900);
    process = processOf({});
    await expect(
      rt.pane.foregroundPid!(hostRef.paneId),
    ).resolves.toBeUndefined();
  });

  it("writes the message and its Enter to an agent that takes one", async () => {
    const rex = fakeRex();
    const { rt, ref: hostRef } = await placed(rex);
    rex.on("block.method", (args) => {
      if (args.method === "process")
        return processOf({ foreground: { pid: 900, name: "pi" } });
      if (args.method === "program_status")
        return { records: [{ state: "idle" }] };
      return { bytes_written: 1 };
    });

    await expect(
      rt.pane.promptAgent!(hostRef.paneId, "tighten the loop"),
    ).resolves.toEqual({ kind: "submitted" });
    expect(writes(rex)).toEqual(["tighten the loop\r"]);
  });

  it("refuses to press keys while the placement's shell is in front", async () => {
    const rex = fakeRex();
    const { rt, ref: hostRef } = await placed(rex);
    rex.on("block.method", () => processOf({}));

    await expect(rt.pane.sendKeys(hostRef.paneId, ["ctrl+d"])).rejects.toThrow(
      /shell is in front/,
    );
    expect(rex.presses).toEqual([]);
  });

  it("refuses a key name Rex does not know before pressing any", async () => {
    const rex = fakeRex();
    const { rt, ref: hostRef } = await placed(rex);
    rex.on("block.method", () =>
      processOf({ foreground: { pid: 900, name: "pi" } }),
    );
    await expect(
      rt.pane.sendKeys(hostRef.paneId, ["ctrl+c", "hyper+q"]),
    ).rejects.toThrow(/hyper\+q/);
    expect(rex.presses).toEqual([]);
  });

  it("presses keys through Rex's own key names, in one call", async () => {
    const rex = fakeRex();
    const { rt, ref: hostRef } = await placed(rex);
    rex.on("block.method", () =>
      processOf({ foreground: { pid: 900, name: "pi" } }),
    );
    await rt.pane.sendKeys(hostRef.paneId, ["ctrl+c", "ctrl+d"]);
    expect(rex.presses).toEqual([
      {
        sessionId: SESSION,
        blockId: hostRef.paneId,
        keys: ["ctrl+c", "ctrl+d"],
      },
    ]);
    expect(writes(rex)).toEqual([]);
  });

  it("refuses to type a shell command while an agent holds the foreground", async () => {
    const rex = fakeRex();
    const { rt, ref: hostRef } = await placed(rex);
    rex.on("block.method", (args) =>
      args.method === "process"
        ? processOf({ foreground: { pid: 900, name: "pi" } })
        : { records: [] },
    );
    await expect(rt.pane.run(hostRef.paneId, "ls")).rejects.toThrow(
      /pi holds its foreground/,
    );
  });

  it("submits only while the given pid is in the pane's process tree", async () => {
    const rex = fakeRex();
    const { rt, ref: hostRef } = await placed(rex);
    rex.on("block.method", (args) =>
      args.method === "process"
        ? processOf({ foreground: { pid: 900, name: "pi" } })
        : { bytes_written: 1 },
    );
    const signal = new AbortController().signal;
    await expect(
      rt.pane.submit!(hostRef.paneId, "hello", 901, signal),
    ).rejects.toThrow(/not in Rex block/);
    await rt.pane.submit!(hostRef.paneId, "hello", 900, signal);
    expect(writes(rex)).toEqual(["hello", "\r"]);
  });

  it("reads output through the terminal's format", async () => {
    const rex = fakeRex();
    const { rt, ref: hostRef } = await placed(rex);
    rex.on("block.method", (args) => {
      if (args.method === "format") {
        return { content: "prompt\nEnter a coding task\n" };
      }
      if (args.method === "size") return { rows: 24, columns: 80 };
      return { records: [] };
    });
    await expect(
      rt.pane.waitForOutput(hostRef.paneId, "Enter a coding task", 50),
    ).resolves.toBeUndefined();
    await expect(
      rt.pane.waitForVisibleOutput!(hostRef.paneId, "never printed", 5),
    ).rejects.toThrow(/did not print/);
  });

  it("waits for visible output in the screen's rows, not in scrollback", async () => {
    const rex = fakeRex();
    const { rt, ref: hostRef } = await placed(rex);
    rex.on("block.method", (args) => {
      if (args.method === "size") return { rows: 2, columns: 40 };
      if (args.method === "format") {
        return { content: "ran make test\nall good\nok" };
      }
      return { records: [] };
    });
    await expect(
      rt.pane.waitForVisibleOutput!(hostRef.paneId, "all good", 50),
    ).resolves.toBeUndefined();
    await expect(
      rt.pane.waitForVisibleOutput!(hostRef.paneId, "ran make test", 5),
    ).rejects.toThrow(/did not print/);
    await expect(
      rt.pane.waitForOutput(hostRef.paneId, "ran make test", 50),
    ).resolves.toBeUndefined();
  });
});

describe("rex placement catalog", () => {
  const ref: AgentHostRef = {
    multiplexer: "rex",
    name: "cow-fix-login-abcdefgh",
    paneId: "block:new",
    workspaceId: "layer:new",
    paneCreated: true,
  };

  it("reads the repository's checkouts from git, not from Rex", async () => {
    const rex = fakeRex();
    rex.on("block.method", (args) =>
      args.method === "process" && args.block_id === PARENT
        ? processOf({ foreground: { pid: 900, name: "pi", cwd: "/repo" } })
        : processOf({}),
    );
    rex.gitOn("worktree list --porcelain", () =>
      [
        "worktree /repo",
        "HEAD aaa",
        "branch refs/heads/main",
        "",
        "worktree /repo/wt/login",
        "HEAD bbb",
        "branch refs/heads/cow-fix-login",
        "",
        "worktree /repo/wt/parked",
        "HEAD ccc",
        "detached",
        "",
      ].join("\n"),
    );

    await expect(runtimeOf(rex).placements.listWorktrees()).resolves.toEqual([
      { path: "/repo", branch: "main" },
      { path: "/repo/wt/login", branch: "cow-fix-login" },
      { path: "/repo/wt/parked", branch: undefined },
    ]);
  });

  it("answers no checkouts outside a repository, and throws when git could not answer", async () => {
    const outside = fakeRex();
    outside.on("block.method", () =>
      processOf({ foreground: { pid: 900, name: "pi", cwd: "/tmp" } }),
    );
    outside.gitOn("worktree list --porcelain", () => null);
    outside.gitOn("rev-parse --git-common-dir", () => null);
    await expect(
      runtimeOf(outside).placements.listWorktrees(),
    ).resolves.toEqual([]);

    const broken = fakeRex();
    broken.on("block.method", () =>
      processOf({ foreground: { pid: 900, name: "pi", cwd: "/repo" } }),
    );
    broken.gitOn("worktree list --porcelain", () => null);
    broken.gitOn("rev-parse --git-common-dir", () => "/repo/.git\n");
    await expect(runtimeOf(broken).placements.listWorktrees()).rejects.toThrow(
      /could not list the worktrees/,
    );
  });

  it("reports the blocks this runtime marked, with their layer as the group", async () => {
    const rex = fakeRex();
    rex.on("session.list", () => ({
      sessions: [{ session_id: SESSION, label: "work" }],
    }));
    rex.on("session.view", () =>
      viewOf({
        floating: [
          {
            layerId: "layer:new",
            blocks: [{ blockId: "block:new", label: "🐄 fix-login" }],
          },
        ],
      }),
    );
    rex.on("session.list_blocks", () => ({
      blocks: [
        {
          block_id: "block:new",
          label: "🐄 fix-login",
          flavor: "com.superlogical.terminal.shell",
          placement: "placed",
        },
        {
          block_id: PARENT,
          label: "shell",
          flavor: "com.superlogical.terminal.shell",
          placement: "placed",
        },
      ],
    }));
    rex.on("block.method", (args) =>
      args.method === "process"
        ? processOf({
            foreground: {
              pid: 900,
              name: "pi",
              cwd: "/tmp/cow-fix-login-abcdefgh",
            },
          })
        : { records: [{ state: "working" }] },
    );

    const records = await runtimeOf(rex).placements.listPlacements();
    expect(records).toEqual([
      {
        name: "fix-login",
        state: "working",
        workspaceId: "layer:new",
        cwd: "/tmp/cow-fix-login-abcdefgh",
        paneId: "block:new",
      },
    ]);
  });

  it("gives a block in no layer its own address as its group", async () => {
    const rex = fakeRex();
    rex.on("session.list", () => ({ sessions: [{ session_id: SESSION }] }));
    rex.on("session.list_blocks", () => ({
      blocks: [
        {
          block_id: "block:detached",
          label: "🐄 fix-login",
          flavor: "com.superlogical.terminal.shell",
          placement: "detached",
        },
      ],
    }));
    rex.on("block.method", () => processOf({}));

    await expect(runtimeOf(rex).placements.listPlacements()).resolves.toEqual([
      {
        name: "fix-login",
        state: "unknown",
        workspaceId: "block:detached",
        cwd: "/tmp",
        paneId: "block:detached",
      },
    ]);
  });

  it("finds the task's live attempt by the name this runtime gave it", async () => {
    const rex = fakeRex();
    rex.on("session.list", () => ({ sessions: [{ session_id: SESSION }] }));
    rex.on("session.list_blocks", () => ({
      blocks: [
        {
          block_id: "block:live",
          label: "🐄 cow-fix-login-abcdefgh",
          flavor: "com.superlogical.terminal.shell",
          placement: "detached",
        },
        {
          block_id: "block:idle",
          label: "🐄 cow-fix-login-ijklmnop",
          flavor: "com.superlogical.terminal.shell",
          placement: "detached",
        },
      ],
    }));
    rex.on("block.method", (args) =>
      args.method === "process" && args.block_id === "block:idle"
        ? processOf({})
        : processOf({
            foreground: {
              pid: 900,
              name: "pi",
              cwd: "/tmp/cow-fix-login-abcdefgh",
            },
          }),
    );

    await expect(
      runtimeOf(rex).host.findAttempts("fix-login"),
    ).resolves.toEqual([{ name: "cow-fix-login-abcdefgh" }]);
  });

  it("blocks branch deletion while another session still works in the checkout", async () => {
    const rex = fakeRex();
    rex.on("session.list", () => ({
      sessions: [{ session_id: SESSION }, { session_id: "session:s2" }],
    }));
    rex.on("session.list_blocks", () => ({
      blocks: [
        {
          block_id: "block:other",
          flavor: "com.superlogical.terminal.shell",
          placement: "placed",
        },
      ],
    }));
    rex.on("block.method", () =>
      processOf({
        foreground: {
          pid: 700,
          name: "zsh",
          cwd: "/tmp/cow-fix-login-abcdefgh",
        },
      }),
    );

    await expect(
      runtimeOf(rex).host.isAttached("/tmp/cow-fix-login-abcdefgh"),
    ).resolves.toBe(true);
    await expect(
      runtimeOf(rex).host.isAttached("/tmp/somewhere-else"),
    ).resolves.toBe(false);
  });

  it("counts a terminal working in a subdirectory of the checkout as attached", async () => {
    const rex = fakeRex();
    rex.on("session.list", () => ({ sessions: [{ session_id: SESSION }] }));
    rex.on("session.list_blocks", () => ({
      blocks: [
        {
          block_id: "block:inside",
          flavor: "com.superlogical.terminal.shell",
          placement: "placed",
        },
      ],
    }));
    rex.on("block.method", () =>
      processOf({
        foreground: {
          pid: 700,
          name: "zsh",
          cwd: "/tmp/cow-fix-login-abcdefgh/src/deep",
        },
      }),
    );

    await expect(
      runtimeOf(rex).host.isAttached("/tmp/cow-fix-login-abcdefgh"),
    ).resolves.toBe(true);
    // A sibling directory that only shares the leading characters is elsewhere.
    await expect(
      runtimeOf(rex).host.isAttached("/tmp/cow-fix-login-abcdefgh-old"),
    ).resolves.toBe(false);
  });

  it("answers a closed block as gone, not unreadable", async () => {
    const rex = fakeRex();
    rex.on("session.list", () => ({ sessions: [{ session_id: SESSION }] }));
    rex.on("session.list_blocks", () => ({ blocks: [] }));
    await expect(
      runtimeOf(rex).placements.observePane(ref.paneId),
    ).resolves.toBeUndefined();
  });
});

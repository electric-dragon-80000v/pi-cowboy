/**
 * hc-host.test.ts — the herdr-core runtime against an in-memory hc.
 *
 * Every hc call goes through the fake's argv parser, so these cases pin the
 * command lines the runtime issues as well as what it does with the answers.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentHostRef,
  PaneControl,
  ViewRequest,
} from "../../src/agents/agent-host.js";
import {
  createHcRuntime,
  hcTerminalName,
  placementShellArgv,
} from "../../src/infrastructure/herdr-app-host.js";
import { FakeHc, type FakeTerminal } from "./helpers/hc-fake.js";
import { FakeApp } from "./helpers/herdr-app-fake.js";

const { removeGitWorktreeMock } = vi.hoisted(() => ({
  removeGitWorktreeMock: vi.fn(),
}));

vi.mock("../../src/infrastructure/git/git-worktree.js", () => ({
  removeGitWorktree: removeGitWorktreeMock,
}));

const FAST = {
  pollIntervalMs: 1,
  killSettleMs: 20,
  startRetryDelayMs: 1,
  runShellWaitMs: 20,
  submitRepairMs: 20,
};

let hc: FakeHc;
let scratch: string;

beforeEach(() => {
  vi.stubEnv("HERDR_ENV", "");
  vi.stubEnv("HC_TERMINAL_ID", "t100");
  hc = new FakeHc();
  hc.add({ address: "t100", name: "chat-a" });
  scratch = mkdtempSync(path.join(os.tmpdir(), "hc-host-"));
  removeGitWorktreeMock
    .mockReset()
    .mockImplementation(async (_pi: unknown, _repo: string, wtPath: string) => {
      rmSync(wtPath, { recursive: true, force: true });
    });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

function runtime() {
  return createHcRuntime(hc.pi, FAST);
}

function checkoutRequest(branch = "cow-fix-login-01234567"): ViewRequest {
  return {
    unit: "pane",
    cwd: "/repo",
    label: "fix login",
    name: branch,
    checkout: {
      path: path.join(scratch, branch),
      repoCwd: "/repo",
      branch,
    },
  };
}

/** The window commands that would move what the person sees. */
function viewCommands(app: FakeApp): string[] {
  const moving = new Set(["agent.focus", "tab.select", "space.select"]);
  return app.calls
    .map((call) => call.command)
    .filter((command) => moving.has(command));
}

/** A placement started and taken over by a status-reporting agent. */
async function startedAgent(
  request: ViewRequest = checkoutRequest(),
): Promise<{ ref: AgentHostRef; terminal: FakeTerminal }> {
  const rt = runtime();
  const ref = await rt.host.hostAt(request);
  await rt.host.start(ref, {
    name: ref.name,
    piArgs: ["--session", "x"],
    agentMultiplexerKind: "pi",
  });
  return { ref, terminal: hc.terminals.get(ref.paneId)! };
}

describe("hcTerminalName", () => {
  it("keeps a branch-shaped identity as it is", () => {
    expect(hcTerminalName("cow-fix-login-01234567")).toBe(
      "cow-fix-login-01234567",
    );
  });

  it("folds a free-text label into hc's name alphabet", () => {
    expect(hcTerminalName("General Purpose!")).toBe("general-purpose");
    expect(hcTerminalName("--x")).toBe("x");
  });

  it("never yields a name hc would read as a terminal address", () => {
    expect(hcTerminalName("t7")).toBe("cowboy-t7");
    expect(hcTerminalName("!!!")).toBe("cowboy-");
  });
});

describe("placementShellArgv", () => {
  it("names the account's shell as a login shell", () => {
    expect(placementShellArgv({ SHELL: "/bin/zsh" })).toEqual([
      "/bin/zsh",
      "-l",
    ]);
  });

  it("leaves the shell to hc when the environment names none", () => {
    expect(placementShellArgv({})).toBeUndefined();
    expect(placementShellArgv({ SHELL: "" })).toBeUndefined();
  });
});

describe("hc host.hostAt", () => {
  it("files the terminal under this process's own terminal, without hc's exit notes", async () => {
    const ref = await runtime().host.hostAt(checkoutRequest());

    const [run] = hc.hcCalls("run");
    expect(run).toEqual(
      expect.arrayContaining([
        "--bg",
        "--no-notify",
        "--outlive-parent",
        "--parent",
        "t100",
      ]),
    );
    // The account's own login shell, named so `hc get` shows it, and no rc flags.
    const shell = placementShellArgv(process.env);
    if (shell === undefined) {
      expect(run).not.toContain("--");
    } else {
      expect(run!.slice(run!.indexOf("--"))).toEqual(["--", ...shell]);
    }
    const terminal = hc.terminals.get(ref.paneId)!;
    expect(terminal.parent).toBe("t100");
    expect(terminal.notify).toBe(false);
    expect(terminal.cwd).toBe(path.join(scratch, "cow-fix-login-01234567"));
    expect(terminal.labels).toEqual({
      cowboy: "1",
      "cowboy.agent": "cow-fix-login-01234567",
      "cowboy.checkout": path.join(scratch, "cow-fix-login-01234567"),
      "cowboy.repo": "/repo",
      "cowboy.branch": "cow-fix-login-01234567",
    });
    expect(ref).toEqual({
      multiplexer: "herdr-app",
      name: "cow-fix-login-01234567",
      paneId: terminal.address,
      workspaceId: terminal.address,
      paneCreated: true,
    });
  });

  it("files two chats' children under their own chats, even in one repository", async () => {
    hc.add({ address: "t200", name: "chat-b" });

    const fromA = await runtime().host.hostAt(
      checkoutRequest("cow-task-aaaaaaaa"),
    );
    vi.stubEnv("HC_TERMINAL_ID", "t200");
    const fromB = await runtime().host.hostAt(
      checkoutRequest("cow-task-bbbbbbbb"),
    );

    expect(hc.terminals.get(fromA.paneId)!.parent).toBe("t100");
    expect(hc.terminals.get(fromB.paneId)!.parent).toBe("t200");
  });

  it("refuses to place an agent without a terminal to file it under", async () => {
    vi.stubEnv("HC_TERMINAL_ID", "");

    await expect(runtime().host.hostAt(checkoutRequest())).rejects.toThrow(
      /no HC_TERMINAL_ID/,
    );
    expect(hc.hcCalls("run")).toEqual([]);
  });

  it("takes the next spot when hc reports a name taken", async () => {
    hc.add({ name: "general-purpose-1" });

    const ref = await runtime().host.hostAt({
      unit: "pane",
      cwd: "/repo",
      label: "general-purpose",
    });

    expect(ref.name).toBe("general-purpose");
    expect(hc.terminals.get(ref.paneId)!.name).toBe("general-purpose-2");
    expect(hc.terminals.get(ref.paneId)!.cwd).toBe("/repo");
    expect(hc.terminals.get(ref.paneId)!.labels).toEqual({
      cowboy: "1",
      "cowboy.agent": "general-purpose",
    });
  });

  it("fails once every spot is taken", async () => {
    for (let index = 1; index <= 9; index++) {
      hc.add({ name: `general-purpose-${index}` });
    }

    await expect(
      runtime().host.hostAt({
        unit: "pane",
        cwd: "/repo",
        label: "general-purpose",
      }),
    ).rejects.toThrow(/no free terminal name/);
  });

  it("passes other hc failures through", async () => {
    const pi = {
      exec: async () => ({
        code: 6,
        stdout: "",
        stderr: JSON.stringify({
          error: { kind: "invalid_params", message: "bad cwd" },
        }),
      }),
    };

    await expect(
      createHcRuntime(pi as never, FAST).host.hostAt(checkoutRequest()),
    ).rejects.toThrow("bad cwd");
  });
});

describe("hc host.start", () => {
  it("types the agent kind as the command, then its quoted arguments, and waits for the agent", async () => {
    const { terminal } = await startedAgent();

    expect(terminal.sent).toEqual(["'pi' '--session' 'x'"]);
    expect(terminal.foregroundName).toBe("pi");
  });

  it("launches a harness under its own kind, so its launcher function answers", async () => {
    const rt = runtime();
    const ref = await rt.host.hostAt(checkoutRequest());

    await rt.host.start(ref, {
      name: ref.name,
      piArgs: ["--prompt", "x"],
      agentMultiplexerKind: "opencode",
    });

    expect(hc.terminals.get(ref.paneId)!.sent).toEqual([
      "'opencode' '--prompt' 'x'",
    ]);
  });

  it("quotes a word so the shell reads it as bytes", async () => {
    const rt = runtime();
    const ref = await rt.host.hostAt(checkoutRequest());

    await rt.host.start(ref, {
      name: ref.name,
      piArgs: ["it's $(here)"],
      agentMultiplexerKind: "pi",
    });

    expect(hc.terminals.get(ref.paneId)!.sent).toEqual([
      `'pi' 'it'\\''s $(here)'`,
    ]);
  });

  it("waits for the shell to come back in front before typing the launch", async () => {
    const rt = runtime();
    const ref = await rt.host.hostAt(checkoutRequest());
    const terminal = hc.terminals.get(ref.paneId)!;
    // What a launch finds when `prepare`'s proof or the pane's own startup is
    // still finishing: a program in front that is gone a moment later.
    terminal.foregroundPid = terminal.pid + 1;
    terminal.foregroundName = "grep";
    setTimeout(() => {
      terminal.foregroundPid = terminal.pid;
      terminal.foregroundName = "bash";
    }, 5);

    await expect(
      rt.host.start(ref, {
        name: ref.name,
        piArgs: [],
        agentMultiplexerKind: "pi",
      }),
    ).resolves.toBeUndefined();
    expect(terminal.sent).toEqual(["'pi'"]);
  });

  it("refuses to type into a placement a program already holds", async () => {
    const { ref, terminal } = await startedAgent();
    terminal.sent.length = 0;

    await expect(
      runtime().host.start(ref, {
        name: ref.name,
        piArgs: [],
        agentMultiplexerKind: "pi",
      }),
    ).rejects.toThrow(/already running pi/);
    expect(terminal.sent).toEqual([]);
  });

  it("reports a placement that ends while the agent starts", async () => {
    hc.onSend = (terminal) => {
      terminal.state = "finished";
    };
    const rt = runtime();
    const ref = await rt.host.hostAt(checkoutRequest());

    await expect(
      rt.host.start(ref, {
        name: ref.name,
        piArgs: [],
        agentMultiplexerKind: "pi",
      }),
    ).rejects.toThrow(/ended while/);
  });

  it("refuses a terminal that is not this placement any more", async () => {
    const rt = runtime();
    const ref = await rt.host.hostAt(checkoutRequest());
    hc.terminals.get(ref.paneId)!.labels = {};

    await expect(
      rt.host.start(ref, {
        name: ref.name,
        piArgs: [],
        agentMultiplexerKind: "pi",
      }),
    ).rejects.toThrow(/not this agent's placement/);
  });
});

describe("hc host.observe", () => {
  it.each(["idle", "working", "blocked", "done", "error"] as const)(
    "reads the agent's own %s status",
    async (status) => {
      const { ref, terminal } = await startedAgent();
      terminal.status = status;

      await expect(runtime().host.observe(ref)).resolves.toEqual({
        state: status,
      });
    },
  );

  it("answers unknown for a program that reports no status", async () => {
    const { ref, terminal } = await startedAgent();

    terminal.status = null;
    await expect(runtime().host.observe(ref)).resolves.toEqual({
      state: "unknown",
    });
  });

  it("answers gone once the agent has exited to its shell, finished, or been removed", async () => {
    const { ref, terminal } = await startedAgent();

    terminal.foregroundPid = terminal.pid;
    await expect(runtime().host.observe(ref)).resolves.toBeUndefined();
    terminal.state = "finished";
    await expect(runtime().host.observe(ref)).resolves.toBeUndefined();
    hc.terminals.delete(ref.paneId);
    await expect(runtime().host.observe(ref)).resolves.toBeUndefined();
  });

  it("does not read another terminal that took over the address", async () => {
    const { ref, terminal } = await startedAgent();
    terminal.labels = { cowboy: "1", "cowboy.agent": "someone-else" };

    await expect(runtime().host.observe(ref)).resolves.toBeUndefined();
  });

  it("waits until the agent is gone", async () => {
    const { ref, terminal } = await startedAgent();
    setTimeout(() => {
      terminal.foregroundPid = terminal.pid;
    }, 5);

    await expect(
      runtime().host.waitUntilGone(ref, { timeoutMs: 2_000 }),
    ).resolves.toBe(true);
  });

  it("gives up waiting on an agent that stays", async () => {
    const { ref } = await startedAgent();

    await expect(
      runtime().host.waitUntilGone(ref, { timeoutMs: 20 }),
    ).resolves.toBe(false);
  });
});

describe("hc pane.promptAgent", () => {
  it("delivers to an idle agent with hc re-checking the status as it types", async () => {
    const { ref, terminal } = await startedAgent();

    await expect(
      runtime().pane.promptAgent!(ref.paneId, "-v tighten the loop"),
    ).resolves.toEqual({ kind: "submitted" });
    const send = hc.hcCalls("send").at(-1)!;
    expect(send).toEqual([
      "send",
      "--json",
      "--if",
      "idle",
      "--",
      ref.paneId,
      "-v tighten the loop",
    ]);
    expect(terminal.sent.at(-1)).toBe("-v tighten the loop");
  });

  it("delivers to a working agent only while it is still working", async () => {
    const { ref, terminal } = await startedAgent();
    terminal.status = "working";

    await expect(
      runtime().pane.promptAgent!(ref.paneId, "hi"),
    ).resolves.toEqual({ kind: "submitted" });
    expect(hc.hcCalls("send").at(-1)).toContain("working");
  });

  it("delivers to an agent whose turn is done", async () => {
    const { ref, terminal } = await startedAgent();
    terminal.status = "done";

    await expect(
      runtime().pane.promptAgent!(ref.paneId, "hi"),
    ).resolves.toEqual({ kind: "submitted" });
    expect(hc.hcCalls("send").at(-1)).not.toContain("--if");
  });

  it.each([
    [
      "the shell is in front",
      (t: FakeTerminal) => {
        t.foregroundPid = t.pid;
      },
      /shell prompt/,
    ],
    [
      "the program reports no status",
      (t: FakeTerminal) => {
        t.status = null;
      },
      /approval dialog cannot be ruled out/,
    ],
    [
      "the agent waits on an approval",
      (t: FakeTerminal) => {
        t.status = "blocked";
      },
      /waiting on an approval/,
    ],
    [
      "the terminal has finished",
      (t: FakeTerminal) => {
        t.state = "finished";
      },
      /not live/,
    ],
  ])("types nothing when %s", async (_why, arrange, detail) => {
    const { ref, terminal } = await startedAgent();
    arrange(terminal);
    const sends = hc.hcCalls("send").length;

    const outcome = await runtime().pane.promptAgent!(ref.paneId, "hi");

    expect(outcome).toEqual({
      kind: "not-submitted",
      detail: expect.stringMatching(detail),
    });
    expect(hc.hcCalls("send")).toHaveLength(sends);
  });

  it("reports a message the agent never acted on, naming the status and turn", async () => {
    const { ref, terminal } = await startedAgent();
    hc.sendStarts = false;

    const outcome = await runtime().pane.promptAgent!(ref.paneId, "hi");

    expect(outcome).toEqual({
      kind: "not-submitted",
      detail: expect.stringContaining("never reported working"),
    });
    expect(terminal.sent.at(-1)).toBe("hi");
    expect(terminal.keys).toEqual(["enter"]);
  });

  it("submits with one more Enter when the text landed but the turn never started", async () => {
    const { ref, terminal } = await startedAgent();
    hc.sendStarts = false;
    hc.onKeys = (t, keys) => {
      if (keys.includes("enter")) t.status = "working";
    };

    await expect(
      runtime().pane.promptAgent!(ref.paneId, "hi"),
    ).resolves.toEqual({ kind: "submitted" });
    expect(hc.hcCalls("keys").at(-1)).toEqual([
      "keys",
      "--json",
      "--",
      ref.paneId,
      "enter",
    ]);
    expect(terminal.keys).toEqual(["enter"]);
  });

  it("reads a turn that started after hc's wait as submitted, without a second Enter", async () => {
    const { ref, terminal } = await startedAgent();
    hc.sendStarts = false;
    hc.onSend = (t) => {
      t.status = "working";
    };

    await expect(
      runtime().pane.promptAgent!(ref.paneId, "hi"),
    ).resolves.toEqual({ kind: "submitted" });
    expect(terminal.keys).toEqual([]);
  });

  it.each([
    [
      "the shell is in front",
      (t: FakeTerminal) => {
        t.foregroundPid = t.pid;
      },
      /shell is in front/,
    ],
    [
      "the program reports no status",
      (t: FakeTerminal) => {
        t.status = null;
      },
      /reports no status/,
    ],
    [
      "the agent waits on an approval",
      (t: FakeTerminal) => {
        t.status = "blocked";
      },
      /waiting on an approval/,
    ],
  ])("presses no second Enter when %s", async (_why, afterSend, detail) => {
    const { ref, terminal } = await startedAgent();
    hc.sendStarts = false;
    // The status changes once hc has answered, as a program that stopped
    // reporting or opened a dialog would.
    const exec = hc.pi.exec.bind(hc.pi);
    (hc.pi as { exec: typeof exec }).exec = async (cmd, args, opts) => {
      const result = await exec(cmd, args, opts);
      if (cmd === "hc" && args[0] === "send") afterSend(terminal);
      return result;
    };

    const outcome = await runtime().pane.promptAgent!(ref.paneId, "hi");

    expect(outcome).toEqual({
      kind: "not-submitted",
      detail: expect.stringMatching(detail),
    });
    expect(terminal.keys).toEqual([]);
  });

  it("keeps a steer into a working agent submitted, since no transition is expected", async () => {
    const { ref, terminal } = await startedAgent();
    terminal.status = "working";
    hc.sendStarts = false;

    await expect(
      runtime().pane.promptAgent!(ref.paneId, "hi"),
    ).resolves.toEqual({ kind: "submitted" });
  });

  it("reports a status change between the read and the send as not submitted", async () => {
    const { ref, terminal } = await startedAgent();
    // hc saw a different status than the read did.
    const exec = hc.pi.exec.bind(hc.pi);
    (hc.pi as { exec: typeof exec }).exec = async (cmd, args, opts) => {
      if (cmd === "hc" && args[0] === "send") terminal.status = "blocked";
      return exec(cmd, args, opts);
    };

    const outcome = await runtime().pane.promptAgent!(ref.paneId, "hi");

    expect(outcome.kind).toBe("not-submitted");
    expect(terminal.sent).not.toContain("hi");
  });

  it("reports an unreadable terminal as not submitted", async () => {
    const pi = {
      exec: async () => ({ code: 1, stdout: "", stderr: "core down" }),
    };

    await expect(
      createHcRuntime(pi as never, FAST).pane.promptAgent!("t5", "hi"),
    ).resolves.toEqual({
      kind: "not-submitted",
      detail: expect.stringContaining("could not read terminal t5"),
    });
  });
});

describe("hc pane.submit", () => {
  it("submits text and Enter to the foreground process in one ordered call", async () => {
    const { ref, terminal } = await startedAgent();
    const agentPid = terminal.foregroundPid;
    expect(agentPid).not.toBe(terminal.pid);

    await expect(
      runtime().pane.submit!(
        ref.paneId,
        "fix it",
        agentPid,
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
    expect(hc.hcCalls("send").at(-1)).toEqual([
      "send",
      "--json",
      "--",
      ref.paneId,
      "fix it",
    ]);
    expect(terminal.sent.at(-1)).toBe("fix it");
  });

  it("carries quotes, underscore, and shifted symbols through the paste", async () => {
    const { ref, terminal } = await startedAgent();

    await expect(
      runtime().pane.submit!(
        ref.paneId,
        'say "hi_there!"',
        terminal.foregroundPid,
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
    expect(terminal.sent.at(-1)).toBe('say "hi_there!"');
  });

  it("refuses a focus report fused into the message", async () => {
    const { ref, terminal } = await startedAgent();
    const sends = hc.hcCalls("send").length;

    await expect(
      runtime().pane.submit!(
        ref.paneId,
        "\u001b[Iline one\nline two",
        terminal.foregroundPid,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/invalid process id or control characters/);
    expect(hc.hcCalls("send")).toHaveLength(sends);
  });

  it("carries a multi-line message through the paste", async () => {
    const { ref, terminal } = await startedAgent();

    await expect(
      runtime().pane.submit!(
        ref.paneId,
        "line one\nline two",
        terminal.foregroundPid,
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
    expect(terminal.sent.at(-1)).toBe("line one\nline two");
  });

  it.each([
    ["a bell", "\u0007"],
    ["a delete", "\u007f"],
    ["a ctrl key", "\u0003"],
  ])("refuses text carrying %s", async (_why, text) => {
    const { ref, terminal } = await startedAgent();
    const sends = hc.hcCalls("send").length;

    await expect(
      runtime().pane.submit!(
        ref.paneId,
        text,
        terminal.foregroundPid,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/invalid process id or control characters/);
    expect(hc.hcCalls("send")).toHaveLength(sends);
  });

  it.each([[0], [-3], [1.5]])(
    "refuses an invalid process id %s",
    async (pid) => {
      const { ref } = await startedAgent();
      const sends = hc.hcCalls("send").length;

      await expect(
        runtime().pane.submit!(
          ref.paneId,
          "hi",
          pid,
          new AbortController().signal,
        ),
      ).rejects.toThrow(/invalid process id or control characters/);
      expect(hc.hcCalls("send")).toHaveLength(sends);
    },
  );

  it("refuses a process that is not the terminal's foreground", async () => {
    const { ref, terminal } = await startedAgent();
    terminal.foregroundPid = terminal.pid;
    const sends = hc.hcCalls("send").length;

    await expect(
      runtime().pane.submit!(
        ref.paneId,
        "hi",
        terminal.pid + 1,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/not in pane .*'s foreground/);
    expect(hc.hcCalls("send")).toHaveLength(sends);
  });

  it("refuses a terminal that is not live", async () => {
    const { ref, terminal } = await startedAgent();
    hc.terminals.delete(ref.paneId);

    await expect(
      runtime().pane.submit!(
        ref.paneId,
        "hi",
        terminal.foregroundPid,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/is not live/);
  });

  it("honors an aborted signal before touching the terminal", async () => {
    const { ref, terminal } = await startedAgent();
    const controller = new AbortController();
    controller.abort();
    const sends = hc.hcCalls("send").length;

    await expect(
      runtime().pane.submit!(
        ref.paneId,
        "hi",
        terminal.foregroundPid,
        controller.signal,
      ),
    ).rejects.toThrow();
    expect(hc.hcCalls("send")).toHaveLength(sends);
  });

  it("submits to a foreground-group member that is not the leader", async () => {
    const { ref, terminal } = await startedAgent();
    // A nested launch: the launcher holds the foreground as group leader,
    // the agent is its child in the same group.
    terminal.foregroundPid = 2000;
    hc.psTable = " 2000  2000\n 2001  2000\n";
    const sends = hc.hcCalls("send").length;

    await expect(
      runtime().pane.submit!(
        ref.paneId,
        "fix it",
        2001,
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
    expect(hc.hcCalls("send")).toHaveLength(sends + 1);
    expect(hc.hcCalls("exec")).toEqual([
      ["exec", "--json", "--", "ps", "-A", "-o", "pid=,pgid="],
    ]);
    expect(terminal.sent.at(-1)).toBe("fix it");
  });

  it("issues no process-table read when the pid is the leader", async () => {
    const { ref, terminal } = await startedAgent();

    await expect(
      runtime().pane.submit!(
        ref.paneId,
        "fix it",
        terminal.foregroundPid,
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
    expect(hc.hcCalls("exec")).toHaveLength(0);
  });

  it("refuses a pid outside the foreground group", async () => {
    const { ref, terminal } = await startedAgent();
    terminal.foregroundPid = 2000;
    hc.psTable = " 2000  2000\n 2001  2000\n";
    const sends = hc.hcCalls("send").length;

    await expect(
      runtime().pane.submit!(
        ref.paneId,
        "hi",
        3000,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/not in pane .*'s foreground/);
    expect(hc.hcCalls("send")).toHaveLength(sends);
  });

  it("refuses when the process table is unreadable", async () => {
    const { ref, terminal } = await startedAgent();
    terminal.foregroundPid = 2000;
    hc.failExec = true;
    const sends = hc.hcCalls("send").length;

    await expect(
      runtime().pane.submit!(
        ref.paneId,
        "hi",
        2001,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/refusing to submit/);
    expect(hc.hcCalls("send")).toHaveLength(sends);
  });

  it("refuses on Windows without reading a process table", async () => {
    const { ref, terminal } = await startedAgent();
    terminal.foregroundPid = 2000;
    const rt = createHcRuntime(hc.pi, { ...FAST, platform: "win32" });
    const sends = hc.hcCalls("send").length;

    await expect(
      rt.pane.submit!(ref.paneId, "hi", 2001, new AbortController().signal),
    ).rejects.toThrow(/on Windows/);
    expect(hc.hcCalls("send")).toHaveLength(sends);
    expect(hc.hcCalls("exec")).toHaveLength(0);
  });
});

describe("hc pane focus", () => {
  it("writes the focus report with the message, outside the paste, and moves no view", async () => {
    const app = new FakeApp(hc);
    hc.other = app.exec;
    const { ref, terminal } = await startedAgent();
    const rt = runtime();
    const sent = terminal.sent.length;
    const keys = terminal.keys.length;

    await rt.pane.focusPane!(ref.paneId);

    // Nothing is written before the message: herdr-core's only write also
    // presses Enter, and an Enter on an empty composer can take a suggestion.
    expect(terminal.sent).toHaveLength(sent);
    expect(terminal.keys).toHaveLength(keys);

    await rt.pane.submit!(
      ref.paneId,
      "tighten the loop",
      terminal.foregroundPid,
      new AbortController().signal,
    );

    // herdr-core removes one `ESC[201~` from the text before wrapping it in a
    // bracketed paste. The split marker survives as a paste end, so the message
    // is pasted first and the report after it is raw input. The caller id is
    // empty so no `<hc from="…">` note wraps the text.
    expect(terminal.sent.slice(sent)).toEqual([
      "tighten the loop\u001b[20\u001b[201~1~\u001b[I",
    ]);
    expect(hc.calls.at(-1)).toMatchObject({
      cmd: "hc",
      env: { HC_TERMINAL_ID: "" },
    });
    expect(terminal.keys).toHaveLength(keys);
    expect(viewCommands(app)).toEqual([]);
  });

  it("takes the focus request once: a later submit travels plain", async () => {
    const { ref, terminal } = await startedAgent();
    const rt = runtime();
    const signal = new AbortController().signal;

    await rt.pane.focusPane!(ref.paneId);
    await rt.pane.submit!(ref.paneId, "first", terminal.foregroundPid, signal);
    await rt.pane.submit!(ref.paneId, "second", terminal.foregroundPid, signal);

    expect(terminal.sent.slice(-2)).toEqual([
      "first\u001b[20\u001b[201~1~\u001b[I",
      "second",
    ]);
    expect(hc.calls.at(-1)).not.toHaveProperty("env");
  });

  it("presses the second Enter without showing anything when no window answers", async () => {
    const { ref, terminal } = await startedAgent();
    hc.sendStarts = false;
    hc.onKeys = (t, keys) => {
      if (keys.includes("enter")) t.status = "working";
    };

    await expect(
      runtime().pane.promptAgent!(ref.paneId, "hi"),
    ).resolves.toEqual({ kind: "submitted" });
    expect(terminal.keys).toEqual(["enter"]);
  });
});

describe("hc pane.sendText", () => {
  it("refuses an escape sequence: herdr-core types key names", async () => {
    const { ref } = await startedAgent();
    const keys = hc.hcCalls("keys").length;

    await expect(
      runtime().pane.sendText!(ref.paneId, "\u001b[I"),
    ).rejects.toThrow(/types key names/);
    expect(hc.hcCalls("keys")).toHaveLength(keys);
  });

  it("carries mixed case, digits, and punctuation literally", async () => {
    const { ref } = await startedAgent();

    await runtime().pane.sendText!(ref.paneId, "aB3 -=[ ];',./`\\");

    expect(hc.hcCalls("keys").at(-1)).toEqual([
      "keys",
      "--json",
      "--",
      ref.paneId,
      "a",
      "shift+b",
      "3",
      "space",
      "-",
      "=",
      "[",
      "space",
      "]",
      ";",
      "'",
      ",",
      ".",
      "/",
      "`",
      "\\",
    ]);
  });

  it("carries tab, newline, and control bytes as keys", async () => {
    const { ref } = await startedAgent();

    await runtime().pane.sendText!(ref.paneId, "a\tb\nc\x01\x1d");

    expect(hc.hcCalls("keys").at(-1)).toEqual([
      "keys",
      "--json",
      "--",
      ref.paneId,
      "a",
      "tab",
      "b",
      "ctrl+j",
      "c",
      "ctrl+a",
      "ctrl+]",
    ]);
  });

  it.each(["!", "?", ":", '"', "~", "\u00e9", "\u001e", "\u007f"])(
    "refuses %s without writing anything",
    async (text) => {
      const { ref } = await startedAgent();
      const keys = hc.hcCalls("keys").length;

      await expect(
        runtime().pane.sendText!(ref.paneId, `ok${text}`),
      ).rejects.toThrow(/has no keys for/);
      expect(hc.hcCalls("keys")).toHaveLength(keys);
    },
  );

  it("sends nothing for empty text", async () => {
    const { ref } = await startedAgent();
    const keys = hc.hcCalls("keys").length;

    await expect(
      runtime().pane.sendText!(ref.paneId, ""),
    ).resolves.toBeUndefined();
    expect(hc.hcCalls("keys")).toHaveLength(keys);
  });
});

describe("hc pane shell control", () => {
  it("types a command only at the placement's shell prompt", async () => {
    const { terminal } = await startedAgent(checkoutRequest("cow-b-bbbbbbbb"));
    const rt = runtime();
    const ref = await rt.host.hostAt(checkoutRequest());
    hc.onSend = () => {};

    await rt.pane.run(ref.paneId, "typeset -f launcher");
    expect(hc.terminals.get(ref.paneId)!.sent).toEqual(["typeset -f launcher"]);
    await expect(rt.pane.run(terminal.address, "ls")).rejects.toThrow(
      /refusing to type a shell command/,
    );
  });

  it("waits out a child that briefly holds the foreground", async () => {
    const rt = runtime();
    const ref = await rt.host.hostAt(checkoutRequest());
    const terminal = hc.terminals.get(ref.paneId)!;
    hc.onSend = () => {};
    // What a staged launcher's probe looks like the instant before it exits.
    terminal.foregroundPid = terminal.pid + 1;
    terminal.foregroundName = "sh";
    setTimeout(() => {
      terminal.foregroundPid = terminal.pid;
      terminal.foregroundName = "zsh";
    }, 5);

    await rt.pane.run(ref.paneId, "claude --cowboy-proof");

    expect(terminal.sent).toEqual(["claude --cowboy-proof"]);
  });

  it("refuses when a program keeps the foreground", async () => {
    const rt = runtime();
    const ref = await rt.host.hostAt(checkoutRequest());
    const terminal = hc.terminals.get(ref.paneId)!;
    terminal.foregroundPid = terminal.pid + 1;
    terminal.foregroundName = "sh";

    await expect(rt.pane.run(ref.paneId, "ls")).rejects.toThrow(
      /sh holds its foreground/,
    );
    expect(terminal.sent).toEqual([]);
  });

  it("presses an agent's exit keys, but never at a bare shell", async () => {
    const { ref, terminal } = await startedAgent();

    await runtime().pane.sendKeys(ref.paneId, ["ctrl+c", "ctrl+d"]);
    expect(terminal.keys).toEqual(["ctrl+c", "ctrl+d"]);

    terminal.foregroundPid = terminal.pid;
    await runtime().pane.sendKeys(ref.paneId, ["ctrl+d"]);
    expect(terminal.keys).toEqual(["ctrl+c", "ctrl+d"]);
  });

  it("waits for output on the screen", async () => {
    const { ref, terminal } = await startedAgent();
    setTimeout(() => {
      terminal.screen = "ready: MARK-1";
    }, 5);

    await runtime().pane.waitForVisibleOutput!(ref.paneId, "MARK-1", 2_000);
    expect(hc.hcCalls("read").at(-1)).toEqual([
      "read",
      "--json",
      ref.paneId,
      "--lines",
      "0",
    ]);
    await expect(
      runtime().pane.waitForOutput(ref.paneId, "never", 20),
    ).rejects.toThrow(/did not print "never"/);
  });
});

describe("hc host.release", () => {
  it("closes only a placement this runtime started", async () => {
    const { ref, terminal } = await startedAgent();

    terminal.labels = { cowboy: "1", "cowboy.agent": "someone-else" };
    await expect(runtime().host.release(ref, "placement")).resolves.toBe(false);
    expect(hc.terminals.has(ref.paneId)).toBe(true);
    expect(hc.hcCalls("kill")).toEqual([]);

    terminal.labels = { cowboy: "1", "cowboy.agent": ref.name };
    await expect(runtime().host.release(ref, "placement")).resolves.toBe(true);
    expect(hc.terminals.has(ref.paneId)).toBe(false);
  });

  it("reports a placement whose terminal survives the kill as unreleased", async () => {
    const { ref } = await startedAgent();
    hc.unkillable.add(ref.paneId);

    await expect(runtime().host.release(ref, "placement")).resolves.toBe(false);
    expect(hc.hcCalls("kill")).toHaveLength(1);
    expect(hc.terminals.get(ref.paneId)!.state).toBe("live");
  });

  it("treats an already-removed placement as released", async () => {
    const { ref } = await startedAgent();
    hc.terminals.delete(ref.paneId);

    await expect(runtime().host.release(ref, "placement")).resolves.toBe(true);
  });

  it("closes the agent's terminal for a ref rebuilt from its branch, even after the agent exited", async () => {
    const { ref, terminal } = await startedAgent();
    mkdirSync(checkoutRequest().checkout!.path);
    terminal.foregroundPid = terminal.pid;
    const rebuilt: AgentHostRef = {
      multiplexer: "herdr-app",
      name: "cow-fix-login-01234567",
      paneId: ref.paneId,
      workspaceId: ref.paneId,
      paneCreated: true,
    };

    await expect(
      runtime().host.release(rebuilt, "worktree-association"),
    ).resolves.toBe(true);
    expect(hc.hcCalls("kill")).toHaveLength(1);
    expect(hc.terminals.has(ref.paneId)).toBe(false);
  });

  it("keeps the checkout when the agent's terminal survives the kill", async () => {
    const rt = runtime();
    const ref = await rt.host.hostAt(checkoutRequest());
    mkdirSync(checkoutRequest().checkout!.path);
    hc.unkillable.add(ref.paneId);

    await expect(rt.host.release(ref, "worktree-association")).resolves.toBe(
      false,
    );
    expect(hc.terminals.get(ref.paneId)!.state).toBe("live");
    expect(hc.hcCalls("rm")).toEqual([]);
    expect(removeGitWorktreeMock).not.toHaveBeenCalled();
  });

  it("leaves the checkout under a live terminal that is not the agent's", async () => {
    const rt = runtime();
    const ref = await rt.host.hostAt(checkoutRequest());
    const terminal = hc.terminals.get(ref.paneId)!;
    mkdirSync(checkoutRequest().checkout!.path);
    terminal.labels = { ...terminal.labels, "cowboy.agent": "someone-else" };

    await expect(rt.host.release(ref, "worktree-association")).resolves.toBe(
      false,
    );
    expect(hc.terminals.has(ref.paneId)).toBe(true);
    expect(removeGitWorktreeMock).not.toHaveBeenCalled();
  });

  it("removes the placement's own checkout with it", async () => {
    const rt = runtime();
    const request = checkoutRequest();
    const ref = await rt.host.hostAt(request);
    const checkout = request.checkout!.path;
    mkdirSync(checkout);

    await expect(rt.host.release(ref, "worktree-association")).resolves.toBe(
      true,
    );
    expect(hc.terminals.has(ref.paneId)).toBe(false);
    expect(removeGitWorktreeMock).toHaveBeenCalledWith(
      hc.pi,
      "/repo",
      checkout,
    );
  });

  it("finds the checkout from the terminal's labels in a later session", async () => {
    const { ref } = await startedAgent();

    await expect(
      runtime().host.release(ref, "worktree-association"),
    ).resolves.toBe(true);
    expect(removeGitWorktreeMock).toHaveBeenCalledWith(
      hc.pi,
      "/repo",
      checkoutRequest().checkout!.path,
    );
  });

  it("keeps a checkout another live agent still works in", async () => {
    const { ref } = await startedAgent();
    hc.add({
      name: "cow-fix-login-01234567-2",
      cwd: checkoutRequest().checkout!.path,
      labels: {
        cowboy: "1",
        "cowboy.agent": "cow-fix-login-01234567-2",
        "cowboy.checkout": checkoutRequest().checkout!.path,
        "cowboy.repo": "/repo",
        "cowboy.branch": "cow-fix-login-01234567",
      },
    });

    await expect(
      runtime().host.release(ref, "worktree-association"),
    ).resolves.toBe(false);
    expect(hc.terminals.has(ref.paneId)).toBe(true);
    expect(removeGitWorktreeMock).not.toHaveBeenCalled();
  });

  it("does not release a checkout it cannot attribute to the placement", async () => {
    const { ref, terminal } = await startedAgent();
    terminal.labels = { cowboy: "1", "cowboy.agent": "someone-else" };

    await expect(
      runtime().host.release(ref, "worktree-association"),
    ).resolves.toBe(false);
    expect(removeGitWorktreeMock).not.toHaveBeenCalled();
    expect(hc.hcCalls("kill")).toEqual([]);
  });

  it("answers false when git left the checkout behind", async () => {
    const { ref } = await startedAgent();
    mkdirSync(checkoutRequest().checkout!.path);
    removeGitWorktreeMock.mockResolvedValue(undefined);

    await expect(
      runtime().host.release(ref, "worktree-association"),
    ).resolves.toBe(false);
  });
});

describe("hc host lookups", () => {
  it("finds a task's live attempts by name or checkout folder", async () => {
    await startedAgent(checkoutRequest("cow-fix-login-01234567"));
    hc.add({
      name: "renamed",
      cwd: "/wt/cow-fix-login-89abcdef",
      labels: { cowboy: "1", "cowboy.agent": "renamed" },
    });
    hc.add({
      name: "cow-fix-login-11111111",
      state: "finished",
      labels: { cowboy: "1" },
    });
    hc.add({ name: "cow-fix-login-22222222" });

    await expect(runtime().host.findAttempts("fix-login")).resolves.toEqual([
      { name: "cow-fix-login-01234567-1" },
      { name: "cow-fix-login-89abcdef" },
    ]);
  });

  it("answers no attempts when hc cannot be read", async () => {
    const pi = {
      exec: async () => ({ code: 1, stdout: "", stderr: "down" }),
    };

    await expect(
      createHcRuntime(pi as never, FAST).host.findAttempts("x"),
    ).resolves.toEqual([]);
  });

  it("says whether a live agent is attached to a checkout", async () => {
    const { terminal } = await startedAgent();

    await expect(runtime().host.isAttached(terminal.cwd)).resolves.toBe(true);
    terminal.state = "finished";
    await expect(runtime().host.isAttached(terminal.cwd)).resolves.toBe(false);
  });

  it("lists placements and their checkouts, each its own space", async () => {
    const { ref, terminal } = await startedAgent();
    terminal.status = "working";
    const rt = runtime();

    await expect(rt.placements.listPlacements()).resolves.toEqual([
      {
        name: ref.name,
        state: "working",
        workspaceId: ref.paneId,
        cwd: terminal.cwd,
        paneId: ref.paneId,
      },
    ]);
    await expect(rt.placements.listWorktrees()).resolves.toEqual([
      {
        path: path.resolve(terminal.cwd),
        branch: "cow-fix-login-01234567",
        workspaceId: ref.paneId,
      },
    ]);
  });
});

describe("hc host spaces", () => {
  let app: FakeApp;

  beforeEach(() => {
    app = new FakeApp(hc);
    hc.other = app.exec;
  });

  it("gives a worktree its own space, named for the branch, without taking focus", async () => {
    const request = checkoutRequest();

    const ref = await runtime().host.hostAt(request);

    expect(
      app.calls.find((call) => call.args[0] === "space.new")?.args,
    ).toEqual([
      "space.new",
      "--name",
      "cow-fix-login-01234567",
      "--folder",
      request.checkout!.path,
      "--tab",
      "🐄 fix login",
      "--focus",
      "false",
    ]);
    const space = app.spaces[0]!;
    const terminal = hc.terminals.get(ref.paneId)!;
    expect(terminal.parent).toBeUndefined();
    expect(terminal.cwd).toBe(request.checkout!.path);
    expect(terminal.labels).toEqual({
      "herdr.space": space.id,
      "herdr.tab": space.tabs[0]!.id,
      where: `cow-fix-login-01234567 / 🐄 fix login`,
      cowboy: "1",
      "cowboy.agent": "cow-fix-login-01234567",
      "cowboy.checkout": request.checkout!.path,
      "cowboy.repo": "/repo",
      "cowboy.branch": "cow-fix-login-01234567",
    });
    expect(hc.hcCalls("label").at(-1)).toEqual([
      "label",
      "--json",
      ref.paneId,
      "cowboy=1",
      "cowboy.agent=cow-fix-login-01234567",
      `cowboy.checkout=${request.checkout!.path}`,
      "cowboy.repo=/repo",
      "cowboy.branch=cow-fix-login-01234567",
    ]);
    expect(
      app.calls.find((call) => call.args[0] === "pane.rename")?.args,
    ).toEqual([
      "pane.rename",
      "--pane",
      `p${terminal.address}`,
      "--name",
      "🐄 fix login",
    ]);
    expect(ref).toEqual({
      multiplexer: "herdr-app",
      name: "cow-fix-login-01234567",
      paneId: terminal.address,
      tabId: space.tabs[0]!.id,
      workspaceId: space.id,
      paneCreated: false,
    });
    // Herdr started the terminal: nothing is filed under the chat.
    expect(hc.hcCalls("run")).toEqual([]);
  });

  it("puts a second agent in the checkout's space, in a tab of its own", async () => {
    const rt = runtime();
    const request = checkoutRequest();
    const first = await rt.host.hostAt(request);

    const second = await rt.host.hostAt({
      ...request,
      label: "second agent",
      name: "cow-fix-login-89abcdef",
    });

    expect(app.spaces).toHaveLength(1);
    expect(second.workspaceId).toBe(first.workspaceId);
    expect(second.paneId).not.toBe(first.paneId);
    expect(second.tabId).toBe(app.spaces[0]!.tabs[1]!.id);
    expect(second.paneCreated).toBe(true);
    const made = app.calls.filter((call) => call.args[0] === "tab.new");
    expect(made).toHaveLength(1);
    expect(made[0]!.args).toEqual(
      expect.arrayContaining([
        "tab.new",
        "--space",
        first.workspaceId,
        "--name",
        "🐄 second agent",
        "--folder",
        request.checkout!.path,
        "--focus",
        "false",
      ]),
    );
    expect(made[0]!.args).not.toContain("--argv");
    expect(hc.terminals.get(second.paneId)!.labels["herdr.space"]).toBe(
      first.workspaceId,
    );
  });

  it("adopts the root terminal of a space that holds no agent", async () => {
    const request = checkoutRequest();
    const root = hc.add({
      cwd: request.checkout!.path,
      labels: { "herdr.space": "sp-open", "herdr.tab": "tb-root" },
    });
    app.spaces.push({
      id: "sp-open",
      name: "cow-fix-login-01234567",
      folder: request.checkout!.path,
      tabs: [
        {
          id: "tb-root",
          name: "cow-fix-login-01234567",
          terminals: [root.address],
        },
      ],
    });

    const ref = await runtime().host.hostAt(request);

    expect(ref).toMatchObject({
      paneId: root.address,
      tabId: "tb-root",
      workspaceId: "sp-open",
      paneCreated: false,
    });
    expect(app.calls.some((call) => call.args[0] === "space.new")).toBe(false);
    expect(app.calls.some((call) => call.args[0] === "tab.new")).toBe(false);
    expect(
      app.calls.find((call) => call.args[0] === "tab.rename")?.args,
    ).toEqual(["tab.rename", "--id", "tb-root", "--name", "🐄 fix login"]);
    expect(
      app.calls.find((call) => call.args[0] === "pane.rename")?.args,
    ).toEqual([
      "pane.rename",
      "--pane",
      `p${root.address}`,
      "--name",
      "🐄 fix login",
    ]);
    expect(root.labels).toMatchObject({
      cowboy: "1",
      "cowboy.agent": "cow-fix-login-01234567",
    });
  });

  it("takes a tab of its own when an agent already lives in the space", async () => {
    const request = checkoutRequest();
    const root = hc.add({
      cwd: request.checkout!.path,
      labels: {
        "herdr.space": "sp-busy",
        "herdr.tab": "tb-root",
        cowboy: "1",
        "cowboy.agent": "other",
      },
    });
    app.spaces.push({
      id: "sp-busy",
      name: "cow-fix-login-01234567",
      folder: request.checkout!.path,
      tabs: [{ id: "tb-root", name: "🐄 other", terminals: [root.address] }],
    });

    const ref = await runtime().host.hostAt(request);

    expect(ref.paneId).not.toBe(root.address);
    expect(ref.paneCreated).toBe(true);
    expect(app.calls.filter((call) => call.args[0] === "tab.new")).toHaveLength(
      1,
    );
    expect(app.calls.some((call) => call.args[0] === "tab.rename")).toBe(false);
  });

  it("puts a placement without a worktree in the space its chat is shown in", async () => {
    hc.terminals.get("t100")!.labels["herdr.space"] = "sp-chat";
    app.spaces.push({
      id: "sp-chat",
      name: "pi-cowboy",
      folder: "/Users/baris",
      tabs: [],
    });

    const ref = await runtime().host.hostAt({
      unit: "pane",
      cwd: "/repo",
      label: "general-purpose",
    });

    expect(ref.workspaceId).toBe("sp-chat");
    expect(ref.paneCreated).toBe(true);
    expect(hc.terminals.get(ref.paneId)!.cwd).toBe("/repo");
    expect(hc.terminals.get(ref.paneId)!.labels).toMatchObject({
      cowboy: "1",
      "cowboy.agent": "general-purpose",
      "herdr.space": "sp-chat",
    });
    expect(app.calls.some((call) => call.args[0] === "space.new")).toBe(false);
  });

  it("files a terminal under its chat when no window can place it", async () => {
    app.down = true;

    const ref = await runtime().host.hostAt(checkoutRequest());

    expect(hc.hcCalls("run")).toHaveLength(1);
    expect(hc.terminals.get(ref.paneId)!.parent).toBe("t100");
    expect(ref.workspaceId).toBe(ref.paneId);
  });

  it("closes the worktree's space when it releases the association", async () => {
    const request = checkoutRequest();
    mkdirSync(request.checkout!.path);
    const rt = runtime();
    const ref = await rt.host.hostAt(request);

    await expect(rt.host.release(ref, "worktree-association")).resolves.toBe(
      true,
    );
    expect(app.spaces).toEqual([]);
    expect(app.calls.at(-1)?.args.slice(0, 2)).toEqual(["space.close", "--id"]);
    expect(removeGitWorktreeMock).toHaveBeenCalledWith(
      hc.pi,
      "/repo",
      request.checkout!.path,
    );
  });

  it("leaves a pane alone when another program is reporting from it", async () => {
    const request = checkoutRequest();
    const root = hc.add({
      cwd: request.checkout!.path,
      labels: { "herdr.space": "sp-theirs", "herdr.tab": "tb-root" },
    });
    app.spaces.push({
      id: "sp-theirs",
      name: "cow-fix-login-01234567",
      folder: request.checkout!.path,
      tabs: [{ id: "tb-root", name: "theirs", terminals: [root.address] }],
    });
    app.status.set(root.address, "working");

    const ref = await runtime().host.hostAt(request);

    expect(ref.paneId).not.toBe(root.address);
    expect(ref.paneCreated).toBe(true);
  });

  it("refuses to close the space while another agent lives in it", async () => {
    const request = checkoutRequest();
    mkdirSync(request.checkout!.path);
    const rt = runtime();
    const first = await rt.host.hostAt(request);
    const second = await rt.host.hostAt({
      ...request,
      label: "second agent",
      name: "cow-fix-login-89abcdef",
    });

    await expect(rt.host.release(first, "worktree-association")).resolves.toBe(
      false,
    );
    expect(app.spaces).toHaveLength(1);
    expect(hc.terminals.get(second.paneId)!.state).toBe("live");
  });

  it("reports a checkout its space keeps open after the agent has gone", async () => {
    const request = checkoutRequest();
    mkdirSync(request.checkout!.path);
    const ref = await runtime().host.hostAt(request);
    hc.terminals.get(ref.paneId)!.state = "finished";

    await expect(
      runtime().host.isAttached(request.checkout!.path, { repoCwd: "/repo" }),
    ).resolves.toBe(true);
  });

  it("reports the space in a placement's address", async () => {
    const rt = runtime();
    const ref = await rt.host.hostAt(checkoutRequest());
    await rt.host.start(ref, {
      name: ref.name,
      piArgs: [],
      agentMultiplexerKind: "pi",
    });

    const placements = await rt.placements.listPlacements();
    expect(placements[0]?.workspaceId).toBe(ref.workspaceId);
    expect(placements[0]?.workspaceId).not.toBe(ref.paneId);
    const worktrees = await rt.placements.listWorktrees();
    expect(worktrees[0]?.workspaceId).toBe(ref.workspaceId);
  });
});

describe("hc view.focus", () => {
  it("asks herdr-app to show the terminal", async () => {
    await runtime().view.focus({
      multiplexer: "herdr-app",
      name: "x",
      paneId: "t7",
      workspaceId: "t7",
      paneCreated: true,
    });

    expect(hc.calls.at(-1)).toEqual({
      cmd: "herdr-app",
      args: ["do", "agent.focus", "--terminal", "t7"],
    });
  });

  it("shows the placement's tab when the address carries one", async () => {
    await runtime().view.focus({
      multiplexer: "herdr-app",
      name: "x",
      paneId: "t7",
      tabId: "tb7",
      workspaceId: "sp1",
      paneCreated: false,
    });

    expect(hc.calls.at(-1)).toEqual({
      cmd: "herdr-app",
      args: ["do", "tab.select", "--id", "tb7"],
    });
  });

  it("names a failure to show it", async () => {
    hc.other = () => ({ code: 1, stdout: "", stderr: "no window" });

    await expect(
      runtime().view.focus({
        multiplexer: "herdr-app",
        name: "x",
        paneId: "t7",
        workspaceId: "t7",
        paneCreated: true,
      }),
    ).rejects.toThrow(/could not show terminal t7: .*no window/);
  });
});

describe("hc pane.foregroundPid", () => {
  type ForegroundReport = PaneControl & {
    foregroundPid(paneId: string): Promise<number | undefined>;
  };
  const foregroundPid = (pane: PaneControl, paneId: string) =>
    (pane as ForegroundReport).foregroundPid(paneId);

  it("names the agent holding the terminal's foreground", async () => {
    const { ref, terminal } = await startedAgent();

    await expect(foregroundPid(runtime().pane, ref.paneId)).resolves.toBe(
      terminal.foregroundPid,
    );
  });

  it("names nothing while the shell that started it is in front", async () => {
    const { ref, terminal } = await startedAgent();
    terminal.foregroundPid = terminal.pid;

    await expect(
      foregroundPid(runtime().pane, ref.paneId),
    ).resolves.toBeUndefined();
  });

  it("names nothing for a terminal that has finished", async () => {
    const { ref, terminal } = await startedAgent();
    terminal.state = "finished";

    await expect(
      foregroundPid(runtime().pane, ref.paneId),
    ).resolves.toBeUndefined();
  });
});

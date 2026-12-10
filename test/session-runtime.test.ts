/**
 * session-runtime.test.ts — the one step a session takes to bring its runtime
 * up: load plugins, build the configured multiplexer, answer whether anything
 * hosts this process, probe the harness vocabulary, and report the configured
 * ids nothing registered. PATH is pinned to an empty directory so the probe's
 * verdict never depends on the machine running the suite, and the plugin loader
 * is stubbed so no installed plugin is imported.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { NO_HOST_REASON } from "../src/host-multiplexer.js";
import { getHarnessRegistry } from "../src/shell.js";

const shellState = vi.hoisted(() => ({
  store: undefined as unknown,
  runtime: undefined as unknown,
}));

/** A multiplexer the stubbed loader registers, for the cases that need one. */
const plugin = vi.hoisted(() => ({
  multiplexerId: undefined as string | undefined,
  /** Whether the stubbed plugin's multiplexer detects this process. */
  multiplexerHosts: true,
}));

vi.mock("../src/plugin/loader.js", () => ({
  createPluginLoader: (registries: {
    multiplexers: {
      register: (registration: {
        id: string;
        hosts: () => boolean;
        create: () => unknown;
      }) => boolean;
    };
  }) => ({
    load: vi.fn(async () => {
      const id = plugin.multiplexerId;
      if (id !== undefined) {
        registries.multiplexers.register({
          id,
          hosts: () => plugin.multiplexerHosts,
          // A runtime the journal can verify records through: the assets seam
          // reads all four, so a stand-in that offers only its id cannot boot.
          create: () => ({
            multiplexer: id,
            host: {
              hostAt: async () => ({}),
              start: async () => {},
              observe: async () => undefined,
              waitUntilGone: async () => true,
              release: async () => true,
              isAttached: async () => false,
              findAttempts: async () => [],
            },
            view: { focus: async () => {} },
            pane: { kind: id, run: async () => {}, sendKeys: async () => {} },
            placements: {
              multiplexer: id,
              canonicalizePath: (value: string) => value,
              listWorktrees: async () => [],
              listPlacements: async () => [],
              observePane: async () => undefined,
            },
          }),
        });
      }
      return { loaded: [], dispose: async () => {} };
    }),
  }),
}));

vi.mock("../src/shell.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/shell.js")>()),
  getStore: () => shellState.store,
  setRuntime: (runtime: unknown) => {
    shellState.runtime = runtime;
  },
}));

const { startSessionRuntime } = await import("../src/session-runtime.js");

/** A store stand-in carrying only the surface the runtime reads. */
function fakeStore(
  over: {
    harnessType?: string;
    multiplexer?: string;
    extraHarnessKeys?: readonly string[];
  } = {},
) {
  const harnessType = over.harnessType ?? "pi";
  return {
    agent: { harnessType },
    multiplexer: over.multiplexer ?? "herdr",
    configuredHarnessIds: () => [harnessType, ...(over.extraHarnessKeys ?? [])],
    harnessConfigLayers: () => ({ global: {}, project: {} }),
    reportHarnessConfigIssue: vi.fn(),
  };
}

function context(notify: ReturnType<typeof vi.fn>): ExtensionContext {
  return {
    cwd: process.cwd(),
    hasUI: true,
    ui: { notify },
    // Every live session has one; the spawn journal replays its branch here.
    sessionManager: { getBranch: () => [] },
  } as unknown as ExtensionContext;
}

const realPath = process.env.PATH;
const made: string[] = [];

beforeEach(() => {
  // Only what this fresh directory holds is on PATH, so the probe's answer is
  // fixed and emits no notices.
  const dir = mkdtempSync(join(tmpdir(), "cowboy-runtime-"));
  made.push(dir);
  process.env.PATH = dir;
  // A hosted session by default: the cases about the host answer override this.
  // Every other built-in's marks are cleared, so none of them can claim a case
  // that means to have no host, however this suite itself is running.
  vi.stubEnv("HERDR_ENV", "1");
  vi.stubEnv("HC_TERMINAL_ID", "");
  vi.stubEnv("REX_SESSION", "");
  vi.stubEnv("REX_BLOCK", "");
  shellState.runtime = undefined;
  plugin.multiplexerId = undefined;
  plugin.multiplexerHosts = true;
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.env.PATH = realPath;
  for (const dir of made.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("startSessionRuntime", () => {
  it("records the configured multiplexer as the session's runtime", async () => {
    shellState.store = fakeStore();

    const boot = await startSessionRuntime(
      {} as ExtensionAPI,
      context(vi.fn()),
    );

    expect(boot.kind).toBe("hosted");
    if (boot.kind !== "hosted") return;
    expect(boot.runtime.multiplexer).toBe("herdr");
    expect(shellState.runtime).toBe(boot.runtime);
  });

  it("reports a session nothing hosts instead of recording a runtime", async () => {
    vi.stubEnv("HERDR_ENV", "");
    shellState.store = fakeStore();

    const boot = await startSessionRuntime(
      {} as ExtensionAPI,
      context(vi.fn()),
    );

    expect(boot.kind).toBe("unhosted");
    if (boot.kind !== "unhosted") return;
    expect(boot.reason).toBe(NO_HOST_REASON);
    expect(shellState.runtime).toBeUndefined();
  });

  it("runs a plugin multiplexer that detects this process where the built-in cannot host", async () => {
    vi.stubEnv("HERDR_ENV", "");
    plugin.multiplexerId = "tmux";
    shellState.store = fakeStore({ multiplexer: "tmux" });

    const boot = await startSessionRuntime(
      {} as ExtensionAPI,
      context(vi.fn()),
    );

    expect(boot.kind).toBe("hosted");
    if (boot.kind !== "hosted") return;
    expect(boot.runtime.multiplexer).toBe("tmux");
    expect(shellState.runtime).toBe(boot.runtime);
  });

  it("prefers a detected host over the configured id when the two disagree", async () => {
    vi.stubEnv("HERDR_ENV", "");
    plugin.multiplexerId = "tmux";
    // The config names the built-in, which does not host this process.
    shellState.store = fakeStore({ multiplexer: "herdr" });

    const boot = await startSessionRuntime(
      {} as ExtensionAPI,
      context(vi.fn()),
    );

    expect(boot.kind).toBe("hosted");
    if (boot.kind !== "hosted") return;
    expect(boot.runtime.multiplexer).toBe("tmux");
  });

  it("stays unhosted when the only registered multiplexer does not detect this process", async () => {
    vi.stubEnv("HERDR_ENV", "");
    plugin.multiplexerId = "tmux";
    plugin.multiplexerHosts = false;
    shellState.store = fakeStore({ multiplexer: "tmux" });

    const boot = await startSessionRuntime(
      {} as ExtensionAPI,
      context(vi.fn()),
    );

    expect(boot.kind).toBe("unhosted");
    expect(shellState.runtime).toBeUndefined();
  });

  /** A pane that records which steer surface the message reached. */
  function steeringPane(writes: string[]) {
    return {
      kind: "herdr-app",
      run: async () => {},
      sendKeys: async () => {},
      waitForOutput: async () => {},
      foregroundPid: async () => 4242,
      submit: async (_paneId: string, text: string, pid: number) => {
        writes.push(`submit ${pid} ${text}`);
      },
      promptAgent: async () => {
        writes.push("promptAgent");
        return { kind: "submitted" as const };
      },
    };
  }

  /** One steer into `pane`, addressed as every harness's steer expects. */
  function steerRequest(pane: unknown) {
    return {
      pi: {} as ExtensionAPI,
      pane,
      paneId: "t7",
      message: "tighten the loop",
      signal: new AbortController().signal,
      staged: {
        systemPromptFile: "/staged/system.md",
        taskFile: "/staged/task.md",
        resultFile: "/staged/result.md",
      },
    } as never;
  }

  it("lays a host's own harness layers over the harness once it hosts", async () => {
    // Herdr App sets the terminal address and, unlike a herdr pane, no legacy mark.
    vi.stubEnv("HERDR_ENV", "");
    vi.stubEnv("HC_TERMINAL_ID", "t7");
    shellState.store = fakeStore({ multiplexer: "herdr-app" });

    const boot = await startSessionRuntime(
      {} as ExtensionAPI,
      context(vi.fn()),
    );

    expect(boot.kind).toBe("hosted");
    if (boot.kind !== "hosted") return;
    expect(boot.runtime.multiplexer).toBe("herdr-app");
    expect(boot.runtime.harnessLayers).toHaveLength(1);

    const writes: string[] = [];
    const outcome = await getHarnessRegistry()
      .require("opencode")
      .steer(steerRequest(steeringPane(writes)));

    expect(outcome).toEqual({ kind: "submitted" });
    // The host's layer pastes through the pane; opencode's own steer would ask
    // the agent surface instead.
    expect(writes).toEqual(["submit 4242 tighten the loop"]);
  });

  it("leaves another host's harnesses as they were", async () => {
    shellState.store = fakeStore();

    const boot = await startSessionRuntime(
      {} as ExtensionAPI,
      context(vi.fn()),
    );

    expect(boot.kind).toBe("hosted");
    if (boot.kind !== "hosted") return;
    expect(boot.runtime.multiplexer).toBe("herdr");
    expect(boot.runtime.harnessLayers).toBeUndefined();

    const writes: string[] = [];
    await getHarnessRegistry()
      .require("opencode")
      .steer(steerRequest(steeringPane(writes)));

    expect(writes).toEqual(["promptAgent"]);
  });

  it("names every configured harness and multiplexer id that nothing registered", async () => {
    shellState.store = fakeStore({
      harnessType: "ghost-harness",
      multiplexer: "ghost-multiplexer",
      extraHarnessKeys: ["ghost-limit"],
    });
    const notify = vi.fn();

    await startSessionRuntime({} as ExtensionAPI, context(notify));

    const message = notify.mock.calls
      .map(([text]) => String(text))
      .find((text) => text.includes("nothing registered"));
    expect(message).toContain('harness "ghost-harness"');
    expect(message).toContain('harness "ghost-limit"');
    expect(message).toContain('multiplexer "ghost-multiplexer"');
    expect(notify).toHaveBeenCalledWith(message, "warning");
  });

  it("returns before warming any harness's models", async () => {
    shellState.store = fakeStore();
    const exec = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
    const pi = { exec } as unknown as ExtensionAPI;

    await startSessionRuntime(pi, context(vi.fn()));

    // The warm pass is scheduled onto a later turn, so boot hands the session
    // back with no harness's CLI running.
    expect(exec).not.toHaveBeenCalled();
  });

  it("says nothing when everything the config names is registered", async () => {
    shellState.store = fakeStore();
    const notify = vi.fn();

    await startSessionRuntime({} as ExtensionAPI, context(notify));

    expect(notify).not.toHaveBeenCalled();
  });
});

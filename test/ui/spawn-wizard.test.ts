/**
 * Characterization suite for the spawn wizard: options → worktree name → prompt → spawn.
 *
 * Asserts the exact argument object handed to the (faked) coordinator.
 *
 * Mocked boundaries: src/shell.js (store, session, coordinator spy),
 * `AgentSandbox.allocate` (so no real git/herdr work happens), and `git` (scripted pi.exec).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerAgents } from "../../src/templates/agents/agent-types.js";
import type { ModelEntry } from "../../src/agents/harness.js";
import type { HarnessModelOptions } from "../../src/agents/harness/harness-registry.js";
import { registerOrchestrators } from "../../src/templates/orchestrators/orchestrator-types.js";
import { DEFAULT_ORCHESTRATORS } from "../../src/templates/orchestrators/default-orchestrators.js";
import type { OrchestratorConfig } from "../../src/templates/orchestrators/types.js";
import { withoutCues, type SpawnOrchestration } from "../../src/types.js";
import {
  SPAWN_ID_ALPHABET,
  SPAWN_ID_LENGTH,
} from "../../src/spawn/spawn-id.js";
import { probed } from "../../src/availability.js";
import { KEY, openMenu, type MenuSession } from "./harness.js";
import {
  beginUiFlow,
  resetShell,
  setCoordinator,
  setHarnessAvailability,
  setManager,
  setPi,
  setRuntime,
  setSession,
  shellState,
} from "./shell-mock.js";
import { createMemoryStore, type MemoryStore } from "./store.js";
import {
  listedModel,
  plainModel,
  reasoningModel,
  registryOver,
} from "./models.js";
import { walk } from "./walk.js";

vi.mock("../../src/shell.js", () => import("./shell-mock.js"));

const { allocateMock, teardownMock } = vi.hoisted(() => ({
  allocateMock: vi.fn(),
  teardownMock: vi.fn(),
}));
vi.mock("../../src/spawn/sandbox.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/spawn/sandbox.js")>();
  return { ...actual, AgentSandbox: { allocate: allocateMock } };
});

const { showSpawnAgentMenu } =
  await import("../../src/ui/menu/menu-spawn-wizard.js");

/** Models the wizard can resolve through the session registry. */
const AVAILABLE_MODELS = [
  reasoningModel("openai", "gpt-4"),
  plainModel("openai", "gpt-3"),
];
const PI_MODELS = ["openai/gpt-4", "openai/gpt-3", "anthropic/claude-3"].map(
  (key) => listedModel(key),
);
const OPENCODE_MODELS = ["anthropic/claude-opus-4", "google/gemini-2"].map(
  (key) => listedModel(key),
);

/** The per-harness structure registration hands the wizard; setup() resets it. */
let harnessModelOptions: HarnessModelOptions;

const GIT_WORKTREES = [
  "worktree /repo",
  "HEAD aaaaaaa",
  "branch refs/heads/main",
  "",
  "worktree /repo/.worktrees/feat-one",
  "HEAD bbbbbbb",
  "branch refs/heads/cow-feat-one-1234",
  "",
].join("\n");

interface SpawnCall {
  session: unknown;
  args: Record<string, unknown>;
  invocation: Record<string, unknown>;
}

const spawnCalls: SpawnCall[] = [];

/** Host address the faked sandbox adoption returns. */
const SANDBOX_REF = {
  multiplexer: "herdr",
  name: "cow-my-thing",
  paneId: "pane-1",
  tabId: "tab-1",
  workspaceId: "ws-1",
  paneCreated: false,
};

/** The fake `AgentSandbox.allocate` result for a created worktree. */
function fakeSandbox(path: string, branch: string) {
  return {
    worktree: { path, branch },
    hostRef: { ...SANDBOX_REF, name: branch },
    projectTrusted: true,
    teardown: teardownMock,
  };
}
let memory: MemoryStore;
/** Spawn ids minted through the manager: deterministic, Crockford-valid, shared by spawn id and branch suffix. */
let mintedIds: string[] = [];
let mintedCount = 0;

interface SetupOptions {
  /** Scripted `git` behaviour for the worktree picker. */
  gitRepo?: boolean;
  global?: Record<string, unknown>;
  /** The parent session's current level, which the thinking row falls back to. */
  thinkingLevel?: string;
}

function scriptGitGitRepo(): void {
  setPi({
    exec: async (_cmd: string, args: string[]) => {
      if (args[0] === "rev-parse") {
        return { code: 0, stdout: ".git\n", stderr: "" };
      }
      if (args[0] === "worktree" && args[1] === "list") {
        return { code: 0, stdout: GIT_WORKTREES, stderr: "" };
      }
      if (args[0] === "for-each-ref") {
        return { code: 0, stdout: "main\nrelease/2.0\n", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unsupported" };
    },
  });
}

function setup(options: SetupOptions = {}): void {
  resetShell();
  spawnCalls.length = 0;
  // Default: not a git repo (the worktree probe fails fast).
  setPi({ exec: async () => ({ code: 1, stdout: "", stderr: "" }) });
  if (options.gitRepo) scriptGitGitRepo();

  memory = createMemoryStore({
    projectStatus: "absent",
    global: options.global,
  });
  memory.install();
  registerAgents(
    new Map([
      [
        "auditor",
        {
          name: "auditor",
          displayName: "Auditor",
          description: "Audits a change",
          systemPrompt: "",
        },
      ],
    ]),
  );
  setSession({
    cwd: "/repo",
    model: undefined,
    modelRegistry: registryOver(AVAILABLE_MODELS),
    thinkingLevel: options.thinkingLevel,
  } as unknown as Parameters<typeof setSession>[0]);
  setCoordinator({
    spawn: async (session: unknown, args: Record<string, unknown>) => {
      spawnCalls.push({
        session,
        args,
        invocation: (args.invocation ?? {}) as Record<string, unknown>,
      });
    },
  });
  mintedCount = 0;
  mintedIds = [];
  setManager({
    mintSpawnId: () => {
      const id = String(++mintedCount).padStart(8, "0");
      mintedIds.push(id);
      return id;
    },
  });
  setRuntime({ host: {} });
  allocateMock.mockReset();
  teardownMock.mockReset();
  teardownMock.mockResolvedValue({ kind: "absent" });
  allocateMock.mockResolvedValue(
    fakeSandbox("/repo/.worktrees/cow-my-thing", "cow-my-thing"),
  );
  harnessModelOptions = new Map([["pi", PI_MODELS]]);
}

const WIDE = 120;

function openWizard(): MenuSession {
  return openMenu(
    (ctx: ExtensionCommandContext) =>
      showSpawnAgentMenu(ctx, harnessModelOptions),
    WIDE,
  );
}

/** Opens the wizard and stops on the options screen, its only entry screen. */
async function toSpawnOptions(session: MenuSession): Promise<void> {
  await session.whenScreens(1);
  await session.settle();
}

/** Picks a type on the Type row. */
async function pickType(session: MenuSession, type: string): Promise<void> {
  session.open("Type");
  await session.settle();
  session.open(`• ${type}`);
  await session.settle();
}

/**
 * Presses Spawn and answers what it asks for: the worktree name when the target
 * is new, then the prompt. `name` is only read when the name field appears.
 */
async function spawnWith(
  session: MenuSession,
  options: { name?: string; prompt?: string } = {},
): Promise<void> {
  session.focus("Spawn");
  session.press(KEY.enter);
  await session.settle();

  if (session.title() === "Worktree Name") {
    session.fillField(options.name ?? "");
    session.press(KEY.enter);
    await session.settle();
  }

  if (options.prompt !== undefined) session.typeText(options.prompt);
  session.press(KEY.enter);
  await session.settle();
}

beforeEach(() => setup());

describe("Spawn wizard — options screen", () => {
  it("leads with the Spawn row and every option, prompting after Spawn", async () => {
    const session = openWizard();
    await toSpawnOptions(session);

    expect(session.title()).toBe("Spawn Options");
    expect(session.walkRows()).toEqual([
      { label: "Spawn", value: "" },
      { label: "Type", value: "general-purpose" },
      { label: "Harness", value: "pi" },
      { label: "Model", value: "(no model)" },
      { label: "Background", value: "ON" },
      { label: "Fork session", value: "No" },
      { label: "Orchestrate", value: "auto" },
      { label: "Thinking level", value: "(none)" },
      { label: "Description", value: "" },
    ]);
    expect(session.text()).not.toContain("Worktree");
    // The prompt is asked after Spawn, so it is no longer a row here.
    expect(session.rows().map((row) => row.label)).not.toContain("Prompt");
  });

  it("cancels the whole wizard without spawning", async () => {
    const session = openWizard();
    await toSpawnOptions(session);

    session.press(KEY.escape);
    await session.settle();

    expect(session.screenCount).toBe(1);
    expect(spawnCalls).toHaveLength(0);
  });
});

describe("Spawn wizard — type row", () => {
  it("opens the type picker from its row", async () => {
    const session = openWizard();
    await toSpawnOptions(session);

    session.open("Type");
    await session.settle();

    expect(session.title()).toBe("Spawn Options");
    expect(session.text()).toContain("• auditor");

    // The selected row's description reads under the list.
    session.focus("• auditor");
    expect(session.text()).toContain("Audits a change");
  });

  it("filters the list as the search query is typed", async () => {
    const session = openWizard();
    await toSpawnOptions(session);

    session.open("Type");
    await session.settle();
    session.press("a");
    session.press("u");
    session.press("d");
    await session.settle();

    expect(session.text()).toContain("aud");
    expect(session.text()).toContain("• auditor");
    expect(session.text()).not.toContain("• general-purpose");
  });

  it("leaves the row unchanged when the picker is escaped", async () => {
    const session = openWizard();
    await toSpawnOptions(session);

    session.open("Type");
    await session.settle();
    session.press(KEY.escape);
    await session.settle();

    expect(session.rows()).toContainEqual({
      label: "Type",
      value: "general-purpose",
    });
  });

  it("leads with the configured default agent type", async () => {
    setup({ global: { agent: { defaultAgentType: "auditor" } } });
    const session = openWizard();
    await toSpawnOptions(session);

    expect(session.rows()).toContainEqual({ label: "Type", value: "auditor" });
  });

  it("carries the picked type into the spawn", async () => {
    const session = openWizard();
    await toSpawnOptions(session);

    await pickType(session, "auditor");
    expect(session.rows()).toContainEqual({ label: "Type", value: "auditor" });

    await spawnWith(session, { prompt: "Do the thing" });

    expect(spawnCalls[0]!.args.type).toBe("auditor");
  });
});

describe("Spawn wizard — spawn", () => {
  it("hands the coordinator the args built from the defaults", async () => {
    const session = openWizard();
    await toSpawnOptions(session);

    await walk(
      session,
      [
        { open: "Type" },
        { open: "• auditor" },
        { expect: { rows: [["Type", "auditor"]] } },
        { focus: "Spawn" },
        { enter: true },
        { expect: { title: "Agent Prompt" } },
        { fill: "Do the thing" },
        { enter: true },
      ],
      memory.store,
      "spawn with defaults",
    );

    expect(spawnCalls).toHaveLength(1);
    const call = spawnCalls[0]!;
    expect(call.session).toEqual(expect.objectContaining({ cwd: "/repo" }));
    expect(call.args).toMatchObject({
      type: "auditor",
      prompt: "Do the thing",
      description: "Do the thing",
      runInBackground: true,
      orchestration: { mode: "auto" },
    });
    // Parent-cwd run: no worktree coordinates ride along.
    expect(call.args.worktree).toBeUndefined();
    expect(call.args.spawnId).toBe(mintedIds[0]);
    expect(call.args.spawnId).toMatch(
      new RegExp(`^[${SPAWN_ID_ALPHABET}]{${SPAWN_ID_LENGTH}}$`),
    );
    expect(call.args.modelChoice).toBeUndefined();
    expect(call.args.fork).toBe(false);
    // toEqual: every invocation key present, unset ones explicit.
    expect(call.invocation).toEqual({
      modelName: undefined,
      thinkingLevel: undefined,
      runInBackground: true,
      fork: false,
    });
    // The in-progress line names the id before anything slow runs.
    expect(session.notifications.map((n) => n.message)).toContain(
      `Spawning agent ${String(call.args.spawnId)} (auditor) …`,
    );
  });

  it("hands the coordinator the configured default orchestrator", async () => {
    setup({ global: { agent: { defaultOrchestrator: "with-code-review" } } });
    const configured: OrchestratorConfig = {
      ...DEFAULT_ORCHESTRATORS.default,
      name: "with-code-review",
      guidance: "Run the code review tool before committing.",
    };
    registerOrchestrators(new Map([[configured.name, configured]]));

    const session = openWizard();
    await toSpawnOptions(session);
    await spawnWith(session, { prompt: "Do the thing" });

    expect(spawnCalls).toHaveLength(1);
    // The whole template rides on the spawn; the child's launch plan renders
    // its guidance section from this field.
    expect(spawnCalls[0]!.args.orchestration).toEqual({
      mode: "auto",
      template: configured,
    });
  });

  it("derives the description from the prompt when the row is left empty", async () => {
    const session = openWizard();
    await toSpawnOptions(session);
    const prompt = "Do the thing and make it long enough to be truncated";

    await spawnWith(session, { prompt });

    expect(prompt.length).toBeGreaterThan(50);
    expect(spawnCalls[0]!.args.description).toBe(prompt.slice(0, 50));
  });

  it("spawns with no task when the prompt step is submitted empty", async () => {
    const session = openWizard();
    await toSpawnOptions(session);

    await spawnWith(session);

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.args.prompt).toBe("");
    expect(spawnCalls[0]!.args.description).toBe("");
  });

  it("cancels from the prompt step without spawning", async () => {
    const session = openWizard();
    await toSpawnOptions(session);

    session.focus("Spawn");
    session.press(KEY.enter);
    await session.settle();
    expect(session.title()).toBe("Agent Prompt (optional)");

    session.press(KEY.escape);
    await session.settle();

    // One step up: the prompt is gone, the options it came from are back.
    expect(spawnCalls).toHaveLength(0);
    expect(session.title()).toBe("Spawn Options");
    expect(session.closedScreens).toEqual([]);
  });

  it("closes the menu when the prompt answers, before the launch lands", async () => {
    // A launch that has not settled yet: the menu is gone already, rather than
    // falling back to the options screen while the worktree and pane are made.
    let landSpawn: (() => void) | undefined;
    setCoordinator({
      spawn: () =>
        new Promise<void>((resolve) => {
          landSpawn = resolve;
        }),
    });
    const session = openWizard();
    await toSpawnOptions(session);

    await spawnWith(session, { prompt: "Do the thing" });

    expect(session.closedScreens).toEqual([0]);

    landSpawn?.();
    await session.settle();
  });

  it("takes a multi-line prompt, Shift+Enter for each newline", async () => {
    const session = openWizard();
    await toSpawnOptions(session);

    session.focus("Spawn");
    session.press(KEY.enter);
    await session.settle();

    session.typeText("Fix the flaky test");
    session.press(KEY.newline);
    session.typeText("then report back");
    await session.settle();
    // The editor wraps the text rather than scrolling it sideways.
    expect(session.text()).toContain("Fix the flaky test");
    expect(session.text()).toContain("then report back");

    session.press(KEY.enter);
    await session.settle();

    expect(spawnCalls[0]!.args.prompt).toBe(
      "Fix the flaky test\nthen report back",
    );
  });

  it("forks the parent session when the Fork session row is toggled on", async () => {
    const session = openWizard();
    await toSpawnOptions(session);

    session.focus("Fork session");
    session.press(KEY.enter);
    await session.settle();

    expect(session.rows()).toContainEqual({
      label: "Fork session",
      value: "Yes",
    });

    await spawnWith(session, { prompt: "Do the thing" });

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.args.fork).toBe(true);
    expect(spawnCalls[0]!.invocation.fork).toBe(true);
  });

  it("runs a manual spawn when the Orchestrate row is toggled", async () => {
    const session = openWizard();
    await toSpawnOptions(session);

    session.focus("Orchestrate");
    session.press(KEY.enter);
    await session.settle();

    expect(session.rows()).toContainEqual({
      label: "Orchestrate",
      value: "manual",
    });

    await spawnWith(session, { prompt: "Do the thing" });

    expect(spawnCalls).toHaveLength(1);
    const orchestration = spawnCalls[0]!.args
      .orchestration as SpawnOrchestration;
    expect(orchestration).toEqual({
      mode: "manual",
      template: withoutCues(DEFAULT_ORCHESTRATORS.default),
    });
    // @ts-expect-error — a manual request carries no cue table.
    expect(orchestration.template.cues).toBeUndefined();
  });

  it("passes what the option rows were edited to", async () => {
    const session = openWizard();
    await toSpawnOptions(session);

    session.focus("Background");
    session.press(KEY.enter);
    await session.settle();

    await walk(
      session,
      [
        { open: "Description" },
        { fill: "short label" },
        { enter: true },
        { expect: { rows: [["Description", "short label"]] } },
        { focus: "Spawn" },
        { enter: true },
        { fill: "A different prompt" },
        { enter: true },
      ],
      memory.store,
      "spawn with edited options",
    );

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.args).toMatchObject({
      prompt: "A different prompt",
      description: "short label",
      runInBackground: false,
    });
    expect(spawnCalls[0]!.invocation).toMatchObject({
      runInBackground: false,
    });
  });

  it("resolves the configured default model and records it in the invocation", async () => {
    setup({ global: { agent: { default: "openai/gpt-4" } } });
    const session = openWizard();
    await toSpawnOptions(session);

    expect(session.rows()).toContainEqual({
      label: "Model",
      value: "openai/gpt-4",
    });

    await spawnWith(session, { prompt: "Do the thing" });

    expect(spawnCalls[0]!.args.modelChoice).toEqual({
      model: expect.objectContaining({ provider: "openai", id: "gpt-4" }),
      key: "openai/gpt-4",
      thinking: null,
    });
    expect(spawnCalls[0]!.invocation.modelName).toBe("gpt-4");
  });

  it("refuses to spawn when the configured model is not in the registry", async () => {
    setup({ global: { agent: { default: "anthropic/claude-3" } } });
    const session = openWizard();
    await toSpawnOptions(session);

    session.focus("Spawn");
    session.press(KEY.enter);
    await session.settle();

    expect(session.notifications.map((n) => n.message)).toContain(
      "Model not found: anthropic/claude-3",
    );
    // The options screen is still up: no name field, no prompt, no spawn.
    expect(session.title()).toBe("Spawn Options");
    expect(session.screenCount).toBe(1);
    expect(spawnCalls).toHaveLength(0);
  });
});

describe("Spawn wizard — model and thinking level", () => {
  it("offers the supported levels of a reasoning model plus None", async () => {
    setup({ global: { agent: { default: "openai/gpt-4" } } });
    const session = openWizard();
    await toSpawnOptions(session);

    session.open("Thinking level");
    await session.settle();

    expect(session.walkRows().map((row) => row.label)).toEqual([
      "Off",
      "Minimal",
      "Low",
      "Medium",
      "High",
      "None",
    ]);
  });

  it("carries a chosen level into the spawn args", async () => {
    setup({ global: { agent: { default: "openai/gpt-4" } } });
    const session = openWizard();
    await toSpawnOptions(session);

    session.open("Thinking level");
    await session.settle();
    session.open("High");
    await session.settle();

    expect(session.rows()).toContainEqual({
      label: "Thinking level",
      value: "high",
    });

    await spawnWith(session, { prompt: "Do the thing" });

    // The level rides the selection: one object carries the model and its effort.
    expect(spawnCalls[0]!.args).toMatchObject({
      modelChoice: { thinking: "high" },
    });
    expect(spawnCalls[0]!.invocation.thinkingLevel).toBe("high");
  });

  it("seeds the parent session's level when nothing else names one", async () => {
    setup({ thinkingLevel: "high" });
    const session = openWizard();
    await toSpawnOptions(session);

    expect(session.rows()).toContainEqual({
      label: "Thinking level",
      value: "high",
    });

    await spawnWith(session, { prompt: "Do the thing" });

    expect(spawnCalls[0]!.args.modelChoice).toMatchObject({
      thinking: "high",
    });
    expect(spawnCalls[0]!.invocation.thinkingLevel).toBe("high");
  });

  it("re-seeds the configured default when None is picked", async () => {
    setup({
      global: { agent: { default: "openai/gpt-4", defaultThinking: "high" } },
    });
    const session = openWizard();
    await toSpawnOptions(session);
    expect(session.rows()).toContainEqual({
      label: "Thinking level",
      value: "high",
    });

    session.open("Thinking level");
    await session.settle();
    session.open("None");
    await session.settle();

    // None drops the override, so the row keeps showing the level the spawn
    // would send anyway rather than claiming no level.
    expect(session.rows()).toContainEqual({
      label: "Thinking level",
      value: "high",
    });

    await spawnWith(session, { prompt: "Do the thing" });

    expect(spawnCalls[0]!.args.modelChoice).toMatchObject({
      key: "openai/gpt-4",
      thinking: "high",
    });
    expect(spawnCalls[0]!.invocation.thinkingLevel).toBe("high");
  });

  it("drops a seeded level when the picked model has no control", async () => {
    setup({
      global: { agent: { default: "openai/gpt-4", defaultThinking: "high" } },
    });
    const session = openWizard();
    await toSpawnOptions(session);

    await walk(
      session,
      [
        { open: "Model" },
        { expect: { active: "Session", shows: ["Not saved"] } },
        { open: "Session" },
        { open: "gpt-3 [openai]" },
        {
          expect: {
            // gpt-3 has no thinking control, so the token the layers named is
            // dropped rather than sent to a model that cannot take it.
            rows: [
              ["Model", "openai/gpt-3"],
              ["Thinking level", "(none)"],
            ],
          },
        },
        { focus: "Spawn" },
        { enter: true },
        { fill: "Do the thing" },
        { enter: true },
      ],
      memory.store,
      "model change",
    );

    expect(spawnCalls[0]!.args.modelChoice).toEqual({
      model: expect.objectContaining({ id: "gpt-3" }),
      key: "openai/gpt-3",
      thinking: null,
    });
  });

  it("keeps a configured level the model's own list does not map", async () => {
    // "max" is opt-in on this model, so its supported list excludes it; the
    // configured level still rides the spawn rather than silently becoming
    // "(none)" — the same token the tool path sends.
    setup({
      global: { agent: { default: "openai/gpt-4", defaultThinking: "max" } },
    });
    const session = openWizard();
    await toSpawnOptions(session);
    expect(session.rows()).toContainEqual({
      label: "Thinking level",
      value: "max",
    });

    await spawnWith(session, { prompt: "Do the thing" });
    expect(spawnCalls[0]!.args.modelChoice).toMatchObject({
      key: "openai/gpt-4",
      thinking: "max",
    });
    expect(spawnCalls[0]!.invocation.thinkingLevel).toBe("max");
  });
});

describe("Spawn wizard — a foreign harness's thinking vocabulary", () => {
  const CODEX_LEVELS = ["low", "medium", "high", "xhigh", "max", "ultra"];

  /** An agent type whose template names `harnessId`, with that harness's own list. */
  function installForeign(options: {
    harnessId: "codex" | "opencode";
    entries: readonly ModelEntry[];
    /** The harness's default model, named here so the wizard needs no pick. */
    defaultModel?: string;
    agent?: Record<string, unknown>;
  }): void {
    setup({
      global: {
        agent: {
          ...(options.defaultModel === undefined
            ? {}
            : {
                defaultModelByHarness: {
                  [options.harnessId]: options.defaultModel,
                },
              }),
          ...options.agent,
        },
      },
    });
    registerAgents(
      new Map([
        [
          "auditor",
          {
            name: "auditor",
            displayName: "Auditor",
            description: "Audits a change",
            systemPrompt: "",
            harnessType: options.harnessId,
          },
        ],
      ]),
    );
    setHarnessAvailability(probed(["pi", options.harnessId]));
    harnessModelOptions = new Map([
      ["pi", PI_MODELS],
      [options.harnessId, options.entries],
    ]);
  }

  it("offers the codex model's own levels and spawns it by key", async () => {
    installForeign({
      harnessId: "codex",
      entries: [
        {
          key: "openai/gpt-6-astra",
          label: "GPT-6 Astra",
          thinkingLevels: { kind: "closed", levels: CODEX_LEVELS },
        },
      ],
      defaultModel: "openai/gpt-6-astra",
    });
    const session = openWizard();
    await toSpawnOptions(session);
    await pickType(session, "auditor");

    session.open("Thinking level");
    await session.settle();
    expect(session.walkRows().map((row) => row.label)).toEqual([
      "Low",
      "Medium",
      "High",
      "Xhigh",
      "Max",
      "Ultra",
      "None",
    ]);

    session.open("Ultra");
    await session.settle();
    await spawnWith(session, { prompt: "Do the thing" });

    // No pi lookup: a codex key is not in pi's catalogue, and codex is the
    // authority on what it accepts. The harness list's label is the display name.
    expect(spawnCalls[0]!.args.modelChoice).toEqual({
      harness: "codex",
      key: "openai/gpt-6-astra",
      name: "GPT-6 Astra",
      thinking: "ultra",
    });
  });

  it("gives a model with no thinking control no list at all", async () => {
    installForeign({
      harnessId: "codex",
      entries: [listedModel("openai/codex-mini")],
      defaultModel: "openai/codex-mini",
    });
    const session = openWizard();
    await toSpawnOptions(session);
    await pickType(session, "auditor");
    expect(session.rows()).toContainEqual({
      label: "Thinking level",
      value: "(none)",
    });

    session.open("Thinking level");
    await session.settle();
    // The row is the whole statement: no submenu opens.
    expect(session.screenCount).toBe(1);
    expect(session.text()).toContain("does not support thinking levels");

    await spawnWith(session, { prompt: "Do the thing" });
    expect(spawnCalls[0]!.args.modelChoice).toEqual({
      harness: "codex",
      key: "openai/codex-mini",
      name: "openai/codex-mini",
      thinking: null,
    });
  });

  it("offers an advisory list plus a custom token", async () => {
    installForeign({
      harnessId: "opencode",
      entries: [
        listedModel("anthropic/claude-opus-4", {
          kind: "advisory",
          levels: ["minimal", "low"],
        }),
      ],
      defaultModel: "anthropic/claude-opus-4",
    });
    const session = openWizard();
    await toSpawnOptions(session);
    await pickType(session, "auditor");

    session.open("Thinking level");
    await session.settle();
    expect(session.walkRows().map((row) => row.label)).toEqual([
      "Minimal",
      "Low",
      "Custom token...",
      "None",
    ]);

    session.open("Custom token...");
    await session.settle();
    session.fillField("extreme");
    session.press(KEY.enter);
    await session.settle();

    expect(session.rows()).toContainEqual({
      label: "Thinking level",
      value: "extreme",
    });

    await spawnWith(session, { prompt: "Do the thing" });
    // An advisory list advertises; it does not enforce, so the token rides.
    expect(spawnCalls[0]!.args.modelChoice).toEqual({
      harness: "opencode",
      key: "anthropic/claude-opus-4",
      name: "anthropic/claude-opus-4",
      thinking: "extreme",
    });
  });

  it("carries a seeded level its model's closed list does not contain", async () => {
    installForeign({
      harnessId: "codex",
      entries: [
        listedModel("openai/gpt-6-astra", {
          kind: "closed",
          levels: CODEX_LEVELS,
        }),
      ],
      defaultModel: "openai/gpt-6-astra",
      // pi's own level names are not codex's vocabulary.
      agent: { thinking: { auditor: "absolute" } },
    });
    const session = openWizard();
    await toSpawnOptions(session);
    await pickType(session, "auditor");

    // The chain resolved this token and the user never edited the row, so the
    // spawn carries it as written — the harness warns about its own vocabulary,
    // it does not refuse, exactly as the tool path does.
    expect(session.rows()).toContainEqual({
      label: "Thinking level",
      value: "absolute",
    });

    await spawnWith(session, { prompt: "Do the thing" });
    expect(spawnCalls[0]!.args.modelChoice).toEqual({
      harness: "codex",
      key: "openai/gpt-6-astra",
      name: "openai/gpt-6-astra",
      thinking: "absolute",
    });
  });

  it("spawns a level alone on the foreign harness's own default model", async () => {
    installForeign({
      harnessId: "codex",
      entries: [
        listedModel("openai/gpt-6-astra", {
          kind: "closed",
          levels: CODEX_LEVELS,
        }),
      ],
      // No default model, so the level is the only choice.
      agent: { thinking: { auditor: "high" } },
    });
    const session = openWizard();
    await toSpawnOptions(session);
    await pickType(session, "auditor");
    expect(session.rows()).toContainEqual({
      label: "Thinking level",
      value: "high",
    });

    await spawnWith(session, { prompt: "Do the thing" });
    // The level alone: a codex child runs its own default model at it, and
    // the pi family's no-key shape would name a model codex cannot run.
    expect(spawnCalls[0]!.args.modelChoice).toEqual({
      levelOnly: true,
      thinking: "high",
    });
  });

  it("offers the levels its models advertise when the spawn names no model", async () => {
    installForeign({
      harnessId: "codex",
      entries: [
        listedModel("openai/gpt-6-astra", {
          kind: "closed",
          levels: CODEX_LEVELS,
        }),
      ],
    });
    const session = openWizard();
    await toSpawnOptions(session);
    await pickType(session, "auditor");

    // No model is named, so the launch runs codex's own default: its list is
    // the union of what its models advertise, the same rule the Model Settings
    // default row uses, rather than a free-token-only picker.
    session.open("Thinking level");
    await session.settle();
    expect(session.walkRows().map((row) => row.label)).toEqual([
      "Low",
      "Medium",
      "High",
      "Xhigh",
      "Max",
      "Ultra",
      "None",
    ]);
  });
});

describe("Spawn wizard — the Model row follows the selected type's harness", () => {
  /** An agent type whose template names opencode. */
  function registerOpencodeType(): void {
    registerAgents(
      new Map([
        [
          "auditor",
          {
            name: "auditor",
            displayName: "Auditor",
            description: "Audits a change",
            systemPrompt: "",
            harnessType: "opencode",
          },
        ],
      ]),
    );
  }

  it("offers opencode's keys when the type resolves to opencode", async () => {
    registerOpencodeType();
    setHarnessAvailability(probed(["pi", "opencode"]));
    harnessModelOptions = new Map([
      ["pi", PI_MODELS],
      ["opencode", OPENCODE_MODELS],
    ]);
    const session = openWizard();
    await toSpawnOptions(session);
    await pickType(session, "auditor");

    session.open("Model");
    await session.settle();
    session.open("Session");
    await session.settle();

    expect(session.text()).toContain("claude-opus-4 [anthropic]");
    expect(session.text()).toContain("gemini-2 [google]");
    expect(session.text()).not.toContain("claude-3 [anthropic]");
  });

  it("opens on a foreign harness's list only after a layer is picked", async () => {
    registerOpencodeType();
    setHarnessAvailability(probed(["pi", "opencode"]));
    let answer: (value: {
      kind: "listed";
      entries: readonly ModelEntry[];
    }) => void = () => {};
    shellState.harnessModelLists.set(
      "opencode",
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const session = openWizard();
    await toSpawnOptions(session);
    await pickType(session, "auditor");

    // The options screen is up while opencode is still listing.
    expect(session.text()).not.toContain("Loading models");

    session.open("Model");
    await session.settle();
    session.open("Session");
    await session.settle();
    expect(session.text()).toContain("Loading models");

    answer({ kind: "listed", entries: OPENCODE_MODELS });
    await session.settle();

    expect(session.text()).toContain("claude-opus-4 [anthropic]");
  });

  it("falls back to pi's keys when the type's harness cannot launch", async () => {
    registerOpencodeType();
    setHarnessAvailability(probed(["pi"]));
    const session = openWizard();
    await toSpawnOptions(session);
    await pickType(session, "auditor");

    session.open("Model");
    await session.settle();
    session.open("Session");
    await session.settle();

    expect(session.text()).toContain("claude-3 [anthropic]");
    expect(session.text()).not.toContain("claude-opus-4");
  });
});

describe("Spawn wizard — harness row", () => {
  const CODEX_LEVELS = ["low", "medium", "high", "xhigh", "max", "ultra"];

  /** pi and codex launchable, each with its own catalogue, and both defaults set. */
  function installBothHarnesses(): void {
    setup({
      global: {
        agent: {
          default: "openai/gpt-4",
          defaultThinking: "high",
          defaultModelByHarness: { codex: "openai/gpt-6-astra" },
          defaultThinkingByHarness: { codex: "low" },
        },
      },
    });
    setHarnessAvailability(probed(["pi", "codex"]));
    harnessModelOptions = new Map([
      ["pi", PI_MODELS],
      [
        "codex",
        [
          listedModel("openai/gpt-6-astra", {
            kind: "closed",
            levels: CODEX_LEVELS,
          }),
        ],
      ],
    ]);
  }

  it("offers the launchable harnesses on the row", async () => {
    installBothHarnesses();
    const session = openWizard();
    await toSpawnOptions(session);

    expect(session.rows()).toContainEqual({ label: "Harness", value: "pi" });

    session.open("Harness");
    await session.settle();
    expect(session.text()).toContain("• codex");
    // Availability narrows the row: a registered but unlaunchable harness stays out.
    expect(session.text()).not.toContain("opencode");
  });

  it("re-seeds the model and level from the harness it switches to", async () => {
    installBothHarnesses();
    const session = openWizard();
    await toSpawnOptions(session);
    expect(session.rows()).toContainEqual({
      label: "Model",
      value: "openai/gpt-4",
    });

    session.open("Harness");
    await session.settle();
    session.open("• codex");
    await session.settle();

    // A pi key is not a codex key, so the row re-seeds from codex's own default
    // rather than carrying the model the pi chain resolved.
    expect(session.rows()).toContainEqual({ label: "Harness", value: "codex" });
    expect(session.rows()).toContainEqual({
      label: "Model",
      value: "openai/gpt-6-astra",
    });
    expect(session.rows()).toContainEqual({
      label: "Thinking level",
      value: "low",
    });
  });

  it("offers the switched harness's own model keys", async () => {
    installBothHarnesses();
    const session = openWizard();
    await toSpawnOptions(session);

    session.open("Harness");
    await session.settle();
    session.open("• codex");
    await session.settle();

    session.open("Model");
    await session.settle();
    session.open("Session");
    await session.settle();

    expect(session.text()).toContain("gpt-6-astra");
    expect(session.text()).not.toContain("claude-3 [anthropic]");
  });

  it("carries the picked harness into the spawn", async () => {
    installBothHarnesses();
    const session = openWizard();
    await toSpawnOptions(session);

    session.open("Harness");
    await session.settle();
    session.open("• codex");
    await session.settle();

    await spawnWith(session, { prompt: "Do the thing" });

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.args.requestedHarness).toBe("codex");
    expect(spawnCalls[0]!.args.modelChoice).toEqual({
      harness: "codex",
      key: "openai/gpt-6-astra",
      name: "openai/gpt-6-astra",
      thinking: "low",
    });
  });

  it("returns to the type's own harness when the type changes", async () => {
    setup();
    registerAgents(
      new Map([
        [
          "auditor",
          {
            name: "auditor",
            displayName: "Auditor",
            description: "Audits a change",
            systemPrompt: "",
            harnessType: "codex",
          },
        ],
      ]),
    );
    setHarnessAvailability(probed(["pi", "codex"]));
    harnessModelOptions = new Map([
      ["pi", PI_MODELS],
      ["codex", [listedModel("openai/gpt-6-astra")]],
    ]);
    const session = openWizard();
    await toSpawnOptions(session);

    await pickType(session, "auditor");
    expect(session.rows()).toContainEqual({
      label: "Harness",
      value: "codex",
    });

    await pickType(session, "general-purpose");
    expect(session.rows()).toContainEqual({ label: "Harness", value: "pi" });
  });
});

describe("Spawn wizard — worktree picker", () => {
  it("defaults the row to a new worktree", async () => {
    setup({ gitRepo: true });
    const session = openWizard();
    await toSpawnOptions(session);

    expect(session.rows()).toContainEqual({
      label: "Worktree",
      value: "New worktree",
    });
  });

  it("lists the repo's worktrees and spawns into the picked one", async () => {
    setup({ gitRepo: true });
    const session = openWizard();
    await toSpawnOptions(session);

    session.open("Worktree");
    await session.settle();
    expect(session.text()).toContain("Inherits parent cwd");
    expect(session.text()).toContain("/repo/.worktrees/feat-one");

    session.open(/^\/repo\/\.worktrees\/feat-one/);
    await session.settle();
    expect(session.rows()).toContainEqual({
      label: "Worktree",
      value: "cow-feat-one-1234",
    });

    // A picked tree is already named: Spawn goes straight to the prompt.
    await spawnWith(session, { prompt: "Do the thing" });
    // One screen for the whole wizard; the menu closes when the spawn lands.
    expect(session.closedScreens).toHaveLength(1);

    expect(allocateMock).not.toHaveBeenCalled();
    expect(spawnCalls[0]!.args.worktree).toEqual({
      kind: "picked",
      path: "/repo/.worktrees/feat-one",
      branch: "cow-feat-one-1234",
    });
  });

  it("returns to the parent cwd when the inherit entry is picked", async () => {
    setup({ gitRepo: true });
    const session = openWizard();
    await toSpawnOptions(session);

    session.open("Worktree");
    await session.settle();
    session.open(/^\/repo\/\.worktrees\/feat-one/);
    await session.settle();

    session.open("Worktree");
    await session.settle();
    session.open("Inherits parent cwd");
    await session.settle();

    expect(session.rows()).toContainEqual({
      label: "Worktree",
      value: "Inherits parent cwd",
    });

    await spawnWith(session, { prompt: "Do the thing" });

    expect(spawnCalls[0]!.args.worktree).toBeUndefined();
  });

  it("goes back to a new worktree after an existing one was picked", async () => {
    setup({ gitRepo: true });
    const session = openWizard();
    await toSpawnOptions(session);

    session.open("Worktree");
    await session.settle();
    session.open(/^\/repo\/\.worktrees\/feat-one/);
    await session.settle();

    session.open("Worktree");
    await session.settle();
    session.open("New worktree");
    await session.settle();

    // No name field in the picker: the row only records the choice.
    expect(session.rows()).toContainEqual({
      label: "Worktree",
      value: "New worktree",
    });
  });

  it("omits the worktree row for a non-git cwd", async () => {
    const session = openWizard();
    await toSpawnOptions(session);

    expect(session.rows().map((row) => row.label)).not.toContain("Worktree");
  });
});

describe("Spawn wizard — base branch", () => {
  it("offers the default base and lists the repo's branches", async () => {
    setup({ gitRepo: true });
    const session = openWizard();
    await toSpawnOptions(session);

    // The main checkout's own branch is what an unset base means.
    expect(session.rows()).toContainEqual({
      label: "Base branch",
      value: "Default (main)",
    });

    session.open("Base branch");
    await session.settle();
    expect(session.text()).toContain("Default (main)");
    expect(session.text()).toContain("release/2.0");
  });

  it("starts the new worktree from the picked base", async () => {
    setup({ gitRepo: true });
    const session = openWizard();
    await toSpawnOptions(session);

    session.open("Base branch");
    await session.settle();
    session.open("release/2.0");
    await session.settle();
    expect(session.rows()).toContainEqual({
      label: "Base branch",
      value: "release/2.0",
    });

    await spawnWith(session, { name: "cow-my-thing", prompt: "Do the thing" });

    expect(allocateMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ base: "release/2.0" }),
    );
  });

  it("takes the base away when the spawn does not create a worktree", async () => {
    setup({ gitRepo: true });
    const session = openWizard();
    await toSpawnOptions(session);
    expect(session.rows().map((row) => row.label)).toContain("Base branch");

    session.open("Worktree");
    await session.settle();
    session.open("Inherits parent cwd");
    await session.settle();

    expect(session.rows().map((row) => row.label)).not.toContain("Base branch");
  });
});

/** The Description row survives the rebuild and reaches the spawn. */
describe("Spawn wizard — description row", () => {
  it("keeps an edited description and spawns with it", async () => {
    const session = openWizard();
    await toSpawnOptions(session);

    session.open("Description");
    session.fillField("short label");
    session.press(KEY.enter);
    await session.settle();

    expect(session.rows()).toContainEqual({
      label: "Description",
      value: "short label",
    });

    await spawnWith(session, { prompt: "Do the thing" });

    expect(spawnCalls[0]!.args.description).toBe("short label");
  });
});

/** Creating a fresh, owned worktree: the name is asked after Spawn. */
describe("Spawn wizard — new worktree", () => {
  it("asks for the name after Spawn, prefilled with cow-", async () => {
    setup({ gitRepo: true });
    const session = openWizard();
    await toSpawnOptions(session);

    session.focus("Spawn");
    session.press(KEY.enter);
    await session.settle();

    expect(session.title()).toBe("Worktree Name");
    expect(session.text()).toContain("cow-");
    expect(session.activeRow()).toBeNull();

    // The caret sits after the prefix, so typing continues the name.
    session.typeText("my-thing");
    await session.settle();
    expect(session.text()).toContain("cow-my-thing");
  });

  it("keeps the field open on a rejected name and accepts one with no prefix", async () => {
    setup({ gitRepo: true });
    const session = openWizard();
    await toSpawnOptions(session);

    session.focus("Spawn");
    session.press(KEY.enter);
    await session.settle();

    session.fillField("cow-");
    session.press(KEY.enter);
    await session.settle();
    expect(session.notifications.map((n) => n.message)).toContain(
      "Invalid name: only lowercase letters, numbers, hyphens, and underscores allowed, and it must start and end with a letter or number.",
    );
    expect(session.title()).toBe("Worktree Name");

    session.fillField("cow-Bad Name");
    session.press(KEY.enter);
    await session.settle();
    expect(session.notifications.map((n) => n.message)).toContain(
      "Invalid name: only lowercase letters, numbers, hyphens, and underscores allowed, and it must start and end with a letter or number.",
    );

    // The prefix is a convenience, never a requirement.
    session.fillField("plain-name");
    session.press(KEY.enter);
    await session.settle();

    expect(session.title()).toBe("Agent Prompt (optional)");
    expect(spawnCalls).toHaveLength(0);
    expect(allocateMock).not.toHaveBeenCalled();
  });

  it("opens the name field on the configured prefix, empty when none is set", async () => {
    setup({ gitRepo: true, global: { agent: { worktreePrefix: "" } } });
    const session = openWizard();
    await toSpawnOptions(session);

    session.focus("Spawn");
    session.press(KEY.enter);
    await session.settle();

    expect(session.title()).toBe("Worktree Name");
    expect(session.text()).not.toContain("cow-");

    session.typeText("my-thing");
    await session.settle();
    expect(session.text()).toContain("my-thing");
  });

  it("allocates an owned worktree for the typed name and spawns into it", async () => {
    setup({ gitRepo: true });
    const session = openWizard();
    await toSpawnOptions(session);

    await spawnWith(session, { name: "cow-my-thing", prompt: "Do the thing" });

    expect(allocateMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        naming: { kind: "explicit", branch: "cow-my-thing" },
        parentCwd: "/repo",
        worktreeRoot: undefined,
        materialization: "copy-on-write",
      }),
    );
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.args.worktree).toEqual({
      kind: "owned",
      path: "/repo/.worktrees/cow-my-thing",
      branch: "cow-my-thing",
    });
    expect(spawnCalls[0]!.args.hostRef).toEqual({
      ...SANDBOX_REF,
      name: "cow-my-thing",
    });
    expect(spawnCalls[0]!.args.projectTrusted).toBe(true);
  });

  it("mints the spawn id before allocating the worktree, so the line can name it", async () => {
    setup({ gitRepo: true });
    let mintedAtAllocation: string[] = [];
    allocateMock.mockImplementation(async () => {
      mintedAtAllocation = [...mintedIds];
      return fakeSandbox("/repo/.worktrees/cow-my-thing", "cow-my-thing");
    });
    const session = openWizard();
    await toSpawnOptions(session);

    await spawnWith(session, { name: "cow-my-thing", prompt: "Do the thing" });

    expect(mintedAtAllocation).toEqual([spawnCalls[0]!.args.spawnId]);
  });

  it("spawns nothing when the name field is escaped", async () => {
    setup({ gitRepo: true });
    const session = openWizard();
    await toSpawnOptions(session);

    session.focus("Spawn");
    session.press(KEY.enter);
    await session.settle();
    expect(session.title()).toBe("Worktree Name");

    session.press(KEY.escape);
    await session.settle();

    // Escaping the name field steps back to the options it was asked from.
    expect(session.title()).toBe("Spawn Options");
    expect(allocateMock).not.toHaveBeenCalled();
    expect(spawnCalls).toHaveLength(0);
  });

  it("creates no worktree when the prompt step is escaped afterwards", async () => {
    setup({ gitRepo: true });
    const session = openWizard();
    await toSpawnOptions(session);

    session.focus("Spawn");
    session.press(KEY.enter);
    await session.settle();
    session.fillField("cow-my-thing");
    session.press(KEY.enter);
    await session.settle();
    expect(session.title()).toBe("Agent Prompt (optional)");

    session.press(KEY.escape);
    await session.settle();

    expect(allocateMock).not.toHaveBeenCalled();
    expect(spawnCalls).toHaveLength(0);
  });

  it("reports a failed worktree creation and spawns nothing", async () => {
    setup({ gitRepo: true });
    allocateMock.mockRejectedValue(new Error("branch exists"));
    const session = openWizard();
    await toSpawnOptions(session);

    await spawnWith(session, { name: "cow-my-thing", prompt: "Do the thing" });
    await session.settle();

    expect(session.notifications.map((n) => n.message)).toContain(
      "Worktree creation failed: branch exists",
    );
    expect(spawnCalls).toHaveLength(0);
  });

  it("never mounts its options screen once another command took the ui", async () => {
    // The options screen is the wizard's only screen opened after an await (the
    // worktree probe), so holding that probe is how a user leaves the flow first.
    let releaseProbe: (() => void) | undefined;
    setPi({
      exec: () =>
        new Promise((resolve) => {
          releaseProbe = () => resolve({ code: 1, stdout: "", stderr: "" });
        }),
    });
    const session = openWizard();
    expect(releaseProbe).toBeDefined();

    // The user opened /cowboy status (another command) while this spawn was still
    // probing; the wizard's screen must not replace the one they are on.
    beginUiFlow(session.context);
    beginUiFlow({});
    releaseProbe?.();
    await session.settle();

    // The screen is already open; its level must not take it from the user.
    expect(session.text()).not.toContain("Spawn Options");
    expect(spawnCalls).toHaveLength(0);
  });

  it("tears the created worktree down when the spawn fails", async () => {
    setup({ gitRepo: true });
    setCoordinator({
      spawn: async () => {
        throw new Error("boom");
      },
    });
    const session = openWizard();
    await toSpawnOptions(session);

    await spawnWith(session, { name: "cow-my-thing", prompt: "Do the thing" });
    await session.settle();

    expect(teardownMock).toHaveBeenCalledTimes(1);
    expect(session.notifications.map((n) => n.message).join("\n")).toContain(
      "Spawn failed: boom",
    );
    expect(spawnCalls).toHaveLength(0);
  });
});

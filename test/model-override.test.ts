/**
 * model-override.test.ts — the cowboy_agent tool's OPTIONAL per-call `model`.
 * Pins: the caller's `model` wins and is never clobbered by the listener;
 * unset runs the configured default (soft fallback to the parent when gone);
 * an unavailable or unauthenticatable model fails LOUDLY before any side
 * effect; and provenance lives in separate args keys, so a stale marker
 * cannot demote the failure to a silent fallback. Driven through the real
 * entry points over the SAME args object, like pi's preflight feeding
 * `tool.execute(args)`.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSpawn } from "../src/types.js";
import { probed, unprobed } from "../src/availability.js";
import { ConfigStore } from "../src/config/config-store.js";
import type { RawConfig } from "../src/config/config-io.js";
import { setHarnessAvailability } from "../src/shell.js";

import {
  executeAgentTool,
  toolCallListener,
} from "../src/agents/tool-execution.js";
import type { CowboyAgents } from "../src/agents/schemas/cowboy-agents.schema.js";
import { TEST_ORCHESTRATION } from "./helpers/orchestration.js";
import { loadedStore } from "./helpers/loaded-store.js";

const {
  resolveMainCheckoutMock,
  createWorktreeCheckoutMock,
  hostAtMock,
  getPiInstanceMock,
  getSessionCtxMock,
  getStoreMock,
  getManagerMock,
  getCoordinatorMock,
  getRuntimeMock,
  spawnMock,
  mintSpawnIdMock,
  resolveTypeOrDiscoverMock,
  getAgentConfigMock,
  configuredModelMock,
  piExecMock,
} = vi.hoisted(() => ({
  resolveMainCheckoutMock: vi.fn(),
  createWorktreeCheckoutMock: vi.fn(),
  hostAtMock: vi.fn(),
  getPiInstanceMock: vi.fn(),
  getSessionCtxMock: vi.fn(),
  getStoreMock: vi.fn(),
  getManagerMock: vi.fn(),
  getCoordinatorMock: vi.fn(),
  getRuntimeMock: vi.fn(),
  spawnMock: vi.fn(),
  mintSpawnIdMock: vi.fn(),
  resolveTypeOrDiscoverMock: vi.fn(),
  getAgentConfigMock: vi.fn(),
  configuredModelMock: vi.fn(),
  piExecMock: vi.fn(),
}));

vi.mock("../src/infrastructure/git-client.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../src/infrastructure/git-client.js")
  >()),
  resolveMainCheckout: resolveMainCheckoutMock,
}));

vi.mock("../src/spawn/herdr-launcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/spawn/herdr-launcher.js")>()),
  createWorktreeCheckout: createWorktreeCheckoutMock,
}));

vi.mock("../src/templates/agents/agent-types.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../src/templates/agents/agent-types.js")
  >()),
  resolveTypeOrDiscover: resolveTypeOrDiscoverMock,
  getAgentConfig: getAgentConfigMock,
}));

vi.mock("../src/shell.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/shell.js")>()),
  getPiInstance: getPiInstanceMock,
  getSessionCtx: getSessionCtxMock,
  getStore: getStoreMock,
  getManager: getManagerMock,
  getCoordinator: getCoordinatorMock,
  getRuntime: getRuntimeMock,
}));

const AGENT_ID = "abc12345";
const BRANCH = `cow-fix-login-${AGENT_ID}`;
const CONFIGURED_KEY = "config/configured-model";
const OVERRIDE_KEY = "override/special-model";

function model(provider: string, id: string): Model<Api> {
  return { provider, id } as unknown as Model<Api>;
}

const PARENT_MODEL = model("parent", "parent-1");
const CONFIGURED_MODEL = model("config", "configured-model");
const OVERRIDE_MODEL = model("override", "special-model");

/** The session's available models — anything else must fail the call. */
const AVAILABLE = [CONFIGURED_MODEL, OVERRIDE_MODEL];

/**
 * Fake credential answers, keyed by PROVIDER: absent = has credential,
 * `"none"` = none, `Error` = throwing probe.
 */
let credentials: Map<string, "none" | Error>;

const registry = {
  find: (provider: string, modelId: string) =>
    AVAILABLE.find((m) => m.provider === provider && m.id === modelId),
  getProviderAuthStatus: (provider: string) => {
    const answer = credentials.get(provider);
    if (answer instanceof Error) throw answer;
    return answer === "none"
      ? { configured: false }
      : { configured: true, source: "stored" };
  },
};

const pi = { exec: piExecMock } as never;
const ctx = {
  cwd: "/work/repo/src",
  model: PARENT_MODEL,
  modelRegistry: registry,
  ui: { notify: () => {} },
} as unknown as ExtensionContext;

let worktreeRoot: string;

/** The mint spy is the first side effect, proving the model validates first. */
function managerFake(): {
  listAgents(): AgentSpawn[];
  mintSpawnId(): string;
  getSpawn(id: string): AgentSpawn | undefined;
} {
  return {
    listAgents: () => [],
    mintSpawnId: () => {
      mintSpawnIdMock();
      return AGENT_ID;
    },
    getSpawn: (id: string) =>
      ({ id, display: { type: "general-purpose" } }) as AgentSpawn,
  };
}

const PARAMS_TEMPLATE = {
  agents: [
    {
      agent_type: "general-purpose",
      prompt: "do the thing",
      task_name: "fix login",
    },
  ],
  run_in_background: true,
};

/**
 * Fresh deep clone per call: the listener mutates `input.agents[0]`
 * (injecting `_configuredModel` and `_configuredThinking`), and a shallow
 * spread of a shared PARAMS would let one test's mutation bleed into the next.
 */
const PARAMS = () => structuredClone(PARAMS_TEMPLATE);

function settledSpawn(options: { modelName?: string }): AgentSpawn {
  return {
    id: AGENT_ID,
    lifecycle: {
      phase: "settled",
      status: "completed",
      startedAt: 1,
      completedAt: 2,
      result: "the final answer",
    },
    display: {
      type: "general-purpose",
      description: "do the thing",
      taskSlug: "fix-login-flow",
      orchestration: TEST_ORCHESTRATION,
      invocation: { modelName: options.modelName },
    },
    execution: {
      promise: Promise.resolve(""),
      history: [],
    },
  } as unknown as AgentSpawn;
}

beforeEach(() => {
  vi.clearAllMocks();
  credentials = new Map();
  worktreeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "model-override-"));
  getPiInstanceMock.mockReturnValue(pi);
  piExecMock.mockResolvedValue({
    code: 0,
    stdout: "",
    stderr: "",
  });
  getSessionCtxMock.mockReturnValue({ cwd: "/work/repo/src" });
  configuredModelMock.mockReturnValue(CONFIGURED_KEY);
  getStoreMock.mockReturnValue({
    agent: {
      worktreeRoot,
      worktreePrefix: "cow-",
      worktreeMaterialization: "copy-on-write",
      defaultThinking: undefined,
      // The resolved harness a spawn reads when neither the call nor the
      // template names one; a template's own `harness_type` wins over it.
      harnessType: "pi",
    },
    modelFor: configuredModelMock,
    // The store resolves the level too; a case that pins one overrides this.
    thinkingFor: () => undefined,
  });
  getRuntimeMock.mockReturnValue({ host: { hostAt: hostAtMock } });
  getCoordinatorMock.mockReturnValue({ spawn: spawnMock });
  getManagerMock.mockReturnValue(managerFake());
  getAgentConfigMock.mockReturnValue(undefined);
  resolveTypeOrDiscoverMock.mockResolvedValue({
    kind: "resolved",
    key: "general-purpose",
  });
  hostAtMock.mockResolvedValue({
    multiplexer: "herdr",
    name: BRANCH,
    paneId: "p1",
    tabId: "t1",
    workspaceId: "w1",
    paneCreated: false,
  });
  createWorktreeCheckoutMock.mockResolvedValue({
    path: "/work/.cowboy/cow-fix-login-abc12345",
    branch: BRANCH,
    repoCwd: "/work/repo",
  });
  resolveMainCheckoutMock.mockRejectedValue(new Error("not a repository"));
});

/** The listener runs first over the args object, then executeAgentTool gets that SAME object. Returns the spawn options the coordinator saw. */
async function runTool(
  itemOverrides: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  // `input` is the SAME object pi feeds to both the listener and
  // executeAgentTool; the listener injects `_configuredModel` at runtime, so
  // the type is the CowboyAgents shape plus an open Record (for the marker).
  // Structured-clone the per-item object: a previous test's listener can
  // have mutated the shared PARAMS.agents[0] reference, and the listener on
  // THIS input would otherwise inherit that mutation through the spread.
  const input = {
    ...PARAMS(),
    agents: [
      {
        ...structuredClone(PARAMS().agents[0]),
        ...itemOverrides,
      },
    ],
  } as CowboyAgents & Record<string, unknown>;
  await toolCallListener(
    { toolName: "cowboy_agent", input } as unknown as ToolCallEvent,
    ctx,
  );
  spawnMock.mockResolvedValue({
    agentId: AGENT_ID,
    spawn: settledSpawn({}),
  });
  await executeAgentTool("", input, undefined, undefined, ctx);
  return spawnMock.mock.calls[0]![1] as Record<string, unknown>;
}

describe("cowboy_agent — the launching harness reaches model resolution", () => {
  const AGENT_HARNESS = "pig";

  afterEach(() => {
    setHarnessAvailability(unprobed());
  });

  it("passes the harness the launch resolves, not the configured one", async () => {
    getAgentConfigMock.mockReturnValue({ harnessType: AGENT_HARNESS });
    setHarnessAvailability(probed(["pi", AGENT_HARNESS]));

    await runTool();

    // The harness is the resolved one (post-availability-fallback) so the
    // resolved default and the launched binary can never disagree.
    expect(configuredModelMock).toHaveBeenCalledWith(
      "general-purpose",
      "parent/parent-1",
      { harnessType: AGENT_HARNESS },
      AGENT_HARNESS,
      "pi",
    );
  });

  it("passes pi when the template names a harness this machine cannot launch", async () => {
    getAgentConfigMock.mockReturnValue({ harnessType: "pi-bolt" });
    setHarnessAvailability(probed(["pi"]));

    await runTool();

    expect(configuredModelMock).toHaveBeenCalledWith(
      "general-purpose",
      "parent/parent-1",
      { harnessType: "pi-bolt" },
      "pi",
      "pi",
    );
  });

  it("keys the injected default by the call's harness_type, not the template or the setting", async () => {
    getAgentConfigMock.mockReturnValue({ harnessType: "pi" });
    setHarnessAvailability(probed(["pi", AGENT_HARNESS]));

    const options = await runTool({ harness_type: AGENT_HARNESS });

    expect(configuredModelMock).toHaveBeenCalledWith(
      "general-purpose",
      "parent/parent-1",
      { harnessType: "pi" },
      AGENT_HARNESS,
      "pi",
    );
    // The request rides to the spawn as the pool identity the manager resolves.
    expect(options.requestedHarness).toBe(AGENT_HARNESS);
  });

  it("leaves today's resolution alone for a harness this machine cannot launch, and parse refuses it", async () => {
    getAgentConfigMock.mockReturnValue({ harnessType: AGENT_HARNESS });
    setHarnessAvailability(probed(["pi", AGENT_HARNESS]));
    const input: CowboyAgents & Record<string, unknown> = {
      ...PARAMS(),
      agents: [
        { ...structuredClone(PARAMS().agents[0]), harness_type: "opencode" },
      ],
    };

    // The listener must not throw on a value the machine cannot launch.
    await toolCallListener(
      { toolName: "cowboy_agent", input } as unknown as ToolCallEvent,
      ctx,
    );
    expect(configuredModelMock).toHaveBeenCalledWith(
      "general-purpose",
      "parent/parent-1",
      { harnessType: AGENT_HARNESS },
      AGENT_HARNESS,
      "pi",
    );

    await expect(
      executeAgentTool("", input, undefined, undefined, ctx),
    ).rejects.toThrow(/Harness "opencode" cannot be launched on this machine/);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("does not throw at the listener for an unknown harness_type, and parse raises the real error", async () => {
    getAgentConfigMock.mockReturnValue({ harnessType: AGENT_HARNESS });
    setHarnessAvailability(probed(["pi", AGENT_HARNESS]));
    const input: CowboyAgents & Record<string, unknown> = {
      ...PARAMS(),
      agents: [
        { ...structuredClone(PARAMS().agents[0]), harness_type: "ghost" },
      ],
    };

    await expect(
      toolCallListener(
        { toolName: "cowboy_agent", input } as unknown as ToolCallEvent,
        ctx,
      ),
    ).resolves.toBeUndefined();

    await expect(
      executeAgentTool("", input, undefined, undefined, ctx),
    ).rejects.toThrow(/Unknown harness_type "ghost"/);
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

/**
 * The same listener over a REAL store, so which layer answers is the store's
 * own resolution rather than a mock's answer.
 */
describe("cowboy_agent — the harness default at the global default's position", () => {
  /** A key pi's catalog does not hold: only opencode's own list can name it. */
  const OPENCODE_DEFAULT = "openai/gpt-4o";

  /** A store over one in-memory global layer, with no project target. */
  function realStore(agent: RawConfig["agent"]): ConfigStore {
    return loadedStore({
      load: () => ({
        global: { agent },
        project: null,
        projectStatus: "untrusted",
      }),
      isGlobalWritable: () => true,
      paths: () => ({ global: "config.json" }),
      saveGlobal: () => {},
      saveProject: () => {},
    });
  }

  beforeEach(() => {
    setHarnessAvailability(probed(["pi", "opencode"]));
  });

  afterEach(() => {
    setHarnessAvailability(unprobed());
  });

  it("carries the configured opencode default instead of the parent's pi model", async () => {
    getAgentConfigMock.mockReturnValue({ harnessType: "opencode" });
    getStoreMock.mockReturnValue(
      realStore({ defaultModelByHarness: { opencode: OPENCODE_DEFAULT } }),
    );

    await expect(runTool()).resolves.toMatchObject({
      modelChoice: {
        harness: "opencode",
        key: OPENCODE_DEFAULT,
        name: OPENCODE_DEFAULT,
      },
    });
  });

  it("leaves a pi spawn on pi's own default", async () => {
    getStoreMock.mockReturnValue(
      realStore({
        default: CONFIGURED_KEY,
        defaultModelByHarness: { opencode: OPENCODE_DEFAULT },
      }),
    );

    await expect(runTool()).resolves.toMatchObject({
      modelChoice: { model: CONFIGURED_MODEL, key: CONFIGURED_KEY },
    });
  });

  it("keeps an agent template's model above the harness default", async () => {
    getAgentConfigMock.mockReturnValue({
      harnessType: "opencode",
      modelsByFamily: { opencode: CONFIGURED_KEY },
    });
    getStoreMock.mockReturnValue(
      realStore({ defaultModelByHarness: { opencode: OPENCODE_DEFAULT } }),
    );

    await expect(runTool()).resolves.toMatchObject({
      modelChoice: {
        harness: "opencode",
        key: CONFIGURED_KEY,
        name: CONFIGURED_KEY,
      },
    });
  });

  it("ignores a pi-family template model under an opencode launch", async () => {
    // The template's key names an entry in pi's catalogue; the opencode launch
    // reads only opencode's family entry, so the harness default answers.
    getAgentConfigMock.mockReturnValue({
      harnessType: "opencode",
      modelsByFamily: { pi: CONFIGURED_KEY },
    });
    getStoreMock.mockReturnValue(
      realStore({ defaultModelByHarness: { opencode: OPENCODE_DEFAULT } }),
    );

    await expect(runTool()).resolves.toMatchObject({
      modelChoice: {
        harness: "opencode",
        key: OPENCODE_DEFAULT,
        name: OPENCODE_DEFAULT,
      },
    });
  });

  it("never puts the parent's pi key on an opencode launch", async () => {
    // Nothing configures an opencode model, so the chain's parent slot would
    // hand over pi's key — the one thing no opencode launch may carry.
    getAgentConfigMock.mockReturnValue({ harnessType: "opencode" });
    getStoreMock.mockReturnValue(realStore({}));

    const options = await runTool();

    expect(options.modelChoice).toBeUndefined();
  });

  it("keeps a configured level when the launch resolves no model", async () => {
    // The common foreign setup: codex runs its own default model, and only the
    // level is configured. Dropping it with the model would send no effort at
    // all, with nothing said about it.
    getAgentConfigMock.mockReturnValue({ harnessType: "codex" });
    setHarnessAvailability(probed(["pi", "codex"]));
    getStoreMock.mockReturnValue(
      realStore({ defaultThinkingByHarness: { codex: "high" } }),
    );

    const options = await runTool();

    expect(options.modelChoice).toEqual({ levelOnly: true, thinking: "high" });
    expect(options.invocation).toMatchObject({ thinkingLevel: "high" });
  });

  it("carries a caller's opencode key instead of refusing it", async () => {
    getStoreMock.mockReturnValue(realStore({}));

    await expect(
      runTool({ harness_type: "opencode", model: OPENCODE_DEFAULT }),
    ).resolves.toMatchObject({
      modelChoice: {
        harness: "opencode",
        key: OPENCODE_DEFAULT,
        name: OPENCODE_DEFAULT,
      },
      invocation: { modelName: OPENCODE_DEFAULT },
    });
  });

  it("hands the parent session's level to a pi launch", async () => {
    getStoreMock.mockReturnValue(realStore({}));
    const input = {
      ...PARAMS(),
      agents: [structuredClone(PARAMS().agents[0])],
    } as CowboyAgents & Record<string, unknown>;

    await toolCallListener(
      { toolName: "cowboy_agent", input } as unknown as ToolCallEvent,
      { ...ctx, thinkingLevel: "high" } as unknown as ExtensionContext,
    );

    expect(
      (input.agents[0] as Record<string, unknown>)._configuredThinking,
    ).toBe("high");
  });

  it("never hands the parent's level to a foreign launch", async () => {
    getAgentConfigMock.mockReturnValue({ harnessType: "opencode" });
    getStoreMock.mockReturnValue(realStore({}));
    const input = {
      ...PARAMS(),
      agents: [structuredClone(PARAMS().agents[0])],
    } as CowboyAgents & Record<string, unknown>;

    await toolCallListener(
      { toolName: "cowboy_agent", input } as unknown as ToolCallEvent,
      { ...ctx, thinkingLevel: "high" } as unknown as ExtensionContext,
    );

    expect(
      (input.agents[0] as Record<string, unknown>)._configuredThinking,
    ).toBeUndefined();
  });
});

describe("cowboy_agent per-call model override", () => {
  it("runs the caller-supplied model and never clobbers it", async () => {
    const input: CowboyAgents & Record<string, unknown> = {
      ...PARAMS(),
      agents: [{ ...structuredClone(PARAMS().agents[0]), model: OVERRIDE_KEY }],
    };
    await toolCallListener(
      { toolName: "cowboy_agent", input } as unknown as ToolCallEvent,
      ctx,
    );
    // The listener leaves the caller's param alone and opens no configured-default channel.
    expect(input.agents[0].model).toBe(OVERRIDE_KEY);
    expect(
      (input.agents[0] as Record<string, unknown>)._configuredModel,
    ).toBeUndefined();
    expect(configuredModelMock).not.toHaveBeenCalled();

    spawnMock.mockResolvedValue({
      agentId: AGENT_ID,
      spawn: settledSpawn({}),
    });
    await executeAgentTool("", input, undefined, undefined, ctx);

    const options = spawnMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(options.modelChoice).toEqual({
      model: OVERRIDE_MODEL,
      key: OVERRIDE_KEY,
      thinking: null,
    });
    expect(options.invocation).toMatchObject({ modelName: "special-model" });
  });

  it("leaves the injected configured default unchanged when the param is unset", async () => {
    const input: CowboyAgents & Record<string, unknown> = { ...PARAMS() };
    await toolCallListener(
      { toolName: "cowboy_agent", input } as unknown as ToolCallEvent,
      ctx,
    );
    expect(input.agents[0].model).toBeUndefined();
    expect((input.agents[0] as Record<string, unknown>)._configuredModel).toBe(
      CONFIGURED_KEY,
    );

    spawnMock.mockResolvedValue({
      agentId: AGENT_ID,
      spawn: settledSpawn({}),
    });
    await executeAgentTool("", input, undefined, undefined, ctx);

    const options = spawnMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(options.modelChoice).toEqual({
      model: CONFIGURED_MODEL,
      key: CONFIGURED_KEY,
      thinking: null,
    });
    expect(options.invocation).toMatchObject({ modelName: "configured-model" });
  });

  it("treats null (the constrained-sampling unset shape) as unset", async () => {
    await expect(runTool({ model: null })).resolves.toMatchObject({
      modelChoice: { model: CONFIGURED_MODEL, key: CONFIGURED_KEY },
    });
  });

  it("keeps the legacy soft fallback to the parent when the configured default is gone", async () => {
    configuredModelMock.mockReturnValue("config/vanished");
    await expect(runTool()).resolves.toMatchObject({
      modelChoice: { model: PARENT_MODEL, key: "parent/parent-1" },
    });
  });

  it("fails loudly for a model this session does not have, before any side effect", async () => {
    const input: CowboyAgents & Record<string, unknown> = {
      ...PARAMS(),
      agents: [
        {
          ...structuredClone(PARAMS().agents[0]),
          model: "ghost/missing-model",
        },
      ],
    };
    await toolCallListener(
      { toolName: "cowboy_agent", input } as unknown as ToolCallEvent,
      ctx,
    );

    await expect(
      executeAgentTool("", input, undefined, undefined, ctx),
    ).rejects.toThrow(
      'Model "ghost/missing-model" is not available in this session',
    );

    // Resolution runs before the mint and worktree resolution.
    expect(mintSpawnIdMock).not.toHaveBeenCalled();
    expect(resolveMainCheckoutMock).not.toHaveBeenCalled();
    expect(createWorktreeCheckoutMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("fails loudly for a bare model id with no provider segment", async () => {
    // A bare id has no provider to look the model up by.
    await expect(runTool({ model: "special-model" })).rejects.toThrow(
      'Model "special-model" is not available in this session',
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("cannot be demoted to the injected soft path by a stale marker on the args object", async () => {
    // A stale marker must not route a caller-supplied model onto the injected soft path.
    await expect(
      runTool({ model: "ghost/missing-model", _modelInjected: true }),
    ).rejects.toThrow('Model "ghost/missing-model" is not available');
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("still honours a valid override next to a stale marker", async () => {
    await expect(
      runTool({ model: OVERRIDE_KEY, _modelInjected: true }),
    ).resolves.toMatchObject({
      modelChoice: { model: OVERRIDE_MODEL, key: OVERRIDE_KEY },
    });
  });

  it("fails loudly for a catalog model this session cannot authenticate, before any side effect", async () => {
    // The model IS in the catalog, so only the credential probe can catch it — before any child is spawned.
    credentials.set("override", "none");
    const input: CowboyAgents & Record<string, unknown> = {
      ...PARAMS(),
      agents: [{ ...structuredClone(PARAMS().agents[0]), model: OVERRIDE_KEY }],
    };
    await toolCallListener(
      { toolName: "cowboy_agent", input } as unknown as ToolCallEvent,
      ctx,
    );

    const promise = executeAgentTool("", input, undefined, undefined, ctx);
    await expect(promise).rejects.toThrow(
      'Model "override/special-model" cannot authenticate in this session',
    );
    await expect(promise).rejects.toThrow(/Nothing was spawned/);

    // Resolution runs before the mint and worktree resolution.
    expect(mintSpawnIdMock).not.toHaveBeenCalled();
    expect(resolveMainCheckoutMock).not.toHaveBeenCalled();
    expect(createWorktreeCheckoutMock).not.toHaveBeenCalled();
    expect(hostAtMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("fails the call when the configured default cannot authenticate — no parent substitution", async () => {
    credentials.set("config", "none");

    await expect(runTool()).rejects.toThrow(
      'The subagent model "config/configured-model" for this configured default cannot authenticate in this session',
    );
    // The usable parent model is still not substituted.
    expect(mintSpawnIdMock).not.toHaveBeenCalled();
    expect(resolveMainCheckoutMock).not.toHaveBeenCalled();
    expect(createWorktreeCheckoutMock).not.toHaveBeenCalled();
    expect(hostAtMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("fails the call when the pinned parent model cannot authenticate either", async () => {
    // No request pins the parent's model, with nothing softer to fall back to.
    configuredModelMock.mockReturnValue(undefined);
    credentials.set("parent", "none");

    await expect(runTool()).rejects.toThrow(
      /parent session's model "parent\/parent-1"/,
    );
    expect(mintSpawnIdMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("reports the model that actually runs in the tool details", async () => {
    const input: CowboyAgents & Record<string, unknown> = {
      ...PARAMS(),
      agents: [{ ...structuredClone(PARAMS().agents[0]), model: OVERRIDE_KEY }],
    };
    await toolCallListener(
      { toolName: "cowboy_agent", input } as unknown as ToolCallEvent,
      ctx,
    );
    // The foreground path renders details from the spawn's invocation.
    spawnMock.mockImplementation(() => ({
      agentId: AGENT_ID,
      spawn: settledSpawn({ modelName: "special-model" }),
    }));
    input.run_in_background = false;
    const result = await executeAgentTool("", input, undefined, undefined, ctx);
    // Single-item foreground preserves the unified `{ agents: [...] }` shape.
    const details = result.details as unknown as {
      agents: Array<Record<string, unknown>>;
    };
    expect(details.agents[0].modelName).toBe("special-model");
    expect(details.agents[0].modelId).toBe("special-model");
    // A foreground run that completed reads as a success.
    expect(result.details.severity).toBe("success");
  });
});

describe("handover_cowboy_agent — the shared model injection", () => {
  afterEach(() => {
    setHarnessAvailability(unprobed());
  });

  it("injects the target harness's configured default into the handover args", async () => {
    setHarnessAvailability(probed(["pi", "claude"]));
    configuredModelMock.mockReturnValue("claude/sonnet-4.6");

    const input: Record<string, unknown> = {
      agent_id: AGENT_ID,
      harness_type: "claude",
    };
    await toolCallListener(
      {
        toolName: "handover_cowboy_agent",
        input,
      } as unknown as ToolCallEvent,
      ctx,
    );

    // The same private keys the spawn path writes, so the handover tool reads
    // the layered default through the one model-request vocabulary.
    expect(input._configuredModel).toBe("claude/sonnet-4.6");
  });

  it("leaves an unlaunchable target alone for the tool to refuse", async () => {
    configuredModelMock.mockReturnValue("claude/sonnet-4.6");
    const input: Record<string, unknown> = {
      agent_id: AGENT_ID,
      harness_type: "no-such-harness",
    };
    await toolCallListener(
      {
        toolName: "handover_cowboy_agent",
        input,
      } as unknown as ToolCallEvent,
      ctx,
    );

    expect(input._configuredModel).toBeUndefined();
  });
});

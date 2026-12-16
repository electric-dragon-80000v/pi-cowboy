/**
 * registration-schema.test.ts — the cowboy_agent tool's batched parameter
 * shape. Pins: `agents` is the required array (minItems 1), the per-item
 * `agent_type`/`model`/`harness_type` fields are nullable unions whose `null`
 * means unset — strict constrained sampling turns every optional property into
 * a required `X | null`, so `null` is the only way to send "unset" there — the
 * call-level `run_in_background` is a nullable union (the cross-field rule
 * lives in the parse layer, not the schema), the per-item `prompt` description
 * names the commit-after-approval contract, and the long description names the
 * batching contract.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { isRecord } from "../src/predicates.js";
import { registerAgentTool, registerTools } from "../src/registration.js";
import { registerAgents } from "../src/templates/agents/agent-types.js";
import type { AgentConfig } from "../src/agents/types.js";
import type { PluginHarness } from "../src/agents/harness.js";
import { getHarnessRegistry } from "../src/shell.js";

interface CapturedTool {
  name: string;
  description: string;
  parameters: {
    properties?: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

interface ItemsShape {
  type: string;
  minItems?: number;
  items: {
    properties: Record<string, unknown>;
    required?: string[];
  };
}

function captureAgentTool(
  register: typeof registerAgentTool = registerAgentTool,
): CapturedTool {
  let captured: CapturedTool | undefined;
  const pi = {
    registerTool: (tool: CapturedTool) => {
      captured = tool;
    },
  } as unknown as ExtensionAPI;
  register(pi);
  if (!captured) throw new Error("registerAgentTool registered no tool");
  return captured;
}

/** The description of a string property or of a nullable-string union. */
function stringMember(property: unknown): { description?: string } | undefined {
  if (!isRecord(property)) return undefined;
  const isString = property.type === "string";
  const isNullableString =
    Array.isArray(property.anyOf) &&
    property.anyOf.some(
      (variant) => isRecord(variant) && variant.type === "string",
    );
  if (!isString && !isNullableString) return undefined;
  const description = property.description;
  return {
    description: typeof description === "string" ? description : undefined,
  };
}

/** The variant types of a property's `anyOf`, or undefined when it has none. */
function unionTypes(property: unknown): string[] | undefined {
  if (!isRecord(property) || !Array.isArray(property.anyOf)) return undefined;
  return property.anyOf.map((variant) =>
    isRecord(variant) && typeof variant.type === "string" ? variant.type : "",
  );
}

function captureTools(): CapturedTool[] {
  const captured: CapturedTool[] = [];
  const pi = {
    registerTool: (tool: CapturedTool) => {
      captured.push(tool);
    },
    registerMessageRenderer: () => {},
    registerCommand: () => {},
  } as unknown as ExtensionAPI;
  registerTools(pi);
  return captured;
}

function itemProperties(
  tool: CapturedTool,
): Record<string, unknown> | undefined {
  const agents = tool.parameters.properties?.agents as ItemsShape | undefined;
  return agents?.items.properties;
}

function itemRequired(tool: CapturedTool): string[] | undefined {
  const agents = tool.parameters.properties?.agents as ItemsShape | undefined;
  return agents?.items.required;
}

/** The registered `agent_type` description, which registration builds from the registry. */
function agentTypeParam(): string {
  const tool = captureAgentTool();
  return stringMember(itemProperties(tool)?.agent_type)?.description ?? "";
}

function agent(name: string): AgentConfig {
  return { name, description: `${name} agent`, systemPrompt: "" };
}

describe("cowboy_agent registration", () => {
  it("requires an `agents` array of at least one item", () => {
    const tool = captureAgentTool();
    const agents = tool.parameters.properties?.agents as ItemsShape | undefined;
    expect(agents?.type).toBe("array");
    expect(agents?.minItems).toBe(1);
    expect(tool.parameters.required).toEqual(["agents"]);
  });

  it.each(["agent_type", "model", "harness_type", "base_branch"])(
    "exposes per-item `%s` as an optional nullable string, never required",
    (key) => {
      const tool = captureAgentTool();
      expect(unionTypes(itemProperties(tool)?.[key])?.sort()).toEqual([
        "null",
        "string",
      ]);
      expect(itemRequired(tool) ?? []).not.toContain(key);
    },
  );

  it.each(["agent_type", "model", "harness_type", "base_branch"])(
    "names null as the unset default in `%s`'s description",
    (key) => {
      const tool = captureAgentTool();
      const description =
        stringMember(itemProperties(tool)?.[key])?.description ?? "";
      expect(description).toMatch(/^Optional\b/);
      expect(description).toContain("null");
    },
  );

  it("lists the registered agent types, and omits the list when there are none", () => {
    registerAgents(new Map(), { disableDefaultAgents: true });
    expect(agentTypeParam()).not.toContain("Available:");

    registerAgents(
      new Map([
        ["general-purpose", agent("general-purpose")],
        ["Explore", agent("Explore")],
      ]),
      { disableDefaultAgents: true },
    );
    expect(agentTypeParam()).toContain("Available: general-purpose,Explore");
  });

  it("offers `worktree` as an optional nullable target", () => {
    const tool = captureAgentTool();
    const worktree = itemProperties(tool)?.worktree;
    expect(isRecord(worktree) && Array.isArray(worktree.anyOf)).toBe(true);
    expect(
      (worktree as { anyOf: unknown[] }).anyOf.some(
        (variant) => isRecord(variant) && variant.type === "object",
      ),
    ).toBe(true);
    expect(itemRequired(tool) ?? []).not.toContain("worktree");
    expect(tool.description).toContain("isolated git worktree");
    expect(tool.description).toContain(
      "leave unset (`null` or omitted) unless explicitly requested",
    );

    const description =
      (worktree as { description?: string } | undefined)?.description ?? "";
    expect(description).toMatch(/^Optional\b/);
    expect(description).toContain('"new"');
    expect(description).toContain('"inherit"');
    expect(description).toContain("path");
    expect(description).toContain("default");
  });

  it("documents `base_branch` as the optional start point of a new worktree, default and all", () => {
    const tool = captureAgentTool();
    const description =
      stringMember(itemProperties(tool)?.base_branch)?.description ?? "";
    expect(description).toMatch(/^Optional\b/);
    expect(description).toContain("new worktree");
    // The default is the main checkout's branch, and the caller leaves it unset.
    expect(description).toContain("main checkout's current branch");
    expect(description).toContain("as a local branch name");
    expect(description).toContain("should not be specified");
    expect(description).toContain('"inherit"');
    expect(tool.description).toContain("`base_branch`");
    expect(tool.description).toContain(
      "unless context clearly requires another `base_branch`",
    );
  });

  it("documents `harness_type` as the override, listing the harnesses and the no-fallback rule", () => {
    const tool = captureAgentTool();
    const description =
      stringMember(itemProperties(tool)?.harness_type)?.description ?? "";
    expect(description).toMatch(/^Optional\b/);
    expect(description).toContain("harness_type");
    expect(description).toContain("pi, pig, pi-bolt, opencode");
    expect(description).toContain("a plugin registered in this session");
    expect(description).toContain("cannot launch");
    expect(description).toContain("never falls back");
  });

  it("lists a harness a plugin registered in the `harness_type` description", () => {
    const registry = getHarnessRegistry();
    const harness: PluginHarness = {
      id: "plugin-harness",
      displayName: "Plugin",
      agentMultiplexerKind: "plugin",
      availability: () => ({ status: "available" }),
      prepare: async () => {},
      buildArgs: () => [],
      teardown: async () => {},
      listModels: async () => ({ kind: "listed", entries: [] }),
      stop: async () => {},
      steer: async () => ({ kind: "submitted" }),
    };
    expect(registry.register(harness)).toBe(true);
    try {
      const description =
        stringMember(itemProperties(captureAgentTool())?.harness_type)
          ?.description ?? "";
      expect(description).toBe(
        "Optional harness that launches THIS agent, overriding the agent template's harness_type and the configured default harness. Available: pi, pig, pi-bolt, opencode, codex, claude, plugin-harness — the built-in harnesses and any harness a plugin registered in this session. Omit it, or pass null, to leave it unset and use the agent template's harness_type, then the configured default — never pass a harness the user did not ask for. A harness this session did not register, or this machine cannot launch, fails the call before anything is spawned — unlike the configured default, an explicit request never falls back to pi.",
      );
    } finally {
      registry.unregister("plugin-harness");
    }
  });

  it("documents the per-item `prompt` param as the task itself, committing only what needs changes", () => {
    const tool = captureAgentTool();
    const description =
      stringMember(itemProperties(tool)?.prompt)?.description ?? "";
    expect(description).toContain("isolated branch");
    expect(description).toContain(
      "Do not instruct the agent to avoid committing",
    );
  });

  it("documents the per-item `model` param as optional and states what unset means", () => {
    const tool = captureAgentTool();
    const description =
      stringMember(itemProperties(tool)?.model)?.description ?? "";
    expect(description).toMatch(/^Optional\b/);
    expect(description).toContain('"provider/model-id"');
    expect(description).toContain("unset");
    expect(description).toContain("configured default");
    expect(description).toContain("fails the call");
    expect(description).toContain("provider/model error");
    expect(description).toContain("continue where the failed attempt left off");
  });

  it("advertises batching, the report the agent writes, and the follow-up steps", () => {
    const tool = captureAgentTool();
    expect(tool.description).toContain("one or more tasks to subagents");
    expect(tool.description).toContain("`task_name`");
    // The subagent is told to write its own deliverable; the orchestrator must not repeat that.
    expect(tool.description).toContain(
      "Do not add reporting instructions to `prompt`",
    );
    // Delegation is always non-blocking.
    expect(tool.description).toContain("Non-blocking");
    expect(tool.description).toContain("merge_cowboy_branch");
    expect(tool.description).toContain("cleanup_cowboy_agent");
  });

  it("forbids extra properties at the call level and on each item", () => {
    const tool = captureAgentTool();
    expect(tool.parameters.additionalProperties).toBe(false);
    expect(Object.keys(tool.parameters.properties ?? {})).not.toContain(
      "orchestrator",
    );
    expect(Object.keys(tool.parameters.properties ?? {})).not.toContain(
      "fork_session",
    );
    expect(Object.keys(tool.parameters.properties ?? {})).not.toContain(
      "agent_guidance",
    );
    expect(Object.keys(itemProperties(tool) ?? {})).not.toContain(
      "orchestrator",
    );
    expect(Object.keys(itemProperties(tool) ?? {})).not.toContain(
      "agent_guidance",
    );
  });
});

describe("production tool registration", () => {
  it("registers the handover tool", () => {
    expect(captureTools().map((tool) => tool.name)).toContain(
      "handover_cowboy_agent",
    );
  });
});

describe("removed guidance-generation tools", () => {
  it("registers neither GenerateAgentGuidance nor DiscardGeneratedAgentGuidance", () => {
    const names = captureTools().map((tool) => tool.name);

    expect(names).not.toContain("GenerateAgentGuidance");
    expect(names).not.toContain("DiscardGeneratedAgentGuidance");
  });

  it("drops the two-call protocol from the cowboy_agent description", () => {
    const tool = captureAgentTool();

    expect(tool.description).not.toContain("GenerateAgentGuidance");
    expect(tool.description).not.toContain("two-call");
  });
});

describe("batch tool registration (stop, cleanup, merge, steer)", () => {
  function toolByName(name: string): CapturedTool {
    const tool = captureTools().find((t) => t.name === name);
    if (!tool) throw new Error(`${name} was not registered`);
    return tool;
  }

  function arrayProperty(
    tool: CapturedTool,
    key: string,
  ): { minItems?: number; itemsType?: string } {
    const prop = tool.parameters.properties?.[key] as
      | { type?: string; minItems?: number; items?: { type?: string } }
      | undefined;
    return {
      minItems: prop?.type === "array" ? prop.minItems : undefined,
      itemsType: prop?.type === "array" ? prop.items?.type : undefined,
    };
  }

  it.each([
    ["stop_cowboy_agent", "agent_ids"],
    ["cleanup_cowboy_agent", "agent_ids"],
    ["merge_cowboy_branch", "branches"],
  ])(
    "%s requires a non-empty string array in `%s` and nothing else",
    (name, key) => {
      const tool = toolByName(name);
      expect(arrayProperty(tool, key)).toEqual({
        minItems: 1,
        itemsType: "string",
      });
      expect(tool.parameters.required).toEqual([key]);
      expect(tool.parameters.additionalProperties).toBe(false);
    },
  );

  it("requires steer agent_ids plus the one message every id receives", () => {
    const tool = toolByName("steer_cowboy_agent");
    expect(arrayProperty(tool, "agent_ids")).toEqual({
      minItems: 1,
      itemsType: "string",
    });
    expect(tool.parameters.required).toEqual(["agent_ids", "message"]);
    expect(tool.parameters.additionalProperties).toBe(false);
    const message = tool.parameters.properties?.message as
      { type?: string; description?: string } | undefined;
    expect(message?.type).toBe("string");
    expect(message?.description).toContain("every id");
  });

  it("keeps merge's target and repo optional and call-level", () => {
    const tool = toolByName("merge_cowboy_branch");
    const props = tool.parameters.properties ?? {};
    expect(Object.keys(props).sort()).toEqual(["branches", "repo", "target"]);
    expect(tool.parameters.required).toEqual(["branches"]);
  });

  it.each([
    ["stop_cowboy_agent", "agent_ids"],
    ["cleanup_cowboy_agent", "agent_ids"],
    ["merge_cowboy_branch", "branches"],
    ["steer_cowboy_agent", "agent_ids"],
  ])("%s advertises the batch contract in its description", (name, key) => {
    const tool = toolByName(name);
    expect(tool.description).toContain(`\`${key}\``);
    expect(tool.description).toMatch(/independently|sequentially/);
  });

  it("advertises that one steer message applies to every id", () => {
    const tool = toolByName("steer_cowboy_agent");
    expect(tool.description).toContain("single `message`");
  });

  it.each([
    ["stop_cowboy_agent", "agent_ids", "before anything is stopped"],
    ["cleanup_cowboy_agent", "agent_ids", "before anything is removed"],
    ["merge_cowboy_branch", "branches", "before anything merges"],
    ["steer_cowboy_agent", "agent_ids", "before anything is delivered"],
  ])("%s rejects a repeated id before touching anything", (name, key, tail) => {
    const tool = toolByName(name);
    expect(tool.description).toContain(`is rejected ${tail}`);
    const param = tool.parameters.properties?.[key] as
      { description?: string } | undefined;
    expect(param?.description).toContain(`is rejected ${tail}`);
  });
});

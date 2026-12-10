/**
 * plugin-registry.test.ts — the open harness registry: a plugin harness is a
 * first-class entry beside the built-ins, and the availability probe decides
 * whether it stays on offer exactly as it does for a built-in. The registry is a
 * session's own object, so one case's registrations cannot answer in the next.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneControl } from "../src/agents/agent-host.js";
import {
  canReadHandoverRecords,
  type HandoverRecord,
  type HarnessConfigCodec,
  type HarnessListModelsRequest,
  type ModelEntry,
  type PluginHarness,
} from "../src/agents/harness.js";
import {
  createHarnessRegistry,
  type HarnessRegistry,
} from "../src/agents/harness/harness-registry.js";
import { opencodeConfigCodec } from "../src/agents/harness/opencode/config.js";
import { probed, unprobed } from "../src/availability.js";
import {
  BUILTIN_MULTIPLEXER,
  createMultiplexerRegistry,
  type MultiplexerRegistry,
} from "../src/agents/multiplexer-registry.js";

/** The run half of an export request that no case varies. */
const EXPORT_RUN = {
  startedAt: 1_760_000_000_000,
  staged: {
    systemPromptFile: "/staged/system.md",
    taskFile: "/staged/prompt.md",
    resultFile: "/staged/result.md",
  },
};

/**
 * A plugin harness whose verdict is fixed, so a test can prove a plugin is
 * probed like a built-in rather than assumed launchable.
 */
function pluginHarness(
  id: string,
  verdict: { status: "available" } | { status: "unavailable" },
): PluginHarness {
  return {
    id,
    displayName: `Plugin ${id}`,
    agentMultiplexerKind: id,
    availability: () => verdict,
    prepare: async () => {},
    buildArgs: () => [`run-${id}`],
    teardown: async () => {},
    listModels: async () => ({ kind: "listed", entries: [] }),
    stop: async () => {},
    steer: async () => ({ kind: "submitted" }),
  };
}

const PROVABLE_ID = "reg-provable";
const UNPROVABLE_ID = "reg-unprovable";

let harnesses: HarnessRegistry;
let multiplexers: MultiplexerRegistry;

beforeEach(() => {
  // Detection is environment-only, and the suite may itself run inside herdr, a
  // Herdr App terminal or Rex: every mark is cleared so the built-ins answer for
  // no host, and a case that needs one states it.
  vi.stubEnv("HERDR_ENV", "");
  vi.stubEnv("HC_TERMINAL_ID", "");
  vi.stubEnv("REX_SESSION", "");
  vi.stubEnv("REX_BLOCK", "");
  harnesses = createHarnessRegistry();
  multiplexers = createMultiplexerRegistry();
  harnesses.register(pluginHarness(PROVABLE_ID, { status: "available" }));
  harnesses.register(pluginHarness(UNPROVABLE_ID, { status: "unavailable" }));
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("the open harness registry", () => {
  it("lists a plugin harness beside the built-ins and answers for it", () => {
    expect(harnesses.ids()).toContain(PROVABLE_ID);
    expect(harnesses.get(PROVABLE_ID)?.displayName).toBe(
      `Plugin ${PROVABLE_ID}`,
    );
    expect(harnesses.family(PROVABLE_ID)).toBeUndefined();
    expect(harnesses.displayName(PROVABLE_ID)).toBe(`Plugin ${PROVABLE_ID}`);
    expect(harnesses.require(PROVABLE_ID).agentMultiplexerKind).toBe(
      PROVABLE_ID,
    );
  });

  it("keeps a plugin's handover record reader on the registry entry", async () => {
    const readHandoverRecords = vi.fn(async () => ({
      sessionId: "ses_1",
      records: [
        {
          kind: "user" as const,
          content: "hi",
        },
      ],
    }));
    harnesses.register({
      ...pluginHarness("reg-export", { status: "available" }),
      readHandoverRecords,
    });
    harnesses.register(pluginHarness("reg-no-export", { status: "available" }));

    const entry = harnesses.require("reg-export");
    expect(canReadHandoverRecords(entry)).toBe(true);
    expect(canReadHandoverRecords(harnesses.require("pi"))).toBe(true);
    expect(canReadHandoverRecords(harnesses.require("reg-no-export"))).toBe(
      false,
    );
    const answer = await entry.readHandoverRecords!({
      pi: {} as never,
      subagentId: "s",
      paneId: "w1:p1",
      cwd: "/repo",
      ...EXPORT_RUN,
    });
    expect({ ...answer, records: [...answer.records] }).toEqual({
      sessionId: "ses_1",
      records: [{ kind: "user", content: "hi" }],
    });
    expect(readHandoverRecords).toHaveBeenCalledOnce();
  });

  it("reads a record whose kind it does not know as loss rather than passing it through", async () => {
    // A plugin built before the vocabulary changed ships records the current
    // contract does not name; what it yields is validated, not trusted.
    const stale = { kind: "export", turn: { role: "User", text: "hi" } };
    harnesses.register({
      ...pluginHarness("reg-stale-export", { status: "available" }),
      readHandoverRecords: async () => ({
        sessionId: "ses_1",
        records: [stale as unknown as HandoverRecord],
      }),
    });

    const answer = await harnesses.require("reg-stale-export")
      .readHandoverRecords!({
      pi: {} as never,
      subagentId: "s",
      paneId: "w1:p1",
      cwd: "/repo",
      ...EXPORT_RUN,
    });

    expect([...answer.records]).toEqual([
      { kind: "unparseable", content: JSON.stringify(stale) },
    ]);
  });

  it("validates each harness's config with its own codec, built-in or plugin", () => {
    const codec: HarnessConfigCodec = {
      scope: "global",
      parse: () => ({ enabled: true }),
    };
    harnesses.register({
      ...pluginHarness("reg-config", { status: "available" }),
      config: codec,
    });

    harnesses.validateConfigs(
      {
        global: {
          opencode: { configInclude: ["tools"] },
          "reg-config": { enabled: false },
        },
        project: {},
      },
      () => {},
    );

    expect(harnesses.get("opencode")?.config).toBe(opencodeConfigCodec);
    expect(harnesses.config("opencode")).toEqual({
      configInclude: ["tools"],
    });
    expect(harnesses.get("reg-config")?.config).toBe(codec);
    expect(harnesses.config("reg-config")).toEqual({ enabled: true });
  });

  it("dispatches a plugin launch to the plugin's own buildArgs and prepare", async () => {
    const prepare = vi.fn(
      async (_request: Parameters<PluginHarness["prepare"]>[0]) => {},
    );
    harnesses.register({
      ...pluginHarness("reg-dispatch", { status: "available" }),
      prepare,
    });
    const pane: PaneControl = {
      kind: "test",
      run: async () => {},
      sendKeys: async () => {},
      waitForOutput: async () => {},
    };
    const launch = {
      family: "plugin" as const,
      subagentId: "s1",
      systemPromptFile: "/p/system.md",
      taskFile: "/p/task.md",
      resultFile: "/p/result.md",
      modelKey: null,
      thinking: null,
      toolSelection: { kind: "default" as const },
      envFile: null,
      continuation: null,
    };

    const harness = harnesses.require("reg-dispatch");
    expect(harness.buildArgs(launch)).toEqual(["run-reg-dispatch"]);
    await harness.prepare({
      pi: {} as never,
      pane,
      paneId: "w1:p1",
      cwd: "/repo",
      launch,
      config: undefined,
    });

    // The plugin reads the shared inputs; nothing built-in-family-specific
    // (codex's `projectTrusted`, pi's `forkSessionFile`) rides along. The
    // request is the same object the caller built, as on the built-in path.
    expect(prepare).toHaveBeenCalledTimes(1);
    const received = prepare.mock.calls[0]![0];
    expect(received.paneId).toBe("w1:p1");
    expect(received.launch.subagentId).toBe("s1");
    expect(received.launch.resultFile).toBe("/p/result.md");
    expect(received.launch).not.toHaveProperty("variant");
    expect(received.launch).not.toHaveProperty("projectTrusted");
  });

  it("reads a plugin's flat level array as the closed vocabulary it was", async () => {
    // The earlier contract named a model's levels as a bare array; reading that
    // as advisory would drop the warning an out-of-list level earns.
    const flat = {
      key: "acme/one",
      thinkingLevels: ["low", "high"],
    } as unknown as ModelEntry;
    harnesses.register({
      ...pluginHarness("reg-levels", { status: "available" }),
      listModels: async () => ({ kind: "listed", entries: [flat] }),
    });

    const answer = await harnesses
      .require("reg-levels")
      .listModels({} as HarnessListModelsRequest);

    expect(answer).toEqual({
      kind: "listed",
      entries: [
        {
          key: "acme/one",
          thinkingLevels: { kind: "closed", levels: ["low", "high"] },
        },
      ],
    });
  });

  it("offers a plugin harness only once the probe has confirmed it, like any other", () => {
    // pi runs the pane it launches in, so the family answers with nothing known.
    expect(harnesses.runnable(unprobed())).toContain("pi");
    expect(harnesses.runnable(unprobed())).not.toContain(PROVABLE_ID);
    expect(harnesses.runnable(unprobed())).not.toContain(UNPROVABLE_ID);

    const availability = probed([PROVABLE_ID]);
    expect(harnesses.runnable(availability)).toContain(PROVABLE_ID);
    // A plugin that answered "unavailable" stays off the offer even when the
    // probe ran.
    expect(harnesses.runnable(availability)).not.toContain(UNPROVABLE_ID);
  });

  it("names an unregistered id rather than inventing a harness for it", () => {
    expect(harnesses.get("reg-ghost")).toBeUndefined();
    expect(harnesses.family("reg-ghost")).toBeUndefined();
    expect(harnesses.displayName("reg-ghost")).toBe("reg-ghost");
    expect(() => harnesses.require("reg-ghost")).toThrow(
      /no harness registered/,
    );
  });

  it("never lets a plugin displace a built-in id", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    harnesses.register(pluginHarness("claude", { status: "available" }));

    expect(harnesses.displayName("claude")).toBe("Claude");
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("a built-in harness owns that id"),
    );
    warn.mockRestore();
  });

  it("keeps the first registration for an id, so two plugins cannot race", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    harnesses.register({
      ...pluginHarness("reg-contested", { status: "available" }),
      displayName: "First",
    });

    // A second plugin claiming the same id is refused, not silently installed:
    // the first registration is what the registry answers with.
    harnesses.register({
      ...pluginHarness("reg-contested", { status: "available" }),
      displayName: "Second",
    });

    expect(harnesses.displayName("reg-contested")).toBe("First");
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "another plugin already registered that id in this load",
      ),
    );
    warn.mockRestore();
  });

  it("forgets one plugin's registration, so a failed factory leaves the id free", () => {
    harnesses.register(
      pluginHarness("reg-reloadable", { status: "available" }),
    );

    harnesses.unregister("reg-reloadable");

    expect(harnesses.get("reg-reloadable")).toBeUndefined();
    harnesses.register(
      pluginHarness("reg-reloadable", { status: "available" }),
    );
    expect(harnesses.get("reg-reloadable")).toBeDefined();
  });

  it("never forgets a built-in, whatever is asked of it", () => {
    harnesses.unregister("pi");

    expect(harnesses.displayName("pi")).toBe("Pi");
  });

  it("answers each session from its own vocabulary", () => {
    const nextSession = createHarnessRegistry();

    // The plugin belongs to the session that registered it, and a registry built
    // for a later session starts at the built-ins.
    expect(harnesses.get(PROVABLE_ID)).toBeDefined();
    expect(nextSession.get(PROVABLE_ID)).toBeUndefined();
    expect(nextSession.ids()).not.toContain(PROVABLE_ID);
    expect(nextSession.ids()).toContain("pi");
  });

  it("degrades to the built-in when a plugin multiplexer's factory throws", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    multiplexers.register({
      id: "reg-throwing-multiplexer",
      hosts: () => true,
      create: () => {
        throw new Error("connection refused");
      },
    });

    const runtime = multiplexers.runtime(
      {} as never,
      "reg-throwing-multiplexer",
    );

    // The session still has a multiplexer: the built-in.
    expect(runtime.multiplexer).toBe(BUILTIN_MULTIPLEXER);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'multiplexer "reg-throwing-multiplexer" failed to start',
      ),
    );
    warn.mockRestore();
  });
});

describe("the open multiplexer registry", () => {
  it("resolves a registered id, and falls back to the built-in for one nothing registered", () => {
    expect(multiplexers.resolveId(BUILTIN_MULTIPLEXER)).toBe(
      BUILTIN_MULTIPLEXER,
    );
    expect(multiplexers.has("nothing-registered")).toBe(false);
    expect(multiplexers.resolveId("nothing-registered")).toBe(
      BUILTIN_MULTIPLEXER,
    );
  });

  it("refuses a plugin that claims the built-in multiplexer's id", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    multiplexers.register({
      id: BUILTIN_MULTIPLEXER,
      hosts: () => true,
      create: () => {
        throw new Error("the built-in's factory must not be replaced");
      },
    });

    // The built-in still answers, and the attempt was named.
    expect(
      multiplexers.runtime({} as never, BUILTIN_MULTIPLEXER).multiplexer,
    ).toBe(BUILTIN_MULTIPLEXER);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("a built-in multiplexer owns that id"),
    );
    warn.mockRestore();
  });

  it("answers each session from its own multiplexers", () => {
    multiplexers.register({
      id: "session-only-multiplexer",
      hosts: () => true,
      create: () => ({ multiplexer: "session-only-multiplexer" }) as never,
    });

    expect(multiplexers.has("session-only-multiplexer")).toBe(true);
    expect(createMultiplexerRegistry().has("session-only-multiplexer")).toBe(
      false,
    );
  });
});

/** tool-status.test.ts — the cowboy_status tool boundary: one line per agent, the queue place, the report word, and unknown ids (the store itself: agent-manager.test.ts). */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentLifecycleState,
  AgentSpawn,
  AgentWorktree,
} from "../src/types.js";
import type { AgentHostRef } from "../src/agents/agent-host.js";
import type { ToolResult } from "../src/agents/tool-result.js";
import type { StatusQueryParams } from "../src/agents/schemas/status-query.schema.js";
import type { StatusItemOutcome } from "../src/agents/tool-status.js";
import { TEST_ORCHESTRATION } from "./helpers/orchestration.js";

const { getManagerMock } = vi.hoisted(() => ({ getManagerMock: vi.fn() }));

vi.mock("../src/shell.js", () => ({ getManager: getManagerMock }));

const { executeStatusTool } = await import("../src/agents/tool-status.js");

const ID = "a1b2c3d4";
const OTHER = "ffffffff";
const BRANCH = `cow-fix-login-${ID}`;
const RESULT_FILE = `/tmp/pi-cowboy/${ID}/result.md`;

/** The clock every duration is measured against; the handler reads `Date.now()`. */
const NOW = 1_000_000_000_000;

const WORKTREE: AgentWorktree = {
  kind: "owned",
  path: `/worktrees/${BRANCH}`,
  branch: BRANCH,
};

interface SpawnOptions {
  harness?: string;
  worktree?: AgentWorktree;
  description?: string;
  /** The execution fields a case varies; the rest are the fixture's own. */
  execution?: { host?: AgentHostRef; modelKey?: string };
}

function spawnOf(
  id: string,
  lifecycle: AgentLifecycleState,
  options: SpawnOptions = {},
): AgentSpawn {
  return {
    id,
    ownership: "owned",
    lifecycle,
    display: {
      type: "general-purpose",
      description: options.description ?? "do the thing",
      orchestration: TEST_ORCHESTRATION,
      orchestrate: "auto",
      ...(options.worktree === undefined ? {} : { worktree: options.worktree }),
    },
    execution: {
      promise: Promise.resolve(""),
      abortController: new AbortController(),
      history: [],
      ...(options.harness === undefined ? {} : { harness: options.harness }),
      ...(options.execution?.host === undefined
        ? {}
        : { host: options.execution.host }),
      ...(options.execution?.modelKey === undefined
        ? {}
        : { modelKey: options.execution.modelKey }),
    },
  };
}

interface FakeManager {
  getSpawn: ReturnType<typeof vi.fn>;
  listAgents: ReturnType<typeof vi.fn>;
  queuePosition: ReturnType<typeof vi.fn>;
}

function fakeManager(
  spawns: readonly AgentSpawn[],
  positions: ReadonlyMap<string, number> = new Map(),
): FakeManager {
  return {
    getSpawn: vi.fn((id: string) => spawns.find((spawn) => spawn.id === id)),
    listAgents: vi.fn(() => [...spawns]),
    // A key the case does not name is a spawn the queue holds no place for.
    queuePosition: vi.fn((id: string) => positions.get(id) ?? null),
  };
}

async function invoke(
  params: StatusQueryParams,
): Promise<ToolResult<{ agents: StatusItemOutcome[] }>> {
  return executeStatusTool("call-1", params, undefined, undefined, {} as never);
}

function text(result: ToolResult<{ agents: StatusItemOutcome[] }>): string {
  return result.content.map((block) => block.text).join("\n");
}

/** The one reported agent's line, for the single-agent cases. */
async function lineOf(
  spawn: AgentSpawn,
  positions: ReadonlyMap<string, number> = new Map(),
): Promise<string> {
  getManagerMock.mockReturnValue(fakeManager([spawn], positions));
  return text(await invoke({ agent_ids: [spawn.id] }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  getManagerMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("executeStatusTool — an empty store", () => {
  it("says so instead of returning an empty batch", async () => {
    getManagerMock.mockReturnValue(fakeManager([]));

    const result = await invoke({});

    expect(text(result)).toBe("No agents have been spawned this session.");
    expect(result.details.agents).toEqual([]);
    expect(result.details.severity).toBe("success");
  });
});

describe("executeStatusTool — one line per agent", () => {
  it("renders a spawned run with its harness, worktree and elapsed time", async () => {
    const spawn = spawnOf(
      ID,
      {
        phase: "running",
        startedAt: NOW - 65_000,
        launch: { resultFile: RESULT_FILE },
      },
      { harness: "pi", worktree: WORKTREE },
    );

    expect(await lineOf(spawn)).toBe(
      [
        ID,
        "pi",
        "general-purpose",
        "running",
        "1m 5s",
        `wt:${BRANCH}`,
        "— do the thing",
        "no report yet",
      ].join(" • "),
    );
  });

  it("renders a settled run with how long ago it ended and its delivered report", async () => {
    const spawn = spawnOf(
      ID,
      {
        phase: "settled",
        startedAt: NOW - 61_000,
        launch: { resultFile: RESULT_FILE, reportDeliveredAt: NOW - 1_000 },
        status: "completed",
        result: "done",
        completedAt: NOW - 1_000,
      },
      { harness: "pi", worktree: WORKTREE },
    );

    expect(await lineOf(spawn)).toBe(
      [
        ID,
        "pi",
        "general-purpose",
        "completed",
        "1m",
        `wt:${BRANCH}`,
        "— do the thing",
        "1s ago",
        "report delivered",
      ].join(" • "),
    );
  });

  it("names no result file for a run that never launched", async () => {
    const spawn = spawnOf(ID, { phase: "running", startedAt: NOW - 5_000 });

    expect(await lineOf(spawn)).toContain("no result file");
  });

  it("reports an undelivered report on a settled run as no report", async () => {
    const spawn = spawnOf(ID, {
      phase: "settled",
      startedAt: NOW - 5_000,
      launch: { resultFile: RESULT_FILE },
      status: "completed",
      result: "done",
      completedAt: NOW - 1_000,
    });

    expect(await lineOf(spawn)).toContain("no report");
    expect(await lineOf(spawn)).not.toContain("no report yet");
  });

  it("carries the full record in details, pane and model pool key included", async () => {
    const spawn = spawnOf(
      ID,
      { phase: "running", startedAt: NOW - 5_000 },
      {
        harness: "pi",
        execution: {
          modelKey: "pi:deepseek/deepseek-flash",
          host: {
            multiplexer: "herdr",
            name: "cow-fix-login",
            paneId: "w1:p1",
            workspaceId: "w1",
            paneCreated: true,
          },
        },
      },
    );
    getManagerMock.mockReturnValue(fakeManager([spawn]));

    const result = await invoke({ agent_ids: [ID] });
    const outcome = result.details.agents[0];
    if (outcome.kind !== "reported") throw new Error("expected a report");

    expect(outcome.agent.execution.harness).toBe("pi");
    expect(outcome.agent.execution.modelKey).toBe("pi:deepseek/deepseek-flash");
    expect(outcome.agent.execution.host?.paneId).toBe("w1:p1");
    expect(outcome.agent.execution.history).toEqual([]);
    expect(outcome.agent.observedAt).toBe(NOW);
  });
});

describe("executeStatusTool — the queue place", () => {
  it("names the FIFO place of a queued run", async () => {
    const spawn = spawnOf(ID, { phase: "queued", queuedAt: NOW - 65_000 });

    expect(await lineOf(spawn, new Map([[ID, 2]]))).toBe(
      [
        ID,
        "general-purpose",
        "queued #2",
        "1m 5s",
        "— do the thing",
        "no result file",
      ].join(" • "),
    );
  });

  it("omits the place for a queued run the pools hold no entry for", async () => {
    const spawn = spawnOf(ID, { phase: "queued", queuedAt: NOW - 5_000 });

    const line = await lineOf(spawn);

    expect(line).toContain(" • queued • ");
    expect(line).not.toContain("#");
  });

  it("keeps the queue place in details as the queued arm's own field", async () => {
    const spawn = spawnOf(ID, { phase: "queued", queuedAt: NOW - 5_000 });
    getManagerMock.mockReturnValue(fakeManager([spawn], new Map([[ID, 3]])));

    const result = await invoke({ agent_ids: [ID] });
    const outcome = result.details.agents[0];
    if (outcome.kind !== "reported") throw new Error("expected a report");

    expect(outcome.agent.state).toEqual({
      phase: "queued",
      queuedAt: NOW - 5_000,
      queuePosition: 3,
    });
  });
});

describe("executeStatusTool — ids the store does not hold", () => {
  it("reports an unknown id as a warning and names the active agents", async () => {
    getManagerMock.mockReturnValue(
      fakeManager([spawnOf(OTHER, { phase: "running", startedAt: NOW })]),
    );

    const result = await invoke({ agent_ids: [ID] });

    expect(text(result)).toBe(
      `Agent ${ID} not found. Active agents: ${OTHER} (general-purpose)`,
    );
    expect(result.details.agents).toEqual([
      {
        kind: "unknown",
        agentId: ID,
        activeAgents: `${OTHER} (general-purpose)`,
      },
    ]);
    expect(result.details.severity).toBe("warning");
  });

  it("never lets one unknown id block the rest, and keeps input order", async () => {
    const spawn = spawnOf(OTHER, { phase: "running", startedAt: NOW });
    getManagerMock.mockReturnValue(fakeManager([spawn]));

    const result = await invoke({ agent_ids: [ID, OTHER] });

    expect(result.details.agents.map((outcome) => outcome.kind)).toEqual([
      "unknown",
      "reported",
    ]);
    expect(text(result)).toContain(`Agent ${ID} not found.`);
    expect(text(result)).toContain(`${OTHER} • general-purpose • running`);
  });

  it("lists every agent the store holds when no id is named", async () => {
    const settled = spawnOf(OTHER, {
      phase: "settled",
      startedAt: NOW - 5_000,
      status: "stopped",
      completedAt: NOW - 1_000,
      stop: { initiator: "user" },
    });
    getManagerMock.mockReturnValue(
      fakeManager([spawnOf(ID, { phase: "running", startedAt: NOW }), settled]),
    );

    const result = await invoke({});

    expect(result.details.agents.map((outcome) => outcome.kind)).toEqual([
      "reported",
      "reported",
    ]);
    expect(text(result)).toContain(`${ID} • general-purpose • running`);
    expect(text(result)).toContain(`${OTHER} • general-purpose • stopped`);
  });
});

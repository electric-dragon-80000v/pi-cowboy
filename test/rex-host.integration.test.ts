/**
 * rex-host.integration.test.ts — the Rex runtime against the server that hosts it.
 *
 * Every case drives the real `rex` CLI and the server this process runs in, so
 * it is a statement about that installation rather than about this package
 * alone. Skipped outside Rex, where there is no server to place anything in.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { describe, expect, it, onTestFinished } from "vitest";
import type { AgentHostRef } from "../src/agents/agent-host.js";
import {
  getHostMultiplexer,
  multiplexerHosts,
} from "../src/host-multiplexer.js";
import { createRexRuntime } from "../src/infrastructure/rex-host.js";

function liveExec() {
  return async (cmd: string, args: string[]) => {
    const result = spawnSync(cmd, args, {
      encoding: "utf8",
      env: process.env,
      timeout: 30_000,
    });
    return {
      code: result.status ?? -1,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  };
}

const pi = { exec: liveExec() };

function runtime() {
  return createRexRuntime(pi as never, {
    pollIntervalMs: 60,
    startReadyMs: 6_000,
    goneTimeoutMs: 6_000,
    runShellWaitMs: 4_000,
    minimizeDelayMs: 0,
  });
}

/** One block method, straight from the CLI, for assertions about the wire. */
function blockMethod(blockId: string, method: string) {
  const result = spawnSync(
    "rex",
    [
      "api",
      "call",
      "block.method",
      JSON.stringify({
        session_id: process.env.REX_SESSION,
        block_id: blockId,
        method,
        args: {},
      }),
    ],
    { encoding: "utf8", env: process.env, timeout: 30_000 },
  );
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

const insideRex =
  process.env.REX_SESSION !== undefined && process.env.REX_BLOCK !== undefined;

describe.skipIf(!insideRex)("live rex runtime", () => {
  it("places, runs, reads, steers, minimizes, focuses and releases", async () => {
    // The marks this file also requires: inside Rex, detection agrees.
    expect(multiplexerHosts("rex")).toBe(true);
    expect(getHostMultiplexer()).toBe("rex");

    const rt = runtime();
    const label = "cow-live-probe-abcdefgh";
    const ref: AgentHostRef = await rt.host.hostAt({
      unit: "pane",
      cwd: "/tmp",
      label,
    });
    expect(ref.multiplexer).toBe("rex");
    expect(ref.paneId.startsWith("block:")).toBe(true);
    expect(ref.workspaceId.startsWith("layer:")).toBe(true);
    expect(ref.paneCreated).toBe(true);
    // A failed assertion must not leave the placement behind: `findAttempts`
    // scans every block in the session, so a leaked probe would find itself
    // twice on the next run.
    onTestFinished(async () => {
      await rt.host.release(ref, "placement").catch(() => {});
    });

    // The layer holds our block, in the parent's window, and minimizes itself.
    const view = await spawnView();
    const layer = view.layers.find(
      (entry) => entry.layerId === ref.workspaceId,
    );
    expect(layer).toBeDefined();
    expect(layer!.blocks.map((block) => block.blockId)).toEqual([ref.paneId]);
    let minimized = layer!.minimized;
    for (let attempt = 0; attempt < 40 && !minimized; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      minimized =
        (await spawnView()).layers.find(
          (entry) => entry.layerId === ref.workspaceId,
        )?.minimized ?? false;
    }
    expect(minimized).toBe(true);

    // `run` types a command at the shell prompt and it reaches the terminal.
    await rt.pane.run(ref.paneId, "echo READY-MARK");
    await rt.pane.waitForOutput(ref.paneId, "READY-MARK", 5_000);

    // No agent yet: the shell is in front, so the placement hosts none.
    await expect(rt.host.observe(ref)).resolves.toBeUndefined();
    await expect(
      rt.pane.promptAgent!(ref.paneId, "too early"),
    ).resolves.toEqual({
      kind: "not-submitted",
      detail: `block ${ref.paneId} is at its shell prompt, not an agent; nothing was submitted.`,
    });

    const listed = await rt.placements.listPlacements();
    expect(listed.some((entry) => entry.paneId === ref.paneId)).toBe(true);

    // Launch a standalone program the way a harness launch would.
    await rt.host.start(ref, {
      name: "probe",
      piArgs: ["30"],
      agentMultiplexerKind: "sleep",
    });
    await expect(rt.host.observe(ref)).resolves.toEqual({ state: "unknown" });
    await expect(rt.host.waitUntilGone(ref, { timeoutMs: 300 })).resolves.toBe(
      false,
    );

    // The agent surface refuses a program that reports no status: an approval
    // dialog cannot be ruled out, exactly as herdr-app refuses one. `sleep` says
    // nothing over OSC 7501.
    await expect(rt.pane.promptAgent!(ref.paneId, "hello")).resolves.toEqual({
      kind: "not-submitted",
      detail: `the program in block ${ref.paneId} reports no status, so an approval dialog cannot be ruled out; nothing was submitted.`,
    });

    // The paste route opencode steers through needs the id a write reaches, and
    // `submit` re-checks that same id as it writes.
    const agentPid = await rt.pane.foregroundPid!(ref.paneId);
    expect(agentPid).toBeGreaterThan(0);
    await rt.pane.submit!(
      ref.paneId,
      "through the pane surface",
      agentPid!,
      new AbortController().signal,
    );

    // The task probe names this placement while its program is alive.
    await expect(rt.host.findAttempts("live-probe")).resolves.toEqual([
      { name: label },
    ]);

    // Key input goes through as bytes: ctrl-c ends the program, the shell returns.
    await rt.pane.sendKeys(ref.paneId, ["ctrl+c"]);
    await expect(rt.host.observe(ref)).resolves.toBeUndefined();
    await expect(
      rt.host.waitUntilGone(ref, { timeoutMs: 2_000 }),
    ).resolves.toBe(true);

    // A minimized layer still takes input and prints (the design's load-bearing claim).
    await rt.pane.run(ref.paneId, "echo HIDDEN-MARK");
    await rt.pane.waitForOutput(ref.paneId, "HIDDEN-MARK", 5_000);

    // focus restores the layer and shows the block.
    await rt.view.focus(ref);
    const focused = await spawnView();
    const restored = focused.layers.find(
      (entry) => entry.layerId === ref.workspaceId,
    );
    expect(restored?.minimized).toBe(false);

    // submit's pid guard: the foreground pid is accepted, a stranger's is not.
    await rt.pane.run(ref.paneId, "cat");
    const processTree = blockMethod(ref.paneId, "process") as {
      foreground: { pid: number; name: string };
    };
    expect(processTree.foreground.name).toBe("cat");
    await expect(
      rt.pane.submit!(
        ref.paneId,
        "from submit",
        processTree.foreground.pid + 1,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/not in Rex block/);
    await rt.pane.submit!(
      ref.paneId,
      "from submit",
      processTree.foreground.pid,
      new AbortController().signal,
    );
    await rt.pane.sendKeys!(ref.paneId, ["ctrl+c"]);

    // Discovery is git's: this checkout is one of the repository's worktrees.
    const worktrees = await rt.placements.listWorktrees();
    expect(worktrees.map((entry) => entry.path)).toContain(
      fs.realpathSync.native(process.cwd()),
    );

    // Release closes the block, and the pane reads as gone afterwards.
    await expect(rt.host.release(ref, "placement")).resolves.toBe(true);
    await expect(
      rt.placements.observePane(ref.paneId),
    ).resolves.toBeUndefined();
  }, 120_000);
});

/** The parent session's floating layers, read from the CLI. */
async function spawnView(): Promise<{
  layers: {
    layerId: string;
    minimized: boolean;
    blocks: { blockId: string }[];
  }[];
}> {
  const result = spawnSync(
    "rex",
    [
      "api",
      "call",
      "session.view",
      JSON.stringify({ session_id: process.env.REX_SESSION }),
    ],
    { encoding: "utf8", env: process.env, timeout: 30_000 },
  );
  const view = JSON.parse(result.stdout) as {
    windows: {
      layers: {
        layer_id: string;
        kind: string;
        state?: string;
        blocks?: { block_id: string }[];
      }[];
    }[];
  };
  const layers: {
    layerId: string;
    minimized: boolean;
    blocks: { blockId: string }[];
  }[] = [];
  for (const window of view.windows) {
    for (const layer of window.layers) {
      if (layer.kind !== "floating") continue;
      layers.push({
        layerId: layer.layer_id,
        minimized: layer.state === "minimized",
        blocks: (layer.blocks ?? []).map((block) => ({
          blockId: block.block_id,
        })),
      });
    }
  }
  return { layers };
}

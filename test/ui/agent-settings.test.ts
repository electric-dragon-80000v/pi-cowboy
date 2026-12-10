/**
 * Characterization suite for the Agent settings menu: row order/values, store writes + layers,
 * and notification wording — driven only through the Component interface.
 *
 * The relocated spawn-defaults rows live in menus.test.ts; this suite pins their absence here.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { ConfigStore } from "../../src/config/config-store.js";
import { probed, unprobed } from "../../src/availability.js";
import type { HarnessId } from "../../src/agents/harness.js";
import type { WorktreeMaterialization } from "../../src/spawn/worktree-policy.js";
import {
  WATCHDOG_POLLING_OFF,
  type WatchdogPollingPeriod,
} from "../../src/config/watchdog-polling.js";
import { KEY, openMenu, type MenuSession } from "./harness.js";
import { resetShell, setPi, shellState } from "./shell-mock.js";
import { createMemoryStore, type MemoryStore } from "./store.js";
import { each, walk, type TraversalInput } from "./walk.js";

vi.mock("../../src/shell.js", () => import("./shell-mock.js"));

const { showSpawnOptionsMenu } =
  await import("../../src/ui/menu/menu-agent-settings.js");

function openAgentSettings(): MenuSession {
  return openMenu((ctx: ExtensionCommandContext) => showSpawnOptionsMenu(ctx));
}

let memory: MemoryStore;

beforeEach(() => {
  resetShell();
  setPi({ exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
  memory = createMemoryStore({ projectStatus: "absent" });
  memory.install();
});

/** Row labels in cursor order, starting from the row the cursor opens on. */
function rowLabels(): string[] {
  return openAgentSettings()
    .walkRows()
    .map((row) => row.label);
}

describe("Agent settings — structure", () => {
  it("frames the menu", () => {
    const session = openAgentSettings();

    expect(session.title()).toBe("Agent settings");
  });

  it("shows each section header once its rows scroll into view", () => {
    const session = openAgentSettings();

    session.focus("Default harness");
    expect(session.text()).toContain("Spawn defaults");

    session.focus("Worktree materialization");
    expect(session.text()).toContain("Worktrees");

    session.focus("Disable default agents");
    expect(session.text()).toContain("Tools");
  });

  it("no longer lists the relocated spawn-defaults rows", () => {
    const session = openAgentSettings();

    // Relocated rows must not render here (nor keep a duplicate handler).
    expect(session.text()).not.toContain("Default agent type");
    expect(session.text()).not.toContain("Orchestrator");
    // Thinking defaults live on the Model Settings screen, per model.
    expect(session.text()).not.toContain("Default thinking level");
    expect(session.walkRows().map((row) => row.label)).not.toContain(
      "Default agent type",
    );
  });

  it("discovers every row in cursor order", () => {
    expect(rowLabels()).toEqual([
      // Opens on the first selectable row; the leading header is never visited.
      "Default harness",
      "Watchdog polling period",
      "Stall threshold",
      "Worktree root",
      "Worktree prefix",
      "Worktree materialization",
      "Worktree checkout",
      "Disable default agents",
    ]);
    expect(rowLabels()).not.toContain("Delivery");
  });

  const rowTable = [
    ["Default harness", "pi"],
    ["Watchdog polling period", "5s"],
    ["Stall threshold", "60s"],
    ["Worktree root", "(default)"],
    ["Worktree prefix", "cow-"],
    ["Worktree materialization", "copy-on-write"],
    ["Worktree checkout", "clean"],
    ["Disable default agents", "OFF"],
  ] as const;

  for (const traversal of each(rowTable, ([label, value]): TraversalInput => ({
    name: `row ${label}`,
    // Focus scrolls the row into the viewport before it renders.
    steps: [{ focus: label }, { expect: { rows: [[label, value]] } }],
  }))) {
    it(`renders ${traversal.name} with its default value`, async () => {
      const session = openAgentSettings();
      await walk(session, traversal.steps, memory.store, traversal.name);
    });
  }
});

describe("Agent settings — worktree materialization", () => {
  it("offers only checkout, and says why, on a volume that cannot clone", async () => {
    shellState.cowAvailability = probed<WorktreeMaterialization>(["checkout"]);
    const session = openAgentSettings();

    session.focus("Worktree materialization");
    expect(session.activeRow()?.value).toBe("checkout");
    expect(session.text()).toContain("cannot clone");

    // Wraps onto checkout alone: copy-on-write is not reachable.
    session.press(KEY.enter);
    await session.settle();
    expect(session.activeRow()?.value).toBe("checkout");
  });
});

describe("Agent settings — worktree checkout", () => {
  it("sits directly under Worktree materialization", () => {
    const labels = rowLabels();

    expect(labels.indexOf("Worktree checkout")).toBe(
      labels.indexOf("Worktree materialization") + 1,
    );
  });

  it("explains each value in terms of the parent's uncommitted and untracked files", () => {
    const session = openAgentSettings();

    session.focus("Worktree checkout");

    const frame = session.text();
    expect(frame).toContain("uncommitted");
    expect(frame).toContain("untracked files");
  });

  it("shows the configured policy instead of the default", () => {
    memory = createMemoryStore({
      projectStatus: "absent",
      global: { agent: { worktreeCheckoutType: "dirty" } },
    });
    memory.install();

    const session = openAgentSettings();
    session.focus("Worktree checkout");

    expect(session.activeRow()?.value).toBe("dirty");
  });
});

describe("Agent settings — default harness", () => {
  it("is the first selectable row", () => {
    expect(rowLabels()[0]).toBe("Default harness");
  });

  it("shows the configured harness instead of the default", () => {
    memory = createMemoryStore({
      projectStatus: "absent",
      global: { agent: { harnessType: "pig" } },
    });
    memory.install();

    const session = openAgentSettings();
    session.focus("Default harness");

    expect(session.activeRow()?.value).toBe("pig");
  });

  it("offers only the harnesses this machine can launch", async () => {
    shellState.harnessAvailability = probed<HarnessId>(["pi", "pig"]);
    const session = openAgentSettings();

    session.focus("Default harness");
    session.press(KEY.enter);
    await session.settle();
    expect(session.activeRow()?.value).toBe("pig");

    // Wraps past pi: the missing pi-bolt, opencode, and claude are never reached.
    session.press(KEY.enter);
    await session.settle();
    expect(session.activeRow()?.value).toBe("pi");
  });

  it("offers only pi when the machine has no pi-compatible binary", async () => {
    shellState.harnessAvailability = probed<HarnessId>(["pi"]);
    const session = openAgentSettings();

    session.focus("Default harness");
    session.press(KEY.enter);
    await session.settle();

    expect(session.activeRow()?.value).toBe("pi");
    expect(memory.store.agent.harnessType).toBe("pi");
  });

  it("shows the harness a spawn would use, not one the machine cannot launch", () => {
    memory = createMemoryStore({
      projectStatus: "absent",
      global: { agent: { harnessType: "pig" } },
    });
    memory.install();
    shellState.harnessAvailability = probed<HarnessId>(["pi"]);

    const session = openAgentSettings();
    session.focus("Default harness");

    expect(session.activeRow()?.value).toBe("pi");
  });

  it("names the harnesses it left out, and says nothing about them once they are back", () => {
    shellState.harnessAvailability = probed<HarnessId>(["pi"]);
    const narrowed = openAgentSettings();
    narrowed.focus("Default harness");
    // The row description wraps; normalize the whitespace before matching the
    // missing-harness list.
    expect(narrowed.text().replace(/\s+/g, " ")).toContain(
      "Not on PATH: pig, pi-bolt, opencode, codex, claude.",
    );

    shellState.harnessAvailability = unprobed<HarnessId>();
    const everyHarness = openAgentSettings();
    everyHarness.focus("Default harness");
    expect(everyHarness.text()).not.toContain("Not on PATH");
  });
});

describe("Agent settings — toggles", () => {
  const toggles = [
    {
      row: "Worktree materialization",
      first: "copy-on-write",
      second: "checkout",
      note: "Worktree materialization set to checkout",
      check: (store: ConfigStore) =>
        expect(store.agent.worktreeMaterialization).toBe("checkout"),
    },
    {
      row: "Worktree checkout",
      first: "clean",
      second: "dirty",
      note: "Worktree checkout set to dirty",
      check: (store: ConfigStore) =>
        expect(store.agent.worktreeCheckoutType).toBe("dirty"),
    },
    {
      row: "Disable default agents",
      first: "OFF",
      second: "ON",
      note: "Disable default agents ON (takes effect on next session)",
      check: (store: ConfigStore) =>
        expect(store.agent.disableDefaultAgents).toBe(true),
    },
  ] as const;

  it.each(toggles)("$row cycles $first → $second → $first", async (toggle) => {
    const session = openAgentSettings();

    session.focus(toggle.row);
    expect(session.activeRow()?.value).toBe(toggle.first);

    session.press(KEY.enter);
    await session.settle();
    // Toggle rows update in place (no rebuild), so read the frame directly.
    expect(session.activeRow()?.value).toBe(toggle.second);
    expect(session.notifications.map((n) => n.message)).toContain(toggle.note);
    toggle.check(memory.store);
    expect(memory.lastLayer()).toBe("global");

    // A toggle row cycles back to its first value.
    session.press(KEY.enter);
    await session.settle();
    expect(session.activeRow()?.value).toBe(toggle.first);
  });

  it("cycles 'Default harness' through every harness and wraps", async () => {
    const session = openAgentSettings();

    session.focus("Default harness");
    expect(session.activeRow()?.value).toBe("pi");

    session.press(KEY.enter);
    await session.settle();
    expect(session.activeRow()?.value).toBe("pig");
    expect(session.notifications.map((n) => n.message)).toContain(
      "Default harness set to pig",
    );
    expect(memory.store.agent.harnessType).toBe("pig");
    expect(memory.lastLayer()).toBe("global");

    session.press(KEY.enter);
    await session.settle();
    expect(session.activeRow()?.value).toBe("pi-bolt");
    expect(memory.store.agent.harnessType).toBe("pi-bolt");

    session.press(KEY.enter);
    await session.settle();
    expect(session.activeRow()?.value).toBe("opencode");
    expect(memory.store.agent.harnessType).toBe("opencode");

    session.press(KEY.enter);
    await session.settle();
    expect(session.activeRow()?.value).toBe("codex");
    expect(memory.store.agent.harnessType).toBe("codex");

    session.press(KEY.enter);
    await session.settle();
    expect(session.activeRow()?.value).toBe("claude");
    expect(memory.store.agent.harnessType).toBe("claude");

    session.press(KEY.enter);
    await session.settle();
    expect(session.activeRow()?.value).toBe("pi");
    expect(memory.store.agent.harnessType).toBe("pi");
  });
});

describe("Agent settings — worktree prefix", () => {
  it("clears the generated-name prefix to none, and refuses an unusable one", async () => {
    const session = openAgentSettings();
    await walk(
      session,
      [
        { open: "Worktree prefix" },
        { fill: "" },
        { enter: true },
        {
          expect: {
            rows: [["Worktree prefix", "(none)"]],
            notified: ["Worktree prefix cleared (generated names carry none)"],
            store: (store) => expect(store.agent.worktreePrefix).toBe(""),
          },
        },
        // A prefix that cannot start a branch name is refused, not persisted:
        // the field stays open on its text.
        { open: "Worktree prefix" },
        { fill: "bad prefix" },
        { enter: true },
        {
          expect: {
            noActiveRow: true,
            notified: [
              'Invalid prefix: up to 20 letters, digits, "_" or "-", not starting with "-".',
            ],
            store: (store) => expect(store.agent.worktreePrefix).toBe(""),
          },
        },
        { escape: true },
        { expect: { rows: [["Worktree prefix", "(none)"]] } },
      ],
      memory.store,
      "worktree prefix cleared then refused",
    );

    expect(memory.lastLayer()).toBe("global");
  });
});

describe("Agent settings — worktree root", () => {
  it("sets a root and then clears it back to the default", async () => {
    const session = openAgentSettings();
    await walk(
      session,
      [
        { open: "Worktree root" },
        { expect: { noActiveRow: true } },
        { fill: "/tmp/wt-root" },
        { enter: true },
        {
          expect: {
            rows: [["Worktree root", "/tmp/wt-root"]],
            notified: ["Worktree root set to /tmp/wt-root"],
            store: (store) =>
              expect(store.agent.worktreeRoot).toBe("/tmp/wt-root"),
          },
        },
        { open: "Worktree root" },
        { fill: "" },
        { enter: true },
        {
          expect: {
            rows: [["Worktree root", "(default)"]],
            notified: ["Worktree root cleared (default)"],
            store: (store) => expect(store.agent.worktreeRoot).toBeUndefined(),
          },
        },
      ],
      memory.store,
      "worktree root set then cleared",
    );

    expect(memory.lastLayer()).toBe("global");
  });

  it("asks the new root whether it can clone, because the old answer described another volume", async () => {
    const root = mkdtempSync(join(tmpdir(), "wt-root-probe-"));
    const execCalls: string[][] = [];
    setPi({
      exec: async (cmd: string, args: string[]) => {
        execCalls.push([cmd, ...args]);
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    try {
      await walk(
        openAgentSettings(),
        [{ open: "Worktree root" }, { fill: root }, { enter: true }],
        memory.store,
        "worktree root re-probes its volume",
      );

      await vi.waitFor(() =>
        expect(shellState.cowAvailability).toEqual(
          probed<WorktreeMaterialization>(["copy-on-write", "checkout"]),
        ),
      );
      expect(execCalls.flat().join(" ")).toContain(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Agent settings — keyboard navigation", () => {
  it("moves with j/k and skips group headers", () => {
    const session = openAgentSettings();
    session.focus("Default harness");

    session.press(KEY.j);
    expect(session.activeRow()?.label).toBe("Watchdog polling period");

    session.press(KEY.k);
    expect(session.activeRow()?.label).toBe("Default harness");
  });

  it("opens on the first selectable row, not on a group header", () => {
    const session = openAgentSettings();

    expect(session.activeRow()?.label).toBe("Default harness");
  });

  it("keeps the cursor on the first selectable row when Up is pressed there", () => {
    const session = openAgentSettings();
    session.focus("Default harness");

    session.press(KEY.up);
    // The leading header blocks the wrap (Up targets index 0, a separator); the defect is pinned below.
    expect(session.activeRow()?.label).toBe("Default harness");
  });

  it("wraps from the last row to the first selectable row with Down", () => {
    const session = openAgentSettings();
    session.focus("Disable default agents");

    session.press(KEY.down);
    // The last row is real, so the wrap branch is reachable.
    expect(session.activeRow()?.label).toBe("Default harness");
  });

  it("cycles the focused toggle on Space", async () => {
    const session = openAgentSettings();
    session.focus("Worktree checkout");
    session.press(KEY.space);
    await session.settle();

    expect(session.activeRow()?.value).toBe("dirty");
  });
});

describe("Agent settings — keys reach the focused control", () => {
  it("types j and k into a text-field row as letters", async () => {
    const session = openAgentSettings();
    await walk(
      session,
      [
        { open: "Worktree root" },
        { fill: "/tmp/jk-root" },
        { enter: true },
        {
          expect: {
            rows: [["Worktree root", "/tmp/jk-root"]],
            store: (store) =>
              expect(store.agent.worktreeRoot).toBe("/tmp/jk-root"),
          },
        },
      ],
      memory.store,
      "worktree root with j/k",
    );
  });
});

describe("Agent settings — watchdog interval", () => {
  function openWith(interval: WatchdogPollingPeriod): MenuSession {
    memory = createMemoryStore({
      projectStatus: "absent",
      global: { agent: { watchdogInterval: interval } },
    });
    memory.install();
    return openAgentSettings();
  }

  it("shows a configured subsecond interval", () => {
    const session = openWith(0.5);

    session.focus("Watchdog polling period");
    expect(session.activeRow()?.value).toBe("0.5s");
  });

  it("reads the setting as off when polling is disabled", () => {
    const session = openWith(WATCHDOG_POLLING_OFF);

    session.focus("Watchdog polling period");
    expect(session.activeRow()?.value).toBe("Off");
  });

  it("writes a subsecond value through the row", async () => {
    const session = openAgentSettings();

    await walk(
      session,
      [
        { open: "Watchdog polling period" },
        { fill: "0.5" },
        { enter: true },
        {
          expect: {
            rows: [["Watchdog polling period", "0.5s"]],
            store: (store) => expect(store.agent.watchdogInterval).toBe(0.5),
          },
        },
      ],
      memory.store,
      "watchdog interval subsecond",
    );
  });
});

describe("Agent settings — stall threshold", () => {
  it("shows the resolved threshold", () => {
    memory = createMemoryStore({
      projectStatus: "absent",
      global: { agent: { stallThreshold: 10 } },
    });
    memory.install();

    const session = openAgentSettings();
    session.focus("Stall threshold");
    expect(session.activeRow()?.value).toBe("10s");
  });

  it("writes a new threshold through the row", async () => {
    const session = openAgentSettings();

    await walk(
      session,
      [
        { open: "Stall threshold" },
        { fill: "10" },
        { enter: true },
        {
          expect: {
            rows: [["Stall threshold", "10s"]],
            store: (store) => expect(store.agent.stallThreshold).toBe(10),
          },
        },
      ],
      memory.store,
      "stall threshold",
    );
  });

  it("refuses a threshold under five seconds", async () => {
    const session = openAgentSettings();

    await walk(
      session,
      [
        { open: "Stall threshold" },
        { fill: "4" },
        { enter: true },
        {
          expect: {
            notified: ["must be a number of seconds from 5"],
            store: (store) => expect(store.agent.stallThreshold).toBe(60),
          },
        },
      ],
      memory.store,
      "stall threshold floor",
    );
  });
});

/**
 * KNOWN DEFECT — Up from the first selectable row cannot wrap to the last (Up only targets
 * index 0, a separator). `it.fails` pins it: an unexpected pass is the signal to promote it.
 */
describe("Agent settings — known head-wrap defect", () => {
  it.fails("wraps from the first selectable row to the last with Up", () => {
    const session = openAgentSettings();
    session.focus("Default harness");
    session.press(KEY.up);

    expect(session.activeRow()?.label).toBe("Disable default agents");
  });
});

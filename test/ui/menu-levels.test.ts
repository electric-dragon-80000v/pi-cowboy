/**
 * menu-levels.test.ts — the level stack on its own, against a host that records
 * what it is asked to show: the root it is born holding, a push on top, a pop
 * that returns to the body the user left, a back that rebuilds it, an empty
 * stack handing the menu back, a refresh that rebuilds the top, a dialog shown
 * in place of a level's body, and the invariants behind all of them — a
 * builder mounts only while it is still the top entry, and the steps a level
 * was handed stop acting once it is not.
 */
import { describe, expect, it, onTestFinished } from "vitest";
import type {
  Component,
  KeybindingsManager,
  TUI,
} from "@earendil-works/pi-tui";
import type {
  ExtensionCommandContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  LevelStack,
  NO_LEVEL,
  type LevelHost,
  type LevelSteps,
  type MenuLevel,
  type MenuNavigation,
} from "../../src/ui/menu/menu-levels.js";
import { MenuSession } from "../../src/ui/menu/menu-session.js";
import { beginUiFlow, getEventBus } from "../../src/shell.js";
import { UI_EVENTS } from "../../src/ui/ui-events.js";

/** A body recording that it rendered, so a test can tell instances apart. */
function body(name: string): Component & { name: string } {
  return {
    name,
    invalidate() {},
    render: () => [name],
  };
}

/** The stack's screen, as the session would hand it over. */
const screen = {
  tui: { requestRender() {} } as unknown as TUI,
  theme: {} as Theme,
  keybindings: {} as KeybindingsManager,
};

/** A host recording what it showed and whether it was told the menu is done. */
function host(): LevelHost & { shown: string[]; finished: number } {
  const record = {
    shown: [] as string[],
    finished: 0,
    show: (shown: Component) => {
      record.shown.push(
        (shown as unknown as { name?: string }).name ?? "(unnamed)",
      );
    },
    done: () => {
      record.finished += 1;
    },
  };
  return record;
}

/** A promise a test resolves by hand, for the builders that await. */
function deferred(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** Let the stack's promise continuations run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
};

describe("MenuSession", () => {
  it("resolves a run whose screen the host takes back with an error", async () => {
    const ctx = {
      ui: { custom: () => Promise.reject(new Error("host call cancelled")) },
    } as unknown as ExtensionCommandContext;

    await expect(
      new MenuSession(ctx).run(() => body("root")),
    ).resolves.toBeUndefined();
  });

  it("does not mount for a flow that lost the ui while the open was awaited", async () => {
    const bus = getEventBus();
    const holdOpen = deferred();
    onTestFinished(
      bus.on(UI_EVENTS.SCREEN_OPEN, async () => {
        await holdOpen.promise;
      }),
    );
    const mounted: string[] = [];
    const ctx = {
      ui: {
        custom: () => {
          mounted.push("screen");
          return Promise.resolve(undefined);
        },
      },
    } as unknown as ExtensionCommandContext;

    beginUiFlow(ctx);
    const run = new MenuSession(ctx).run(() => body("root"));
    await settle();
    // A newer command claims the ui while this one waits for its open.
    beginUiFlow({});
    holdOpen.release();
    await settle();
    await run;

    expect(mounted).toEqual([]);
  });

  it("takes the ui alone: the screen opens after its listeners and closes after it", async () => {
    const order: string[] = [];
    const bus = getEventBus();
    // A listener that only finishes a turn later: the screen must wait for it,
    // which is what gets a marker off the ui before the host is asked for one.
    onTestFinished(
      bus.on(UI_EVENTS.SCREEN_OPEN, async () => {
        await Promise.resolve();
        order.push("open");
      }),
    );
    onTestFinished(
      bus.on(UI_EVENTS.SCREEN_CLOSE, () => {
        order.push("close");
      }),
    );
    let closeHost: () => void = () => {};
    const hostClosed = new Promise<void>((resolve) => {
      closeHost = resolve;
    });
    const ctx = {
      ui: {
        custom: (
          factory: (
            tui: TUI,
            theme: Theme,
            keybindings: KeybindingsManager,
            done: () => void,
          ) => Component,
        ) => {
          order.push("mount");
          factory(screen.tui, screen.theme, screen.keybindings, () => {});
          return hostClosed;
        },
      },
    } as unknown as ExtensionCommandContext;

    const running = new MenuSession(ctx).run(() => body("root"));
    await settle();

    expect(order).toEqual(["open", "mount"]);

    closeHost();
    await running;

    expect(order).toEqual(["open", "mount", "close"]);
  });
});

describe("level stack — the stack's own operations", () => {
  it("is born holding its root level and shows it", async () => {
    const view = host();
    const stack = new LevelStack(view, screen, () => body("list"));
    await settle();

    expect(stack.depth).toBe(1);
    expect(view.shown).toEqual(["list"]);
  });

  it("pushes a level on top and shows it", async () => {
    const view = host();
    const stack = new LevelStack(view, screen, () => body("list"));

    stack.push(() => body("actions"));
    await settle();

    expect(stack.depth).toBe(2);
    expect(view.shown).toEqual(["list", "actions"]);
  });

  it("pops back to the body the user left, without rebuilding it", async () => {
    const view = host();
    const list = body("list");
    const actions = body("actions");
    const stack = new LevelStack(view, screen, () => list);
    stack.push(() => actions);
    await settle();

    const popped = stack.pop();
    await settle();

    expect(popped).not.toBe(NO_LEVEL);
    expect(stack.depth).toBe(1);
    expect(view.shown).toEqual(["list", "actions", "list"]);
  });

  it("rebuilds the level below when leaving with back", async () => {
    const view = host();
    let built = 0;
    const stack = new LevelStack(view, screen, () => body(`list-${++built}`));
    stack.push(() => body("actions"));
    await settle();

    stack.back();
    await settle();

    expect(stack.depth).toBe(1);
    expect(view.shown).toEqual(["list-1", "actions", "list-2"]);
  });

  it("keeps the leaving body up until the rebuilt one mounts", async () => {
    const view = host();
    let built = 0;
    let second: { release: () => void } | undefined;
    const stack = new LevelStack(view, screen, async () => {
      const run = ++built;
      if (run === 2) {
        const waited = deferred();
        second = waited;
        await waited.promise;
      }
      return body(`list-${run}`);
    });
    await settle();
    stack.push(() => body("actions"));
    await settle();

    stack.back();
    await settle();

    // The cached "list-1" is never shown: the actions screen stays until the
    // rebuild is ready to take its place.
    expect(view.shown).toEqual(["list-1", "actions"]);

    second?.release();
    await settle();

    expect(view.shown).toEqual(["list-1", "actions", "list-2"]);
  });

  it("leaves the menu when back is asked at the root", async () => {
    const view = host();
    const stack = new LevelStack(view, screen, () => body("list"));
    await settle();

    stack.back();
    await settle();

    expect(stack.depth).toBe(0);
    expect(view.finished).toBe(1);
  });

  it("pops the root into an empty stack, hands the menu back, and reports NO_LEVEL after", async () => {
    const view = host();
    const stack = new LevelStack(view, screen, () => body("list"));
    await settle();

    expect(stack.pop()).not.toBe(NO_LEVEL);
    expect(stack.depth).toBe(0);
    expect(view.finished).toBe(1);
    expect(stack.pop()).toBe(NO_LEVEL);
  });

  it("rebuilds the top level on refresh, keeping the depth", async () => {
    const view = host();
    const stack = new LevelStack(view, screen, () => body("list"));
    stack.push(() => body("actions"));
    await settle();

    stack.refresh();
    await settle();

    expect(stack.depth).toBe(2);
    expect(view.shown).toEqual(["list", "actions", "actions"]);
  });

  it("stops a level's navigation once another level is on top", async () => {
    const view = host();
    let listNav: MenuNavigation | null = null;
    let built = 0;
    const stack = new LevelStack(view, screen, ({ nav }) => {
      listNav = nav;
      return body(`list-${++built}`);
    });
    stack.push(() => body("actions"));
    await settle();

    listNav!.refresh();
    listNav!.pop();
    await settle();

    // The list below is not the screen being driven, so neither step lands.
    expect(stack.depth).toBe(2);
    expect(view.shown).toEqual(["list-1", "actions"]);

    stack.pop();
    await settle();
    listNav!.refresh();
    await settle();

    expect(view.shown).toEqual(["list-1", "actions", "list-1", "list-2"]);
  });

  it("empties on close after which nothing mounts and nothing is on top", async () => {
    const view = host();
    const stack = new LevelStack(view, screen, () => body("list"));
    stack.push(() => body("actions"));
    await settle();

    stack.close();
    stack.refresh();
    await settle();

    expect(stack.depth).toBe(0);
    expect(view.shown).toEqual(["list", "actions"]);
    expect(view.finished).toBe(1);
  });
});

describe("level stack — a builder mounts only while it is the top", () => {
  it("mounts when its level is still on top", async () => {
    const view = host();
    const waited = deferred();
    const stack = new LevelStack(view, screen, () => body("list"));
    stack.push(async () => {
      await waited.promise;
      return body("actions");
    });

    waited.release();
    await settle();

    expect(view.shown).toEqual(["list", "actions"]);
  });

  it("refuses to mount after its level was popped", async () => {
    const view = host();
    const waited = deferred();
    const stack = new LevelStack(view, screen, () => body("list"));
    stack.push(async () => {
      await waited.promise;
      return body("actions");
    });

    stack.pop();
    waited.release();
    await settle();

    expect(view.shown).toEqual(["list", "list"]);
  });

  it("refuses to mount after its level was refreshed away", async () => {
    const view = host();
    const runs: { release: () => void }[] = [];
    const stack = new LevelStack(view, screen, () => body("list"));
    stack.push(async () => {
      const waited = deferred();
      runs.push(waited);
      await waited.promise;
      return body("actions");
    });

    stack.refresh();
    await settle();
    runs[0]?.release();
    await settle();

    // The replaced run mounts nothing; the refresh's own run still does.
    expect(runs).toHaveLength(2);
    expect(view.shown).toEqual(["list"]);
    runs[1]?.release();
    await settle();
    expect(view.shown).toEqual(["list", "actions"]);
  });

  it("refuses to mount after the menu was closed", async () => {
    const view = host();
    const waited = deferred();
    const level: MenuLevel = async () => {
      await waited.promise;
      return body("list");
    };
    const stack = new LevelStack(view, screen, level);

    stack.close();
    waited.release();
    await settle();

    expect(view.shown).toEqual([]);
    expect(view.finished).toBe(1);
  });

  it("shows a dialog in place of the level's body and puts the body back", async () => {
    const view = host();
    let steps: LevelSteps | null = null;
    const stack = new LevelStack(view, screen, (levelSteps) => {
      steps = levelSteps;
      return body("list");
    });
    await settle();

    expect(steps!.show(body("dialog"))).toBe(true);
    expect(steps!.restore()).toBe(true);
    await settle();

    expect(stack.depth).toBe(1);
    expect(view.shown).toEqual(["list", "dialog", "list"]);
  });

  it("refuses a dialog once its level is no longer the top", async () => {
    const view = host();
    let steps: LevelSteps | null = null;
    const stack = new LevelStack(view, screen, (levelSteps) => {
      steps = levelSteps;
      return body("list");
    });
    await settle();
    stack.push(() => body("actions"));
    await settle();

    expect(steps!.show(body("dialog"))).toBe(false);
    expect(steps!.restore()).toBe(false);
    expect(view.shown).toEqual(["list", "actions"]);
  });

  it("gives every level the navigation that acts on the stack", async () => {
    const view = host();
    let nav: import("../../src/ui/menu/menu-levels.js").MenuNavigation | null =
      null;
    new LevelStack(view, screen, ({ nav: levelNav }) => {
      nav = levelNav;
      return body("list");
    });
    await settle();

    nav!.push(() => body("actions"));
    await settle();

    expect(view.shown).toEqual(["list", "actions"]);
  });
});

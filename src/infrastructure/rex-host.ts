/**
 * rex-host.ts — AgentHost + AgentView + PaneControl + PlacementCatalog over Rex.
 *
 * Rex organizes a session into windows of layers: one tiled layer per window,
 * plus floating layers in front of it. A subagent is one floating layer holding
 * one terminal block, created in the window that already holds the parent's
 * block — never a window of its own — and minimized once the launch is
 * accepted, which leaves it running, addressable, and readable.
 *
 * An address carries the placement's own layer as its group (`workspaceId`,
 * the field cleanup reasons about) and its block as the pane; the session is
 * resolved from the block, so a reload reads a placement back without trusting
 * the environment it happens to start in. A Rex layer associates no Git
 * checkout: git removes the checkout, and closing the layer is a separate step.
 *
 * Rex has no agent registry. An agent is a program holding a terminal's
 * foreground, and what it is doing is either what it reports over OSC 7501
 * (`program_status`) or `unknown`.
 *
 * Built once per parent session, by the multiplexer registry.
 */

import path from "node:path";
import { spawnSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
  AgentHost,
  AgentHostRef,
  AgentMultiplexerKind,
  AgentView,
  DeliverOutcome,
  HostObservation,
  LiveAttempt,
  PaneControl,
  PlacementCatalog,
  PlacementRecord,
  ViewRequest,
} from "../agents/agent-host.js";
import type { ExecutionRuntime } from "../agents/execution-runtime.js";
import { REX } from "../host-multiplexer.js";
import { createLogger } from "../logger.js";
import { canonicalPath } from "../paths.js";
import { isTaskAgentName } from "../predicates.js";
import { errorMessage, sleep } from "../utils.js";
import { isGitRepo, listGitWorktrees } from "./git-client.js";
import { opencodePaneSteering } from "./opencode-steering.js";
import { RexClient, type RexBounds, type RexView } from "./rex/rex-client.js";
import { RexError } from "./rex/rex-transport.js";

const log = createLogger("rex-host");

/**
 * Marker a placement's block label carries, the one the herdr multiplexer puts
 * on a pane and a tab: Rex shows a block's label in its layer, so the marker is
 * what makes an agent's block recognizable as this runtime's.
 */
const PLACEMENT_MARKER = "🐄";

/** A placement's label: the marker, then the placement title. */
function markedLabel(title: string): string {
  return title === "" ? PLACEMENT_MARKER : `${PLACEMENT_MARKER} ${title}`;
}

/** The title a marked label carries, or undefined when the label is not one of ours. */
function titleOf(label: string | undefined): string | undefined {
  if (label === undefined) return undefined;
  if (label === PLACEMENT_MARKER) return "";
  const prefix = `${PLACEMENT_MARKER} `;
  return label.startsWith(prefix) ? label.slice(prefix.length) : undefined;
}

/**
 * The pid of the placement's shell: the process the terminal's own program
 * started. herdr-app reads the prompt the same way, comparing the terminal's
 * foreground with the root pid it started itself (`terminal.pid`). Rex starts no
 * program of its own, and its terminals run `login`, which starts the login
 * shell as its own child rather than exec'ing it — so the shell is the process
 * directly below `child` (or `child` itself, where a terminal started its shell
 * directly), and that pid plays hc's part. A chain that does not end at `child`
 * lost a link or was cut short, so no shell is claimed for it.
 */
function shellPidOf(process: {
  foreground?: { pid: number };
  child?: { pid: number };
  ancestors?: readonly { pid: number }[];
}): number | undefined {
  const foreground = process.foreground;
  const child = process.child;
  if (foreground === undefined || child === undefined) return undefined;
  if (foreground.pid === child.pid) return child.pid;
  const chain = [
    foreground.pid,
    ...(process.ancestors ?? []).map((entry) => entry.pid),
  ];
  if (chain.length < 2 || chain.at(-1) !== child.pid) return undefined;
  return chain.at(-2);
}

/** How often a wait re-reads the terminal (ms). */
const DEFAULT_POLL_MS = 250;
/** How long a launch waits for the agent to take the foreground (ms). */
const START_READY_TIMEOUT_MS = 15_000;
/** Default budget for `waitUntilGone` (ms). */
const GONE_TIMEOUT_MS = 15_000;
/**
 * How long typing a shell command waits for the placement's shell to come back
 * in front (ms). A child the shell started — a staged launcher's probe, a
 * prompt helper — holds the foreground for a moment after it answered.
 */
const RUN_SHELL_WAIT_MS = 2_000;

/** The margin between a floating layer and its window's edges, as a fraction. */
const LAYER_MARGIN = 0.03;
/** A floating layer's size, as a fraction of its window. */
const LAYER_WIDTH = 0.46;
const LAYER_HEIGHT = 0.43;
/** How many layer slots a window offers before rectangles are cascaded. */
const SLOT_COLUMNS = 2;
const SLOT_ROWS = 2;

/** Tunables a test shortens; production uses the defaults. */
export interface RexRuntimeOptions {
  readonly pollIntervalMs?: number;
  readonly startReadyMs?: number;
  readonly goneTimeoutMs?: number;
  readonly runShellWaitMs?: number;
  /**
   * How long a new layer stays visible before it is minimized; `0` minimizes as
   * soon as Rex accepts the launch. Presentation only: a minimized layer keeps
   * running, takes input, and stays readable.
   */
  readonly minimizeDelayMs?: number;
}

/** An environment value this runtime cannot work without. */
function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new RexError(
      `cannot run agents inside Rex: this process carries no ${name}, so there is no session or window to place them in`,
      undefined,
    );
  }
  return value;
}

function quoteWord(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function canonical(value: string): string {
  return canonicalPath(value) ?? path.resolve(value);
}

/**
 * Whether a working directory is a checkout itself or somewhere inside it. A
 * program that `cd`ed into a subdirectory is still working in the checkout, and
 * branch deletion has to see it; the separator keeps a sibling whose path merely
 * starts with the same characters from counting.
 */
function withinCheckout(cwd: string, checkout: string): boolean {
  if (cwd === checkout) return true;
  const prefix = checkout.endsWith(path.sep)
    ? checkout
    : `${checkout}${path.sep}`;
  return cwd.startsWith(prefix);
}

/**
 * Whether the placement's shell has the foreground, i.e. no agent runs there:
 * herdr-app's rule, `foreground === undefined || foreground.pid === shell`.
 * Nothing in front is a prompt nothing is typing at, and a program in front
 * whose shell cannot be proven is still a program in front.
 */
function shellInFront(process: {
  foreground?: { pid: number };
  child?: { pid: number };
  ancestors?: readonly { pid: number }[];
}): boolean {
  const foreground = process.foreground;
  if (foreground === undefined) return true;
  const shell = shellPidOf(process);
  return shell !== undefined && foreground.pid === shell;
}

/**
 * The newest status report from the program in front, or undefined when it made
 * none. A record left behind by a program the terminal has moved past says
 * nothing about this one; a record with no owner is the only program there, so
 * it is the one meant.
 */
function newestReportOf(
  foreground: { pid: number } | undefined,
  records: readonly {
    readonly state: string;
    readonly ownerPid?: number;
    readonly updatedAt?: string;
  }[],
): { readonly state: string } | undefined {
  return records
    .filter(
      (record) =>
        record.ownerPid === undefined ||
        (foreground !== undefined && record.ownerPid === foreground.pid),
    )
    .sort((a, b) => (a.updatedAt ?? "").localeCompare(b.updatedAt ?? ""))
    .at(-1);
}

/** A refusal: nothing was typed, and the reason says what stopped it. */
function notSubmitted(detail: string): DeliverOutcome {
  return { kind: "not-submitted", detail: `${detail}; nothing was submitted.` };
}

/** Whether two rectangles overlap, with a tolerance that absorbs rounding. */
function overlaps(
  a: readonly [number, number, number, number],
  b: readonly number[],
): boolean {
  const [ax, ay, aw, ah] = a;
  const [bx, by, bw, bh] = b as [number, number, number, number];
  const tolerance = 0.001;
  return (
    ax < bx + bw - tolerance &&
    bx < ax + aw - tolerance &&
    ay < by + bh - tolerance &&
    by < ay + ah - tolerance
  );
}

/** The rectangles a window offers, in the order a spawn prefers them. */
function slotRectangles(): readonly (readonly [
  number,
  number,
  number,
  number,
])[] {
  const rectangles: (readonly [number, number, number, number])[] = [];
  const stepX = (1 - 2 * LAYER_MARGIN - LAYER_WIDTH) / (SLOT_COLUMNS - 1);
  const stepY = (1 - 2 * LAYER_MARGIN - LAYER_HEIGHT) / (SLOT_ROWS - 1);
  for (let row = 0; row < SLOT_ROWS; row++) {
    for (let column = 0; column < SLOT_COLUMNS; column++) {
      rectangles.push([
        Number((LAYER_MARGIN + column * stepX).toFixed(3)),
        Number((LAYER_MARGIN + row * stepY).toFixed(3)),
        LAYER_WIDTH,
        LAYER_HEIGHT,
      ]);
    }
  }
  return rectangles;
}

/**
 * A rectangle no floating layer in the window occupies. Once every slot is
 * taken, the rectangles cascade from the first one rather than refusing: a
 * floating layer may sit over another, it just should not by default.
 */
function freeRectangle(occupied: readonly (readonly number[])[]): RexBounds {
  const slots = slotRectangles();
  const free = slots.find(
    (candidate) => !occupied.some((bounds) => overlaps(candidate, bounds)),
  );
  if (free !== undefined) return free;
  const first = slots[0]!;
  const offset = 0.02 * (occupied.length % 4);
  return [
    Number((first[0] + offset).toFixed(3)),
    Number((first[1] + offset).toFixed(3)),
    first[2],
    first[3],
  ];
}

/** Rex's address for one placement, read back from the fields it was recorded with. */
interface RexAddress {
  /** The session that holds the block; resolved from the block, never assumed. */
  readonly sessionId: string;
  readonly blockId: string;
  /** The placement's own floating layer; absent on an address that carries none. */
  readonly layerId: string;
}

/**
 * Whether `pid` is `ancestor` or a descendant of it, by walking the parent
 * chain through the OS process table. Rex verifies a submit against the
 * terminal's foreground process, but Freebuff runs as a child of the launcher
 * that holds the terminal, so the foreground pid is an ancestor of the pid the
 * plugin reports — an exact match would reject a live run.
 */
function isDescendantOrSelf(pid: number, ancestor: number): boolean {
  if (pid === ancestor) return true;
  const seen = new Set<number>();
  let current = pid;
  while (current > 1 && !seen.has(current)) {
    seen.add(current);
    const result = spawnSync("ps", ["-o", "ppid=", "-p", String(current)], {
      encoding: "utf8",
    });
    if (result.status !== 0) return false;
    const ppid = Number(result.stdout.trim());
    if (!Number.isFinite(ppid) || ppid <= 0 || ppid === current) return false;
    if (ppid === ancestor) return true;
    current = ppid;
  }
  return false;
}

export function createRexRuntime(
  pi: ExtensionAPI,
  options: RexRuntimeOptions = {},
): ExecutionRuntime {
  const client = new RexClient(pi);
  const pollMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
  const startReadyMs = options.startReadyMs ?? START_READY_TIMEOUT_MS;
  const goneTimeoutMs = options.goneTimeoutMs ?? GONE_TIMEOUT_MS;
  const runShellWaitMs = options.runShellWaitMs ?? RUN_SHELL_WAIT_MS;
  const minimizeDelayMs = options.minimizeDelayMs ?? 0;

  /**
   * A terminal of Rex's carries both: the session it belongs to, and its own
   * block — the one whose window every spawn's layer joins.
   */
  const [sessionId, parentBlockId] = [
    requiredEnv("REX_SESSION"),
    requiredEnv("REX_BLOCK"),
  ];

  /** Blocks this runtime created, and the session each belongs to. */
  const blockSessions = new Map<string, string>();
  /** Tail of the layer-placement chain: reserving a rectangle and taking it are two steps. */
  let placementQueue: Promise<unknown> = Promise.resolve();

  /** Poll until `probe` answers, or undefined once `timeoutMs` has passed. */
  async function poll<T>(
    timeoutMs: number,
    probe: () => Promise<T | undefined>,
  ): Promise<T | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const answer = await probe();
      if (answer !== undefined) return answer;
      if (Date.now() >= deadline) return undefined;
      await sleep(pollMs);
    }
  }

  /** Run `task` after every layer placement queued before it. */
  function withPlacementLock<T>(task: () => Promise<T>): Promise<T> {
    const mine = placementQueue.catch(() => {}).then(task);
    placementQueue = mine.then(
      () => undefined,
      () => undefined,
    );
    return mine;
  }

  /** Whether the session still lists this block. */
  async function blockExists(
    session: string,
    blockId: string,
  ): Promise<boolean> {
    return (await client.blocks(session)).some(
      (block) => block.blockId === blockId,
    );
  }

  /**
   * The session a bare pane id belongs to. A block this runtime placed is in its
   * own session; one it did not place — a recovered run's block, a handover's —
   * is searched across the sessions Rex reports, and a cached entry is re-checked
   * against the session's block list so a closed block is not reported as still
   * hosted there.
   */
  async function findSession(blockId: string): Promise<string | undefined> {
    const known = blockSessions.get(blockId);
    if (known !== undefined) {
      // A cached session may no longer list the block (it closed or moved);
      // drop the stale entry and re-search rather than report a dead block as
      // still hosted by that session.
      if (await blockExists(known, blockId)) return known;
      blockSessions.delete(blockId);
    }
    if (await blockExists(sessionId, blockId)) {
      blockSessions.set(blockId, sessionId);
      return sessionId;
    }
    for (const session of await client.sessions()) {
      if (session.sessionId === sessionId) continue;
      // A session that cannot be read is unreadable, not empty: propagate so
      // a caller can tell "gone" from "could not tell".
      const blocks = await client.blocks(session.sessionId);
      if (blocks.some((block) => block.blockId === blockId)) {
        blockSessions.set(blockId, session.sessionId);
        return session.sessionId;
      }
    }
    return undefined;
  }

  /**
   * The directory git should answer from: the parent block's own working
   * directory, which is where this session was started, so a reload asks about
   * the same repository the spawns belong to.
   */
  async function repoCwd(): Promise<string> {
    const parent = await client
      .process(sessionId, parentBlockId)
      .catch(() => undefined);
    return parent?.foreground?.cwd ?? process.cwd();
  }

  async function sessionOf(blockId: string): Promise<string> {
    const session = await findSession(blockId);
    if (session === undefined) {
      throw new RexError(
        `Rex has no block ${blockId} in any session it reports`,
        "not_found",
      );
    }
    return session;
  }

  /** One placement's address, with the session resolved from its block. */
  async function addressOf(ref: AgentHostRef): Promise<RexAddress> {
    return {
      sessionId: await sessionOf(ref.paneId),
      blockId: ref.paneId,
      layerId: ref.workspaceId,
    };
  }

  /** The window holding `blockId`, falling back to the session's active window. */
  function windowHolding(view: RexView, blockId: string): string | undefined {
    for (const window of view.windows) {
      if (
        window.layers.some((layer) =>
          layer.blocks.some((block) => block.blockId === blockId),
        )
      ) {
        return window.windowId;
      }
    }
    return view.activeWindowId;
  }

  /** Whether a layer with this id still exists anywhere in the view. */
  function layerExists(view: RexView, layerId: string): boolean {
    return view.windows.some((window) =>
      window.layers.some((layer) => layer.layerId === layerId),
    );
  }

  /**
   * The placement's state, or undefined when no agent runs there. Rex has no
   * agent registry: an agent is a program holding the foreground, and what it is
   * doing comes from its own OSC 7501 report when it makes one. A program that
   * reports nothing is running but unreadable.
   */
  async function observationOf(
    session: string,
    blockId: string,
  ): Promise<HostObservation | undefined> {
    const process = await client.process(session, blockId);
    if (process === undefined) return undefined;
    if (shellInFront(process)) return undefined;
    const reported = newestReportOf(
      process.foreground,
      (await client.programStatus(session, blockId)) ?? [],
    );
    if (reported === undefined) {
      // No report: the program runs, and what it is doing is not something
      // Rex can say.
      return { state: "unknown" };
    }
    switch (reported.state) {
      case "idle":
      case "working":
      case "blocked":
      case "done":
      case "error":
        return { state: reported.state };
      default:
        // A word Rex reported but this client has no meaning for: unreadable,
        // but the record carried an answer.
        return { state: "unparseable" };
    }
  }

  /** Close the block a placement addresses; answers whether it is gone. */
  async function closeBlock(address: RexAddress): Promise<boolean> {
    await client.closeBlock(address.sessionId, address.blockId);
    const gone = await poll(goneTimeoutMs, async () => {
      const process = await client.process(address.sessionId, address.blockId);
      return process === undefined ? true : undefined;
    });
    return gone === true;
  }

  /**
   * Close the floating layer a placement owns, and report whether it is gone.
   * A Rex layer holds one block, so closing it ends the agent too. The address is
   * resolved by the caller before anything is closed: once the block is gone it
   * may no longer be listed, so re-resolving here would fail.
   */
  async function closeLayer(address: RexAddress): Promise<boolean> {
    await client.closeLayer(address.sessionId, address.layerId);
    const gone = await poll(goneTimeoutMs, async () => {
      const view = await client.view(address.sessionId);
      return layerExists(view, address.layerId) ? undefined : true;
    });
    return gone === true;
  }

  /** Minimize a layer once its delay has passed. Presentation only; nothing waits on it. */
  function scheduleMinimization(layerId: string): void {
    const minimize = async (): Promise<void> => {
      try {
        await client.setLayerState(sessionId, layerId, "minimized");
      } catch (err) {
        // A layer closed or moved before its delay elapsed is not a failure.
        log.debug("layer not minimized", {
          layer: layerId,
          error: errorMessage(err),
        });
      }
    };
    setTimeout(() => void minimize(), Math.max(0, minimizeDelayMs)).unref();
  }

  /**
   * Wait until the placement's shell is in front, so a command is typed at a
   * prompt. A block that is gone is an error; one whose shell has not started
   * yet is not, so the wait spends its budget rather than giving up on the first
   * empty read.
   */
  async function waitForShell(
    session: string,
    blockId: string,
    budgetMs = runShellWaitMs,
  ): Promise<void> {
    const ready = await poll(budgetMs, async () => {
      const process = await client.process(session, blockId);
      if (process === undefined) {
        if (await blockExists(session, blockId)) return undefined;
        throw new RexError(
          `Rex block ${blockId} closed before it took a command`,
          "not_found",
        );
      }
      return shellInFront(process) ? true : undefined;
    });
    if (ready !== true) {
      const process = await client.process(session, blockId);
      throw new RexError(
        `refusing to type into Rex block ${blockId}: ${process?.foreground?.name ?? "a program"} holds its foreground`,
        undefined,
      );
    }
  }

  /** Type one line into a placement's shell and return once Rex queued it. */
  async function runLine(blockId: string, line: string): Promise<void> {
    const session = await sessionOf(blockId);
    await waitForShell(session, blockId);
    await client.write(session, blockId, `${line}\r`);
  }

  function createRexView(): AgentView {
    return {
      /**
       * Show a placement: restoring its layer both returns a minimized one to
       * normal and focuses its block, which is the one call that does both.
       */
      focus: async (ref) => {
        const address = await addressOf(ref);
        await client.setLayerState(
          address.sessionId,
          address.layerId,
          "normal",
          true,
        );
      },
    };
  }

  function createRexHost(): AgentHost {
    return {
      hostAt: async (request: ViewRequest): Promise<AgentHostRef> =>
        await withPlacementLock(async () => {
          const view = await client.view(sessionId);
          // The parent's window can move between spawns, so it is read each
          // time; the session's active window is only a fallback for a parent
          // block Rex no longer shows.
          const windowId = windowHolding(view, parentBlockId);
          if (windowId === undefined) {
            throw new RexError(
              `Rex session ${sessionId} has no window to place an agent in`,
              undefined,
            );
          }
          const window = view.windows.find(
            (entry) => entry.windowId === windowId,
          );
          const occupied = (window?.layers ?? [])
            .filter((layer) => layer.kind === "floating")
            .map((layer) => layer.bounds)
            .filter(
              (bounds): bounds is readonly number[] => bounds !== undefined,
            );
          const created = await client.newLayer({
            sessionId,
            windowId,
            bounds: freeRectangle(occupied),
            label: markedLabel(request.label),
            // The checkout, when there is one, is the placement's working
            // directory; Rex associates nothing with it.
            cwd: request.checkout?.path ?? request.cwd,
            focus: false,
          });
          const blockId = created.blockIds[0]!;
          blockSessions.set(blockId, sessionId);
          scheduleMinimization(created.layerId);
          return {
            multiplexer: REX,
            name: request.name ?? request.label,
            paneId: blockId,
            // Rex has no workspace: the placement's own layer is the group this
            // address answers for, and the session is resolved from its block, so
            // the address holds no id that is not a Rex id.
            workspaceId: created.layerId,
            paneCreated: true,
          };
        }),

      start: async (
        ref: AgentHostRef,
        launch: {
          name: string;
          piArgs: string[];
          agentMultiplexerKind: AgentMultiplexerKind;
        },
      ) => {
        const address = await addressOf(ref);
        // A launch spends the ready budget on the prompt: a placement prepared
        // for this launch may still have a program the shell started holding
        // it, and a command's wait is short by design. Giving up here would
        // fail a launch that is only slow.
        await waitForShell(address.sessionId, address.blockId, startReadyMs);
        // Rex has no agent-start command: the harness's `prepare` installed a
        // launcher under the kind's name, so the kind is the command typed into
        // the prepared shell, and its arguments are the harness's own.
        const command = [launch.agentMultiplexerKind, ...launch.piArgs]
          .map(quoteWord)
          .join(" ");
        await client.write(address.sessionId, address.blockId, `${command}\r`);
        // Return once the agent holds the foreground. A slow boot is not a
        // failed one — retrying would start a second agent — so a launch that has
        // not shown itself within the budget is left to the supervisor.
        const started = await poll(startReadyMs, async () => {
          const process = await client.process(
            address.sessionId,
            address.blockId,
          );
          if (shellInFront(process ?? {})) return undefined;
          return "running" as const;
        });
        if (started === undefined) {
          if (!(await blockExists(address.sessionId, address.blockId))) {
            throw new RexError(
              `Rex block ${address.blockId} closed while ${launch.name} was starting`,
              "not_found",
            );
          }
          log.debug("agent not yet in the foreground", {
            paneId: address.blockId,
          });
        }
      },

      observe: async (ref) => {
        const session = await findSession(ref.paneId);
        if (session === undefined) return undefined;
        return await observationOf(session, ref.paneId);
      },

      waitUntilGone: async (ref, goOptions) => {
        const gone = await poll(
          goOptions?.timeoutMs ?? goneTimeoutMs,
          async () => {
            try {
              const session = await findSession(ref.paneId);
              if (session === undefined) return true;
              return (await observationOf(session, ref.paneId)) === undefined
                ? true
                : undefined;
            } catch {
              // Unreadable is not gone.
              return undefined;
            }
          },
        );
        return gone === true;
      },

      release: async (ref, scope) => {
        try {
          if (scope === "placement") {
            // A Rex placement is its layer and its block together: closing only
            // the block leaves an empty floating layer behind, which keeps its
            // rectangle in `freeRectangle`. Close the block first, then the
            // layer that held it, answering done only once both are gone.
            if (!ref.paneCreated) return true;
            // Resolve the address once, before closing anything: after the block
            // closes it can disappear from the session's block list, which would
            // make a later resolution fail before the layer is closed.
            const address = await addressOf(ref);
            if (!(await closeBlock(address))) return false;
            return await closeLayer(address);
          }
          // The association scope is the layer: a Rex layer associates no Git
          // checkout, so closing it is the whole of what this multiplexer owns,
          // and git removes the checkout itself. A block can outlive the layer
          // that held it — Rex leaves it detached in the session rather than
          // ending it — so the block is closed first and the release answers
          // done only once both are gone: git removes the checkout next, and a
          // live terminal still sitting in it must stop that.
          const address = await addressOf(ref);
          if (ref.paneCreated && !(await closeBlock(address))) return false;
          return await closeLayer(address);
        } catch (err) {
          log.debug("release failed", {
            paneId: ref.paneId,
            scope,
            error: errorMessage(err),
          });
          return false;
        }
      },

      /**
       * Whether a live terminal still works in this checkout. Rex reports no
       * attachment, so the answer is read from the terminals themselves: every
       * block's foreground working directory, in every session the server has,
       * and one at or under the checkout counts — a program that `cd`ed into a
       * subdirectory still uses the tree. A read that fails throws —
       * uncertainty must not authorize branch deletion.
       */
      isAttached: async (worktreePath) => {
        const wanted = canonical(worktreePath);
        for (const session of await client.sessions()) {
          for (const block of await client.blocks(session.sessionId)) {
            if (block.flavor !== undefined && !block.flavor.endsWith(".shell"))
              continue;
            const process = await client.process(
              session.sessionId,
              block.blockId,
            );
            const cwd = process?.foreground?.cwd;
            if (cwd !== undefined && withinCheckout(canonical(cwd), wanted))
              return true;
          }
        }
        return false;
      },

      /**
       * The task's live attempts. A block matches by the identity this runtime
       * named it (its label, else its checkout's name) and only while a program
       * other than the shell holds its terminal — a block at a shell prompt is a
       * placement whose agent has exited. A probe that cannot answer returns
       * none, so availability never blocks spawning.
       */
      findAttempts: async (taskSlug: string): Promise<LiveAttempt[]> => {
        const attempts: LiveAttempt[] = [];
        let sessions;
        try {
          sessions = await client.sessions();
        } catch (err) {
          log.debug("no attempt probe", { error: errorMessage(err) });
          return [];
        }
        for (const session of sessions) {
          let blocks;
          try {
            blocks = await client.blocks(session.sessionId);
          } catch {
            continue;
          }
          for (const block of blocks) {
            const title = titleOf(block.label);
            if (title === undefined) continue;
            let process;
            try {
              process = await client.process(session.sessionId, block.blockId);
            } catch {
              continue;
            }
            if (process === undefined || shellInFront(process)) continue;
            const identity = [
              title,
              path.basename(process.foreground?.cwd ?? ""),
            ];
            const match = identity.find((name) =>
              isTaskAgentName(name, taskSlug),
            );
            if (match !== undefined) attempts.push({ name: match });
          }
        }
        return attempts;
      },
    };
  }

  function createRexPane(): PaneControl {
    return {
      kind: REX,
      run: (paneId, command) => runLine(paneId, command),
      // Rex reads the key names itself and validates the whole list before
      // pressing any, so a name it does not know refuses without partial input.
      // With the shell in front there is no agent to press at: these are a
      // harness's exit keys, and ctrl+d at a prompt ends the placement's own
      // shell instead of a TUI that has already exited.
      sendKeys: async (paneId, keys) => {
        const session = await sessionOf(paneId);
        const process = await client.process(session, paneId);
        if (process !== undefined && shellInFront(process)) {
          throw new RexError(
            `refusing to press keys into Rex block ${paneId}: its shell is in front, so no agent there would take them`,
            "not_found",
          );
        }
        await client.sendKeys(session, paneId, keys);
      },
      /**
       * The program a write would reach: the block's foreground, or nothing
       * while its shell is in front. A pasting route reads this id, and `submit`
       * re-checks it as it writes, so a message goes only to a process that is
       * still there.
       */
      foregroundPid: async (paneId) => {
        const session = await sessionOf(paneId);
        const process = await client.process(session, paneId);
        if (process === undefined || shellInFront(process)) return undefined;
        return process.foreground?.pid;
      },
      // The pane surface's raw writer: literal bytes to the pane's foreground
      // process, no Enter and no key translation.
      sendText: async (paneId, text) => {
        const control = Array.from(text).find((character) => {
          const code = character.charCodeAt(0);
          return (code < 32 && character !== "\n") || code === 127;
        });
        if (control !== undefined) {
          throw new RexError(
            `cannot send text into Rex block ${paneId}: it carries control character ${JSON.stringify(control)}, which is a key press rather than text`,
            undefined,
          );
        }
        await client.write(await sessionOf(paneId), paneId, text);
      },
      /**
       * The terminal-focus report, as its own write: a TUI that ignores input
       * until its terminal has focus needs it before it takes the message. This
       * never focuses the human's window — that is `AgentView.focus`.
       */
      focusPane: async (paneId) => {
        await client.write(await sessionOf(paneId), paneId, "\u001b[I");
      },
      /**
       * The agent surface: the message and its Enter travel in order, and only
       * while an agent holds the foreground. A terminal whose shell is in front
       * hosts no agent, and one whose program is blocked is waiting on the human
       * — typing at either would run text as a command or answer a dialog.
       */
      promptAgent: async (paneId, message): Promise<DeliverOutcome> => {
        let session: string;
        try {
          session = await sessionOf(paneId);
        } catch (err) {
          return notSubmitted(
            `Rex could not find the block ${paneId} belongs to (${errorMessage(err)})`,
          );
        }
        let process;
        let records;
        try {
          process = await client.process(session, paneId);
          records = await client.programStatus(session, paneId);
        } catch (err) {
          return notSubmitted(
            `Rex could not read block ${paneId} (${errorMessage(err)})`,
          );
        }
        if (process === undefined) {
          return notSubmitted(`Rex block ${paneId} no longer exists`);
        }
        if (shellInFront(process)) {
          return notSubmitted(
            `block ${paneId} is at its shell prompt, not an agent`,
          );
        }
        const reported = newestReportOf(process.foreground, records ?? []);
        switch (reported?.state) {
          case "idle":
          case "working":
          case "done":
          case "error":
            break;
          case "blocked":
            return notSubmitted(
              `the agent in block ${paneId} is waiting on an approval`,
            );
          default:
            // A program that reports nothing could be sitting on an approval
            // dialog, so it is refused rather than typed at — the same refusal
            // herdr-app's agent surface makes.
            return notSubmitted(
              `the program in block ${paneId} reports no status, so an approval dialog cannot be ruled out`,
            );
        }
        try {
          await client.write(session, paneId, `${message}\r`);
          return { kind: "submitted" };
        } catch (err) {
          return notSubmitted(
            `Rex block ${paneId} did not take the message (${errorMessage(err)})`,
          );
        }
      },
      submit: async (paneId, text, pid, signal) => {
        if (
          !Number.isSafeInteger(pid) ||
          pid <= 0 ||
          Array.from(text).some((character) => {
            const code = character.charCodeAt(0);
            // LF is a newline in a TUI's composer, never its submit key (that is
            // CR). Escape is refused: terminal focus travels only through
            // `focusPane`. Refusing LF would make every multi-line message
            // undeliverable.
            return (code < 32 && code !== 0x0a) || code === 127;
          })
        ) {
          throw new RexError(
            "Cannot submit pane text with an invalid process id or control characters",
            undefined,
          );
        }
        const session = await sessionOf(paneId);
        const verify = async (): Promise<void> => {
          const process = await client.process(session, paneId);
          if (process === undefined) {
            throw new RexError(
              `Rex block ${paneId} is gone; refusing to submit into it`,
              "not_found",
            );
          }
          // Only the foreground process counts: the child (login) and the shell
          // it started are not agents, and accepting them would let a stale
          // launcher/shell pid pass the check after the agent has exited to its
          // prompt. Freebuff runs as a child of the launcher that holds the
          // terminal, so the reported pid is accepted when it is the foreground
          // process or one of its descendants.
          const foregroundPid = process.foreground?.pid;
          if (
            foregroundPid === undefined ||
            (pid !== foregroundPid && !isDescendantOrSelf(pid, foregroundPid))
          ) {
            throw new RexError(
              `Expected process ${pid} is not in Rex block ${paneId}'s foreground`,
              undefined,
            );
          }
        };
        signal.throwIfAborted();
        await verify();
        signal.throwIfAborted();
        await client.write(session, paneId, text);
        signal.throwIfAborted();
        await verify();
        signal.throwIfAborted();
        await client.write(session, paneId, "\r");
      },
      waitForVisibleOutput: async (paneId, output, timeoutMs) => {
        await waitForVisibleText(paneId, output, timeoutMs);
      },
      waitForOutput: async (paneId, output, timeoutMs) => {
        await waitForText(paneId, output, timeoutMs);
      },
    };
  }

  /**
   * Wait for `output` on the block's visible screen. Rex's inspected format is
   * the screen plus scrollback as one text grid, and a row is one line of it,
   * so the screen is the last `rows` lines: while a full-screen program draws,
   * the format is exactly the screen, and otherwise its last screenful is the
   * screen. The size is re-read before every poll, so a resize moves the window
   * with it.
   */
  async function waitForVisibleText(
    paneId: string,
    output: string,
    timeoutMs: number,
  ): Promise<void> {
    const session = await sessionOf(paneId);
    const seen = await poll(timeoutMs, async () => {
      const size = await client.size(session, paneId);
      const content = await client.format(session, paneId);
      if (size === undefined || content === undefined) return undefined;
      const screen =
        size.rows > 0
          ? content.split("\n").slice(-size.rows).join("\n")
          : content;
      return screen.includes(output) ? true : undefined;
    });
    if (seen !== true) {
      throw new RexError(
        `Rex block ${paneId} did not print "${output}" within ${timeoutMs}ms`,
        "timeout",
      );
    }
  }

  /** Wait for `output` anywhere in the block's terminal, scrollback included. */
  async function waitForText(
    paneId: string,
    output: string,
    timeoutMs: number,
  ): Promise<void> {
    const session = await sessionOf(paneId);
    const seen = await poll(timeoutMs, async () => {
      const content = await client.format(session, paneId);
      return content === undefined
        ? undefined
        : content.includes(output)
          ? true
          : undefined;
    });
    if (seen !== true) {
      throw new RexError(
        `Rex block ${paneId} did not print "${output}" within ${timeoutMs}ms`,
        "timeout",
      );
    }
  }

  function createRexPlacements(): PlacementCatalog {
    /** One record per block that carries this runtime's marker, with its layer as the group. */
    async function records(): Promise<readonly PlacementRecord[]> {
      const out: PlacementRecord[] = [];
      for (const session of await client.sessions()) {
        const view = await client.view(session.sessionId);
        const layerOf = new Map<string, string>();
        for (const window of view.windows) {
          for (const layer of window.layers) {
            for (const block of layer.blocks) {
              layerOf.set(block.blockId, layer.layerId);
            }
          }
        }
        for (const block of await client.blocks(session.sessionId)) {
          const name = titleOf(block.label);
          if (name === undefined) continue;
          const process = await client.process(
            session.sessionId,
            block.blockId,
          );
          const state = (await observationOf(session.sessionId, block.blockId))
            ?.state;
          out.push({
            name,
            state: state ?? "unknown",
            // A detached block sits in no layer, so it reports its own block as
            // its group: only the layer can be compared, and a block that left
            // one is in none.
            workspaceId: layerOf.get(block.blockId) ?? block.blockId,
            cwd: process?.foreground?.cwd,
            paneId: block.blockId,
          });
        }
      }
      return out;
    }

    return {
      multiplexer: REX,
      sharedWorkspaces: false,
      canonicalizePath: canonical,
      /**
       * The repository's checkouts, read from git. Rex neither knows nor records
       * that a terminal's directory is a checkout, so the Git plane is the source
       * of truth: every checkout comes back, with its branch, whether or not a
       * block sits in it, and no row names a workspace — a Rex layer associates
       * no checkout.
       */
      listWorktrees: async () => {
        const cwd = await repoCwd();
        const entries = await listGitWorktrees(pi, cwd);
        if (entries !== null) {
          return entries.map((entry) => ({
            path: canonical(entry.path),
            branch: entry.branch ?? undefined,
          }));
        }
        // A parent outside any repository has no checkouts to find, which is a
        // true empty list; git failing where it should have answered is not.
        if (!(await isGitRepo(pi, cwd))) return [];
        throw new RexError(
          `git could not list the worktrees of ${cwd}`,
          undefined,
        );
      },
      listPlacements: records,
      /** A block no session lists any more is gone, not unreadable. */
      observePane: async (paneId) => {
        const session = await findSession(paneId);
        return session === undefined
          ? undefined
          : await observationOf(session, paneId);
      },
    };
  }

  return {
    host: createRexHost(),
    view: createRexView(),
    pane: createRexPane(),
    placements: createRexPlacements(),
    multiplexer: REX,
    // opencode reports no status a Rex terminal can read, so this host steers it
    // through the pane surface `submit` re-checks.
    harnessLayers: [{ id: "opencode", layer: opencodePaneSteering() }],
  };
}

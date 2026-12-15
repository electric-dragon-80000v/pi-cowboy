/**
 * hc-host.ts — AgentHost + AgentView + PaneControl over herdr-core (`hc`).
 *
 * herdr-core runs terminals; Herdr Desktop's window arranges them in spaces.
 * A space belongs to a folder — a checkout, its tabs, the terminals in them —
 * so a placement that has a worktree is placed in that checkout's own space,
 * beside the chat that spawned it rather than beneath it, and a placement that
 * works in the parent's folder joins the space its parent is shown in. Without
 * a window to place it, a terminal is still started with `hc run` and filed
 * under the spawning terminal as its sub-agent, which is also how Herdr shows
 * a terminal it was not told about.
 *
 * A placement runs the account's own login shell, the one a Herdr Desktop
 * terminal opens, and the harness types its launcher into it, exactly as it
 * would into a herdr pane; the agent's status comes from its own OSC 7501
 * reports (pi sends them), read back through `hc get`.
 *
 * Built once per parent session, by the multiplexer registry.
 */

import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
  AgentHost,
  AgentHostRef,
  AgentView,
  DeliverOutcome,
  HostObservation,
  LiveAttempt,
  PlacementCatalog,
  PlacementRecord,
  PlacementWorktree,
  ViewRequest,
} from "../agents/agent-host.js";
import type { ExecutionRuntime } from "../agents/execution-runtime.js";
import { HERDR_APP, hcTerminalId } from "../host-multiplexer.js";
import { createLogger } from "../logger.js";
import { canonicalPath } from "../paths.js";
import {
  AGENT_NAME_INDEX_MAX,
  HERDR_AGENT_NAME_MAX_LENGTH,
  agentNameWithIndex,
  isTaskAgentName,
} from "../predicates.js";
import { errorMessage, sleep } from "../utils.js";
import { removeGitWorktree } from "./git/git-worktree.js";
import { opencodePaneSteering } from "./opencode-steering.js";
import {
  HcTerminals,
  shellInForeground,
  type HcTerminal,
  type ProcessGroupEntry,
} from "./herdr-app/hc-terminals.js";
import { AppError, HerdrApp, type AppSpace } from "./herdr-app/herdr-app.js";
import { HcError, HcTransport, hcErrorKind } from "./herdr-app/hc-transport.js";
import type { HcPane } from "./herdr-app/pane.js";

export type { HcPane };

const log = createLogger("hc-host");

/** The label every terminal this runtime starts carries, so `hc ls` finds them. */
const OWNER_LABEL = "cowboy";
const OWNER_VALUE = "1";
/** The agent identity the terminal was started for (its hc name, kept even if renamed). */
const AGENT_LABEL = "cowboy.agent";
/** The checkout an adopted placement works in, and its main checkout. */
const CHECKOUT_LABEL = "cowboy.checkout";
const REPO_LABEL = "cowboy.repo";
/** The branch the checkout was on at placement time, so listings report identity rather than deriving it. */
const BRANCH_LABEL = "cowboy.branch";
/**
 * The label Herdr writes on a terminal it shows in a space. A terminal that
 * carries it is shown in that space instead of beneath the terminal it was
 * started from, so it is also the placement's record of its own space.
 */
const SPACE_LABEL = "herdr.space";
/** The tab Herdr shows a terminal in; the placement's tab is what focus selects. */
const TAB_LABEL = "herdr.tab";
/**
 * Marker a placement's tab carries, the one the herdr multiplexer puts on a
 * pane and a tab: Herdr shows a tab's name in its space, so the marker is what
 * makes an agent's tab recognizable as this runtime's.
 */
const PLACEMENT_MARKER = "🐄";

/** A placement's title for the tab bar: the marker, then the title. */
function markedTitle(title: string): string {
  return title === "" ? PLACEMENT_MARKER : `${PLACEMENT_MARKER} ${title}`;
}

/**
 * The shell a placement runs: the account's own shell, from the environment
 * rather than a program this runtime picks, as a login shell so the user's rc
 * applies. Naming it keeps the placement's shell visible in `hc get`. The
 * shell is the one a launcher types into, so it must be the shell the user
 * works in. Undefined when the environment names none: hc then starts the
 * machine's own shell, as it does for a Desktop terminal.
 */
export function placementShellArgv(
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] | undefined {
  const shell = env.SHELL;
  return shell === undefined || shell === "" ? undefined : [shell, "-l"];
}

/** How long `start` watches for the agent to take the foreground before handing over (ms). */
const START_READY_TIMEOUT_MS = 15_000;
/** Attempts at typing a launch while the placement's shell is not in front yet. */
const START_ATTEMPTS = 8;
/** Delay before the next launch attempt, multiplied by the attempt (ms). */
const START_RETRY_DELAY_MS = 150;
/**
 * How long typing a shell command waits for the placement's shell to come back
 * in front (ms). A child the shell started — a staged launcher's probe, a
 * prompt helper — holds the foreground for a moment after it answered, and a
 * harness prepares by typing one line and then the next.
 */
const RUN_SHELL_WAIT_MS = 2_000;
/** Default budget for `waitUntilGone` (ms). */
const GONE_TIMEOUT_MS = 15_000;
/** Budget for a killed terminal to report finished before it is removed (ms). */
const KILL_SETTLE_TIMEOUT_MS = 5_000;
/** Budget for a second Enter to start the turn it submits (ms). */
const SUBMIT_REPAIR_TIMEOUT_MS = 5_000;
/** History lines `waitForOutput` searches. */
const OUTPUT_HISTORY_LINES = 200;

/** Tunables a test shortens; production uses the defaults. */
export interface HcRuntimeOptions {
  /** The platform the membership check reads process groups on. */
  readonly platform?: NodeJS.Platform;
  readonly pollIntervalMs?: number;
  /** How long a killed terminal has to finish before a close gives up. */
  readonly killSettleMs?: number;
  /** How many times a start waits for the placement's shell before refusing. */
  readonly startAttempts?: number;
  /** Delay before the next start attempt, multiplied by the attempt. */
  readonly startRetryDelayMs?: number;
  /** How long a typed shell command waits for the placement's shell to return. */
  readonly runShellWaitMs?: number;
  /** How long a second Enter waits for the turn it submits to start. */
  readonly submitRepairMs?: number;
}

type LiveTerminal = Extract<HcTerminal, { state: "live" }>;

/** Where an adopted placement's checkout lives, for releasing it with the placement. */
interface CheckoutCoordinates {
  readonly path: string;
  readonly repoCwd: string;
  readonly branch?: string;
}

/**
 * The hc name for an agent identity: hc allows 1-32 of `a-z 0-9 - _ .`,
 * starting with a letter or digit and not shaped like a terminal id (`t7`).
 * Branch-derived identities (`cow-<task>-<id>`) already qualify; a free-text
 * label is folded into that alphabet.
 */
export function hcTerminalName(identity: string): string {
  let name = identity
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, HERDR_AGENT_NAME_MAX_LENGTH)
    .replace(/-+$/, "");
  if (name === "" || /^t\d+[a-z]?$/.test(name)) {
    name = `cowboy-${name}`.slice(0, HERDR_AGENT_NAME_MAX_LENGTH);
  }
  return name;
}

/**
 * The names a placement may take, in order, numbered as herdr numbers its
 * spots: `<base>-1` up to `<base>-9`, with the bare base standing in for spot 1
 * only when no suffix fits the name limit.
 */
function spotNames(base: string): string[] {
  const names: string[] = [];
  for (let index = 1; index <= AGENT_NAME_INDEX_MAX; index++) {
    if (base.length + String(index).length + 1 > HERDR_AGENT_NAME_MAX_LENGTH) {
      if (index === 1) names.push(base);
      break;
    }
    names.push(agentNameWithIndex(base, index));
  }
  return names;
}

function quoteWord(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Whether a terminal is the one this runtime started for `ref`. */
function owns(terminal: HcTerminal, ref: AgentHostRef): boolean {
  return (
    terminal.labels[OWNER_LABEL] === OWNER_VALUE &&
    terminal.labels[AGENT_LABEL] === ref.name
  );
}

/**
 * A live terminal's agent state, or undefined when no agent runs there. The
 * root shell back in the foreground is an agent that has exited; a program
 * that reports no status is running but unreadable. A program's `error` is
 * passed on as the status it reported: it is a failed turn, not an unreadable
 * pane, and hc reported it.
 */
function observationOf(terminal: HcTerminal): HostObservation | undefined {
  if (terminal.state === "finished") return undefined;
  if (shellInForeground(terminal)) return undefined;
  switch (terminal.status) {
    case "idle":
    case "working":
    case "blocked":
    case "done":
    case "error":
      return { state: terminal.status };
    case null:
      return { state: "unknown" };
  }
}

/** The space a terminal is shown in, as Herdr labelled it. */
function spaceOf(terminal: HcTerminal): string | undefined {
  return terminal.labels[SPACE_LABEL];
}

/** The workspace a placement belongs to: its space, or the terminal itself when no window placed it. */
function workspaceOf(terminal: HcTerminal): string {
  return spaceOf(terminal) ?? terminal.address;
}

function checkoutOf(terminal: HcTerminal): CheckoutCoordinates | undefined {
  const { labels } = terminal;
  if (
    !Object.hasOwn(labels, CHECKOUT_LABEL) ||
    !Object.hasOwn(labels, REPO_LABEL)
  )
    return undefined;
  const branch = Object.hasOwn(labels, BRANCH_LABEL)
    ? labels[BRANCH_LABEL]
    : undefined;
  return {
    path: labels[CHECKOUT_LABEL],
    repoCwd: labels[REPO_LABEL],
    ...(branch === undefined || branch === "" ? {} : { branch }),
  };
}

function canonical(value: string): string {
  return canonicalPath(value) ?? path.resolve(value);
}

/** The hc surface every part of the runtime shares. */
class HcRuntimeCore {
  readonly terminals: HcTerminals;
  readonly app: HerdrApp;
  readonly platform: NodeJS.Platform;
  readonly pollIntervalMs: number;
  readonly killSettleMs: number;
  readonly startAttempts: number;
  readonly startRetryDelayMs: number;
  readonly runShellWaitMs: number;
  readonly submitRepairMs: number;

  constructor(
    readonly pi: ExtensionAPI,
    options: HcRuntimeOptions,
  ) {
    this.terminals = new HcTerminals(new HcTransport(pi));
    this.app = new HerdrApp(pi);
    this.platform = options.platform ?? process.platform;
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.killSettleMs = options.killSettleMs ?? KILL_SETTLE_TIMEOUT_MS;
    this.startAttempts = options.startAttempts ?? START_ATTEMPTS;
    this.startRetryDelayMs = options.startRetryDelayMs ?? START_RETRY_DELAY_MS;
    this.runShellWaitMs = options.runShellWaitMs ?? RUN_SHELL_WAIT_MS;
    this.submitRepairMs = options.submitRepairMs ?? SUBMIT_REPAIR_TIMEOUT_MS;
  }

  /** Poll until `probe` answers, or undefined once `timeoutMs` has passed. */
  async poll<T>(
    timeoutMs: number,
    probe: () => Promise<T | undefined>,
  ): Promise<T | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const answer = await probe();
      if (answer !== undefined) return answer;
      if (Date.now() >= deadline) return undefined;
      await sleep(this.pollIntervalMs);
    }
  }

  /** The live terminal a pane address names, or undefined when it is not live. */
  async liveTerminal(paneId: string): Promise<LiveTerminal | undefined> {
    const terminal = await this.terminals.get(paneId);
    return terminal?.state === "live" ? terminal : undefined;
  }

  /** Every terminal this runtime started, finished ones included, read in full. */
  async ownedTerminals(): Promise<HcTerminal[]> {
    const rows = await this.terminals.list({ [OWNER_LABEL]: OWNER_VALUE });
    const out: HcTerminal[] = [];
    for (const row of rows) {
      const terminal = await this.terminals.get(row.address);
      if (terminal !== undefined) out.push(terminal);
    }
    return out;
  }

  /**
   * Kill and remove a terminal; answers false when it is still live after the
   * settle window. Killing a finished terminal is a no-op and a terminal hc no
   * longer has is already gone, so this is idempotent.
   */
  async close(address: string): Promise<boolean> {
    await this.terminals.kill(address);
    const settled = await this.poll(this.killSettleMs, async () => {
      const terminal = await this.terminals.get(address);
      return terminal === undefined || terminal.state === "finished"
        ? true
        : undefined;
    });
    if (settled !== true) return false;
    await this.terminals.remove(address);
    return true;
  }
}

function createHcView(core: HcRuntimeCore): AgentView {
  return {
    // The herdr multiplexer focuses the placement's tab; herdr-app's
    // `tab.select` is that call. A placement with no tab was started without a
    // window to place it, so `agent.focus` is what can still show it.
    focus: async (ref) => {
      const what =
        ref.tabId === undefined ? `terminal ${ref.paneId}` : `tab ${ref.tabId}`;
      try {
        if (ref.tabId === undefined) await core.app.focusAgent(ref.paneId);
        else await core.app.selectTab(ref.tabId);
      } catch (err) {
        throw new HcError(
          `herdr-app could not show ${what}: ${errorMessage(err)}`,
          undefined,
        );
      }
    },
  };
}

function createHcHost(core: HcRuntimeCore): AgentHost {
  const { terminals, pi } = core;
  /** Checkouts adopted by this session's placements, by terminal address. */
  const checkouts = new Map<string, CheckoutCoordinates>();

  const observe = async (
    ref: AgentHostRef,
  ): Promise<HostObservation | undefined> => {
    const terminal = await terminals.get(ref.paneId);
    if (terminal === undefined || !owns(terminal, ref)) return undefined;
    return observationOf(terminal);
  };

  /**
   * Close the terminal `ref` names, when it is still the one this runtime
   * started. Answers whether the address is now free of a live terminal: one
   * that is not this agent's is left running and answers false.
   */
  const closeOwned = async (ref: AgentHostRef): Promise<boolean> => {
    const terminal = await terminals.get(ref.paneId);
    if (terminal === undefined) return true;
    if (!owns(terminal, ref)) return terminal.state === "finished";
    return core.close(ref.paneId);
  };

  /**
   * Whether another of this runtime's live terminals shares this placement's
   * workspace. A failed read answers yes: a sibling that cannot be ruled out is
   * not one a release may close the space under.
   *
   * The workspace is the comparison, as it is for the herdr multiplexer's
   * workspace, so two agents in one checkout's space are siblings. A terminal
   * started with no window to place it reports itself as its workspace, so only
   * a shared checkout tells that one's sibling apart.
   */
  const hasSiblingIn = async (
    ref: AgentHostRef,
    checkout: CheckoutCoordinates,
  ): Promise<boolean> => {
    try {
      const wanted = canonical(checkout.path);
      return (await core.ownedTerminals()).some((terminal) => {
        if (terminal.address === ref.paneId || terminal.state !== "live")
          return false;
        if (workspaceOf(terminal) === ref.workspaceId) return true;
        const sibling = checkoutOf(terminal);
        return sibling !== undefined && canonical(sibling.path) === wanted;
      });
    } catch {
      return true;
    }
  };

  /** The labels every placement carries, so `hc ls` finds it and cleanup can attribute it. */
  const labelsFor = (
    identity: string,
    request: ViewRequest,
  ): Record<string, string> => ({
    [OWNER_LABEL]: OWNER_VALUE,
    [AGENT_LABEL]: identity,
    ...(request.checkout === undefined
      ? {}
      : {
          [CHECKOUT_LABEL]: request.checkout.path,
          [REPO_LABEL]: request.checkout.repoCwd,
          [BRANCH_LABEL]: request.checkout.branch,
        }),
  });

  /**
   * The space this placement belongs in: the checkout's own, opened when the
   * worktree has none, or the space the spawning terminal is shown in for a
   * placement that works in the parent's folder. Undefined when the window
   * cannot place it — a closed window still runs terminals, it shows none.
   */
  const placementSpace = async (
    request: ViewRequest,
  ): Promise<AppSpace | undefined> => {
    let spaces: readonly AppSpace[];
    try {
      spaces = await core.app.ls();
    } catch (err) {
      // A window that cannot answer places nothing, and a terminal started
      // without one is still a placement: it is filed under the chat instead.
      log.debug("no window to place the agent in", {
        error: errorMessage(err),
      });
      return undefined;
    }
    if (request.checkout !== undefined) {
      const wanted = canonical(request.checkout.path);
      const existing = spaces.find(
        (space) =>
          space.folder !== undefined && canonical(space.folder) === wanted,
      );
      if (existing !== undefined) return existing;
      // A window that is there and refuses is not a window that is gone: the
      // spawn fails rather than quietly nesting beneath its chat.
      return await core.app.createSpace({
        name: request.checkout.branch,
        folder: request.checkout.path,
        tab: markedTitle(request.label),
      });
    }
    const current = hcTerminalId();
    if (current === undefined) return undefined;
    const terminal = await terminals.get(current);
    const spaceId = terminal === undefined ? undefined : spaceOf(terminal);
    if (spaceId === undefined) return undefined;
    return spaces.find((entry) => entry.id === spaceId);
  };

  /**
   * Whether an agent lives in the space, as the window counts one: a terminal
   * whose program reports a status is an agent, whoever started it. A live
   * placement of this runtime counts too — its status may not be up yet, and a
   * terminal left at its shell is still that placement's address, so adopting
   * it would re-label an agent that is not this launch's. The root terminal is
   * in use either way, so the next spot is a tab of its own. A failed read
   * answers yes, so a space that cannot be proven empty is never placed into.
   */
  const spaceHasAgent = async (space: AppSpace): Promise<boolean> => {
    if (
      space.tabs.some((tab) =>
        tab.terminals.some((terminal) => terminal.status !== null),
      )
    )
      return true;
    try {
      return (await core.ownedTerminals()).some(
        (terminal) =>
          terminal.state === "live" && spaceOf(terminal) === space.id,
      );
    } catch {
      return true;
    }
  };

  /**
   * Spaces whose root terminal this host has already placed an agent in. A spot
   * is taken before the agent is started, and an adopted root terminal carries
   * this runtime's labels only once that has happened, so two placements taken
   * back to back would otherwise both read the same root as free.
   */
  const claimedRoots = new Set<string>();

  /**
   * The space's root terminal: the first tab's, the one Herdr opened with the
   * space. Offered while no agent lives there and this host has not placed one
   * in it, so a space already open with nothing running in it is exactly the
   * case a launch adopts — Herdr keeps a space after its agent exits.
   */
  const claimRoot = async (
    space: AppSpace,
  ): Promise<
    | {
        readonly tabId: string;
        readonly address: string;
        readonly pane: string | undefined;
      }
    | undefined
  > => {
    if (claimedRoots.has(space.id)) return undefined;
    if (await spaceHasAgent(space)) return undefined;
    const rootTab = space.tabs.at(0);
    const tabId = rootTab?.id;
    const terminal = rootTab?.terminals.at(0);
    if (tabId === undefined || terminal === undefined) return undefined;
    claimedRoots.add(space.id);
    return { tabId, address: terminal.address, pane: terminal.pane };
  };

  /**
   * Name what Herdr shows for a placement — its pane and, when adopted, its tab.
   * Naming never fails the launch: the terminal is already placed, and a name
   * the window refuses leaves it unnamed rather than unplaced.
   */
  const namePlacement = async (rename: () => Promise<void>): Promise<void> => {
    try {
      await rename();
    } catch (err) {
      log.debug("placement not renamed", { error: errorMessage(err) });
    }
  };

  /**
   * Place the agent in its space, as the herdr multiplexer places it in a
   * worktree's workspace. Herdr creates the terminal there, so the placement is
   * a tab of the checkout's space, never a sub-agent beneath the chat that
   * spawned it: spot 1 takes the space's root terminal — the one Herdr opened
   * with the space, renamed for this placement — and every later spot is a tab
   * of its own. A placement in the parent's folder never takes a root terminal,
   * which belongs to the tab the chat is already in.
   */
  const hostInSpace = async (
    space: AppSpace,
    request: ViewRequest,
    cwd: string,
    identity: string,
  ): Promise<AgentHostRef> => {
    const spot =
      request.checkout === undefined ? undefined : await claimRoot(space);
    let address: string;
    let pane: string | undefined;
    let tabId: string;
    let paneCreated: boolean;
    if (spot !== undefined) {
      // The root terminal is Herdr's, so a failed launch leaves it rather than
      // closing it, exactly as an adopted pane is left.
      address = spot.address;
      pane = spot.pane;
      tabId = spot.tabId;
      paneCreated = false;
      // A tab Herdr opened with the space carries the branch, so it takes this
      // placement's title; a tab made for the placement is named at creation.
      await namePlacement(() =>
        core.app.renameTab(spot.tabId, markedTitle(request.label)),
      );
    } else {
      const tab = await core.app.createTab({
        space: space.id,
        name: markedTitle(request.label),
        folder: cwd,
      });
      const terminal = tab.terminals.at(0);
      if (terminal === undefined) {
        throw new AppError(
          `herdr-app made no terminal in a new tab of space ${space.id}`,
        );
      }
      address = terminal.address;
      pane = terminal.pane;
      tabId = tab.id;
      paneCreated = true;
    }
    if (pane !== undefined) {
      await namePlacement(() =>
        core.app.renamePane(pane, markedTitle(request.label)),
      );
    }
    await terminals.setLabels(address, labelsFor(identity, request));
    if (request.checkout !== undefined) {
      checkouts.set(address, {
        path: request.checkout.path,
        repoCwd: request.checkout.repoCwd,
        branch: request.checkout.branch,
      });
    }
    return {
      multiplexer: HERDR_APP,
      name: identity,
      paneId: address,
      tabId,
      workspaceId: space.id,
      paneCreated,
    };
  };

  /**
   * Close the space this association was placed in. Herdr closes a space whose
   * last tab closes, so a space that is already gone is nothing to report.
   */
  const closeSpace = async (
    ref: AgentHostRef,
    terminal: HcTerminal | undefined,
  ): Promise<void> => {
    const labelled = terminal === undefined ? undefined : spaceOf(terminal);
    const space =
      labelled ??
      (ref.workspaceId === ref.paneId ? undefined : ref.workspaceId);
    if (space === undefined) return;
    try {
      await core.app.closeSpace(space);
    } catch (err) {
      log.debug("space not closed", { space, error: errorMessage(err) });
    }
  };

  return {
    hostAt: async (request: ViewRequest): Promise<AgentHostRef> => {
      const cwd = request.checkout?.path ?? request.cwd;
      // The identity is what cleanup later names the agent by (its branch).
      const identity = request.name ?? request.label;
      const space = await placementSpace(request);
      if (space !== undefined) {
        return await hostInSpace(space, request, cwd, identity);
      }
      const parent = hcTerminalId();
      if (parent === undefined) {
        throw new HcError(
          "cannot place an agent: this process has no HC_TERMINAL_ID, so there is no herdr-core terminal to file it under",
          undefined,
        );
      }
      // Without a space to file it in, the terminal takes an hc name of its
      // own, so two chats in one repository keep separate child trees.
      const base = hcTerminalName(identity);
      const shell = placementShellArgv(process.env);
      for (const name of spotNames(base)) {
        let address: string;
        try {
          address = await terminals.run({
            name,
            cwd,
            parent,
            outliveParent: true,
            labels: labelsFor(identity, request),
            ...(shell === undefined ? {} : { argv: shell }),
          });
        } catch (err) {
          // hc keeps names unique among live terminals, so a taken name is
          // the next spot's turn rather than a failure.
          if (hcErrorKind(err) === "name_taken") continue;
          throw err;
        }
        if (request.checkout !== undefined) {
          checkouts.set(address, {
            path: request.checkout.path,
            repoCwd: request.checkout.repoCwd,
            branch: request.checkout.branch,
          });
        }
        return {
          multiplexer: HERDR_APP,
          name: identity,
          paneId: address,
          // Started without a window to place it, the terminal is the whole
          // placement and the only tenant of the id cleanup tears down.
          workspaceId: address,
          paneCreated: true,
        };
      }
      throw new HcError(
        `"${base}" has no free terminal name left (spots 1-${AGENT_NAME_INDEX_MAX}) — stop or clean one up before spawning another`,
        "name_taken",
      );
    },

    start: async (ref, options) => {
      // A placement's shell is not always in front when the launch arrives:
      // `prepare` types a proof into the pane, and a shell coming up forks for
      // its own startup. herdr answers this by refusing a start into a pane
      // that is not an available shell and letting pi-cowboy retry that as
      // transient; hc has no start of its own, so the same wait is here.
      let busy: LiveTerminal | undefined;
      for (let attempt = 1; ; attempt++) {
        const terminal = await core.liveTerminal(ref.paneId);
        if (terminal === undefined || !owns(terminal, ref)) {
          throw new HcError(
            `cannot start ${options.name}: terminal ${ref.paneId} is not this agent's placement any more`,
            "not_found",
          );
        }
        if (shellInForeground(terminal)) break;
        busy = terminal;
        if (attempt >= core.startAttempts) {
          throw new HcError(
            `cannot start ${options.name}: terminal ${ref.paneId} is already running ${busy.foreground?.name ?? "a program"}`,
            undefined,
          );
        }
        await sleep(attempt * core.startRetryDelayMs);
      }
      // The kind is the command typed into the placement's shell, so a
      // harness's launcher function (installed by `prepare` under that name)
      // resolves it ahead of any binary on PATH.
      await terminals.send(
        ref.paneId,
        [options.agentMultiplexerKind, ...options.piArgs]
          .map(quoteWord)
          .join(" "),
      );
      // Returns once the agent holds the foreground. A slow boot is not a
      // failed one: retrying would start a second agent, so a launch that has
      // not shown itself within the budget is left to the supervisor.
      const started = await core.poll(START_READY_TIMEOUT_MS, async () => {
        const now = await terminals.get(ref.paneId);
        if (now === undefined || now.state === "finished") return "ended";
        return shellInForeground(now) ? undefined : "running";
      });
      if (started === "ended") {
        throw new HcError(
          `terminal ${ref.paneId} ended while ${options.name} was starting`,
          "finished",
        );
      }
      if (started === undefined) {
        log.debug("agent not yet in the foreground", { paneId: ref.paneId });
      }
    },

    observe,

    waitUntilGone: async (ref, options) => {
      const gone = await core.poll(
        options?.timeoutMs ?? GONE_TIMEOUT_MS,
        async () => {
          try {
            return (await observe(ref)) === undefined ? true : undefined;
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
          return ref.paneCreated ? await closeOwned(ref) : true;
        }
        const terminal = await terminals.get(ref.paneId);
        const checkout =
          checkouts.get(ref.paneId) ??
          (terminal !== undefined && owns(terminal, ref)
            ? checkoutOf(terminal)
            : undefined);
        if (checkout === undefined) {
          log.debug("no checkout recorded for placement", {
            paneId: ref.paneId,
          });
          return false;
        }
        if (await hasSiblingIn(ref, checkout)) return false;
        if (!(await closeOwned(ref))) return false;
        await removeGitWorktree(pi, checkout.repoCwd, checkout.path);
        if (fs.existsSync(checkout.path)) return false;
        checkouts.delete(ref.paneId);
        await closeSpace(ref, terminal);
        return true;
      } catch (err) {
        log.debug("release failed", {
          paneId: ref.paneId,
          scope,
          error: errorMessage(err),
        });
        return false;
      }
    },

    isAttached: async (worktreePath, opts) => {
      const wanted = canonical(worktreePath);
      const wantedRepo =
        opts?.repoCwd === undefined ? undefined : canonical(opts.repoCwd);
      const workedIn = (await core.ownedTerminals()).some((terminal) => {
        if (terminal.state !== "live") return false;
        const checkout = checkoutOf(terminal);
        if (checkout === undefined) return false;
        if (
          wantedRepo !== undefined &&
          canonical(checkout.repoCwd) !== wantedRepo
        )
          return false;
        return canonical(checkout.path) === wanted;
      });
      if (workedIn) return true;
      // A space keeps a checkout on screen after its agent has gone, and the
      // branch is still checked out under it. A folder that is gone holds
      // nothing, whatever a space still remembers about it.
      if (!fs.existsSync(worktreePath)) return false;
      try {
        return (await core.app.ls()).some(
          (space) =>
            space.folder !== undefined && canonical(space.folder) === wanted,
        );
      } catch {
        return false;
      }
    },

    findAttempts: async (taskSlug): Promise<LiveAttempt[]> => {
      let rows;
      try {
        rows = await terminals.list({ [OWNER_LABEL]: OWNER_VALUE });
      } catch {
        return [];
      }
      const attempts: LiveAttempt[] = [];
      for (const row of rows) {
        if (row.state !== "live") continue;
        if (row.name !== undefined && isTaskAgentName(row.name, taskSlug)) {
          attempts.push({ name: row.name });
          continue;
        }
        const base = path.basename(row.cwd);
        if (isTaskAgentName(base, taskSlug)) attempts.push({ name: base });
      }
      return attempts;
    },
  };
}

/**
 * The key name that writes one character without Enter, or undefined when
 * herdr-core has no key for it. Letters shift, digits and unshifted
 * punctuation type literally, and control bytes travel as ctrl names or
 * named keys; everything else (shifted symbols, DEL, RS/US, non-ASCII)
 * has no key and is refused rather than mistyped.
 */
function sendTextKey(character: string): string | undefined {
  const code = character.charCodeAt(0);
  if (code >= 0x61 && code <= 0x7a) return character;
  if (code >= 0x41 && code <= 0x5a) return `shift+${character.toLowerCase()}`;
  if (code >= 0x30 && code <= 0x39) return character;
  switch (character) {
    case " ":
      return "space";
    case "\t":
      return "tab";
    case "\n":
      return "ctrl+j";
    case "\r":
      return "enter";
    case "\x00":
      return "ctrl+space";
    case "-":
    case "=":
    case "[":
    case "]":
    case ";":
    case "'":
    case "/":
    case "`":
    case "\\":
    case ",":
    case ".":
      return character;
    case "\x1c":
      return "ctrl+\\";
    case "\x1d":
      return "ctrl+]";
    default:
      break;
  }
  if (code >= 0x01 && code <= 0x1a)
    return `ctrl+${String.fromCharCode(code + 0x60)}`;
  return undefined;
}

/**
 * Map literal text to one `hc keys` name per character. Throws naming the
 * refused code points before anything is written, so a `sendText` never
 * lands half-typed.
 */
function textToKeys(paneId: string, text: string): string[] {
  const keys: string[] = [];
  const refused: string[] = [];
  for (const character of text) {
    const key = sendTextKey(character);
    if (key === undefined) {
      const point = character
        .codePointAt(0)!
        .toString(16)
        .toUpperCase()
        .padStart(4, "0");
      refused.push(`U+${point} ${JSON.stringify(character)}`);
    } else {
      keys.push(key);
    }
  }
  if (refused.length > 0) {
    throw new HcError(
      `cannot submit text to terminal ${paneId}: herdr-core has no keys for ${refused.join(", ")}`,
      undefined,
    );
  }
  return keys;
}

function notSubmitted(detail: string): DeliverOutcome {
  return { kind: "not-submitted", detail: `${detail}; nothing was submitted.` };
}

/**
 * Whether `pid` is a member of the terminal's foreground process group. hc
 * names only the group's leader, so a nested agent — a launcher's child, its
 * grandchildren — is never the reported pid; membership is read
 * from the core machine's own process table, where the leader's pid is the
 * group's id. Refuses (throws) when the answer is no or cannot be read: an
 * unverifiable foreground is never typed into.
 */
async function confirmForegroundMember(
  terminals: HcTerminals,
  terminal: LiveTerminal,
  paneId: string,
  pid: number,
  platform: NodeJS.Platform,
): Promise<void> {
  const leader = terminal.foreground?.pid;
  if (leader === undefined || leader === terminal.pid) {
    throw new HcError(
      `Expected process ${pid} is not in pane ${paneId}'s foreground`,
      undefined,
    );
  }
  if (platform === "win32") {
    throw new HcError(
      `cannot confirm process ${pid} is in terminal ${paneId}'s foreground on Windows (no POSIX process groups); refusing to submit`,
      undefined,
    );
  }
  let groups: readonly ProcessGroupEntry[];
  try {
    groups = await terminals.processGroups();
  } catch (err) {
    throw new HcError(
      `cannot confirm process ${pid} is in terminal ${paneId}'s foreground (${errorMessage(err)}); refusing to submit`,
      undefined,
    );
  }
  if (!groups.some((entry) => entry.pid === pid && entry.pgid === leader)) {
    throw new HcError(
      `Expected process ${pid} is not in pane ${paneId}'s foreground`,
      undefined,
    );
  }
}

/**
 * Press Enter once at an agent that took a message but never reported a turn,
 * and wait for the program's own status to confirm the message started. The
 * TUI sends that same keystroke after writing its text; hc types text and
 * Enter together, so an Enter the program dropped leaves the text in its
 * composer with no second chance. Nothing is pressed at a shell prompt, at a
 * program reporting no status, or at one waiting on an approval, where Enter
 * would answer the dialog instead.
 */
async function pressEnterForLostSubmit(
  core: HcRuntimeCore,
  paneId: string,
  timeoutMs: number,
): Promise<DeliverOutcome> {
  let terminal: LiveTerminal | undefined;
  try {
    terminal = await core.liveTerminal(paneId);
  } catch (err) {
    return {
      kind: "not-submitted",
      detail: `no second Enter was pressed because the terminal could not be read (${errorMessage(err)})`,
    };
  }
  if (terminal === undefined) {
    return {
      kind: "not-submitted",
      detail:
        "no second Enter was pressed because the terminal is no longer live",
    };
  }
  // The turn can start after hc's own wait for it has ended.
  if (terminal.status === "working") return { kind: "submitted" };
  if (shellInForeground(terminal)) {
    return {
      kind: "not-submitted",
      detail: "no second Enter was pressed because the shell is in front",
    };
  }
  if (terminal.status === null) {
    return {
      kind: "not-submitted",
      detail:
        "no second Enter was pressed because the program reports no status",
    };
  }
  if (terminal.status === "blocked") {
    return {
      kind: "not-submitted",
      detail:
        "no second Enter was pressed because the agent is waiting on an approval",
    };
  }
  try {
    await core.terminals.keys(paneId, ["enter"]);
    const started = await core.poll(timeoutMs, async () => {
      const now = await core.liveTerminal(paneId);
      return now?.status === "working" ? true : undefined;
    });
    if (started === true) return { kind: "submitted" };
  } catch (err) {
    return {
      kind: "not-submitted",
      detail: `a second Enter failed (${errorMessage(err)})`,
    };
  }
  return {
    kind: "not-submitted",
    detail:
      "a second Enter was pressed and the program still did not report working",
  };
}

function createHcPane(core: HcRuntimeCore): HcPane {
  const { terminals } = core;
  /** Panes whose harness asked for a terminal focus report before its next message. */
  const wantsFocus = new Set<string>();

  const waitFor = async (
    paneId: string,
    output: string,
    lines: number,
    timeoutMs: number,
  ): Promise<void> => {
    const seen = await core.poll(timeoutMs, async () =>
      (await terminals.read(paneId, lines)).includes(output) ? true : undefined,
    );
    if (seen !== true) {
      throw new HcError(
        `terminal ${paneId} did not print "${output}" within ${timeoutMs}ms`,
        "timeout",
      );
    }
  };

  return {
    kind: HERDR_APP,
    // Shell typing is only for the placement's own prompt: a command typed
    // while an agent holds the foreground would arrive as a chat message. A
    // child the shell just started is not that agent — it holds the foreground
    // for a moment after it answers — so the prompt is given time to come back
    // before typing is refused.
    run: async (paneId, command) => {
      const terminal = await core.liveTerminal(paneId);
      if (terminal === undefined) {
        throw new HcError(`terminal ${paneId} is not live`, "not_found");
      }
      if (!shellInForeground(terminal)) {
        let busy = terminal;
        const prompt = await core.poll(core.runShellWaitMs, async () => {
          const now = await core.liveTerminal(paneId);
          if (now === undefined) {
            throw new HcError(`terminal ${paneId} is not live`, "not_found");
          }
          if (shellInForeground(now)) return now;
          busy = now;
          return undefined;
        });
        if (prompt === undefined) {
          throw new HcError(
            `refusing to type a shell command into terminal ${paneId}: ${busy.foreground?.name ?? "a program"} holds its foreground`,
            undefined,
          );
        }
      }
      await terminals.send(paneId, command);
    },
    // A harness's exit keys belong to its TUI. With the shell back in front
    // there is no agent to press them at, and pressing ctrl+d there would end
    // the placement's shell instead.
    sendKeys: async (paneId, keys) => {
      const terminal = await core.liveTerminal(paneId);
      if (terminal === undefined || shellInForeground(terminal)) return;
      await terminals.keys(paneId, keys);
    },
    // Delivered only to an agent that says what it is doing. The shell in
    // front, a program that reports no status, or one waiting on an approval
    // is refused before anything is typed; idle and working are re-checked by
    // hc itself (`--if`) in the same call that types, so a status change in
    // between refuses rather than lands.
    promptAgent: async (paneId, message): Promise<DeliverOutcome> => {
      let terminal: LiveTerminal | undefined;
      try {
        terminal = await core.liveTerminal(paneId);
      } catch (err) {
        return notSubmitted(
          `herdr-core could not read terminal ${paneId} (${errorMessage(err)})`,
        );
      }
      if (terminal === undefined) {
        return notSubmitted(`terminal ${paneId} is not live`);
      }
      if (shellInForeground(terminal)) {
        return notSubmitted(
          `terminal ${paneId} is at its shell prompt, not an agent`,
        );
      }
      switch (terminal.status) {
        case null:
          return notSubmitted(
            `the program in terminal ${paneId} reports no status, so an approval dialog cannot be ruled out`,
          );
        case "blocked":
          return notSubmitted(
            `the agent in terminal ${paneId} is waiting on an approval`,
          );
        case "idle":
        case "working":
        case "done":
        case "error":
          break;
      }
      // done and error are turn ends hc's `--if` cannot name; between them
      // and idle the agent is waiting for input, and hc still refuses blocked.
      const onlyIf = terminal.status === "working" ? "working" : "idle";
      const precondition =
        terminal.status === "idle" || terminal.status === "working"
          ? onlyIf
          : undefined;
      try {
        const sent = await terminals.send(paneId, message, precondition);
        // hc reports whether the program went `working` within a few seconds of
        // the text going in, which is the program's own word that it took the
        // message. A steer into an agent already working joins the turn in
        // flight, so no transition is expected and none can be read.
        if (terminal.status === "working" || sent.started !== false) {
          return { kind: "submitted" };
        }
        // hc typed the text and the Enter as one paste; a program that took
        // the text and lost the Enter leaves it in its composer. One more
        // Enter, then the program's own status decides.
        const repaired = await pressEnterForLostSubmit(
          core,
          paneId,
          core.submitRepairMs,
        );
        if (repaired.kind === "submitted") return repaired;
        return {
          kind: "not-submitted",
          detail: `terminal ${paneId} took the text but its program never reported working (status ${sent.status ?? "none"}, turn ${sent.turn}): ${repaired.detail}.`,
        };
      } catch (err) {
        const kind = hcErrorKind(err);
        return notSubmitted(
          `the agent's terminal did not take the message (${kind === undefined ? "" : `${kind}: `}${errorMessage(err)})`,
        );
      }
    },
    // The terminal focus report, for harnesses that asked for one. herdr-core
    // cannot write the report alone: its only write pastes and presses Enter,
    // and an Enter on an empty composer can take a suggestion. The request is
    // kept until the next `submit`, which writes the report with the message.
    focusPane: async (paneId) => {
      wantsFocus.add(paneId);
    },
    // Raw bytes without Enter, composed from key names: hc's `send` always
    // submits, and only `keys` writes without it. Every character maps to
    // one key up front, so an unmappable one fails before anything is
    // written. Shift is letters-only on herdr-core, so shifted symbols,
    // non-ASCII, and the bytes with no key at all are refused, never
    // mistyped. Control bytes travel as themselves and the pane's own line
    // discipline interprets them, exactly as with the TUI's raw write.
    sendText: async (paneId, text) => {
      if (text === "") return;
      if (text.includes("\u001b"))
        throw new HcError(
          `cannot send an escape sequence to terminal ${paneId}: herdr-core types key names, not bytes`,
          undefined,
        );
      await terminals.keys(paneId, textToKeys(paneId, text));
    },
    // The program a write would reach: the terminal's foreground, or nothing
    // while the shell that started it is in front. `submit` re-checks the id as
    // it writes, so a message goes only to a process that is still there.
    foregroundPid: async (paneId) => {
      const terminal = await core.liveTerminal(paneId);
      if (terminal === undefined || shellInForeground(terminal)) {
        return undefined;
      }
      return terminal.foreground?.pid;
    },
    // The pane surface's one write: the text is bytes, the Enter is the key
    // that commits them. hc's `send` types both as one ordered call (paste
    // plus Enter): the paste carries the full alphabet — quotes, underscore,
    // shifted symbols — that `hc keys` has no names for, and a live probe
    // shows the `ESC` of a focus report survives the paste. The harness
    // sends that report in its own `sendText` write first, so the body here
    // travels clean. Unlike the TUI's `send-text`, gap, re-verify,
    // `send-keys enter` split there is no second check point after the text;
    // the foreground check is best-effort, never atomic with the write.
    // hc names only the foreground group's leader, so a nested agent passes
    // by group membership (its pid shares the leader's pgid in the core
    // machine's process table), exactly the TUI's `foreground_processes` check.
    // A program that ignores keys while its pane is unfocused takes the paste
    // and drops the Enter. A harness that needs a focus report asks for it with
    // `focusPane`; this write sends the report after the message paste, outside
    // it, so the Enter arrives while the pane is focused.
    submit: async (paneId, text, pid, signal) => {
      if (
        !Number.isSafeInteger(pid) ||
        pid <= 0 ||
        Array.from(text).some((character) => {
          const code = character.charCodeAt(0);
          // LF is a newline in a TUI's composer, never its submit key (that is CR).
          // Escape is refused: a control byte in the text is a key press, and
          // a message must not carry one.
          return (code < 32 && code !== 0x0a) || code === 127;
        })
      ) {
        throw new HcError(
          "Cannot submit pane text with an invalid process id or control characters",
          undefined,
        );
      }
      signal.throwIfAborted();
      const terminal = await core.liveTerminal(paneId);
      if (terminal === undefined) {
        throw new HcError(`terminal ${paneId} is not live`, "not_found");
      }
      if (terminal.foreground?.pid !== pid) {
        await confirmForegroundMember(
          terminals,
          terminal,
          paneId,
          pid,
          core.platform,
        );
      }
      signal.throwIfAborted();
      // Paste, not key events: only the paste carries the full alphabet.
      // When the harness asked for focus, the report follows the message in
      // one write; the fused Enter commits it while the pane is focused. An
      // empty message cannot use that write: its paste would be empty.
      const focus = wantsFocus.delete(paneId);
      if (focus && text !== "") {
        await terminals.sendWithFocus(paneId, text);
      } else {
        await terminals.send(paneId, text);
      }
    },
    waitForVisibleOutput: async (paneId, output, timeoutMs) => {
      await waitFor(paneId, output, 0, timeoutMs);
      // The marker can appear while the program is still rendering (model
      // loading, status reports). Wait for the visible screen to stop
      // changing before returning, so a submit that follows does not race
      // a settle guard or a foreground that has not stabilised yet.
      const deadline = Date.now() + Math.min(timeoutMs, 5000);
      let last = await terminals.read(paneId, 0);
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        const now = await terminals.read(paneId, 0);
        if (now === last) return;
        last = now;
      }
    },
    waitForOutput: (paneId, output, timeoutMs) =>
      waitFor(paneId, output, OUTPUT_HISTORY_LINES, timeoutMs),
  };
}

/**
 * herdr-core's placements: the terminals this runtime started. Each is placed in
 * its checkout's space, which is the workspace it reports; a terminal started
 * without a window to place it reports its own address.
 */
function createHcPlacements(core: HcRuntimeCore): PlacementCatalog {
  return {
    multiplexer: HERDR_APP,
    sharedWorkspaces: true,
    canonicalizePath: canonical,
    listWorktrees: async (): Promise<PlacementWorktree[]> => {
      const seen = new Map<string, PlacementWorktree>();
      for (const terminal of await core.ownedTerminals()) {
        const checkout = checkoutOf(terminal);
        if (checkout === undefined) continue;
        const canonicalCheckout = canonical(checkout.path);
        if (!seen.has(canonicalCheckout)) {
          seen.set(canonicalCheckout, {
            path: canonicalCheckout,
            branch: checkout.branch ?? path.basename(checkout.path),
            workspaceId: workspaceOf(terminal),
          });
        }
      }
      return [...seen.values()];
    },
    listPlacements: async (): Promise<PlacementRecord[]> =>
      (await core.ownedTerminals()).flatMap((terminal) => {
        const observation = observationOf(terminal);
        if (observation === undefined) return [];
        return [
          {
            name: terminal.labels[AGENT_LABEL] ?? terminal.name,
            state: observation.state,
            workspaceId: workspaceOf(terminal),
            tabId: terminal.labels[TAB_LABEL],
            cwd: terminal.cwd,
            paneId: terminal.address,
          },
        ];
      }),
    observePane: async (paneId) => {
      const terminal = await core.terminals.get(paneId);
      return terminal === undefined ? undefined : observationOf(terminal);
    },
  };
}

export function createHcRuntime(
  pi: ExtensionAPI,
  options: HcRuntimeOptions = {},
): ExecutionRuntime {
  const core = new HcRuntimeCore(pi, options);
  return {
    host: createHcHost(core),
    view: createHcView(core),
    pane: createHcPane(core),
    placements: createHcPlacements(core),
    multiplexer: HERDR_APP,
    // opencode reports no status an hc terminal can read, so this host steers it
    // through the pane surface the submit path re-checks.
    harnessLayers: [{ id: "opencode", layer: opencodePaneSteering() }],
  };
}

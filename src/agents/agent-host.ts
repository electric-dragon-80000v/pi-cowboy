/**
 * agent-host.ts — execution-multiplexer contracts (types only).
 * AgentHost: hostAt/start/observe/waitUntilGone/release/isAttached/findAttempts.
 * AgentView: placement presentation (focus).
 * PaneControl: the pane-side surface a harness prepares, stops and steers through.
 * PlacementCatalog: the multiplexer's own view of the placements it owns (discovery,
 * observation, path spelling) — the multiplexer vocabulary cleanup and status read.
 * HerdrHostRef/AgentHostRef: host address. CheckoutBinding/ViewRequest: placement input.
 * DeliverOutcome: what a prompt submission did. HostObservation: live agent state.
 * LiveAttempt: conflict identity for dedup. The assembled runtime (host, view,
 * pane, placements) is execution-runtime.ts.
 */

import type { HostMultiplexer } from "../host-multiplexer.js";

/**
 * Which multiplexer an address belongs to. The host multiplexers (see host-multiplexer.ts)
 * are the built-in ones and autocomplete; any other string names a multiplexer a
 * plugin registered, so the vocabulary stays open.
 */
export type AgentMultiplexer = HostMultiplexer | (string & {});

/** A host address as herdr models it: one pi process in one pane of one tab of one workspace. */
interface HerdrHostRef {
  readonly multiplexer: AgentMultiplexer;
  /** Stable agent identity (herdr: agent name). The tab title may differ. */
  readonly name: string;
  readonly paneId: string;
  /** Hosting tab when known; absent on registry-reconstructed addresses (release/observe use pane + workspace). */
  readonly tabId?: string;
  readonly workspaceId: string;
  /** False for adopted worktree placements: failed-launch cleanup must not close them. */
  readonly paneCreated: boolean;
}

/** What the domain types against; only the herdr impl names the variant. */
export type AgentHostRef = HerdrHostRef;

/** What a submit to a run's agent did. `submitted` is the only state a steer acts on. */
export type DeliverOutcome =
  /** The text and the submission keypress both reached the agent. */
  | { kind: "submitted" }
  /**
   * The agent did not take the message, and `detail` says why — the pane hosts
   * no agent, the agent is waiting on an approval, herdr was unreachable. Nothing
   * was submitted.
   */
  | { kind: "not-submitted"; detail: string };

/** Only pane placement exists today. */
type PlacementUnit = "pane";

/** Checkout for a placement to attach to; the multiplexer registers it, git owns it. */
export interface CheckoutBinding {
  /** Worktree checkout path (the placement's cwd). */
  path: string;
  /** Main checkout — herdr requires this for `worktree open`. */
  repoCwd: string;
  /** Branch the checkout is on (`<prefix><task>-<id>`). */
  branch: string;
}

export interface ViewRequest {
  readonly unit: PlacementUnit;
  readonly cwd: string;
  /** Human-facing placement title; a herdr tab's label carries the spawn marker in front of it, and it names the agent when the request names none. */
  readonly label: string;
  /** Stable agent identity; defaults to label, diverges on the fresh-tab path (pretty tab title, branch-derived agent name). */
  readonly name?: string;
  readonly checkout?: CheckoutBinding;
}

/** Presentation of a live host. Unit-specific by nature (pane focus is neighbor-relative; tab focus is by id). */
export interface AgentView {
  focus(ref: AgentHostRef): Promise<void>;
}

/**
 * The pane-side surface a harness prepares and stops through. A harness that
 * must type into its pane — installing a launcher, proving staged state is
 * live, pressing its TUI's exit keys — reaches the pane here, never through the
 * multiplexer's own client, so the same harness runs under any multiplexer that
 * offers this surface.
 */
export interface PaneControl {
  /** How the pane is addressed; the multiplexer's own vocabulary (herdr for the built-in multiplexer). */
  readonly kind: string;
  /**
   * Type one command into the pane. Fire-and-forget by contract: a multiplexer
   * returns before the shell has evaluated the line, so a caller proves what it
   * typed rather than trusting this call (see pane-launcher.ts).
   */
  run(paneId: string, command: string): Promise<void>;
  /**
   * Press logical keys, in order, into the pane's agent. The names are the
   * multiplexer's key vocabulary (`ctrl+c`, `ctrl+d`); a multiplexer validates
   * every name before writing any bytes, so an unsupported key fails without
   * partial input. The pane's foreground process must be the agent: a harness
   * uses this for its TUI's own keybindings, never to run a command.
   */
  sendKeys(paneId: string, keys: readonly string[]): Promise<void>;
  /**
   * The pid a write would reach: the pane's foreground program, or undefined
   * while the pane's shell is in front. `submit` takes the id it is about to
   * write to, and a harness that steers through `submit` reads it here first.
   * Absent when the multiplexer cannot name the program in front.
   */
  foregroundPid?(paneId: string): Promise<number | undefined>;
  /**
   * Submit a message to the agent the multiplexer recognizes in this pane. The
   * agent surface, not the pane surface: a target that hosts no agent, or one
   * waiting on an approval, is refused rather than typed at, and the text and
   * its submission travel as one ordered call. Absent when the multiplexer has
   * no agent surface to offer, so a harness reports the gap instead of typing
   * into whatever the pane's foreground happens to be.
   */
  promptAgent?(paneId: string, message: string): Promise<DeliverOutcome>;
  /**
   * Write literal text into the pane's foreground process, with no Enter and no
   * key translation. Escape is refused: terminal focus travels only through
   * `focusPane`, never fused with the message here, since the focus transition
   * would discard the message.
   */
  sendText?(paneId: string, text: string): Promise<void>;
  /**
   * Tell the pane's foreground process its terminal has focus. A TUI that
   * ignores keys until it is told so needs the focus report (`\u001b[I`)
   * before it takes input; the multiplexer owns those bytes, in their own
   * write, so a harness never composes the sequence itself. Fusing the report
   * with the message lets the focus transition discard the message, so a
   * caller reports focus first and writes the message after.
   *
   * This is not `AgentView.focus`: that focuses the tab in the human's window,
   * stealing it. This writes only to the pane, and is safe while the user is
   * elsewhere. Absent when the multiplexer has no focus report to offer.
   */
  focusPane?(paneId: string): Promise<void>;
  /**
   * Submit literal text and Enter into the pane, only while `pid` is among the
   * pane's foreground processes. The pane surface's one write: the text is bytes,
   * the Enter is the key that commits them, and the two travel in order, so a
   * message is never typed into a pane that has already moved on.
   *
   * A line feed is allowed into the text: it is a newline in a TUI's composer,
   * so a multi-line message is one message. Escape is refused: terminal focus
   * travels only through `focusPane`. Every other control character is refused,
   * so one message cannot smuggle in a second submit or a ctrl key.
   *
   * The process check is best-effort, not atomic with the write.
   */
  submit?(
    paneId: string,
    text: string,
    pid: number,
    signal: AbortSignal,
  ): Promise<void>;
  /** Wait for text in the currently visible pane, not historical scrollback. */
  waitForVisibleOutput?(
    paneId: string,
    output: string,
    timeoutMs: number,
  ): Promise<void>;
  /** Resolve once the pane's output comes to contain `output`, or reject when the budget elapses. */
  waitForOutput(
    paneId: string,
    output: string,
    timeoutMs: number,
  ): Promise<void>;
}

export interface HostObservation {
  /**
   * What the hosted process is doing, in the multiplexer's own vocabulary.
   * `error` is a turn that ended in failure, not the run's outcome: only the
   * settle path records an outcome, and an errored turn leaves its process in
   * the pane, where a later turn can still write the report. `unknown` is a pane
   * the multiplexer cannot read — never evidence of anything. `unparseable` is
   * a word the multiplexer did report but this client has no meaning for: also
   * unreadable, but the record carried an answer.
   */
  readonly state:
    | "idle"
    | "working"
    | "blocked"
    | "done"
    | "error"
    | "unknown"
    | "unparseable";
}

/* ── Placement discovery (the multiplexer's own view of what it owns) ──────────── */

/**
 * A checkout the multiplexer knows about, as the multiplexer reports it (herdr: one
 * `worktree list` row). `path` is already canonicalized the way this multiplexer
 * spells its placements, so a caller compares it through
 * `PlacementCatalog.canonicalizePath`.
 */
export interface PlacementWorktree {
  readonly path: string;
  /** The multiplexer's label for the checkout, when it reported one. */
  readonly label?: string;
  /** The branch the checkout carries, when the multiplexer reported it. */
  readonly branch?: string;
  /** Workspace hosting the checkout's tab; absent when the checkout is not open. */
  readonly workspaceId?: string;
}

/**
 * A placement the multiplexer started, as the multiplexer reports it (herdr: one `agent list`
 * record). Nameless records are included: herdr 0.8.x usually drops the name,
 * and `cwd` is then the durable link from a record back to its checkout.
 */
export interface PlacementRecord {
  readonly name?: string;
  readonly state: HostObservation["state"];
  readonly workspaceId?: string;
  readonly tabId?: string;
  /** The placement's working directory, when the multiplexer reports one. */
  readonly cwd?: string;
  readonly paneId: string;
}

/**
 * The multiplexer's own view of the placements it owns: what exists, how one is read
 * back by pane, and how this multiplexer spells a path. Every method here is multiplexer
 * vocabulary — that is exactly why it belongs to the multiplexer and not to the
 * git/filesystem plane, so a session's cleanup and status paths read the
 * placements of the multiplexer it is actually running rather than a multiplexer the
 * extension picked on their behalf.
 */
export interface PlacementCatalog {
  /** The multiplexer these placements belong to; the value a persisted address records. */
  readonly multiplexer: AgentMultiplexer;
  /**
   * Whether this multiplexer's workspaces can host more than one placement at a
   * time (herdr tabs share a workspace). When false, a workspace is per-placement
   * (Rex layers), so occupancy scans and workspace-id refreshes do not apply.
   * Defaults to true when omitted (herdr-style).
   */
  readonly sharedWorkspaces?: boolean;
  /**
   * Canonicalize a path the way this multiplexer spells its placements, so a caller
   * can compare a path it holds with one the catalog reported.
   */
  canonicalizePath(value: string): string;
  /** Every checkout the multiplexer knows. A failed read throws — unreadable is not empty. */
  listWorktrees(): Promise<readonly PlacementWorktree[]>;
  /** Every placement the multiplexer started, nameless ones included. A failed read throws. */
  listPlacements(): Promise<readonly PlacementRecord[]>;
  /** One placement's raw state by pane id; undefined = gone, a throw = unreadable (never evidence either way). */
  observePane(paneId: string): Promise<HostObservation | undefined>;
}

/** Live attempt naming a task conflict; carries no stop address by design, so dedup can never end another session's work. */
export interface LiveAttempt {
  /** Stable agent identity (herdr: agent name). */
  readonly name: string;
}

/**
 * The agent kind a host starts its process as, in the multiplexer's own vocabulary. The
 * multiplexer matches the process it detects in the pane against the requested kind —
 * herdr does, at `agent start` — so the kind has to be the one the launched
 * binary is detected as. The four built-in kinds autocomplete; any other string
 * is a kind a plugin harness launches under, as long as the multiplexer starts it.
 */
export type AgentMultiplexerKind =
  "pi" | "claude" | "codex" | "opencode" | (string & {});

export interface AgentHost {
  /** Obtain a host address: adopts the checkout (`worktree open`) or creates a fresh placement in the current workspace. */
  hostAt(request: ViewRequest): Promise<AgentHostRef>;
  /**
   * Launch the child process into the host. `piArgs` already carries
   * `--system-prompt <file>` and the `@<task-file>` message; `agentMultiplexerKind` is the
   * kind the multiplexer must detect the process as.
   */
  start(
    ref: AgentHostRef,
    options: {
      name: string;
      piArgs: string[];
      agentMultiplexerKind: AgentMultiplexerKind;
    },
  ): Promise<void>;
  /** Live snapshot, or undefined when the host is gone. */
  observe(ref: AgentHostRef): Promise<HostObservation | undefined>;
  /**
   * Wait until this placement no longer hosts an agent; true once the
   * multiplexer's own registry confirms it gone. Sends no keys — the run's
   * harness asks its process to exit through `PaneControl` first — and never
   * closes the placement (worktree removal depends on it).
   */
  waitUntilGone(
    ref: AgentHostRef,
    options?: { timeoutMs?: number },
  ): Promise<boolean>;
  /**
   * Undo hostAt. Destroying a placement ends its process (kill of last
   * resort; multiplexers that cannot end it must not offer release).
   * `placement` closes a self-created placement; `worktree-association`
   * drops a checkout registration (the placement dies with it).
   */
  release(
    ref: AgentHostRef,
    scope: "placement" | "worktree-association",
  ): Promise<boolean>;
  /** Whether any live host (possibly another session's) still has this checkout; guards branch deletion — a throw counts as attached. */
  isAttached(
    worktreePath: string,
    opts?: { repoCwd?: string },
  ): Promise<boolean>;
  /** Live attempts for a task slug (survives parent reload); a failed probe returns [] so availability never blocks spawning. */
  findAttempts(taskSlug: string): Promise<LiveAttempt[]>;
}

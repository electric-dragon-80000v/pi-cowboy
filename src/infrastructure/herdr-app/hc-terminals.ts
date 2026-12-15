/**
 * hc-terminals.ts — herdr-core's terminal resource, typed.
 *
 * Every `hc` command the herdr-core runtime issues goes through here, and every
 * record it reads back is narrowed from `unknown` here: the rest of the runtime
 * sees `HcTerminal`, never hc's JSON.
 */

import { HcError, HcTransport, isTerminalGoneError } from "./hc-transport.js";

/** The statuses a program reports through OSC 7501. */
export type HcStatus = "idle" | "working" | "done" | "blocked" | "error";

const HC_STATUSES: readonly string[] = [
  "idle",
  "working",
  "done",
  "blocked",
  "error",
];

/** The process in a live terminal's foreground. */
export interface HcForeground {
  readonly pid: number;
  readonly name: string;
}

/** One row of the core machine's process table: a process and its group. */
export interface ProcessGroupEntry {
  readonly pid: number;
  readonly pgid: number;
}

interface HcTerminalBase {
  readonly address: string;
  readonly name: string | undefined;
  /** The terminal it was started from; children are grouped beneath it. */
  readonly parent: string | undefined;
  /** Launch folder. */
  readonly cwd: string;
  readonly labels: Readonly<Record<string, string>>;
}

/**
 * One terminal as `hc get` reports it. A finished terminal has no foreground
 * and no status to report, so those fields exist only on a live one.
 */
export type HcTerminal =
  | (HcTerminalBase & { readonly state: "finished" })
  | (HcTerminalBase & {
      readonly state: "live";
      /** The terminal's root process (the shell this runtime starts). */
      readonly pid: number;
      /** The program's last OSC 7501 report; null when it reports none or the root shell is back in front. */
      readonly status: HcStatus | null;
      readonly foreground: HcForeground | undefined;
    });

/**
 * What `hc send` reports about the text it typed: the program's own word on
 * whether it was taken, not this runtime's guess from the screen.
 */
export interface HcSendResult {
  /** Whether the program went `working` within a few seconds; null when it reports no status. */
  readonly started: boolean | null;
  /** The program's status when the text went in; null when it never said. */
  readonly status: string | null;
  /** The turn the text went into. */
  readonly turn: number;
}

/** One `hc ls` row: enough to find a terminal, not to judge its state. */
export interface HcTerminalSummary {
  readonly address: string;
  readonly name: string | undefined;
  readonly parent: string | undefined;
  readonly cwd: string;
  readonly state: "live" | "finished";
}

/** Whether a live terminal's foreground is its root shell — nothing to talk to but a prompt. */
export function shellInForeground(
  terminal: Extract<HcTerminal, { state: "live" }>,
): boolean {
  return (
    terminal.foreground === undefined ||
    terminal.foreground.pid === terminal.pid
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function labelsOf(value: unknown): Record<string, string> {
  const entries = record(value);
  const out: Record<string, string> = {};
  if (entries === undefined) return out;
  for (const [key, entry] of Object.entries(entries)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

function statusOf(value: unknown): HcStatus | null {
  // hc reports `status` as an object ({app, state, …}) or null.
  const state = str(record(value)?.state) ?? str(value);
  return state !== undefined && HC_STATUSES.includes(state)
    ? (state as HcStatus)
    : null;
}

function foregroundOf(value: unknown): HcForeground | undefined {
  const fg = record(value);
  if (fg === undefined) return undefined;
  const pid = fg.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid)) return undefined;
  return { pid, name: str(fg.name) ?? "" };
}

/** Narrow one `hc get` record; undefined when it is not one. */
export function parseTerminal(value: unknown): HcTerminal | undefined {
  const raw = record(value);
  const address = str(raw?.address);
  if (raw === undefined || address === undefined) return undefined;
  const base: HcTerminalBase = {
    address,
    name: str(raw.name),
    parent: str(raw.parent),
    cwd: str(raw.cwd) ?? "",
    labels: labelsOf(raw.labels),
  };
  if (raw.state === "finished") return { ...base, state: "finished" };
  if (raw.state !== "live") return undefined;
  const pid = raw.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid)) return undefined;
  return {
    ...base,
    state: "live",
    pid,
    status: statusOf(raw.status),
    foreground: foregroundOf(raw.foreground),
  };
}

function parseSendResult(value: unknown): HcSendResult {
  const raw = record(value);
  const turn = raw?.turn;
  return {
    started: typeof raw?.started === "boolean" ? raw.started : null,
    status: str(raw?.status) ?? null,
    turn: typeof turn === "number" && Number.isSafeInteger(turn) ? turn : 0,
  };
}

function parseSummary(value: unknown): HcTerminalSummary | undefined {
  const raw = record(value);
  const address = str(raw?.address);
  if (raw === undefined || address === undefined) return undefined;
  if (raw.state !== "live" && raw.state !== "finished") return undefined;
  return {
    address,
    name: str(raw.name),
    parent: str(raw.parent),
    cwd: str(raw.cwd) ?? "",
    state: raw.state,
  };
}

/** What `hc run` needs to start a terminal this runtime owns. */
export interface HcRunRequest {
  readonly name: string;
  readonly cwd: string;
  /** The terminal it is filed under — always explicit, never hc's own default. */
  readonly parent: string;
  readonly labels: Readonly<Record<string, string>>;
  /** The program to run. Absent starts the machine's own shell, as a Herdr Desktop terminal does. */
  readonly argv?: readonly string[];
  /** Keep the child running when its parent's program ends, so a placement survives a parent reload like a TUI workspace. */
  readonly outliveParent?: boolean;
}

/**
 * The suffix that writes a terminal focus report after pasted text.
 *
 * herdr-core writes no raw bytes into a terminal: `send` pastes text and
 * presses Enter. For a program with bracketed paste on (DECSET 2004) it wraps
 * the text in `ESC[200~ … ESC[201~`, where a focus report is paste data and
 * never reaches the program's focus handling. Before wrapping, herdr-core
 * removes `ESC[201~` from the text once; the split marker below comes back
 * out as a complete `ESC[201~`, closing the paste. The report after it is raw
 * input. The text comes first so the paste is never empty: a TUI may read the
 * system clipboard when it receives an empty paste.
 */
const FOCUS_REPORT_SUFFIX = "\u001b[20\u001b[201~1~\u001b[I";

/** Commands against hc's terminals. Throws HcError unless a method says otherwise. */
export class HcTerminals {
  constructor(private readonly transport: HcTransport) {}

  /** Start a background terminal; resolves to its address. */
  async run(request: HcRunRequest): Promise<string> {
    const labels = Object.entries(request.labels).flatMap(([key, value]) => [
      "--label",
      `${key}=${value}`,
    ]);
    const result = await this.transport.call([
      "run",
      "--bg",
      // Cowboy reports a child's end itself; hc's own exit note would be typed
      // into the parent's chat as a second, unasked-for message.
      "--no-notify",
      "--name",
      request.name,
      "--cwd",
      request.cwd,
      "--parent",
      request.parent,
      ...(request.outliveParent === true ? ["--outlive-parent"] : []),
      ...labels,
      ...(request.argv === undefined || request.argv.length === 0
        ? []
        : ["--", ...request.argv]),
    ]);
    const address = str(record(result)?.address);
    if (address === undefined) {
      throw new HcError(
        `hc run printed no terminal address: ${JSON.stringify(result).slice(0, 300)}`,
        undefined,
      );
    }
    return address;
  }

  /**
   * Set labels on a terminal. A placement Herdr created takes this runtime's
   * ownership labels after the fact, since Herdr owns how it is started.
   */
  async setLabels(
    target: string,
    labels: Readonly<Record<string, string>>,
  ): Promise<void> {
    await this.transport.call([
      "label",
      target,
      ...Object.entries(labels).map(([key, value]) => `${key}=${value}`),
    ]);
  }

  /** One terminal, finished ones included; undefined when hc has no such terminal. */
  async get(target: string): Promise<HcTerminal | undefined> {
    let result: unknown;
    try {
      result = await this.transport.call(["get", target]);
    } catch (err) {
      if (isTerminalGoneError(err)) return undefined;
      throw err;
    }
    const terminal = parseTerminal(result);
    if (terminal === undefined) {
      throw new HcError(
        `hc get ${target} returned an unreadable terminal: ${JSON.stringify(result).slice(0, 300)}`,
        undefined,
      );
    }
    return terminal;
  }

  /** Every terminal carrying all of `labels`, finished ones included. */
  async list(
    labels: Readonly<Record<string, string>>,
  ): Promise<readonly HcTerminalSummary[]> {
    const filters = Object.entries(labels).flatMap(([key, value]) => [
      "--label",
      `${key}=${value}`,
    ]);
    const result = await this.transport.call(["ls", "--all", ...filters]);
    const rows = record(result)?.terminals;
    if (!Array.isArray(rows)) {
      throw new HcError(
        `hc ls returned no terminals array: ${JSON.stringify(result).slice(0, 300)}`,
        undefined,
      );
    }
    const out: HcTerminalSummary[] = [];
    for (const row of rows) {
      const summary = parseSummary(row);
      if (summary !== undefined) out.push(summary);
    }
    return out;
  }

  /**
   * Paste text and press Enter. `onlyIf` makes hc itself refuse unless the
   * program reports exactly that status (`status_mismatch`), so the check and
   * the write cannot be separated by a status change. hc refuses a `blocked`
   * program on its own, and reports whether the program went `working` within
   * a few seconds of the text going in — the program's own word that it took
   * the message.
   */
  async send(
    target: string,
    text: string,
    onlyIf?: "idle" | "working",
  ): Promise<HcSendResult> {
    const result = await this.transport.call([
      "send",
      ...(onlyIf === undefined ? [] : ["--if", onlyIf]),
      // A message may begin with `-`; it is text, never an option.
      "--",
      target,
      text,
    ]);
    return parseSendResult(result);
  }

  /**
   * Paste text and press Enter after a raw terminal focus report, in one hc
   * send. The report and the message are one write because herdr-core has no
   * write that sends the report alone: `hc send` always appends an Enter, and
   * an Enter on an empty composer can take a suggestion the person never chose.
   * `onlyIf` is the same status precondition as `send`.
   */
  async sendWithFocus(
    target: string,
    text: string,
    onlyIf?: "idle" | "working",
  ): Promise<HcSendResult> {
    const result = await this.transport.call(
      [
        "send",
        ...(onlyIf === undefined ? [] : ["--if", onlyIf]),
        // A message may begin with `-`; it is text, never an option.
        "--",
        target,
        text + FOCUS_REPORT_SUFFIX,
      ],
      { withoutCaller: true },
    );
    return parseSendResult(result);
  }

  /** Press named keys, in order. */
  async keys(target: string, keys: readonly string[]): Promise<void> {
    await this.transport.call(["keys", "--", target, ...keys]);
  }

  /** Screen text plus `lines` of history (0: the visible screen only). */
  async read(target: string, lines: number): Promise<string> {
    const result = await this.transport.call([
      "read",
      target,
      "--lines",
      String(lines),
    ]);
    const text = record(result)?.text;
    if (typeof text !== "string") {
      throw new HcError(
        `hc read ${target} returned no text: ${JSON.stringify(result).slice(0, 300)}`,
        undefined,
      );
    }
    return text;
  }

  /**
   * The core machine's process table as pid/pgid rows. Runs through
   * `hc exec`, so it reads the machine the terminals run on; a terminal this
   * runtime starts shares the core's machine (`hc run` is never issued with
   * `--on`), so no machine routing is needed. Throws HcError when the table
   * is unreadable. POSIX only: callers refuse rather than guess elsewhere.
   */
  async processGroups(): Promise<readonly ProcessGroupEntry[]> {
    const result = await this.transport.call([
      "exec",
      "--",
      "ps",
      "-A",
      "-o",
      "pid=,pgid=",
    ]);
    const row = record(result);
    const stdout = row?.stdout;
    if (row?.code !== 0 || typeof stdout !== "string") {
      throw new HcError(
        `hc exec ps printed no process table: ${JSON.stringify(result).slice(0, 300)}`,
        undefined,
      );
    }
    let text: string;
    try {
      text = Buffer.from(stdout, "base64").toString("utf8");
    } catch {
      throw new HcError(
        "hc exec ps printed a process table that is not base64",
        undefined,
      );
    }
    const entries: ProcessGroupEntry[] = [];
    for (const line of text.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 2) continue;
      const pid = Number(parts[0]);
      const pgid = Number(parts[1]);
      if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(pgid)) continue;
      entries.push({ pid, pgid });
    }
    return entries;
  }

  /** End a terminal's program. A terminal hc no longer has is already ended. */
  async kill(target: string): Promise<void> {
    try {
      await this.transport.call(["kill", target]);
    } catch (err) {
      if (isTerminalGoneError(err)) return;
      throw err;
    }
  }

  /** Remove a finished terminal. A terminal hc no longer has is already removed. */
  async remove(target: string): Promise<void> {
    try {
      await this.transport.call(["rm", target]);
    } catch (err) {
      if (isTerminalGoneError(err)) return;
      throw err;
    }
  }
}

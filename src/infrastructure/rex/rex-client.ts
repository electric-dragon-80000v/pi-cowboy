/**
 * rex-client.ts — the Rex control API, in this runtime's vocabulary.
 *
 * Every call names a session: Rex block and layer operations are scoped to the
 * session that owns them, so nothing here guesses which session the caller is
 * in. Reads are narrowed from `unknown` at this boundary — one place that knows
 * the wire shapes, so the host above it works with named fields.
 *
 * A block method (`write`, `process`, `program_status`, `format`) is called
 * through `block.method`, which needs no session attachment; a block that no
 * longer exists answers `not_found`, which is how a closed placement reads.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isRexGoneError, RexError, RexTransport } from "./rex-transport.js";

/** The flavor a harness's placement is created from: a terminal running the account's shell. */
export const SHELL_FLAVOR = "com.superlogical.terminal.shell";

/** A session as `session.list` reports it. */
export interface RexSessionSummary {
  readonly sessionId: string;
  readonly label?: string;
}

/** A block as the view or `session.list_blocks` reports it. */
export interface RexBlock {
  readonly blockId: string;
  readonly label?: string;
  readonly flavor?: string;
  readonly windowId?: string;
  /** `placed` in a window, `detached` out of one; a layer address gives the layer of a placed block. */
  readonly placement?: string;
}

/** A window's layer: the tiled one or a floating one. */
export interface RexLayer {
  readonly layerId: string;
  readonly kind: string;
  readonly bounds?: readonly number[];
  /** True for a floating layer Rex has minimized; a tiled layer is never minimized. */
  readonly minimized: boolean;
  readonly blocks: readonly RexBlock[];
}

/** One window of a session, as `session.view` reports it. */
export interface RexWindow {
  readonly windowId: string;
  readonly label?: string;
  readonly focusedBlockId?: string;
  readonly layers: readonly RexLayer[];
}

/** A session's whole layout in one snapshot. */
export interface RexView {
  readonly sessionId?: string;
  readonly label?: string;
  readonly activeWindowId?: string;
  readonly windows: readonly RexWindow[];
  readonly revision: number;
}

/** A process in a terminal's tree. */
export interface RexProcessEntry {
  readonly pid: number;
  /** The system's name for the executable, such as `zsh` or `node`. */
  readonly name: string;
  /** The first argument as the process shows it, such as `-zsh`. */
  readonly argv0?: string;
  readonly cwd?: string;
  /** For an interpreter, the absolute path of the script it runs. */
  readonly script?: string;
}

/** A terminal's process tree, as `com.superlogical.terminal.process` reports it. */
export interface RexProcess {
  /** The process in the foreground: the shell at its prompt, or what it is running. */
  readonly foreground?: RexProcessEntry;
  /** The process the terminal started, usually a login shell. */
  readonly child?: RexProcessEntry;
  readonly ancestors: readonly RexProcessEntry[];
  /** How the terminal's program exited: null while it is still running. */
  readonly lastExit: unknown;
}

/** One program-status record (OSC 7501): what a program says it is doing. */
export interface RexProgramStatus {
  readonly state: string;
  readonly kind?: string;
  /** The foreground pid when the report arrived; absent when the server could not tell. */
  readonly ownerPid?: number;
  /** When the report arrived, as the server's clock spells it. */
  readonly updatedAt?: string;
  readonly app?: string;
  readonly msg?: string;
}

/** A terminal's size, as `com.superlogical.terminal.size` reports it. */
export interface RexSize {
  /** The terminal's height in rows: how many lines its screen shows. */
  readonly rows: number;
  readonly columns: number;
}

/** The rectangle a new floating layer takes, as fractions of its window. */
export type RexBounds = readonly [number, number, number, number];

export interface RexNewLayerRequest {
  readonly sessionId: string;
  readonly windowId?: string;
  readonly bounds: RexBounds;
  readonly label: string;
  readonly cwd: string;
  /** Make the window active and focus the block. Defaults false: a spawn never steals focus. */
  readonly focus?: boolean;
}

export interface RexCreatedLayer {
  readonly layerId: string;
  readonly blockIds: readonly string[];
}

/* ── Narrowing (the wire is untrusted) ─────────────────────────────────── */

function obj(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function str(
  source: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = source?.[key];
  return typeof value === "string" ? value : undefined;
}

function num(
  source: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = source?.[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function arr(
  source: Record<string, unknown> | undefined,
  key: string,
): readonly unknown[] {
  const value = source?.[key];
  return Array.isArray(value) ? value : [];
}

function processEntry(value: unknown): RexProcessEntry | undefined {
  const entry = obj(value);
  const pid = num(entry, "pid");
  const name = str(entry, "name");
  if (pid === undefined || name === undefined) return undefined;
  return {
    pid,
    name,
    argv0: str(entry, "argv0"),
    cwd: str(entry, "cwd"),
    script: str(entry, "script"),
  };
}

function blockOf(value: unknown, layerId?: string): RexBlock | undefined {
  const block = obj(value);
  const blockId = str(block, "block_id");
  if (blockId === undefined) return undefined;
  return {
    blockId,
    label: str(block, "label"),
    flavor: str(block, "flavor"),
    windowId: str(block, "window_id"),
    placement:
      str(block, "placement") ?? (layerId === undefined ? undefined : "placed"),
  };
}

function layerOf(value: unknown): RexLayer | undefined {
  const layer = obj(value);
  if (layer === undefined) return undefined;
  const layerId = str(layer, "layer_id");
  if (layerId === undefined) return undefined;
  const bounds: readonly number[] | undefined = (() => {
    const raw = layer.bounds;
    if (!Array.isArray(raw) || raw.length !== 4) return undefined;
    return raw.every((entry) => typeof entry === "number")
      ? (raw as number[])
      : undefined;
  })();
  return {
    layerId,
    kind: str(layer, "kind") ?? "floating",
    bounds,
    minimized: str(layer, "state") === "minimized",
    blocks: arr(layer, "blocks")
      .map((entry) => blockOf(entry, layerId))
      .filter((entry): entry is RexBlock => entry !== undefined),
  };
}

function viewOf(value: unknown): RexView {
  const view = obj(value);
  const windows: RexWindow[] = [];
  for (const raw of arr(view, "windows")) {
    const window = obj(raw);
    const windowId = str(window, "window_id");
    if (windowId === undefined) continue;
    windows.push({
      windowId,
      label: str(window, "label"),
      focusedBlockId: str(window, "focused_block_id"),
      layers: arr(window, "layers")
        .map(layerOf)
        .filter((entry): entry is RexLayer => entry !== undefined),
    });
  }
  return {
    sessionId: str(view, "session_id"),
    label: str(view, "label"),
    activeWindowId: str(view, "active_window_id"),
    windows,
    revision: num(view, "revision") ?? 0,
  };
}

/* ── The client ──────────────────────────────────────────────────────── */

export class RexClient {
  private readonly transport: RexTransport;

  constructor(pi: ExtensionAPI) {
    this.transport = new RexTransport(pi);
  }

  /** Every session on the server. A failed read throws — unreadable is not none. */
  async sessions(): Promise<readonly RexSessionSummary[]> {
    const result = obj(await this.transport.call("session.list", {}));
    const out: RexSessionSummary[] = [];
    for (const raw of arr(result, "sessions")) {
      const session = obj(raw);
      const sessionId = str(session, "session_id");
      if (sessionId === undefined) continue;
      out.push({ sessionId, label: str(session, "label") });
    }
    return out;
  }

  async view(sessionId: string): Promise<RexView> {
    return viewOf(
      await this.transport.call("session.view", { session_id: sessionId }),
    );
  }

  /** Every block in the session, detached ones included. */
  async blocks(sessionId: string): Promise<readonly RexBlock[]> {
    const result = obj(
      await this.transport.call("session.list_blocks", {
        session_id: sessionId,
      }),
    );
    return arr(result, "blocks")
      .map((entry) => blockOf(entry))
      .filter((entry): entry is RexBlock => entry !== undefined);
  }

  /** Create one floating layer holding one shell block. */
  async newLayer(request: RexNewLayerRequest): Promise<RexCreatedLayer> {
    const result = obj(
      await this.transport.call("session.new_layer", {
        session_id: request.sessionId,
        ...(request.windowId === undefined
          ? {}
          : { window_id: request.windowId }),
        bounds: [...request.bounds],
        layout: {
          block: {
            flavor: SHELL_FLAVOR,
            label: request.label,
            options: { cwd: request.cwd },
          },
        },
        focus: request.focus ?? false,
      }),
    );
    const layerId = str(result, "layer_id");
    const blockIds = arr(result, "block_ids").filter(
      (entry): entry is string => typeof entry === "string",
    );
    if (layerId === undefined || blockIds.length === 0) {
      throw new RexError(
        `rex created a floating layer without a usable address: ${JSON.stringify(result).slice(0, 300)}`,
        undefined,
      );
    }
    return { layerId, blockIds };
  }

  /**
   * Minimize a floating layer or return it to normal. `focus` raises it and
   * focuses its block in the same change — the one call that both restores a
   * minimized layer and shows it to the human.
   */
  async setLayerState(
    sessionId: string,
    layerId: string,
    state: "normal" | "minimized",
    focus = false,
  ): Promise<void> {
    await this.transport.call("session.set_layer_state", {
      session_id: sessionId,
      layer_id: layerId,
      state,
      ...(focus ? { focus: true } : {}),
    });
  }

  /** Close a floating layer and every block in it. A layer that is gone is not an error. */
  async closeLayer(sessionId: string, layerId: string): Promise<boolean> {
    try {
      await this.transport.call("session.close_layer", {
        session_id: sessionId,
        layer_id: layerId,
      });
      return true;
    } catch (err) {
      if (isRexGoneError(err)) return true;
      throw err;
    }
  }

  /** Close one block. A block that is gone is not an error. */
  async closeBlock(sessionId: string, blockId: string): Promise<boolean> {
    try {
      await this.transport.call("block.close", {
        session_id: sessionId,
        block_id: blockId,
      });
      return true;
    } catch (err) {
      if (isRexGoneError(err)) return true;
      throw err;
    }
  }

  async focusBlock(sessionId: string, blockId: string): Promise<void> {
    await this.transport.call("session.focus_block", {
      session_id: sessionId,
      block_id: blockId,
    });
  }

  /**
   * Press keys into a terminal. The names are Rex's own key names; Rex
   * validates all of them before pressing any.
   */
  async sendKeys(
    sessionId: string,
    blockId: string,
    keys: readonly string[],
  ): Promise<void> {
    await this.transport.sendKeys(sessionId, blockId, keys);
  }

  /** Type text into a terminal; the call returns once Rex queued it. */
  async write(sessionId: string, blockId: string, data: string): Promise<void> {
    await this.blockMethod(sessionId, blockId, "write", { data });
  }

  /** A terminal's process tree, or undefined when the block is gone. */
  async process(
    sessionId: string,
    blockId: string,
  ): Promise<RexProcess | undefined> {
    const result = await this.blockMethod(sessionId, blockId, "process", {});
    if (result === undefined) return undefined;
    return {
      foreground: processEntry(result.foreground),
      child: processEntry(result.child),
      ancestors: arr(result, "ancestors")
        .map(processEntry)
        .filter((entry): entry is RexProcessEntry => entry !== undefined),
      lastExit: result.last_exit,
    };
  }

  /** The status programs in this terminal reported, or undefined when the block is gone. */
  async programStatus(
    sessionId: string,
    blockId: string,
  ): Promise<readonly RexProgramStatus[] | undefined> {
    const result = await this.blockMethod(
      sessionId,
      blockId,
      "program_status",
      {},
    );
    if (result === undefined) return undefined;
    return arr(result, "records").map((raw) => {
      const record = obj(raw);
      return {
        state: str(record, "state") ?? "unknown",
        kind: str(record, "kind"),
        ownerPid: num(obj(record?.owner), "pid"),
        updatedAt: str(record, "updated_at"),
        app: str(record, "app"),
        msg: str(record, "msg"),
      };
    });
  }

  /**
   * A terminal's screen and scrollback as plain text, or undefined when the
   * block is gone. No `max_bytes`: a partial read would need paging through
   * `blob_read`, and this runtime searches the output in one read.
   */
  async format(
    sessionId: string,
    blockId: string,
  ): Promise<string | undefined> {
    const result = await this.blockMethod(sessionId, blockId, "format", {
      format: "text",
    });
    return result === undefined ? undefined : (str(result, "content") ?? "");
  }

  /** A terminal's size, or undefined when the block is gone. */
  async size(sessionId: string, blockId: string): Promise<RexSize | undefined> {
    const result = await this.blockMethod(sessionId, blockId, "size", {});
    if (result === undefined) return undefined;
    const rows = num(result, "rows");
    const columns = num(result, "columns");
    if (rows === undefined || columns === undefined) {
      throw new RexError(
        `rex reported a size for block ${blockId} without rows and columns`,
        undefined,
      );
    }
    return { rows, columns };
  }

  /**
   * One block method's result, or undefined when the block is gone. Every
   * terminal read and write goes through here, so a closed placement reads the
   * same way for all of them.
   */
  private async blockMethod(
    sessionId: string,
    blockId: string,
    method: string,
    args: Readonly<Record<string, unknown>>,
  ): Promise<Record<string, unknown> | undefined> {
    try {
      return obj(
        await this.transport.call("block.method", {
          session_id: sessionId,
          block_id: blockId,
          method,
          args,
        }),
      );
    } catch (err) {
      if (isRexGoneError(err)) return undefined;
      throw err;
    }
  }
}

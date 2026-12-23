/**
 * indicator.ts — the extension's presence marker: 🤠 in the top-right corner
 * of the screen while the extension is on, standing on his own row above a
 * green pasture, centred over its middle column. From 23 December to 1 January
 * the machine's calendar dresses the marker for the holidays — 🎅 in place of
 * the cowboy, 🎄 in place of every dropping, and red ground in place of the
 * pasture's green. The pasture is the smallest
 * square of cells that can hold twice its stock — one 🐄 per working agent, one
 * 💤 per stalled one, and one dropping per agent that has ended and waits to be
 * cleaned up — so at least half of it is always empty. It is drawn only while
 * grazing is switched on, when its herd is dropped in at random and one cow may
 * step to a neighbouring cell every second; a sleeper and a dropping stay where
 * they stand. With grazing off the cowboy stands
 * alone and the poll stops with the pasture; the fleet is counted again when it
 * returns. Cowboy and pasture ride an overlay each rather than a widget, so they
 * cost no line of the transcript. Both are anchored at the top-right with no
 * margin: the cowboy takes row 0, in exactly his own two columns, and the pasture
 * covers the rows below him rather than pushing content down. Each overlay is
 * sized to what it draws, and the cowboy is shifted left over the pasture's
 * middle column by an offset rather than by padding, so neither covers a cell
 * it does not draw.
 */

import {
  visibleWidth,
  type Component,
  type OverlayHandle,
  type OverlayOptions,
  type TUI,
} from "@earendil-works/pi-tui";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { LIVE_AGENT_PHASES, TERMINAL_AGENT_PHASES } from "../types.js";
import {
  getAgentSpawns,
  getEventBus,
  getIndicatorMount,
  getStore,
} from "../shell.js";
import { UI_EVENTS } from "./ui-events.js";

/** December and January as `Date#getMonth` counts them, from zero. */
const DECEMBER = 11;
const JANUARY = 0;

/**
 * Whether `at` falls in the holiday season: 23 December through 1 January
 * inclusive, on the machine's own calendar and timezone.
 */
export function inHolidaySeason(at: Date): boolean {
  const month = at.getMonth();
  const day = at.getDate();
  if (month === DECEMBER) return day >= 23;
  if (month === JANUARY) return day <= 1;
  return false;
}

/**
 * The extension's own presence, on his own row above the pasture: the cowboy,
 * or Santa while the holiday season is on.
 */
export function indicatorMarker(at: Date = new Date()): string {
  return inHolidaySeason(at) ? "🎅" : "🤠";
}

/** One working agent's presence, and one head of pasture stock. */
export const AGENT_MARKER = "🐄";

/**
 * One stalled agent's presence: a sleeper that holds its cell as a dropping
 * does, and that no cow steps onto. An agent leaves it by working again, in
 * its own cell, or by settling into a dropping there.
 */
export const STALLED_MARKER = "💤";

/**
 * One ended agent's presence: a dropping that stays where it fell, or a tree
 * standing in its cell while the holiday season is on.
 */
export function droppingMarker(at: Date = new Date()): string {
  return inHolidaySeason(at) ? "🎄" : "💩";
}

/** The smallest edge a pasture with stock in it can have. */
export const MIN_PASTURE_EDGE = 2;

/** How often the marker re-counts the fleet, and the herd rolls for a step while grazing. */
const POLL_INTERVAL_MS = 1_000;

/**
 * How long a screen waits for the host to close the marker's overlays before it
 * mounts anyway. A host that never answers a close must not keep the ui from
 * the screen that asked for it.
 */
const HOST_CLOSE_WAIT_MS = 250;

/** One pasture cell's width in columns: the same for a cow and for a dropping. */
const CELL_WIDTH = visibleWidth(AGENT_MARKER);

/** Paints one pasture row behind whatever stands on it. */
export type BackgroundColor = (text: string) => string;

/**
 * The pasture's grass: an explicit truecolor green, back to the terminal's own
 * background afterwards. It cannot come from the theme, whose palette has no
 * green background, nor from the terminal's ANSI "green" — a colour scheme is
 * free to map that to anything.
 */
export const GRASS_RGB = "76;175;80";

export function greenBackground(text: string): string {
  return `\x1b[48;2;${GRASS_RGB}m${text}\x1b[49m`;
}

/**
 * The pasture's holiday ground: an explicit truecolor red, back to the
 * terminal's own background afterwards, for the same reason as the green.
 */
export const HOLIDAY_PASTURE_RGB = "195;15;22";

export function redBackground(text: string): string {
  return `\x1b[48;2;${HOLIDAY_PASTURE_RGB}m${text}\x1b[49m`;
}

/** The pasture's ground: red during the holiday season, green otherwise. */
export function pastureBackground(text: string, at: Date = new Date()): string {
  return inHolidaySeason(at) ? redBackground(text) : greenBackground(text);
}

/** A random source: a fresh number in [0, 1) per call. */
export type Random = () => number;

/**
 * One pasture cell as it prints: a grazing cow, a stalled agent's sleeper, an
 * ended agent's dropping, or the empty grass between them.
 */
export type PastureCell = "empty" | "cow" | "stalled" | "dropping";

/**
 * One pasture: `pasture[row][col]` says what stands in that cell. The grid is
 * square, and an empty grid is no pasture at all.
 */
export type Pasture = readonly (readonly PastureCell[])[];

/**
 * The pasture's stock: `cows` working agents grazing, `stalled` agents asleep
 * where they stand, and `droppings` ended agents waiting to be cleaned up.
 */
export interface PastureStock {
  readonly cows: number;
  readonly stalled: number;
  readonly droppings: number;
}

/**
 * The pasture's edge for `occupants` head: the smallest square that is at least
 * twice the stock, so half of its cells stay empty, and never an edge below the
 * minimum. No stock needs no square, so their edge is 0.
 */
export function pastureEdge(occupants: number): number {
  if (occupants === 0) return 0;
  return Math.max(MIN_PASTURE_EDGE, Math.ceil(Math.sqrt(2 * occupants)));
}

/** An `edge`×`edge` pasture with nothing standing in it. */
function emptyPasture(edge: number): PastureCell[][] {
  return Array.from({ length: edge }, () =>
    Array.from({ length: edge }, (): PastureCell => "empty"),
  );
}

/**
 * The pasture's stock dropped at random into the square sized for all of it:
 * one roll per occupant, the cells drawn by a partial Fisher–Yates over the
 * square's slots so a cell is handed to one occupant and never a second. Cows
 * are placed first, then sleepers, then droppings.
 */
export function grazedPasture(stock: PastureStock, random: Random): Pasture {
  const edge = pastureEdge(stock.cows + stock.stalled + stock.droppings);
  const pasture = emptyPasture(edge);
  const spots = Array.from({ length: edge * edge }, (_, index) => index);
  const occupants: PastureCell[] = [
    ...Array.from({ length: stock.cows }, (): PastureCell => "cow"),
    ...Array.from({ length: stock.stalled }, (): PastureCell => "stalled"),
    ...Array.from({ length: stock.droppings }, (): PastureCell => "dropping"),
  ];
  // Each occupant takes the slot the shuffle hands it, so a cell is drawn for
  // one occupant and never a second.
  for (let at = 0; at < occupants.length; at += 1) {
    const pick = at + Math.floor(random() * (spots.length - at));
    const spot = spots[pick];
    spots[pick] = spots[at];
    spots[at] = spot;
    pasture[Math.floor(spot / edge)][spot % edge] = occupants[at];
  }
  return pasture;
}

/** Where one cell stands: `row` from the pasture's top, `col` from its left. */
interface Cell {
  readonly row: number;
  readonly col: number;
}

/** Every cell of `kind`, in reading order. */
function cellsOf(pasture: Pasture, kind: PastureCell): Cell[] {
  const cells: Cell[] = [];
  for (let row = 0; row < pasture.length; row += 1) {
    for (let col = 0; col < pasture[row].length; col += 1) {
      if (pasture[row][col] === kind) cells.push({ row, col });
    }
  }
  return cells;
}

/** The cells a cow at `from` can step to: its orthogonal neighbours inside the pasture. */
function neighboursOf(from: Cell, edge: number): Cell[] {
  const around: Cell[] = [
    { row: from.row - 1, col: from.col },
    { row: from.row, col: from.col + 1 },
    { row: from.row + 1, col: from.col },
    { row: from.row, col: from.col - 1 },
  ];
  return around.filter(
    ({ row, col }) => row >= 0 && row < edge && col >= 0 && col < edge,
  );
}

/** The neighbours of `cow` standing in empty grass — never a cow, a sleeper, or a dropping. */
function openNeighboursOf(cow: Cell, pasture: Pasture): Cell[] {
  return neighboursOf(cow, pasture.length).filter(
    ({ row, col }) => pasture[row][col] === "empty",
  );
}

/**
 * One turn of grazing: one cow of the herd steps to an open neighbouring cell
 * on a roll under one twentieth — so the herd moves on one turn in twenty and
 * grazes where it stands on the rest. The cow and the cell are both drawn at
 * random, from the cows that have somewhere to go. A sleeper and a dropping are
 * never movers, and no cow steps onto either; a pasture whose cows are all
 * boxed in rolls no dice at all.
 */
export function moveHerd(pasture: Pasture, random: Random): Pasture {
  const movers = cellsOf(pasture, "cow").filter(
    (cow) => openNeighboursOf(cow, pasture).length > 0,
  );
  if (movers.length === 0) return pasture;
  if (random() >= 0.05) return pasture;

  const cow = movers[Math.floor(random() * movers.length)];
  const open = openNeighboursOf(cow, pasture);
  const to = open[Math.floor(random() * open.length)];

  const next = pasture.map((row) => row.slice());
  next[cow.row][cow.col] = "empty";
  next[to.row][to.col] = "cow";
  return next;
}

/** The cells of `kind` to add, each taking a random empty cell: one roll apiece. */
function placeAtRandom(
  pasture: PastureCell[][],
  kind: PastureCell,
  count: number,
  random: Random,
): void {
  for (let placed = 0; placed < count; placed += 1) {
    const empties = cellsOf(pasture, "empty");
    const pick = empties[Math.floor(random() * empties.length)];
    pasture[pick.row][pick.col] = kind;
  }
}

/** The kinds that stand in a cell rather than in the grass between them. */
type StockCell = Exclude<PastureCell, "empty">;

/** Every kind of occupant, in the order a fresh pasture places them. */
const STOCK_CELLS: readonly StockCell[] = ["cow", "stalled", "dropping"];

/**
 * The kinds a surplus can turn into a deficit in place, most eligible first. An
 * agent that stalls, takes up work again, or settles keeps the cell it stood
 * in, so these run before anything is cleared or placed at random.
 */
const IN_PLACE_CONVERSIONS: readonly (readonly [StockCell, StockCell])[] = [
  ["cow", "stalled"],
  ["stalled", "cow"],
  ["cow", "dropping"],
  ["stalled", "dropping"],
];

/**
 * Turn a pasture's stock toward `stock` without ever moving a cell that can
 * stay: a working agent's cow becomes the sleeper of a stalled one, a stalled
 * cow becomes a dropping as it settles, and a cleaned-up agent's dropping is
 * cleared. Every conversion takes the last cell of its kind in reading order,
 * so a surplus leans on the cells away from the top-left, and only a deficit
 * left after them is placed, one roll per new occupant into a random empty
 * cell.
 */
function reconcileCounts(
  pasture: PastureCell[][],
  stock: PastureStock,
  random: Random,
): void {
  const held: Record<StockCell, Cell[]> = {
    cow: cellsOf(pasture, "cow"),
    stalled: cellsOf(pasture, "stalled"),
    dropping: cellsOf(pasture, "dropping"),
  };
  const surplus: Record<StockCell, number> = {
    cow: held.cow.length - stock.cows,
    stalled: held.stalled.length - stock.stalled,
    dropping: held.dropping.length - stock.droppings,
  };

  for (const [from, to] of IN_PLACE_CONVERSIONS) {
    while (surplus[from] > 0 && surplus[to] < 0) {
      const cell = held[from].pop()!;
      pasture[cell.row][cell.col] = to;
      surplus[from] -= 1;
      surplus[to] += 1;
    }
  }

  for (const kind of STOCK_CELLS) {
    while (surplus[kind] > 0) {
      const cell = held[kind].pop()!;
      pasture[cell.row][cell.col] = "empty";
      surplus[kind] -= 1;
    }
  }

  for (const kind of STOCK_CELLS) {
    placeAtRandom(pasture, kind, -surplus[kind], random);
  }
}

/**
 * The pasture for a `stock` of working, stalled, and ended agents, grown or
 * shrunk from `previous` — or placed fresh when there is none. The square is
 * resized to the edge the total stock asks for, keeping every cell the new
 * square can hold where it stands; the stock is then reconciled to the counts.
 * Going from one count to another costs a roll only where the placement is at
 * random: a resize itself rolls nothing, and an agent whose cell is still
 * stock keeps it.
 */
export function reconcilePasture(
  previous: Pasture | null,
  stock: PastureStock,
  random: Random,
): Pasture {
  if (previous === null) return grazedPasture(stock, random);

  const edge = pastureEdge(stock.cows + stock.stalled + stock.droppings);
  const pasture = emptyPasture(edge);
  for (let row = 0; row < previous.length && row < edge; row += 1) {
    for (let col = 0; col < previous[row].length && col < edge; col += 1) {
      pasture[row][col] = previous[row][col];
    }
  }
  reconcileCounts(pasture, stock, random);
  return pasture;
}

/**
 * The cowboy's own overlay: his two columns, pinned to the screen's top-right
 * corner and shifted left over the pasture's middle column. The shift is read
 * from the mounted marker on each frame, so the cowboy's box can stay his own
 * two columns while the pasture under him grows and shrinks. Non-capturing, so
 * the editor keeps the keyboard.
 */
const COWBOY_OVERLAY: OverlayOptions = {
  anchor: "top-right",
  get width(): number {
    return visibleWidth(indicatorMarker());
  },
  get offsetX(): number {
    return getIndicatorMount().marker?.cowboyOffsetX ?? 0;
  },
  nonCapturing: true,
};

/**
 * The pasture's own overlay, on the row below the cowboy's. The overlay covers
 * every cell of its box, so its width is read from the mounted marker on each
 * frame: a box wider than the pasture would erase what it covers, and with no
 * pasture to draw there is no box at all.
 */
const PASTURE_OVERLAY: OverlayOptions = {
  anchor: "top-right",
  offsetY: 1,
  get width(): number {
    return getIndicatorMount().marker?.pastureWidth ?? 0;
  },
  nonCapturing: true,
};

function cellText(cell: PastureCell): string {
  if (cell === "cow") return AGENT_MARKER;
  if (cell === "stalled") return STALLED_MARKER;
  if (cell === "dropping") return droppingMarker();
  return " ".repeat(CELL_WIDTH);
}

/**
 * The rows the pasture draws: one per row of the square, each cell padded to
 * its width and painted with `grass`. There are none for no pasture, and the
 * cowboy is not among them — he rides an overlay of his own above them.
 */
function drawnRows(pasture: Pasture, grass: BackgroundColor): string[] {
  return pasture.map((row) => grass(row.map(cellText).join("")));
}

/** The live phases that graze: a stalled agent sleeps in its cell instead. */
const GRAZING_PHASES = LIVE_AGENT_PHASES.filter((phase) => phase !== "stalled");

/**
 * Only launched agents graze: a queued agent has no cow in the pasture yet, and
 * a stalled one holds a sleeper.
 */
function liveAgentCount(): number {
  return getAgentSpawns().list(GRAZING_PHASES).length;
}

/** The stalled agents, each of which holds a sleeper where it stands. */
function stalledAgentCount(): number {
  return getAgentSpawns().list(["stalled"]).length;
}

/**
 * Ended spawns awaiting cleanup, each of which leaves a dropping: completed,
 * stopped, failed, or ended before it ever launched. All of them count here and
 * are shown until they are dropped from the store.
 */
function endedAgentCount(): number {
  return getAgentSpawns().list(TERMINAL_AGENT_PHASES).length;
}

/** The fleet as the marker counts it: the agents that graze, the stalled ones that sleep, and the ended ones that lie. */
export interface AgentCounts {
  readonly live: number;
  readonly stalled: number;
  readonly ended: number;
}

/** Both halves of the fleet read from the store, in one synchronous pass. */
function agentCounts(): AgentCounts {
  return {
    live: liveAgentCount(),
    stalled: stalledAgentCount(),
    ended: endedAgentCount(),
  };
}

/**
 * Read per frame rather than at mount, so flipping the setting takes the
 * pasture down and brings it back without the marker itself being taken down.
 */
function grazingEnabled(): boolean {
  return getStore().agent.grazingEnabled;
}

/**
 * The herd the marker holds between counts: the counts that produced it, and
 * where its cows, sleepers, and droppings stand.
 */
interface Herd {
  readonly liveAgents: number;
  readonly stalledAgents: number;
  readonly endedAgents: number;
  readonly pasture: Pasture;
}

/**
 * How the marker comes down. `hide` takes both overlays off through their
 * handles, for a screen that outlives the marker. `discard` drops the handles
 * without a host call, for a shutdown after the terminal UI has already
 * stopped: PiG's `OverlayHandle.hide()` is a synchronous host call there, and
 * the host never answers it, so asking would wedge the process.
 */
export type MarkerTeardown = "hide" | "discard";

/**
 * The marker. It counts the fleet on a timer of its own rather than being told:
 * the spawn store publishes no changes, and a run settles wherever it ends, so
 * there is nothing here to react to. It is drawn by two overlays — the cowboy's
 * row by the marker itself, the pasture's rows by `PastureView` — and the width
 * pi hands to `render` goes unused: each overlay is sized from the accessors
 * below instead.
 */
export class PresenceMarker implements Component {
  /**
   * The herd the marker draws: set by the first frame, re-set by every poll
   * that finds a different fleet. Null until a frame has counted.
   */
  private herd: Herd | null = null;

  private cowboyHandle: OverlayHandle | null = null;

  private pastureHandle: OverlayHandle | null = null;

  /** The host's own close for each mounted overlay: what takes an overlay down for good. */
  private closes: Array<() => void> = [];

  /** The request each overlay's mount answers, so a close can be waited on. */
  private requests: Array<Promise<unknown>> = [];

  private poll: ReturnType<typeof setInterval> | null = null;

  /** Whether the marker has been taken down: a taken-down marker takes no frame. */
  private disposed = false;

  /**
   * The grazing setting as of the last turn taken; null until the first frame.
   * Remembered because a flip redraws the pasture — appearing or going — and
   * only a changed pasture is repainted.
   */
  private grazing: boolean | null = null;

  constructor(
    private readonly tui: TUI,
    private readonly countAgents: () => AgentCounts,
    private readonly isGrazing: () => boolean,
    private readonly grass: BackgroundColor,
    private readonly random: Random,
  ) {}

  /** The cowboy's footprint: his own two columns, which no pasture widens. */
  get cowboyWidth(): number {
    return visibleWidth(indicatorMarker());
  }

  /**
   * The pasture overlay's width in columns: the square's edge in cells, and
   * zero with no pasture to draw. Derived fresh, so a fleet that grows or
   * shrinks never leaves the overlay wider than the square it draws.
   */
  get pastureWidth(): number {
    return this.drawnPasture().length * CELL_WIDTH;
  }

  /**
   * How far the cowboy is shifted from the right edge: the middle cell of the
   * square starts this many columns left of the last two columns he stands in
   * when he is flush right. A shift left is negative, as the overlay's offset
   * takes it. There is nothing to stand over without a pasture, so the shift is
   * 0.
   */
  get cowboyOffsetX(): number {
    const edge = this.drawnPasture().length;
    if (edge === 0) return 0;
    const middle = Math.floor(edge / 2) * CELL_WIDTH;
    return middle - (edge * CELL_WIDTH - this.cowboyWidth);
  }

  /** The cowboy's own row: one line, and no padding around him. */
  render(): string[] {
    this.frame();
    return [indicatorMarker()];
  }

  /**
   * The pasture's rows for the herd as it stands: none before the first frame,
   * and none while grazing is off.
   */
  pastureRows(): string[] {
    this.frame();
    return drawnRows(this.drawnPasture(), this.grass);
  }

  invalidate(): void {}

  /** The cowboy overlay's handle, once pi has shown it. */
  attachCowboy(handle: OverlayHandle): void {
    this.cowboyHandle = handle;
  }

  /** The pasture overlay's handle, once pi has shown it. */
  attachPasture(handle: OverlayHandle): void {
    this.pastureHandle = handle;
  }

  /** The host's own close for one mounted overlay. */
  attachClose(close: () => void): void {
    this.closes.push(close);
  }

  /** The request one mounted overlay answers, for `unmount` to wait on. */
  attachRequest(request: Promise<unknown>): void {
    this.requests.push(request);
  }

  /**
   * Take both overlays off the ui through the host's own close, and resolve
   * once the host has closed them. A handle's `hide` only asks for the overlay
   * to go away: a host that keeps an overlay's screen until its request settles
   * (pig) then has no room for the screen that comes next, which is exactly
   * what a screen opening asks this marker to make room for.
   */
  async unmount(): Promise<void> {
    const closes = this.closes;
    const requests = this.requests;
    this.closes = [];
    this.requests = [];
    // The handles are dropped without a host call: the close below is the one
    // that takes the overlays down.
    this.dispose("discard");
    for (const close of closes) close();
    await Promise.race([
      Promise.allSettled(requests),
      new Promise<void>((resolve) => setTimeout(resolve, HOST_CLOSE_WAIT_MS)),
    ]);
  }

  /** Take both overlays down, and the poll with them. */
  dispose(teardown: MarkerTeardown = "hide"): void {
    const hadPasture =
      this.drawnPasture().length > 0 &&
      (this.cowboyHandle !== null || this.pastureHandle !== null);
    this.disposed = true;
    if (this.poll !== null) {
      clearInterval(this.poll);
      this.poll = null;
    }
    if (teardown === "hide") {
      this.cowboyHandle?.hide();
      this.pastureHandle?.hide();
      // A hide only asks for a differential render, and the renderer leaves
      // emptied rows in place, so a taken-down pasture would linger on screen
      // as stale cells. Its removal forces the full re-render that clears them.
      if (hadPasture) this.tui.requestRender(true);
    }
    this.cowboyHandle = null;
    this.pastureHandle = null;
  }

  /**
   * The pasture to draw as the herd stands: the herd's placement while grazing
   * is on, and nothing before the first frame or while grazing is off.
   */
  private drawnPasture(): Pasture {
    return this.herd === null || !this.isGrazing() ? [] : this.herd.pasture;
  }

  /**
   * Take a frame: the first one counts the fleet and owns the poll from then on,
   * and every frame after it reads the setting, so the poll runs exactly while
   * grazing is on and the frame that finds it changed takes a turn. A marker that
   * is never drawn neither reads the fleet nor leaves a timer behind. Either half
   * being drawn takes the frame, because the cowboy and the pasture are drawn by
   * overlays with no order between them.
   */
  private frame(): void {
    if (this.disposed) return;
    const grazing = this.isGrazing();
    if (this.herd === null) {
      this.herd = this.place(this.countAgents());
      this.grazing = grazing;
    } else if (grazing !== this.grazing) {
      this.recount();
    }
    this.pollWhile(grazing);
  }

  /**
   * Run the poll exactly while grazing is on: started when the setting comes on
   * and cleared when it goes off. A repeated frame neither starts a second poll
   * nor stops the one that is already running.
   */
  private pollWhile(grazing: boolean): void {
    if (!grazing && this.poll !== null) {
      clearInterval(this.poll);
      this.poll = null;
    } else if (grazing && this.poll === null) {
      this.poll = setInterval(() => this.recount(), POLL_INTERVAL_MS);
    }
  }

  /**
   * Take a turn: a fleet that changed is re-placed, and a held herd that is
   * grazing takes one step. A turn that finds the setting flipped repaints with
   * both counts held, taking the pasture down or bringing it back, and takes the
   * poll down with it.
   */
  private recount(): void {
    const { live, stalled, ended } = this.countAgents();
    const grazing = this.isGrazing();
    const flipped = grazing !== this.grazing;
    // Gated on the last turn's setting: drawnPasture() already answers to the
    // new one, which is empty on exactly the flip this needs to catch.
    const hadPasture =
      (this.grazing ?? grazing) && (this.herd?.pasture.length ?? 0) > 0;

    if (
      this.herd === null ||
      live !== this.herd.liveAgents ||
      stalled !== this.herd.stalledAgents ||
      ended !== this.herd.endedAgents
    ) {
      this.herd = this.place({ live, stalled, ended });
    } else if (grazing && !flipped) {
      this.herd = {
        ...this.herd,
        pasture: moveHerd(this.herd.pasture, this.random),
      };
    } else if (!flipped) {
      return;
    }

    this.grazing = grazing;
    this.pollWhile(grazing);
    // With grazing off there is no pasture to draw and nothing under the cowboy
    // to shift, so a fleet that moves the herd changes nothing on screen. Only
    // the flip repaints, taking the pasture down or bringing it back.
    if (grazing || flipped) {
      // Taking the pasture down empties its rows, which a differential render
      // leaves in place — so its removal forces the full re-render that
      // clears them.
      const gone = hadPasture && this.drawnPasture().length === 0;
      this.tui.requestRender(gone);
    }
  }

  /** The herd a fleet feeds, reconciled from the herd the marker is holding. */
  private place({ live, stalled, ended }: AgentCounts): Herd {
    return {
      liveAgents: live,
      stalledAgents: stalled,
      endedAgents: ended,
      pasture: reconcilePasture(
        this.herd?.pasture ?? null,
        { cows: live, stalled, droppings: ended },
        this.random,
      ),
    };
  }
}

/**
 * The pasture's half of the marker, mounted as an overlay of its own on the row
 * under the cowboy's. It draws whatever marker the shell holds, so the two
 * overlays are mounted and taken down without either knowing the other.
 */
class PastureView implements Component {
  render(): string[] {
    return getIndicatorMount().marker?.pastureRows() ?? [];
  }

  invalidate(): void {}
}

/**
 * Show the marker in the top-right corner of the screen, over a pasture of one
 * 🐄 per working agent, one 💤 per stalled one, and one dropping per ended one,
 * while grazing is on.
 */
export function showExtensionIndicator(ui: ExtensionUIContext): void {
  const indicator = getIndicatorMount();
  // Remembered so the screen that closes can put the marker back on the ui it
  // was taken from; a hide forgets it.
  indicator.ui = ui;
  bindIndicatorEvents();
  // A screen holds the ui: the marker mounts when the last one closes.
  if (indicator.suspended) return;
  mountMarker(ui);
}

/**
 * Take the marker down: both its overlays, and the poll behind them. `discard`
 * leaves the overlays to a screen that is already gone (see `MarkerTeardown`).
 * The ui is forgotten with the handles, so a screen closing afterwards does
 * not bring back a marker that is no longer wanted.
 */
export function hideExtensionIndicator(
  teardown: MarkerTeardown = "hide",
): void {
  getIndicatorMount().ui = null;
  takeMarkerDown(teardown);
}

/**
 * Bind the marker to the screens that take the ui, once per shell. A screen
 * announces itself before the host is asked for it, so the marker is down
 * before the screen mounts, and it comes back only once the screen has closed.
 */
function bindIndicatorEvents(): void {
  const indicator = getIndicatorMount();
  if (!indicator.claimEventsBinding()) return;
  const bus = getEventBus();
  bus.on(UI_EVENTS.SCREEN_OPEN, async () => {
    // The hold is taken even with no marker up, so a show that lands under the
    // screen waits for it instead of mounting over it. Every screen waits for
    // the host close, not only the first: a second one that mounted while the
    // first close was still pending would find the overlay slot still taken.
    indicator.suspend();
    await unmountMarker();
  });
  bus.on(UI_EVENTS.SCREEN_CLOSE, () => {
    // A close with no hold of its own is a screen another flow opened, and a
    // marker still held by a second screen waits for that one.
    if (!indicator.release() || indicator.suspended) return;
    const ui = indicator.ui;
    if (ui !== null) mountMarker(ui);
  });
}

/** Mount the marker's two overlays on `ui`, from a timer of the extension's own. */
function mountMarker(ui: ExtensionUIContext): void {
  // Mounted from a timer rather than from the handler that asked for it: a host
  // call made inside an event handler belongs to that request, and a host that
  // cancels a request's outstanding calls when it returns (pig's packed
  // runtime) takes a persistent overlay down with it. A timer's call is the
  // extension's own, so the overlays outlive the session_start that mounted them.
  const indicator = getIndicatorMount();
  const claim = indicator.claimMount();
  setTimeout(() => {
    if (!indicator.holdsMount(claim)) return;
    // A marker a previous show left up comes down here, not when this one was
    // asked for: until the timer runs, that marker may still be the live one.
    // Only the marker goes; the ui is the one this mount is for.
    takeMarkerDown("hide");
    // The marker both factories write into: the cowboy's factory runs first and
    // is the one the shell holds, and the pasture hands its close to the same
    // marker so one unmount takes both overlays down.
    const mounted: { marker: PresenceMarker | null } = { marker: null };
    // A host that takes an overlay's promise back with an error leaves the
    // marker with nothing to do about it, and an unhandled rejection would take
    // the whole extension process down.
    const cowboyRequest = ui
      .custom<PresenceMarker>(
        (tui, _theme, _keybindings, done) => {
          const marker = new PresenceMarker(
            tui,
            agentCounts,
            grazingEnabled,
            pastureBackground,
            Math.random,
          );
          marker.attachClose(() => done(marker));
          mounted.marker = marker;
          indicator.marker = marker;
          return marker;
        },
        {
          overlay: true,
          overlayOptions: COWBOY_OVERLAY,
          // The factory ran first, so the marker in the shell is the one this handle controls.
          onHandle: (handle) => indicator.marker?.attachCowboy(handle),
        },
      )
      .catch(() => {});
    const pastureRequest = ui
      .custom(
        (_tui, _theme, _keybindings, done) => {
          mounted.marker?.attachClose(() => done(undefined));
          return new PastureView();
        },
        {
          overlay: true,
          overlayOptions: PASTURE_OVERLAY,
          // The cowboy's factory ran first, so the shell already holds the marker this view draws.
          onHandle: (handle) => indicator.marker?.attachPasture(handle),
        },
      )
      .catch(() => {});
    mounted.marker?.attachRequest(cowboyRequest);
    mounted.marker?.attachRequest(pastureRequest);
  }, 0);
}

/**
 * Take the marker off the ui for a screen that must be the only thing on it:
 * through the host's own close, and only once the host has taken it down.
 */
async function unmountMarker(): Promise<void> {
  const indicator = getIndicatorMount();
  // A close already in flight is the one this screen has to wait for; asking
  // again would find no marker and return before the host had finished.
  const pending = indicator.pendingUnmount;
  if (pending !== null) {
    await pending;
    return;
  }
  // A mount still queued belongs to the screen this call is making room for.
  indicator.claimMount();
  const marker = indicator.marker;
  indicator.marker = null;
  if (marker === null) return;
  const close = marker.unmount();
  indicator.pendingUnmount = close;
  try {
    await close;
  } finally {
    if (indicator.pendingUnmount === close) indicator.pendingUnmount = null;
  }
}

/**
 * Take the mounted marker down and forget it. Claiming the mount first
 * invalidates a mount still queued under a timer, so a show that has not run
 * yet cannot mount after this.
 */
function takeMarkerDown(teardown: MarkerTeardown): void {
  const indicator = getIndicatorMount();
  indicator.claimMount();
  const marker = indicator.marker;
  indicator.marker = null;
  marker?.dispose(teardown);
}

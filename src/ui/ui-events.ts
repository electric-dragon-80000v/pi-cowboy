/**
 * ui-events.ts — the extension's own events, and the bus they run on.
 *
 * A screen that covers the ui says so here rather than reaching into whatever
 * else draws on it: `SCREEN_OPEN` is emitted, and awaited, before the host is
 * asked for the screen, and `SCREEN_CLOSE` once the host has closed it. A
 * listener that draws on the ui takes its drawing down on the first and puts it
 * back on the second, and the screen never learns that anything else was there.
 */

/** The events a screen emits. */
export const UI_EVENTS = {
  /** A screen is about to be mounted over the ui. */
  SCREEN_OPEN: "screen:open",
  /** The screen has closed and the ui is the extension's again. */
  SCREEN_CLOSE: "screen:close",
} as const;

/** Every event name, flattened out of `UI_EVENTS`. */
type Flatten<T> = T extends object ? Flatten<T[keyof T]> : T;

/** One of the events a screen emits. */
export type UiEvent = Flatten<typeof UI_EVENTS>;

/** What each event takes: nothing, for now. */
type UiEventHandlers = {
  [UI_EVENTS.SCREEN_OPEN]: () => void | Promise<void>;
  [UI_EVENTS.SCREEN_CLOSE]: () => void | Promise<void>;
};

/** A handler for one event, as `on` takes it. */
export type UiEventHandler<E extends UiEvent> = UiEventHandlers[E];

/**
 * A bus keyed by event name. `emit` resolves once every handler registered for
 * the event has settled, so a caller can order its own work after them; a
 * handler registered twice is still one registration, and the function `on`
 * returns removes it.
 */
export class EventBus {
  private readonly handlers = new Map<
    UiEvent,
    Set<() => void | Promise<void>>
  >();

  /** Listen for one event until the returned function is called. */
  on<E extends UiEvent>(event: E, handler: UiEventHandler<E>): () => void {
    const handlers =
      this.handlers.get(event) ?? new Set<() => void | Promise<void>>();
    handlers.add(handler);
    this.handlers.set(event, handlers);
    return () => {
      handlers.delete(handler);
    };
  }

  /**
   * Whether anything listens for one event. A caller with nothing to wait for
   * can skip the await, and the work it was ordering stays in its own turn.
   */
  has(event: UiEvent): boolean {
    return (this.handlers.get(event)?.size ?? 0) > 0;
  }

  /** Run every handler for the event, and resolve once all of them have. */
  async emit(event: UiEvent): Promise<void> {
    const handlers = [...(this.handlers.get(event) ?? [])];
    await Promise.all(handlers.map(async (handler) => handler()));
  }
}

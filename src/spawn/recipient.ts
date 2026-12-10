/**
 * recipient.ts — who hears about a run.
 *
 * A run's news is only news if somebody is waiting to read it, and that is a
 * property of the run itself, not of the channel the news travels on: a
 * `manual` run writes its report file only when the parent asks, so nothing it
 * does in between is news; a foreground run's parent is blocked in the call that
 * started it and reads the ending as that call's return.
 *
 * So the question has one answer, given once. Everything that announces a run
 * asks `recipientFor` first and works on the `Recipient` it returns, and a
 * `Recipient` is not constructible any other way — a run nobody is waiting for
 * cannot reach an announcer at all.
 */

import {
  DEFAULT_ORCHESTRATE_MODE,
  type AgentSpawn,
  type AutoRun,
} from "../types.js";
import type { CueEvent } from "../templates/orchestrators/types.js";

declare const RECIPIENT: unique symbol;

/**
 * A run whose parent is waiting to be told how it went: one that reports on its
 * own, and whose parent is not blocked in the call that started it.
 */
export type Recipient = AutoRun & { readonly [RECIPIENT]: true };

/**
 * The recipient of a run's news, or undefined when nobody is waiting.
 *
 * Both facts are read from the spawn rather than from what this process
 * remembered asking for: a reload replaces the process but not the record, so a
 * restored run answers exactly as the run it launched did.
 */
export function recipientFor(spawn: AgentSpawn): Recipient | undefined {
  if (spawn.display.orchestrate !== DEFAULT_ORCHESTRATE_MODE) {
    return undefined;
  }
  // A record written before the flag was kept defaults to background, which is
  // what the tool does when a call omits it.
  if (!(spawn.display.invocation?.runInBackground ?? true)) return undefined;
  return spawn as Recipient;
}

/** Where a cue's news lands: in the blocking call's return, or a follow-up once the parent's turn ends. */
export type CueDelivery = "call-result" | "follow-up";

/**
 * The channel each cue travels on. Exhaustive over `CueEvent`, so a cue added to
 * the template set fails to compile until its channel is decided.
 */
export const CUE_DELIVERY = {
  spawned: "call-result",
  queued: "call-result",
  settled: "follow-up",
  stalled: "follow-up",
} as const satisfies Record<CueEvent, CueDelivery>;

/**
 * What each queued nudge carries beyond the run it is about. A kind with nothing
 * to say has no fields — `Record<never, never>`, not `Record<string, never>`,
 * which would claim every field and swallow the `kind` it is intersected with.
 */
export interface NudgePayloads {
  settled: Record<never, never>;
  stalled: Record<never, never>;
  "follow-up": { readonly deliverable: string };
}

/**
 * One run's news waiting on the batch window: the run, the kind, and exactly
 * that kind's payload. Derived from `NudgePayloads`, so a new kind fails to
 * compile until its payload is named, and a payload cannot be attached to a kind
 * that does not carry it.
 */
export type QueuedNudge = {
  [K in keyof NudgePayloads]: {
    readonly kind: K;
    readonly agentId: string;
  } & NudgePayloads[K];
}[keyof NudgePayloads];

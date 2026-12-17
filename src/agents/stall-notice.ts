/**
 * stall-notice.ts — the message a parent reads when a live run stops working.
 *
 * The wording belongs to the run's orchestrator template, so this module only
 * supplies the facts and steps aside when the template defines no stalled cue.
 */

import { getStore } from "../shell.js";
import type { Recipient } from "../spawn/recipient.js";
import { stalledCueContext } from "../templates/orchestrators/context.js";
import { cueDefined, renderCue } from "../templates/orchestrators/cues.js";
import { BUILTIN_MULTIPLEXER } from "./multiplexer-registry.js";
import { ensureStatusToolRegistered } from "./tool-status.js";

/**
 * The message a stall becomes, or undefined when there is nothing to send: the
 * run's template defines no stalled cue, or the run stopped stalling before the
 * message was built.
 *
 * The stall threshold is the silence a stall is declared after; the cue reads it
 * as `silent_for` rather than carrying a number of its own.
 */
export function stallNotice(
  spawn: Recipient,
): { content: string; fallback: string; kind: "stalled" } | undefined {
  if (spawn.lifecycle.phase !== "stalled") return undefined;
  const cues = spawn.display.orchestration.cues;
  if (!cueDefined(cues, "stalled")) return undefined;

  // The cue tells the parent to look the run up with cowboy_status, so the tool
  // has to be in the session before this message naming it is sent.
  ensureStatusToolRegistered();

  const headline = `[Cowboy agent "${spawn.display.type}" ${spawn.id} stalled]`;
  const body = renderCue(
    cues,
    "stalled",
    stalledCueContext({
      agentId: spawn.id,
      task: spawn.display.taskSlug ?? spawn.display.description,
      silentForMs: getStore().agent.stallThreshold * 1_000,
      multiplexerId: getStore().multiplexer || BUILTIN_MULTIPLEXER,
    }),
  );
  return {
    content: `${headline}\n\n${body}`,
    fallback: headline,
    kind: "stalled",
  };
}

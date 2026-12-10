/**
 * opencode-steering.ts — what a runtime lays over opencode: a steer through the
 * pane surface, for every multiplexer whose pane can name the program in front
 * of it and re-check that id as it writes.
 *
 * opencode reports no OSC 7501 status, so pi-cowboy's agent surface refuses
 * every message into it — a program that says nothing could be sitting on an
 * approval dialog. That refusal is right for the agent surface and wrong for
 * opencode, whose composer reads a paste whether or not its status is known.
 * Steering therefore goes through the pane surface, the way Freebuff's own
 * harness steers it: the text and its Enter travel as one write to the process
 * holding the terminal's foreground, and the multiplexer re-checks that pid as
 * it writes.
 *
 * It is a decoration, not a second harness: `opencode` keeps its id, label,
 * argv, config codec, model list and stop keys, and only the steer changes — so
 * every spawn, template and setting that already names `opencode` gets this
 * route without being renamed.
 */

import type { DeliverOutcome } from "../agents/agent-host.js";
import type { HarnessLayer } from "../agents/harness/harness-decoration.js";

/**
 * opencode with this route's steering: the harness's own launch, and a steer
 * that writes instead of asking the agent surface for a status no opencode
 * reports.
 */
export function opencodePaneSteering(): HarnessLayer {
  return {
    steer: async (request, next) => {
      const { pane, paneId, message, signal } = request;
      // Both halves are needed: an id to write to, and a write that re-checks
      // it. A pane without them keeps its own agent surface, whose refusals are
      // the honest answer there.
      if (pane.foregroundPid === undefined || pane.submit === undefined) {
        return next(request);
      }
      let pid: number | undefined;
      try {
        pid = await pane.foregroundPid(paneId);
      } catch (error) {
        return notSubmitted(
          `the multiplexer could not read the program in front of ${paneId} (${reason(error)})`,
        );
      }
      if (pid === undefined) {
        return notSubmitted(
          `pane ${paneId} is at its shell prompt, not an agent`,
        );
      }
      try {
        // No focus report first: a bare Escape is an interrupt key to a composer
        // that may be mid-turn. Delivery is the message and its Enter, nothing
        // else.
        await pane.submit(paneId, message, pid, signal);
        return { kind: "submitted" };
      } catch (error) {
        return notSubmitted(
          `pane ${paneId} did not take the message (${reason(error)})`,
        );
      }
    },
  };
}

/** A refusal: nothing was typed, and the reason says what stopped it. */
function notSubmitted(detail: string): DeliverOutcome {
  return {
    kind: "not-submitted",
    detail: `${detail}; nothing was submitted.`,
  };
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

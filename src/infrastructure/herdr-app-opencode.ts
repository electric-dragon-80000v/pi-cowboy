/**
 * herdr-app-opencode.ts — what this runtime lays over opencode under Herdr App:
 * its own steering route, through the pane surface.
 *
 * opencode reports no OSC 7501 status to hc, so pi-cowboy's agent surface
 * refuses every message into it — a program that says nothing could be sitting
 * on an approval dialog. That refusal is right for the agent surface and wrong
 * for opencode, whose composer reads a paste whether or not its status is
 * known. Steering therefore goes through the pane surface, the way Freebuff's
 * own harness steers it: the text and its Enter travel as one paste into the
 * process holding the terminal's foreground, and the multiplexer re-checks that
 * pid as it writes.
 *
 * It is a decoration, not a second harness: `opencode` keeps its id, label,
 * argv, config codec, model list and stop keys, and only the steer changes — so
 * every spawn, template and setting that already names `opencode` gets this
 * route without being renamed.
 */

import type { DeliverOutcome } from "../agents/agent-host.js";
import type { HarnessLayer } from "../agents/harness/harness-decoration.js";
import { HERDR_APP } from "../host-multiplexer.js";
import type { HcPane } from "./herdr-app/pane.js";

/**
 * opencode with this route's steering: the harness's own launch, and a steer
 * that pastes instead of asking the agent surface for a status no opencode
 * reports.
 */
export function opencodePaneSteering(): HarnessLayer {
  return {
    steer: async (request, next) => {
      const { pane, paneId, message, signal } = request;
      // Another multiplexer runs opencode through its own agent surface.
      if (pane.kind !== HERDR_APP) return next(request);
      const hc = pane as HcPane;
      if (hc.submit === undefined) return next(request);
      let pid: number | undefined;
      try {
        pid = await hc.foregroundPid(paneId);
      } catch (error) {
        return notSubmitted(
          `herdr-core could not read terminal ${paneId} (${reason(error)})`,
        );
      }
      if (pid === undefined) {
        return notSubmitted(
          `terminal ${paneId} is at its shell prompt, not an agent`,
        );
      }
      try {
        // No focus report first: hc's report is a bare Escape, which a composer
        // that may be mid-turn would read as its interrupt key. Delivery is the
        // paste and its Enter, nothing else.
        await hc.submit(paneId, message, pid, signal);
        return { kind: "submitted" };
      } catch (error) {
        return notSubmitted(
          `terminal ${paneId} did not take the message (${reason(error)})`,
        );
      }
    },
  };
}

/** hc's own refusal shape: nothing was typed, and the reason says what stopped it. */
function notSubmitted(detail: string): DeliverOutcome {
  return { kind: "not-submitted", detail: `${detail}; nothing was submitted.` };
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

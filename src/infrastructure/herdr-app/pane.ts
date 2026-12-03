/**
 * pane.ts — the pane surface with Herdr App's foreground report beside it.
 *
 * `foregroundPid` is not part of the peer's `PaneControl`: a harness pasting a
 * message through `submit` needs the id, and no launcher told this runtime which
 * process it started. The type lives here, apart from the runtime that builds
 * the pane and the steering layer that reads it, so neither has to import the
 * other.
 */

import type { PaneControl } from "../../agents/agent-host.js";

export type HcPane = PaneControl & {
  focusPane(paneId: string): Promise<void>;
  foregroundPid(paneId: string): Promise<number | undefined>;
};

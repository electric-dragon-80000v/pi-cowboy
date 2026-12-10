/**
 * pane.ts — the pane surface with Herdr App's foreground report beside it.
 *
 * `foregroundPid` and `focusPane` are optional on `PaneControl`, and this
 * runtime always offers both: a harness pasting a message through `submit`
 * needs the id, and no launcher told this runtime which process it started. The
 * type lives here, apart from the runtime that builds the pane, so the layer
 * that reads the surface does not have to import the runtime.
 */

import type { PaneControl } from "../../agents/agent-host.js";

export type HcPane = PaneControl & {
  focusPane(paneId: string): Promise<void>;
  foregroundPid(paneId: string): Promise<number | undefined>;
};

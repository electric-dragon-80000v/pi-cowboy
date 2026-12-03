/**
 * execution-runtime.ts — one multiplexer's assembled runtime for one parent
 * session.
 *
 * The runtime is the host's whole surface: where placements go, how the human's
 * window shows them, the pane surface a harness prepares through, and the
 * placements the multiplexer owns. It also carries the harness layers only this
 * host needs — a steering route its panes require, for one — so that behaviour
 * travels with the runtime that depends on it instead of being named in the
 * composition root.
 *
 * This module sits above the two contracts it names rather than inside either:
 * the host surface (agent-host.ts) and the harness decoration vocabulary
 * (harness/harness-decoration.ts). A runtime is the one thing that belongs to
 * both.
 */

import type {
  AgentHost,
  AgentMultiplexer,
  AgentView,
  PaneControl,
  PlacementCatalog,
} from "./agent-host.js";
import type { AnyHarnessId } from "./harness.js";
import type { HarnessLayer } from "./harness/harness-decoration.js";

/** One harness layer a multiplexer needs laid over a harness when it hosts the session. */
export interface HarnessLayerBinding {
  /** The harness the layer applies to: a built-in's id or a plugin's. */
  readonly id: AnyHarnessId;
  /** What the layer declares over that harness; its unused members stay the base's. */
  readonly layer: HarnessLayer;
}

/** One multiplexer's host + view + pane control + placement catalog, built once per parent session. */
export interface ExecutionRuntime {
  readonly host: AgentHost;
  readonly view: AgentView;
  /** The pane surface every harness this session launches under prepares through. */
  readonly pane: PaneControl;
  /** The multiplexer's view of the placements it owns (discovery, observation, path spelling). */
  readonly placements: PlacementCatalog;
  /** The multiplexer id this runtime was built from; the value a persisted address records. */
  readonly multiplexer: AgentMultiplexer;
  /**
   * Harness layers this multiplexer needs, laid over the harnesses it names once
   * it is this session's host. A multiplexer registered into every session
   * declares here what only its own panes require, so a session it does not host
   * never gets them.
   */
  readonly harnessLayers?: readonly HarnessLayerBinding[];
}

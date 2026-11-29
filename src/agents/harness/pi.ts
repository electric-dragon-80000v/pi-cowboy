/**
 * harness/pi.ts — the pi harness: the family's namesake binary.
 *
 * pi is already the pane shell's `pi`, so unlike its siblings nothing has to be
 * forwarded: its argv and model list are the family's own, which pi-compatible.ts
 * assembles for every pi-compatible binary, and its store is pi-store.ts's. The
 * launcher is installed only when the spawn carries env overrides — the one
 * thing a real binary cannot be handed any other way.
 */

import path from "node:path";
import { type Harness, type PiFamilyLaunchRequest } from "../harness.js";
import { subagentLauncherBinDirFor } from "../../paths.js";
import { installPaneLauncher, launchEnvBody } from "./pane-launcher.js";
import { buildPiLaunchArgs, piFamilyListModels } from "./pi-compatible.js";
import { readHandoverRecordsOf } from "./pi-session.js";
import { piStore } from "./pi-store.js";
import { steerThroughAgentSurface } from "./steer.js";
import { stopWithKeys } from "./stop-keys.js";

/** Signature the env launcher carries, so verification proves which launcher landed. */
const PI_ENV_LAUNCHER_SIGNATURE = "PI_ENV_LAUNCHER_4c7d19";

/** Token the verify command echoes once the env launcher body is confirmed. */
const PI_ENV_READY_MARKER = "PI_ENV_VERIFIED";

/**
 * Real pi is already the pane shell's `pi`, so it is always launchable, but
 * every launch still installs the wrapper: herdr's pi screen keys on
 * `HERDR_AGENT`, and the wrapper is what hands it to the child — typing the
 * export into the pane would be interactive-shell syntax again. A launch with
 * no env overrides hands through to the real binary unchanged; a launch with
 * overrides sources them in the wrapper, which is the one way a real binary
 * takes a per-launch environment. Its argv is the family's shared assembly —
 * pi is the family's namesake — and its model list is the family's shared
 * catalog.
 */
export const piHarness: Harness<PiFamilyLaunchRequest> = {
  agentMultiplexerKind: "pi",
  availability: () => ({ status: "available" }),
  // The real binary is a pi binary like any other: same store, so the same
  // inheritance and the same export its siblings get from the factory.
  inheritedEnv: () => piStore.inheritedEnv(process.env),
  reservedEnvVars: () => piStore.reservedNames,
  readHandoverRecords: readHandoverRecordsOf(piStore),
  async prepare({ pane, paneId, launch }): Promise<void> {
    await installPaneLauncher(pane, paneId, {
      file: path.join(subagentLauncherBinDirFor(launch.subagentId), "pi"),
      commandName: "pi",
      binary: "pi",
      script: [
        "export HERDR_AGENT=pi",
        launchEnvBody(launch.envFile, 'exec "$COWBOY_REAL" "$@"'),
      ].join("\n"),
      signature: PI_ENV_LAUNCHER_SIGNATURE,
      readyMarker: PI_ENV_READY_MARKER,
    });
  },
  buildArgs: buildPiLaunchArgs,
  // pi's TUI binds ctrl+d to quit; ctrl+c only clears the editor.
  stop: stopWithKeys(["ctrl+d"]),
  steer: steerThroughAgentSurface,
  listModels: piFamilyListModels,
  teardown: async () => {},
};

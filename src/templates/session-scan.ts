/**
 * session-scan.ts — the user, project and shared template directories a hosted
 * session offers, and the scan that registers what they hold.
 */
import * as path from "node:path";
import {
  getAgentDir,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { projectDirName } from "../paths.js";
import { getStore } from "../shell.js";
import {
  registerAgents,
  setAgentScanDirs,
  scanAndMerge,
} from "./agents/agent-types.js";
import {
  registerOrchestrators,
  setOrchestratorScanDirs,
  scanAndMergeOrchestrators,
} from "./orchestrators/orchestrator-types.js";

export async function scanAndRegisterAgents(
  ctx: ExtensionContext,
): Promise<void> {
  const agentDirPath = getAgentDir();
  const userAgentDir = path.join(agentDirPath, "agents");
  const projectTrusted = ctx.isProjectTrusted();
  const sharedAgentDir = projectTrusted
    ? path.join(ctx.cwd, ".agents", "agents")
    : "";
  const projectAgentDir = projectTrusted
    ? path.join(ctx.cwd, projectDirName(), "agents")
    : "";

  // Scan dirs persist for on-demand discovery later in the session.
  setAgentScanDirs(userAgentDir, projectAgentDir, sharedAgentDir);

  const disableDefaults = getStore().agent.disableDefaultAgents;

  const scanned = await scanAndMerge({
    disableDefaultAgents: disableDefaults,
    // The sink makes skipped malformed files visible.
    notify: (message, kind) => {
      ctx.ui.notify(message, kind);
    },
    // A registered name, or a template file used when that name registers nothing.
    configured: getStore().agent.defaultAgentType,
  });

  registerAgents(scanned.merged, {
    disableDefaultAgents: disableDefaults,
    fallback: scanned.fallback,
  });
}

export async function scanAndRegisterOrchestrators(
  ctx: ExtensionContext,
): Promise<void> {
  const agentDirPath = getAgentDir();
  const userOrchestratorDir = path.join(agentDirPath, "orchestrators");
  const projectTrusted = ctx.isProjectTrusted();
  const sharedOrchestratorDir = projectTrusted
    ? path.join(ctx.cwd, ".agents", "orchestrators")
    : "";
  const projectOrchestratorDir = projectTrusted
    ? path.join(ctx.cwd, projectDirName(), "orchestrators")
    : "";

  // Scan dirs persist for on-demand discovery later in the session.
  setOrchestratorScanDirs(
    userOrchestratorDir,
    projectOrchestratorDir,
    sharedOrchestratorDir,
  );

  const scanned = await scanAndMergeOrchestrators({
    // The sink makes skipped malformed files visible.
    notify: (message, kind) => {
      ctx.ui.notify(message, kind);
    },
    // A registered name, or a template file used when that name registers nothing.
    configured: getStore().agent.defaultOrchestrator,
  });

  registerOrchestrators(scanned.merged, { fallback: scanned.fallback });
}

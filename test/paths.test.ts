/**
 * paths.test.ts — unit tests for the lazily-resolved directory getters.
 * Pins each host's precedence (the override its own directories name, else
 * `agent` under its configuration root) and per-call resolution (no
 * module-scope snapshot, which would freeze the wrong directory for a
 * subagent whose env differs).
 */
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import * as fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agentDir,
  canonicalPath,
  configRoot,
  defaultExtensionDir,
  defaultWorktreeRoot,
  EXTENSION_NAME,
  hostAgent,
  projectDirName,
} from "../src/paths.js";
import { customPromptPath } from "../src/config/config-io.js";

const ENV_VAR = "PI_CODING_AGENT_DIR";

/** Every variable a resolution reads: cleared per test so the shell's own environment cannot decide one. */
const ENV_VARS = [
  "AI_AGENT",
  ENV_VAR,
  "PIG_CODING_AGENT_DIR",
  "PIG_HOME",
  "PIG_USE_PI_DIRS",
  "XDG_CONFIG_HOME",
] as const;

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = {};
  for (const name of ENV_VARS) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of ENV_VARS) {
    const value = savedEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("agentDir", () => {
  it("defaults to pi's agent dir (~/.pi/agent) with no override", () => {
    expect(agentDir()).toBe(join(homedir(), ".pi", "agent"));
  });

  it("honors the PI_CODING_AGENT_DIR override", () => {
    process.env[ENV_VAR] = "/custom/agent";
    expect(agentDir()).toBe("/custom/agent");
  });

  it("expands a bare ~ to the home directory", () => {
    process.env[ENV_VAR] = "~";
    expect(agentDir()).toBe(homedir());
  });

  it("expands a leading ~/ to the home directory", () => {
    process.env[ENV_VAR] = "~/my-agents";
    expect(agentDir()).toBe(join(homedir(), "my-agents"));
  });

  it("treats an empty override as unset (pi's truthiness check)", () => {
    process.env[ENV_VAR] = "";
    expect(agentDir()).toBe(join(homedir(), ".pi", "agent"));
  });

  it("re-reads the environment on every call (no module-scope snapshot)", () => {
    expect(agentDir()).toBe(join(homedir(), ".pi", "agent"));
    process.env[ENV_VAR] = "/later/agent";
    expect(agentDir()).toBe("/later/agent");
  });
});

describe("host detection", () => {
  it("takes each host's own name from AI_AGENT", () => {
    expect(hostAgent()).toBe("pi");
    process.env.AI_AGENT = "pi";
    expect(hostAgent()).toBe("pi");
    process.env.AI_AGENT = "pig";
    expect(hostAgent()).toBe("pig");
  });

  it("names the project resource directory after the host", () => {
    expect(projectDirName()).toBe(".pi");
    process.env.AI_AGENT = "pig";
    expect(projectDirName()).toBe(".pig");
    process.env.PIG_USE_PI_DIRS = "1";
    expect(projectDirName()).toBe(".pi");
  });

  it("builds pi's root under the home directory", () => {
    expect(configRoot()).toBe(join(homedir(), ".pi"));
  });
});

describe("under PiG", () => {
  beforeEach(() => {
    process.env.AI_AGENT = "pig";
  });

  it("builds its default root under the home directory", () => {
    expect(configRoot()).toBe(join(homedir(), ".pig"));
    expect(agentDir()).toBe(join(homedir(), ".pig", "agent"));
  });

  it("honors PIG_HOME as the configuration root", () => {
    process.env.PIG_HOME = "/pig/home";
    expect(configRoot()).toBe("/pig/home");
    expect(agentDir()).toBe(join("/pig/home", "agent"));
  });

  it("falls back to $XDG_CONFIG_HOME/pig for the root", () => {
    process.env.XDG_CONFIG_HOME = "/xdg";
    expect(configRoot()).toBe(join("/xdg", "pig"));
  });

  it("prefers PIG_HOME to XDG_CONFIG_HOME", () => {
    process.env.PIG_HOME = "/pig/home";
    process.env.XDG_CONFIG_HOME = "/xdg";
    expect(configRoot()).toBe("/pig/home");
  });

  it("honors PIG_CODING_AGENT_DIR and ignores pi's override", () => {
    process.env.PIG_CODING_AGENT_DIR = "~/pig-agents";
    process.env[ENV_VAR] = "/pi/agent";
    expect(agentDir()).toBe(join(homedir(), "pig-agents"));
  });

  it("keeps its derived paths under its own root", () => {
    expect(defaultExtensionDir()).toBe(
      join(homedir(), ".pig", "agent", EXTENSION_NAME),
    );
    expect(defaultWorktreeRoot()).toBe(
      join(homedir(), ".pig", "agent", EXTENSION_NAME, "worktrees"),
    );
  });

  it("uses pi's directories in shared mode", () => {
    process.env.PIG_USE_PI_DIRS = "1";
    process.env.PIG_HOME = "/pig/home";
    process.env[ENV_VAR] = "/shared/agent";
    expect(configRoot()).toBe(join(homedir(), ".pi"));
    expect(agentDir()).toBe("/shared/agent");
  });

  it("enables sharing only on the exact value 1", () => {
    process.env.PIG_USE_PI_DIRS = "true";
    expect(configRoot()).toBe(join(homedir(), ".pig"));
  });
});

describe("derived paths", () => {
  it("defaultExtensionDir joins the agent dir and the extension name", () => {
    expect(defaultExtensionDir()).toBe(
      join(homedir(), ".pi", "agent", EXTENSION_NAME),
    );
  });

  it("defaultWorktreeRoot is <extension dir>/worktrees", () => {
    expect(defaultWorktreeRoot()).toBe(
      join(homedir(), ".pi", "agent", EXTENSION_NAME, "worktrees"),
    );
  });

  it("derived paths follow the env override at call time", () => {
    process.env[ENV_VAR] = "~/agents";
    expect(defaultExtensionDir()).toBe(
      join(homedir(), "agents", EXTENSION_NAME),
    );
    expect(defaultWorktreeRoot()).toBe(
      join(homedir(), "agents", EXTENSION_NAME, "worktrees"),
    );
    expect(customPromptPath()).toBe(
      join(homedir(), "agents", EXTENSION_NAME, "prompt.md"),
    );
  });
});

describe("canonicalPath", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(join(tmpdir(), "canonical-path-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("resolves a symlinked spelling to the directory it names", () => {
    fs.mkdirSync(join(root, "real"));
    fs.symlinkSync(join(root, "real"), join(root, "link"));
    expect(canonicalPath(join(root, "link"))).toBe(
      canonicalPath(join(root, "real")),
    );
  });

  it("collapses a dot-dot spelling to the same directory", () => {
    fs.mkdirSync(join(root, "dir"), { recursive: true });
    expect(canonicalPath(join(root, "dir", "..", "dir"))).toBe(
      canonicalPath(join(root, "dir")),
    );
  });

  it("has no spelling for a path that does not exist", () => {
    expect(canonicalPath(join(root, "absent"))).toBeUndefined();
  });
});

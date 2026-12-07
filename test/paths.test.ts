/**
 * paths.test.ts — the host resolves its own directories, so these tests pin
 * that every path here is built from the host's answer instead of one derived
 * from the environment: the host's agent dir and project directory name, read
 * per call.
 */
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import * as fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONFIG_DIR_NAME as HOST_CONFIG_DIR_NAME,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import {
  canonicalPath,
  defaultExtensionDir,
  defaultWorktreeRoot,
  expandTilde,
  EXTENSION_NAME,
  projectDirName,
} from "../src/paths.js";
import { customPromptPath } from "../src/config/config-io.js";

const AGENT_DIR_ENV_VAR = "PI_CODING_AGENT_DIR";

describe("the host's directories", () => {
  let savedAgentDir: string | undefined;

  beforeEach(() => {
    savedAgentDir = process.env[AGENT_DIR_ENV_VAR];
  });

  afterEach(() => {
    if (savedAgentDir === undefined) delete process.env[AGENT_DIR_ENV_VAR];
    else process.env[AGENT_DIR_ENV_VAR] = savedAgentDir;
  });

  it("builds every derived path under the host's agent dir", () => {
    expect(defaultExtensionDir()).toBe(join(getAgentDir(), EXTENSION_NAME));
    expect(defaultWorktreeRoot()).toBe(
      join(defaultExtensionDir(), "worktrees"),
    );
    expect(customPromptPath()).toBe(join(defaultExtensionDir(), "prompt.md"));
  });

  it("reads the host's agent dir on every call", () => {
    const before = defaultExtensionDir();
    const moved = fs.mkdtempSync(join(tmpdir(), "agent-dir-"));
    try {
      process.env[AGENT_DIR_ENV_VAR] = moved;
      expect(defaultExtensionDir()).not.toBe(before);
      expect(defaultExtensionDir()).toBe(join(getAgentDir(), EXTENSION_NAME));
    } finally {
      fs.rmSync(moved, { recursive: true, force: true });
    }
  });

  it("names the project directory the way the host does", () => {
    expect(projectDirName()).toBe(HOST_CONFIG_DIR_NAME);
  });
});

describe("a PiG host", () => {
  it("follows the directories its binding reports", async () => {
    vi.resetModules();
    vi.doMock("@earendil-works/pi-coding-agent", () => ({
      getAgentDir: () => "/pig/agent",
      CONFIG_DIR_NAME: ".pig",
    }));
    const paths = await import("../src/paths.js");
    expect(paths.projectDirName()).toBe(".pig");
    expect(paths.defaultExtensionDir()).toBe(
      join("/pig/agent", EXTENSION_NAME),
    );
    expect(paths.defaultWorktreeRoot()).toBe(
      join("/pig/agent", EXTENSION_NAME, "worktrees"),
    );
    vi.doUnmock("@earendil-works/pi-coding-agent");
    vi.resetModules();
  });
});

describe("expandTilde", () => {
  it("expands a bare ~ to the home directory", () => {
    expect(expandTilde("~")).toBe(homedir());
  });

  it("expands a leading ~/ to the home directory", () => {
    expect(expandTilde("~/my-agents")).toBe(join(homedir(), "my-agents"));
  });

  it("leaves any other path alone", () => {
    expect(expandTilde("/absolute/agent")).toBe("/absolute/agent");
    expect(expandTilde("relative/agent")).toBe("relative/agent");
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

/**
 * agent-types.test.ts — Registry: registration, name resolution, listing, the
 * configured file's fallback entry, and the scan-and-merge entry point. The
 * registry is session state, so every test starts it empty.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAgentConfig,
  getAvailableTypes,
  registerAgents,
  resolveType,
  scanAndMerge,
  setAgentScanDirs,
} from "../src/templates/agents/agent-types.js";
import type { AgentConfig } from "../src/agents/types.js";
import {
  createSessionTemplates,
  installSessionRegistries,
  setSessionTemplates,
} from "../src/shell.js";

function agent(name: string): AgentConfig {
  return { name, description: `${name} agent`, systemPrompt: "" };
}

beforeEach(() => {
  setSessionTemplates(createSessionTemplates());
  installSessionRegistries();
});

describe("registerAgents fallback", () => {
  it("resolves the configured file's entry without offering it as a type", () => {
    const fromFile = agent("pure");

    registerAgents(new Map([["alpha", agent("alpha")]]), {
      fallback: new Map([["/tmp/pure.toml", fromFile]]),
    });

    expect(resolveType("/tmp/pure.toml")).toEqual({
      kind: "resolved",
      key: "/tmp/pure.toml",
    });
    expect(getAgentConfig("/tmp/pure.toml")).toBe(fromFile);
    expect(getAvailableTypes()).not.toContain("/tmp/pure.toml");
  });

  it("lets a registered name win over a fallback entry", () => {
    const registered = agent("pure");

    registerAgents(new Map([["pure", registered]]), {
      fallback: new Map([["/tmp/pure.toml", agent("pure")]]),
    });

    expect(getAgentConfig("pure")).toBe(registered);
    expect(getAgentConfig("/tmp/pure.toml")).toBeDefined();
  });

  it("clears the fallback of a previous session", () => {
    registerAgents(new Map(), {
      fallback: new Map([["/tmp/pure.toml", agent("pure")]]),
    });

    registerAgents(new Map());

    expect(resolveType("/tmp/pure.toml")).toEqual({ kind: "not-found" });
  });
});

describe("resolveType", () => {
  it("answers the exact name, then a single case-insensitive one", () => {
    registerAgents(
      new Map([
        ["Code-Reviewer", agent("Code-Reviewer")],
        ["researcher", agent("researcher")],
      ]),
    );

    expect(resolveType("researcher")).toEqual({
      kind: "resolved",
      key: "researcher",
    });
    expect(resolveType("code-reviewer")).toEqual({
      kind: "resolved",
      key: "Code-Reviewer",
    });
  });

  it("refuses to guess between names differing only by case", () => {
    registerAgents(
      new Map([
        ["Twin", agent("Twin")],
        ["twin", agent("twin")],
      ]),
    );

    expect(resolveType("TWIN")).toEqual({
      kind: "ambiguous",
      candidates: ["Twin", "twin"],
    });
  });

  it("answers nothing for an unknown or empty name", () => {
    registerAgents(new Map());

    expect(resolveType("nope")).toEqual({ kind: "not-found" });
    expect(resolveType("")).toEqual({ kind: "not-found" });
  });
});

describe("scanAndMerge configured fallback", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function tempDir(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cowboy-agent-cfg-"));
    dirs.push(dir);
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content);
    }
    return dir;
  }

  const PURE = 'name = "pure"\ndescription = "from the file"\n';

  it("keys the configured file by the setting's value", async () => {
    const file = path.join(tempDir({ "pure.toml": PURE }), "pure.toml");
    setAgentScanDirs("", "");

    const { merged, fallback } = await scanAndMerge({
      disableDefaultAgents: true,
      configured: file,
    });

    // The file is the configured value, not a discovery entry.
    expect(merged.has("pure")).toBe(false);
    const config = fallback.get(file)!;
    expect(config.name).toBe("pure");
    expect(config.description).toBe("from the file");
  });

  it("keeps the file out of play when the value names a registered agent", async () => {
    const userDir = tempDir({ "pure.toml": PURE });
    setAgentScanDirs(userDir, "");
    const notify = vi.fn();

    const { merged, fallback } = await scanAndMerge({
      disableDefaultAgents: true,
      configured: "pure",
      notify,
    });

    expect(merged.has("pure")).toBe(true);
    expect(fallback.size).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it("reports the built-in fallback when the configured path names no file", async () => {
    setAgentScanDirs("", "");
    const notify = vi.fn();

    const { fallback } = await scanAndMerge({
      disableDefaultAgents: true,
      configured: "/definitely/not/here.toml",
      notify,
    });

    expect(fallback.size).toBe(0);
    expect(notify).toHaveBeenCalledWith(
      'Selected agent type "/definitely/not/here.toml" could not be found. Falling back to general-purpose.',
      "warning",
    );
  });

  it("does not report the built-in type when the built-ins are off", async () => {
    setAgentScanDirs("", "");
    const notify = vi.fn();

    const { fallback } = await scanAndMerge({
      disableDefaultAgents: true,
      configured: "general-purpose",
      notify,
    });

    expect(fallback.size).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it("warns when the configured file exists but cannot be used", async () => {
    const file = path.join(
      tempDir({ "broken.toml": "name = " }),
      "broken.toml",
    );
    setAgentScanDirs("", "");
    const notify = vi.fn();

    const { fallback } = await scanAndMerge({
      disableDefaultAgents: true,
      configured: file,
      notify,
    });

    expect(fallback.size).toBe(0);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0]).toContain("is not a valid agent template");
  });

  it("warns when the configured file names an unregistered harness", async () => {
    const file = path.join(
      tempDir({ "harness.toml": 'name = "pure"\nharness_type = "ghost"\n' }),
      "harness.toml",
    );
    setAgentScanDirs("", "");
    const notify = vi.fn();

    const { fallback } = await scanAndMerge({
      disableDefaultAgents: true,
      configured: file,
      notify,
    });

    expect(fallback.size).toBe(0);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0]).toContain('harness_type "ghost"');
  });
});

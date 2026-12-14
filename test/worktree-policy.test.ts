import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildWorktreePath,
  buildTaskSlug,
  buildWorktreeBranch,
  DEFAULT_WORKTREE_CHECKOUT_TYPE,
  DEFAULT_WORKTREE_MATERIALIZATION,
  DEFAULT_WORKTREE_PREFIX,
  isExtensionWorktree,
  isWorktreeCheckoutType,
  isWorktreeMaterialization,
  parseBaseBranch,
  parseWorktreeCheckoutType,
  parseWorktreeMaterialization,
  parseWorktreeRequest,
  resolveWorktreeRoot,
  slugifyWorktreeType,
  worktreeBranchOf,
  VALID_WORKTREE_CHECKOUT_TYPES,
  VALID_WORKTREE_MATERIALIZATIONS,
} from "../src/spawn/worktree-policy.js";
import { EXTENSION_NAME } from "../src/paths.js";

describe("paths", () => {
  it("reads the extension name from package.json", () => {
    const pkgName = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../package.json", import.meta.url)),
        "utf-8",
      ),
    ) as { name?: unknown };
    expect(EXTENSION_NAME).toBe(pkgName.name);
  });
});

describe("slugifyWorktreeType", () => {
  it("keeps simple type names as-is (lowercased)", () => {
    expect(slugifyWorktreeType("general-purpose")).toBe("general-purpose");
    expect(slugifyWorktreeType("Explore")).toBe("explore");
  });

  it("replaces unsafe characters and collapses runs", () => {
    expect(slugifyWorktreeType("My Agent (v2)!")).toBe("my-agent-v2");
    expect(slugifyWorktreeType("   ")).toBe("agent");
  });
});

describe("buildTaskSlug", () => {
  it("keeps an orchestrator-chosen 2-3 word name", () => {
    expect(buildTaskSlug("fix login flow", DEFAULT_WORKTREE_PREFIX)).toBe(
      "fix-login-flow",
    );
    expect(buildTaskSlug("research tooling", DEFAULT_WORKTREE_PREFIX)).toBe(
      "research-tooling",
    );
  });

  it("throws when the name exceeds the word limit, reporting the branch name it gives", () => {
    expect(() =>
      buildTaskSlug(
        "write tests for the parser module today",
        DEFAULT_WORKTREE_PREFIX,
      ),
    ).toThrow(
      /gives the branch name "write-tests-for-the-parser-module-today" with 7 words. The limit is 3 words/,
    );
  });

  it("throws when the slug exceeds the length limit, reporting the branch name it gives", () => {
    expect(() =>
      buildTaskSlug("researching existing tool", DEFAULT_WORKTREE_PREFIX),
    ).toThrow(
      /gives the branch name "researching-existing-tool" with 25 characters\. The limit is 17 characters/,
    );
  });

  it("budgets the slug against the configured prefix", () => {
    // A longer prefix leaves less of the herdr name for the slug.
    expect(() =>
      buildTaskSlug("research tooling", "a-very-long-prefix-"),
    ).toThrow(/The limit is 2 characters/);
    expect(() => buildTaskSlug("research tooling", "")).not.toThrow();
  });

  it("never truncates a name that is over the limit", () => {
    expect(() =>
      buildTaskSlug("researching existing tool", DEFAULT_WORKTREE_PREFIX),
    ).toThrow();
  });

  it("throws on empty input", () => {
    expect(() => buildTaskSlug("", DEFAULT_WORKTREE_PREFIX)).toThrow(/empty/);
  });

  it("normalizes punctuation and casing", () => {
    expect(buildTaskSlug("  Fix.Login! Flow  ", DEFAULT_WORKTREE_PREFIX)).toBe(
      "fix-login-flow",
    );
  });
});

describe("buildWorktreeBranch", () => {
  it("prefixes with the configured prefix and appends the id", () => {
    expect(
      buildWorktreeBranch(
        "fix-login-flow",
        "abc12345",
        DEFAULT_WORKTREE_PREFIX,
      ),
    ).toBe("cow-fix-login-flow-abc12345");
  });

  it("accepts a custom or empty prefix", () => {
    expect(buildWorktreeBranch("fix-login-flow", "abc12345", "team-")).toBe(
      "team-fix-login-flow-abc12345",
    );
    expect(buildWorktreeBranch("fix-login-flow", "abc12345", "")).toBe(
      "fix-login-flow-abc12345",
    );
  });
});

describe("buildWorktreePath", () => {
  it("places worktrees under the root with the branch as basename", () => {
    expect(
      buildWorktreePath(
        "/root",
        "fix-login-flow",
        "abc12345",
        DEFAULT_WORKTREE_PREFIX,
      ),
    ).toBe(join("/root", "cow-fix-login-flow-abc12345"));
  });
});

describe("resolveWorktreeRoot", () => {
  it("defaults to the extension working dir's worktrees subdir", () => {
    const pkgName = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../package.json", import.meta.url)),
        "utf-8",
      ),
    ) as { name?: unknown };
    expect(resolveWorktreeRoot(undefined, "/work/repo")).toBe(
      join(homedir(), ".pi", "agent", pkgName.name as string, "worktrees"),
    );
  });

  it("uses an absolute configured root as-is", () => {
    expect(resolveWorktreeRoot("/abs/root", "/work/repo")).toBe("/abs/root");
  });

  it("resolves a relative configured root against the repo root", () => {
    expect(resolveWorktreeRoot("wt", "/work/repo")).toBe("/work/repo/wt");
  });
});

describe("isExtensionWorktree", () => {
  const root = "/work/.herdr-subagents/repo";

  it("matches a cow- worktree under the root", () => {
    expect(
      isExtensionWorktree(
        "/work/.herdr-subagents/repo/cow-fix-login-flow-abc12345",
        root,
      ),
    ).toBe(true);
  });

  it("recognizes any name under the root, prefixed or not", () => {
    // Ownership is recorded per run, so no prefix is required of a name.
    expect(
      isExtensionWorktree("/work/.herdr-subagents/repo/feature-x", root),
    ).toBe(true);
    expect(
      isExtensionWorktree(
        "/work/.herdr-subagents/repo/fix-login-abc12345",
        root,
      ),
    ).toBe(true);
  });

  it("rejects a cow- worktree outside the root", () => {
    expect(
      isExtensionWorktree("/work/other/cow-fix-login-flow-abc12345", root),
    ).toBe(false);
  });

  it("rejects the root itself and non-descendants", () => {
    expect(isExtensionWorktree(root, root)).toBe(false);
    expect(isExtensionWorktree("/work/.herdr-subagents", root)).toBe(false);
    expect(isExtensionWorktree("/work/.herdr-subagentsX/repo/x", root)).toBe(
      false,
    );
  });

  it("is prefix-safe (root is not a string prefix of unrelated paths)", () => {
    expect(
      isExtensionWorktree(
        "/work/.herdr-subagents/repo-other/cow-fix-login-flow-abc12345",
        root,
      ),
    ).toBe(false);
  });

  it("recognizes a cow- worktree reached through a symlinked root", () => {
    const base = mkdtempSync(join(tmpdir(), "worktree-policy-"));
    try {
      const real = join(base, "real");
      mkdirSync(join(real, "cow-fix-login-abc12345"), { recursive: true });
      symlinkSync(real, join(base, "link"));
      expect(
        isExtensionWorktree(join(base, "link", "cow-fix-login-abc12345"), real),
      ).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("worktree materialization", () => {
  it("defaults to copy-on-write", () => {
    expect(DEFAULT_WORKTREE_MATERIALIZATION).toBe("copy-on-write");
    expect(VALID_WORKTREE_MATERIALIZATIONS).toContain(
      DEFAULT_WORKTREE_MATERIALIZATION,
    );
  });

  it.each([...VALID_WORKTREE_MATERIALIZATIONS])(
    "accepts and parses the known strategy %s",
    (value) => {
      expect(isWorktreeMaterialization(value)).toBe(true);
      expect(parseWorktreeMaterialization(value)).toBe(value);
    },
  );

  it.each(["", "COW", "Cow", "cow", "true", "1"])(
    "rejects the untrusted value %o (config / menu input)",
    (value) => {
      expect(isWorktreeMaterialization(value)).toBe(false);
      expect(parseWorktreeMaterialization(value)).toBeUndefined();
    },
  );
});

describe("worktree target request", () => {
  it("defaults an omitted or null target to a new worktree", () => {
    expect(parseWorktreeRequest(undefined)).toEqual({ kind: "new" });
    expect(parseWorktreeRequest(null)).toEqual({ kind: "new" });
    expect(parseWorktreeRequest("new")).toEqual({ kind: "new" });
  });

  it("accepts the parent cwd and a named existing checkout", () => {
    expect(parseWorktreeRequest("inherit")).toEqual({ kind: "inherit" });
    expect(parseWorktreeRequest({ path: " /repo/other " })).toEqual({
      kind: "picked",
      path: "/repo/other",
    });
  });

  it.each(["", "parent", { path: "" }, { path: 42 }, [], {}, true])(
    "rejects the unusable target %o",
    (value) => {
      expect(() => parseWorktreeRequest(value)).toThrow(/Invalid `worktree`/);
    },
  );
});

describe("base branch", () => {
  it("leaves an omitted or null base unset, so the spawn uses the default", () => {
    expect(parseBaseBranch(undefined)).toBeUndefined();
    expect(parseBaseBranch(null)).toBeUndefined();
  });

  it("trims a named branch", () => {
    expect(parseBaseBranch("  release/2.0 ")).toBe("release/2.0");
  });

  it.each(["", "   ", 42, {}, []])(
    "rejects the unusable base %o before anything spawns",
    (value) => {
      expect(() => parseBaseBranch(value)).toThrow(/base_branch/);
    },
  );
});

describe("worktree branch naming", () => {
  it("uses the attached branch, or the directory for a detached checkout", () => {
    expect(worktreeBranchOf({ path: "/repo/wt", branch: "feature" })).toBe(
      "feature",
    );
    expect(worktreeBranchOf({ path: "/repo/wt", branch: null })).toBe("wt");
  });
});

describe("worktree dirty-checkout policy", () => {
  it("defaults to clean, so a dirty parent's WIP stays out", () => {
    expect(DEFAULT_WORKTREE_CHECKOUT_TYPE).toBe("clean");
    expect(VALID_WORKTREE_CHECKOUT_TYPES).toContain(
      DEFAULT_WORKTREE_CHECKOUT_TYPE,
    );
  });

  it.each([...VALID_WORKTREE_CHECKOUT_TYPES])(
    "accepts and parses the known policy %s",
    (value) => {
      expect(isWorktreeCheckoutType(value)).toBe(true);
      expect(parseWorktreeCheckoutType(value)).toBe(value);
    },
  );

  it.each(["", "Dirty", "DIRTY", "clone", "seed", "true", "1"])(
    "rejects the untrusted value %o (config / menu / template input)",
    (value) => {
      expect(isWorktreeCheckoutType(value)).toBe(false);
      expect(parseWorktreeCheckoutType(value)).toBeUndefined();
    },
  );
});

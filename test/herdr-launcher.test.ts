/**
 * herdr-launcher.test.ts — the git-side rollback rules that are pure policy:
 * which artifacts a failed `worktree add` prunes. The mechanics of git run in
 * herdr-launcher.integration.test.ts; here the git seam is canned so each
 * branch-ownership case is exact.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  deleteCreatedBranchMock,
  gitProbeMock,
  gitRunMock,
  materializeWorktreeMock,
  removeGitWorktreeMock,
} = vi.hoisted(() => ({
  deleteCreatedBranchMock: vi.fn(),
  gitProbeMock: vi.fn(),
  gitRunMock: vi.fn(),
  materializeWorktreeMock: vi.fn(),
  removeGitWorktreeMock: vi.fn(),
}));

vi.mock("../src/infrastructure/git-client.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../src/infrastructure/git-client.js")
  >()),
  deleteCreatedBranch: deleteCreatedBranchMock,
  gitProbe: gitProbeMock,
  gitRun: gitRunMock,
  materializeWorktree: materializeWorktreeMock,
  removeGitWorktree: removeGitWorktreeMock,
  resolveMainCheckout: async () => "/repo",
}));

const { createWorktreeCheckout } =
  await import("../src/spawn/herdr-launcher.js");

const pi = {} as ExtensionAPI;

/** A failed add: the probe says the branch is absent, the add then fails. */
function cannedAddFailure(branchExisted: boolean): void {
  gitRunMock.mockImplementation(
    async (_pi: ExtensionAPI, args: readonly string[]) => {
      if (args[0] === "rev-parse") {
        return {
          code: branchExisted ? 0 : 1,
          stdout: branchExisted ? "abc" : "",
          stderr: "",
        };
      }
      return { code: 128, stdout: "", stderr: "fatal: already exists" };
    },
  );
}

/** The add and the branch check succeed; `gitProbe` answers HEAD and the base as named commits. */
function cannedBase(head: string, baseCommit: string): void {
  gitRunMock.mockImplementation(
    async (_pi: ExtensionAPI, args: readonly string[]) =>
      args[0] === "rev-parse"
        ? { code: 1, stdout: "", stderr: "" }
        : { code: 0, stdout: "", stderr: "" },
  );
  gitProbeMock.mockImplementation(
    async (_pi: ExtensionAPI, args: readonly string[]) => {
      if (args[0] === "branch") return "cow-feature";
      return args[args.length - 1] === "HEAD" ? head : baseCommit;
    },
  );
}

/** The `worktree add` arguments the launcher ran, in order. */
function addArgs(): string[] | undefined {
  return gitRunMock.mock.calls
    .map(([, args]) => args as string[])
    .find((args) => args[0] === "worktree" && args[1] === "add");
}

describe("createWorktreeCheckout from another base", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    deleteCreatedBranchMock.mockResolvedValue({ kind: "deleted" });
    materializeWorktreeMock.mockResolvedValue({ kind: "checkout" });
  });

  it("checks the worktree out from that base, not from the parent working tree", async () => {
    cannedBase("head-sha", "other-sha");
    const notify = vi.fn();

    await createWorktreeCheckout(pi, {
      repoCwd: "/repo",
      path: "/wt",
      branch: "cow-feature",
      base: "release/2.0",
      materialization: "copy-on-write",
      dirtyCheckout: "dirty",
      notify,
    });

    // The add names the base, and git's own checkout is what lays the tree down:
    // the parent's working tree is the tree of a different commit.
    expect(addArgs()).toEqual([
      "worktree",
      "add",
      "-b",
      "cow-feature",
      "/wt",
      "release/2.0",
    ]);
    expect(materializeWorktreeMock).toHaveBeenCalledWith(
      pi,
      "/wt",
      "checkout",
      "clean",
    );
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining('Base "release/2.0" is not the main checkout'),
      "warning",
    );
  });

  it("keeps the requested materialization when the base is the main checkout's HEAD", async () => {
    cannedBase("same-sha", "same-sha");
    const notify = vi.fn();

    await createWorktreeCheckout(pi, {
      repoCwd: "/repo",
      path: "/wt",
      branch: "cow-feature",
      base: "main",
      materialization: "copy-on-write",
      dirtyCheckout: "dirty",
      notify,
    });

    expect(materializeWorktreeMock).toHaveBeenCalledWith(
      pi,
      "/wt",
      "copy-on-write",
      "dirty",
    );
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("createWorktreeCheckout when the add fails", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    deleteCreatedBranchMock.mockResolvedValue({ kind: "deleted" });
  });

  it("prunes a branch this call created, so a half-made add leaves no ref", async () => {
    cannedAddFailure(false);

    await expect(
      createWorktreeCheckout(pi, {
        repoCwd: "/repo",
        path: "/wt",
        branch: "cow-feature",
      }),
    ).rejects.toThrow(/worktree removed/);

    expect(removeGitWorktreeMock).toHaveBeenCalledWith(pi, "/repo", "/wt");
    // By name: the branch is whatever the caller asked for, `cow-` or not.
    expect(deleteCreatedBranchMock).toHaveBeenCalledWith(
      pi,
      "cow-feature",
      "/repo",
    );
  });

  it("leaves a pre-existing branch alone when the add collides with it", async () => {
    cannedAddFailure(true);

    await expect(
      createWorktreeCheckout(pi, {
        repoCwd: "/repo",
        path: "/wt",
        branch: "cow-feature",
      }),
    ).rejects.toThrow(/already exists/);

    expect(removeGitWorktreeMock).toHaveBeenCalledWith(pi, "/repo", "/wt");
    expect(deleteCreatedBranchMock).not.toHaveBeenCalled();
  });

  it("leaves the branch alone when the pre-add probe could not run", async () => {
    gitRunMock.mockImplementation(
      async (_pi: ExtensionAPI, args: readonly string[]) =>
        args[0] === "rev-parse"
          ? undefined
          : { code: 128, stdout: "", stderr: "fatal: already exists" },
    );

    await expect(
      createWorktreeCheckout(pi, {
        repoCwd: "/repo",
        path: "/wt",
        branch: "cow-feature",
      }),
    ).rejects.toThrow(/worktree removed/);

    expect(deleteCreatedBranchMock).not.toHaveBeenCalled();
  });
});

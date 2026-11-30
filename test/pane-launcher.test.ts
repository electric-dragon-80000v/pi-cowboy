/**
 * pane-launcher.test.ts — the pane-launcher install: stage an executable
 * wrapper, point the pane's `PATH` at it until the probe proves the shadowed
 * command answers, retry a lost `pane run`, then fail loud in the wrapper's
 * own name, naming a shadowing function or alias as the likely reason a probe
 * never answers — and, for a harness whose launch state is more than the
 * wrapper, run the caller's proof in the wrapper's proof mode once it is up.
 *
 * The install is named by its caller, so these tests exercise a harness that
 * is not the pi family: nothing here may depend on the wrapper being `pi`. The
 * pane is reached through the multiplexer's neutral `PaneControl`, so this test
 * hands the install a recording stand-in and never touches herdr.
 */

import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneControl } from "../src/agents/agent-host.js";
import {
  installPaneLauncher,
  type PaneLauncherSpec,
} from "../src/agents/harness/pane-launcher.js";

/** This test's staging root; the wrapper sits in a `bin/` directory inside it. */
let root: string;
let SPEC: PaneLauncherSpec;

const LAUNCHER: Omit<PaneLauncherSpec, "file"> = {
  commandName: "codex",
  binary: "codex",
  script: 'exec "$COWBOY_REAL" "$@"',
  signature: "CODEX_LAUNCHER_1a2b3c",
  readyMarker: "CODEX_VERIFIED",
};

/** A pane surface that records what was typed and whose waits are controllable. */
function makePane() {
  const run = vi.fn(async (_paneId: string, _command: string) => {});
  // A predicate decides, per waited-for output, whether the wait times out.
  let timesOut: (output: string) => boolean = () => false;
  const waitForOutput = vi.fn(
    async (_paneId: string, output: string): Promise<void> => {
      if (timesOut(output)) throw new Error("timed out waiting");
    },
  );
  const pane: PaneControl = {
    kind: "test",
    run,
    sendKeys: async () => {},
    waitForOutput,
  };
  return {
    pane,
    run,
    waitForOutput,
    timeOutWhen: (predicate: (output: string) => boolean): void => {
      timesOut = predicate;
    },
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cowboy-launcher-"));
  // A directory the install has to create: a harness names a path, not a tree.
  SPEC = { ...LAUNCHER, file: join(root, "abc", "bin", "codex") };
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe("installPaneLauncher", () => {
  it("types the PATH export plus the shadowed probe, and nothing else", async () => {
    const { pane, run } = makePane();

    await installPaneLauncher(pane, "w1:p1", SPEC);

    expect(run).toHaveBeenNthCalledWith(
      1,
      "w1:p1",
      `export PATH='${join(root, "abc", "bin")}':"$PATH"; codex --cowboy-probe`,
    );
  });

  it("quotes a staged path that holds a single quote", async () => {
    const { pane, run } = makePane();
    const file = join(root, "it's", "bin", "codex");

    await installPaneLauncher(pane, "w1:p1", { ...SPEC, file });

    const quoted = `'${join(root, "it's", "bin").replaceAll("'", "'\\''")}'`;
    expect(run).toHaveBeenNthCalledWith(
      1,
      "w1:p1",
      `export PATH=${quoted}:"$PATH"; codex --cowboy-probe`,
    );
  });

  it("stages the wrapper as an executable script that resolves past itself", async () => {
    const { pane } = makePane();

    await installPaneLauncher(pane, "w1:p1", SPEC);

    const staged = readFileSync(SPEC.file, "utf-8");
    expect(staged).toContain("#!/bin/sh");
    expect(staged).toContain("# CODEX_LAUNCHER_1a2b3c");
    expect(staged).toContain("--cowboy-probe");
    expect(staged).toContain("CODEX_VERIFIED");
    // The launch hands to the resolved binary, never to the bare name (which
    // would resolve to the wrapper itself now that it shadows the PATH).
    expect(staged).toContain('exec "$COWBOY_REAL" "$@"');
    expect(staged).not.toContain("command codex");
    // Owner-only and executable, so the pane can run it by path.
    expect(statSync(SPEC.file).mode & 0o777).toBe(0o700);
    // The staged file is valid shell.
    execFileSync("/bin/sh", ["-n", SPEC.file]);
  });

  it("answers the probe when the staged wrapper runs", async () => {
    const { pane } = makePane();

    await installPaneLauncher(pane, "w1:p1", SPEC);

    const out = execFileSync(SPEC.file, ["--cowboy-probe"], {
      encoding: "utf-8",
    });
    expect(out.trim()).toBe("CODEX_VERIFIED");
  });

  it("hands the launch to the real binary past the wrapper itself", async () => {
    const { pane } = makePane();
    const realDir = join(root, "real");
    mkdirSync(realDir, { recursive: true });
    const realBin = join(realDir, "codex");
    writeFileSync(realBin, '#!/bin/sh\necho "REAL_CODEX $*"\n', {
      mode: 0o755,
    });

    await installPaneLauncher(pane, "w1:p1", SPEC);

    // The wrapper's own directory shadows the real one, exactly as the typed
    // `export PATH` arranges in the pane; without the self-skip the wrapper
    // would hand the launch to itself. The timeout bounds that failure.
    const out = execFileSync(SPEC.file, ["hello"], {
      encoding: "utf-8",
      timeout: 5_000,
      env: {
        ...process.env,
        PATH: `${join(root, "abc", "bin")}${delimiter}${realDir}${delimiter}/usr/bin${delimiter}/bin`,
      },
    });
    expect(out.trim()).toBe("REAL_CODEX hello");
  });

  it("stops after the first install the pane confirms", async () => {
    const { pane, run } = makePane();

    await installPaneLauncher(pane, "w1:p1", SPEC);

    expect(run).toHaveBeenCalledTimes(1);
  });

  it("retries a run the pane never evaluated and fails loud in the command's name", async () => {
    vi.useFakeTimers();
    const { pane, run, timeOutWhen } = makePane();
    timeOutWhen(() => true);

    const promise = installPaneLauncher(pane, "w1:p1", SPEC);
    const assertion = expect(promise).rejects.toThrow(
      /the codex launcher never landed/,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await assertion;

    // One install per attempt.
    expect(run).toHaveBeenCalledTimes(5);
  });

  it("names a shadowing function or alias as the likely reason a probe never answers", async () => {
    vi.useFakeTimers();
    const { pane, timeOutWhen } = makePane();
    timeOutWhen(() => true);

    const promise = installPaneLauncher(pane, "w1:p1", SPEC);
    // A function or alias outranks PATH, so the probe cannot reach the wrapper
    // and the install has no way to tell that case from a lost run.
    const assertion = expect(promise).rejects.toThrow(
      /defines codex as a function or alias/,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await assertion;
  });
});

describe("installPaneLauncher proof", () => {
  const PROOF = {
    body: "test -r '/staged/definition' && echo 'abc (primary)'",
    output: "abc (primary)",
    timeoutMs: 5_000,
    failure: "the staged codex definition is not live",
  };

  it("runs the caller's proof by the wrapper's path once the wrapper has landed", async () => {
    const { pane, run, waitForOutput } = makePane();

    await installPaneLauncher(pane, "w1:p1", { ...SPEC, proof: PROOF });

    expect(run).toHaveBeenNthCalledWith(
      2,
      "w1:p1",
      `'${SPEC.file}' --cowboy-proof`,
    );
    expect(waitForOutput).toHaveBeenCalledWith("w1:p1", "abc (primary)", 5_000);
  });

  it("runs the proof body in proof mode and exits before the launch", async () => {
    const { pane } = makePane();

    await installPaneLauncher(pane, "w1:p1", {
      ...SPEC,
      proof: {
        body: "echo 'abc (primary)'",
        output: "abc (primary)",
        timeoutMs: 5_000,
        failure: "the staged codex definition is not live",
      },
    });

    const out = execFileSync(SPEC.file, ["--cowboy-proof"], {
      encoding: "utf-8",
      timeout: 5_000,
      env: { ...process.env, PATH: "/usr/bin:/bin" },
    });
    expect(out.trim()).toBe("abc (primary)");
  });

  it("fails with the caller's message when the proof never answers, without retrying the install", async () => {
    const { pane, run, timeOutWhen } = makePane();
    // The wrapper's own probe passes; only the proof's answer is missing.
    timeOutWhen((output) => output === "abc (primary)");

    await expect(
      installPaneLauncher(pane, "w1:p1", { ...SPEC, proof: PROOF }),
    ).rejects.toThrow("the staged codex definition is not live");
    // One install, one proof: a failed proof is not a lost `pane run`.
    expect(run).toHaveBeenCalledTimes(2);
  });
});

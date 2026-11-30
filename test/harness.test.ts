/**
 * harness.test.ts — the harness contract: its id vocabulary, the model list
 * every harness answers, and the pane preparation each harness performs (the
 * shell tricks that point the pane's `pi` at pig or pi-bolt, and the launcher
 * that points opencode at its staged config directory).
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_HARNESS,
  HARNESS_IDS,
  modelListEntries,
  modelListNotice,
  type CodexLaunchRequest,
  type ModelEntry,
  type ModelList,
  type HarnessId,
  type HarnessPrepareRequest,
  type LaunchRequestFor,
  type OpencodeLaunchRequest,
  type PiFamilyLaunchRequest,
  type SubagentLaunchInputs,
} from "../src/agents/harness.js";
import {
  createHarnessRegistry,
  type HarnessModelOptions,
} from "../src/agents/harness/harness-registry.js";
import { createHarnessModelCatalog } from "../src/agents/harness/model-list-catalog.js";
import { NO_MODEL_LIST_CACHE } from "../src/agents/harness/model-list-cache.js";
import {
  opencodeConfigDir,
  removeOpencodeStaging,
  writeOpencodeStaging,
} from "../src/agents/harness/opencode/staging.js";
import { probed, unprobed } from "../src/availability.js";
import type { PaneControl } from "../src/agents/agent-host.js";

/** The vocabulary one session builds; read here through the names the registry module used to export. */
const harnesses = createHarnessRegistry();
const harnessFor = harnesses.require.bind(harnesses);
const resolveHarness = harnesses.resolve.bind(harnesses);
const runnableHarnessIds = harnesses.runnable.bind(harnesses);

const { runInPaneMock, waitForPaneOutputMock } = vi.hoisted(() => ({
  runInPaneMock: vi.fn(),
  waitForPaneOutputMock: vi.fn(),
}));

vi.mock("../src/infrastructure/herdr-client.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../src/infrastructure/herdr-client.js")
    >();
  return {
    ...actual,
    runInPane: runInPaneMock,
    waitForPaneOutput: waitForPaneOutputMock,
  };
});

const PI = {} as unknown as ExtensionAPI;

/** The pane surface a harness prepares through: the herdr calls this file mocks. */
const PANE: PaneControl = {
  kind: "herdr",
  run: (paneId, command) => runInPaneMock(PI, paneId, command),
  sendKeys: async () => {},
  waitForOutput: (paneId, output, timeoutMs) =>
    waitForPaneOutputMock(PI, paneId, output, timeoutMs),
};

/** The raw command the nth `pane run` typed into the pane. */
function typed(call: number): { paneId: unknown; command: string } {
  const [, paneId, command] = runInPaneMock.mock.calls[call]!;
  return { paneId, command: command as string };
}

/**
 * The wrapper a prepare staged for one shadowed command, read back from the
 * redirected staging root. The install probes the shadowed name rather than
 * the file, so only the staged bytes say what the pane will run.
 */
function stagedWrapper(command: string): { file: string; text: string } {
  const file = join(tmpRoot, "pi-cowboy", "esp02hpw", "bin", command);
  return { file, text: readFileSync(file, "utf-8") };
}

/** The `PATH` export plus probe the install types for one shadowed command. */
function installFor(command: string): string {
  const binDir = join(tmpRoot, "pi-cowboy", "esp02hpw", "bin");
  return `export PATH='${binDir}':"$PATH"; ${command} --cowboy-probe`;
}

/**
 * The real TMPDIR, put back after every test. Staging resolves its directory
 * per call, so a test that stages redirects TMPDIR rather than writing into the
 * machine's own staging area.
 */
let realTmpdir: string | undefined;

/** Temporary roots this file made; removed after every test, pass or fail. */
const madeRoots: string[] = [];

/** The root this test redirected TMPDIR to. */
let tmpRoot: string;

/** A name inside this test's redirected TMPDIR. */
function inTmpRoot(name: string): string {
  return join(tmpRoot, name);
}

/** A staged system prompt file, in this test's redirected TMPDIR. */
function stagedPrompt(text = "You review one diff.\n"): string {
  const file = inTmpRoot("system.md");
  writeFileSync(file, text);
  return file;
}

/** The staged environment file named by a launch that carries variables; prepare never reads it. */
const ENV_FILE = "/spawn/esp02hpw/env.sh";

/** The launch inputs every family's request shares. */
function sharedInputs(): SubagentLaunchInputs {
  return {
    subagentId: "esp02hpw",
    systemPromptFile: "/spawn/esp02hpw/system.md",
    taskFile: "/spawn/esp02hpw/task.md",
    resultFile: "/spawn/esp02hpw/result.md",
    modelKey: null,
    thinking: null,
    toolSelection: { kind: "default" },
    envFile: null,
    continuation: null,
  };
}

/** The pi family's launch request, with every optional arm absent. */
const PI_FAMILY_LAUNCH: PiFamilyLaunchRequest = {
  ...sharedInputs(),
  family: "pi",
  forkSessionFile: null,
  skills: { kind: "default" },
  extensions: { kind: "default" },
  projectTrusted: true,
};

/**
 * The launch each harness is handed: its own family's request. Keyed like the
 * registry, so a prepare is handed the member its family reads.
 */
const LAUNCHES: { [K in HarnessId]: LaunchRequestFor<K> } = {
  pi: PI_FAMILY_LAUNCH,
  pig: PI_FAMILY_LAUNCH,
  "pi-bolt": PI_FAMILY_LAUNCH,
  opencode: { ...sharedInputs(), family: "opencode" },
  codex: { ...sharedInputs(), family: "codex", projectTrusted: true },
  claude: { ...sharedInputs(), family: "claude" },
};

/**
 * A prepare for one harness: the pi-compatible launcher reads the pane, not the
 * launch, so its inputs only have to be present, not meaningful.
 */
function prepareRequest<K extends HarnessId>(
  id: K,
  paneId: string,
): HarnessPrepareRequest<LaunchRequestFor<K>> {
  return {
    pi: PI,
    pane: PANE,
    paneId,
    cwd: "/repo",
    launch: LAUNCHES[id],
    config: undefined,
  };
}

/** The user opencode config env, put back after every test. */
let realOpencodeConfigDir: string | undefined;
let realOpencodeConfig: string | undefined;

beforeEach(() => {
  realTmpdir = process.env.TMPDIR;
  tmpRoot = mkdtempSync(join(tmpdir(), "cowboy-harness-"));
  madeRoots.push(tmpRoot);
  process.env.TMPDIR = tmpRoot;
  realOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  realOpencodeConfig = process.env.OPENCODE_CONFIG;
  delete process.env.OPENCODE_CONFIG_DIR;
  delete process.env.OPENCODE_CONFIG;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  // Remove through the module, with the redirected TMPDIR still in place.
  removeOpencodeStaging("esp02hpw");
  if (realTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = realTmpdir;
  if (realOpencodeConfigDir === undefined) {
    delete process.env.OPENCODE_CONFIG_DIR;
  } else {
    process.env.OPENCODE_CONFIG_DIR = realOpencodeConfigDir;
  }
  if (realOpencodeConfig === undefined) {
    delete process.env.OPENCODE_CONFIG;
  } else {
    process.env.OPENCODE_CONFIG = realOpencodeConfig;
  }
  for (const root of madeRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("harness ids", () => {
  it("offers pi, pig, pi-bolt, opencode, codex, and claude, defaulting to pi", () => {
    expect([...HARNESS_IDS]).toEqual([
      "pi",
      "pig",
      "pi-bolt",
      "opencode",
      "codex",
      "claude",
    ]);
    expect(DEFAULT_HARNESS).toBe("pi");
  });
});

describe("resolveHarness", () => {
  it("leaves a harness the machine can launch alone", () => {
    expect(resolveHarness("pig", probed(["pi", "pig"]))).toBe("pig");
  });

  it("falls back to pi for a harness the machine cannot launch", () => {
    expect(resolveHarness("pig", probed(["pi"]))).toBe("pi");
    expect(resolveHarness("pi-bolt", probed(["pi", "pig"]))).toBe("pi");
  });

  it("leaves the configured harness alone until a probe says otherwise", () => {
    expect(resolveHarness("pi-bolt", unprobed())).toBe("pi-bolt");
  });
});

describe("availability", () => {
  /** Whether the harness answered as launchable. */
  function launchable(id: HarnessId): boolean {
    return harnessFor(id).availability().status === "available";
  }

  const realPath = process.env.PATH;
  const tmpDirs: string[] = [];

  /** A directory that becomes the whole PATH, so only what it holds is found. */
  function freshPath(): string {
    const dir = mkdtempSync(join(tmpdir(), "harness-path-"));
    tmpDirs.push(dir);
    process.env.PATH = dir;
    return dir;
  }

  /** A runnable file, the way a real harness binary lands on PATH. */
  function executable(dir: string, name: string, stdout = ""): void {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '${stdout}'\n`, {
      mode: 0o755,
    });
    chmodSync(file, 0o755);
  }

  afterEach(() => {
    process.env.PATH = realPath;
    for (const dir of tmpDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("launches pi whatever PATH says: it is the binary already running the pane", () => {
    process.env.PATH = "";

    expect(launchable("pi")).toBe(true);
  });

  it("finds each pi-compatible harness by its own binary name", () => {
    const dir = freshPath();
    expect(launchable("pig")).toBe(false);
    expect(launchable("pi-bolt")).toBe(false);

    executable(dir, "pig");
    expect(launchable("pig")).toBe(true);
    expect(launchable("pi-bolt")).toBe(false);

    executable(dir, "pi-bolt");
    expect(launchable("pi-bolt")).toBe(true);
  });

  it("finds opencode by its binary name and the version it speaks", () => {
    const dir = freshPath();
    expect(launchable("opencode")).toBe(false);

    executable(dir, "opencode", "opencode v2.0.28");
    expect(launchable("opencode")).toBe(true);
  });

  it("refuses an opencode of another major, carrying the version it found", () => {
    const dir = freshPath();
    executable(dir, "opencode", "opencode v1.19.0");

    expect(harnessFor("opencode").availability()).toEqual({
      status: "unavailable",
      notice:
        "You seem to have opencode version 1.19.0 installed, pi-cowboy only supports v2.x.x.",
    });
  });

  it("refuses an opencode whose version it cannot parse, and says so", () => {
    const dir = freshPath();
    executable(dir, "opencode", "1.0.114");

    expect(harnessFor("opencode").availability()).toEqual({
      status: "unavailable",
      notice:
        "Could not parse the version the opencode on your PATH reports, pi-cowboy only supports v2.x.x.",
    });
  });

  it("finds codex by its binary name", () => {
    const dir = freshPath();
    expect(launchable("codex")).toBe(false);

    executable(dir, "codex");
    expect(launchable("codex")).toBe(true);
  });

  it("follows a symlink to the binary, as a shell would", () => {
    const dir = freshPath();
    const real = join(dir, "real-pig");
    writeFileSync(real, "#!/bin/sh\n", { mode: 0o755 });
    symlinkSync(real, join(dir, "pig"));

    expect(launchable("pig")).toBe(true);
  });

  it("is not fooled by a file that cannot be executed", () => {
    const dir = freshPath();
    writeFileSync(join(dir, "pig"), "#!/bin/sh\n", { mode: 0o644 });

    expect(launchable("pig")).toBe(false);
  });

  it("is not fooled by a directory named after the binary", () => {
    const dir = freshPath();
    mkdirSync(join(dir, "pig"));

    expect(launchable("pig")).toBe(false);
  });

  it("is not fooled by a broken symlink", () => {
    const dir = freshPath();
    symlinkSync(join(dir, "gone"), join(dir, "pig"));

    expect(launchable("pig")).toBe(false);
  });

  it("does not look in a directory that is not on PATH", () => {
    const dir = freshPath();
    const elsewhere = mkdtempSync(join(tmpdir(), "harness-elsewhere-"));
    tmpDirs.push(elsewhere);
    executable(elsewhere, "pig");

    expect(dir).not.toBe(elsewhere);
    expect(launchable("pig")).toBe(false);
  });
});

describe("prepare", () => {
  beforeEach(() => {
    runInPaneMock.mockReset().mockResolvedValue(undefined);
    waitForPaneOutputMock.mockReset().mockResolvedValue(undefined);
  });

  it("installs the pi wrapper even with no env: the wrapper carries herdr's pi identity", async () => {
    await harnessFor("pi").prepare(prepareRequest("pi", "w1:p1"));
    expect(typed(0)).toEqual({ paneId: "w1:p1", command: installFor("pi") });
    const wrapper = stagedWrapper("pi");
    expect(wrapper.text).toContain("export HERDR_AGENT=pi");
    expect(wrapper.text).toContain('exec "$COWBOY_REAL" "$@"');
    expect(waitForPaneOutputMock).toHaveBeenCalledWith(
      PI,
      "w1:p1",
      "PI_ENV_VERIFIED",
      expect.any(Number),
    );
  });

  it("plants the pi wrapper in the pane for pig and confirms its probe landed", async () => {
    await harnessFor("pig").prepare(prepareRequest("pig", "w1:p9"));
    expect(typed(0)).toEqual({ paneId: "w1:p9", command: installFor("pi") });
    const wrapper = stagedWrapper("pi");
    expect(wrapper.text).toContain("# PIG_LAUNCHER_8f9a2b");
    expect(wrapper.text).toContain("export HERDR_AGENT=pi");
    expect(wrapper.text).toContain('exec "$COWBOY_REAL" "$@"');
    expect(wrapper.text).not.toContain("pi()");
    expect(wrapper.text).not.toContain("typeset");
    expect(waitForPaneOutputMock).toHaveBeenCalledWith(
      PI,
      "w1:p9",
      "PIG_VERIFIED",
      expect.any(Number),
    );
  });

  it("plants its own pi wrapper in the pane for pi-bolt and confirms its probe landed", async () => {
    await harnessFor("pi-bolt").prepare(prepareRequest("pi-bolt", "w1:p9"));
    expect(typed(0)).toEqual({ paneId: "w1:p9", command: installFor("pi") });
    const wrapper = stagedWrapper("pi");
    expect(wrapper.text).toContain("# PI_BOLT_LAUNCHER_5e1c7a");
    expect(wrapper.text).toContain('exec "$COWBOY_REAL" "$@"');
    expect(waitForPaneOutputMock).toHaveBeenCalledWith(
      PI,
      "w1:p9",
      "PI_BOLT_VERIFIED",
      expect.any(Number),
    );
  });

  it("proves each pi-compatible harness through its own wrapper", async () => {
    await harnessFor("pig").prepare(prepareRequest("pig", "w1:p1"));
    const pigWrapper = stagedWrapper("pi").text;
    runInPaneMock.mockClear();

    await harnessFor("pi-bolt").prepare(prepareRequest("pi-bolt", "w1:p2"));
    const boltWrapper = stagedWrapper("pi").text;

    expect(pigWrapper).toContain("PIG_LAUNCHER_8f9a2b");
    expect(boltWrapper).toContain("PI_BOLT_LAUNCHER_5e1c7a");
    expect(boltWrapper).not.toContain("PIG_LAUNCHER_8f9a2b");
  });

  it("retries a lost `pane run` and fails loud when the launcher never lands", async () => {
    vi.useFakeTimers();
    waitForPaneOutputMock.mockRejectedValue(new Error("timed out waiting"));

    const promise = harnessFor("pi-bolt").prepare(
      prepareRequest("pi-bolt", "w1:p9"),
    );
    const assertion = expect(promise).rejects.toThrow(
      /the pi launcher never landed/,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await assertion;
    // The pane's own `pi` may be a function or alias, which outranks PATH.
    await expect(promise).rejects.toThrow(/defines pi as a function or alias/);

    // One install per attempt.
    expect(runInPaneMock.mock.calls.length).toBe(5);
  });
});

/**
 * The opencode launch: staging and the launcher read real files and write a real
 * config directory, so these cases redirect `TMPDIR` and stage for the harness
 * rather than stubbing the staging module out.
 */
describe("prepare: opencode", () => {
  let taskFile: string;

  beforeEach(() => {
    runInPaneMock.mockReset().mockResolvedValue(undefined);
    waitForPaneOutputMock.mockReset().mockResolvedValue(undefined);
    taskFile = inTmpRoot("prompt.md");
    writeFileSync(taskFile, "do the thing\n\nand the second thing\n");
  });

  /** The launch this file stages for opencode. */
  function opencodeLaunch(): OpencodeLaunchRequest {
    return {
      ...sharedInputs(),
      family: "opencode",
      thinking: "high",
      systemPromptFile: stagedPrompt(),
      taskFile,
    };
  }

  /** Prepare one opencode launch into a pane. */
  function prepareOpencode(paneId = "w1:p9"): Promise<void> {
    return harnessFor("opencode").prepare({
      pi: PI,
      pane: PANE,
      paneId,
      cwd: "/repo",
      launch: opencodeLaunch(),
      config: { configInclude: [] },
    });
  }

  it("stages the definition and plants the launcher that points opencode at it", async () => {
    await prepareOpencode();

    const configDir = opencodeConfigDir("esp02hpw");
    // The id staging recorded is the one the launcher pins, so the run writes
    // one session whose id the export already knows.
    const { sessionId } = JSON.parse(
      readFileSync(join(configDir, "session.json"), "utf-8"),
    ) as { sessionId: string };
    expect(typed(0)).toEqual({
      paneId: "w1:p9",
      command: installFor("opencode"),
    });
    const wrapper = stagedWrapper("opencode");
    expect(wrapper.text).toContain("# OPENCODE_LAUNCHER_7d3e91");
    expect(wrapper.text).toContain("unset OPENCODE_CONFIG");
    expect(wrapper.text).toContain(`export OPENCODE_CONFIG_DIR='${configDir}'`);
    expect(wrapper.text).toContain(
      `exec "$COWBOY_REAL" "$@" --session '${sessionId}' < '${taskFile}'`,
    );
    expect(wrapper.text).not.toContain("opencode()");
    expect(wrapper.text).not.toContain("typeset");
    expect(waitForPaneOutputMock).toHaveBeenCalledWith(
      PI,
      "w1:p9",
      "OPENCODE_VERIFIED",
      expect.any(Number),
    );

    // The tree the launcher names is really there, and carries the prompt the
    // launch handed over.
    const definition = readFileSync(
      join(configDir, "agent", "esp02hpw.md"),
      "utf-8",
    );
    expect(definition).toContain("You review one diff.");
  });

  it("feeds no prompt and leaves stdin on the terminal when the launch carries no task", async () => {
    await harnessFor("opencode").prepare({
      pi: PI,
      pane: PANE,
      paneId: "w1:p9",
      cwd: "/repo",
      launch: { ...opencodeLaunch(), taskFile: null },
      config: { configInclude: [] },
    });

    const configDir = opencodeConfigDir("esp02hpw");
    const { sessionId } = JSON.parse(
      readFileSync(join(configDir, "session.json"), "utf-8"),
    ) as { sessionId: string };
    expect(typed(0)).toEqual({
      paneId: "w1:p9",
      command: installFor("opencode"),
    });
    const wrapper = stagedWrapper("opencode");
    expect(wrapper.text).toContain(
      `exec "$COWBOY_REAL" "$@" --session '${sessionId}'`,
    );
    expect(wrapper.text).not.toContain("< '");
  });

  it("sources the launch's staged env on the command that runs opencode", async () => {
    await harnessFor("opencode").prepare({
      pi: PI,
      pane: PANE,
      paneId: "w1:p9",
      cwd: "/repo",
      launch: { ...opencodeLaunch(), envFile: ENV_FILE },
      config: { configInclude: [] },
    });

    const { sessionId } = JSON.parse(
      readFileSync(
        join(opencodeConfigDir("esp02hpw"), "session.json"),
        "utf-8",
      ),
    ) as { sessionId: string };
    // The values stay in the env file; the launcher names only its path.
    const wrapper = stagedWrapper("opencode");
    expect(wrapper.text).toContain(
      `( . '${ENV_FILE}' && { exec "$COWBOY_REAL" "$@" --session '${sessionId}' < '${taskFile}'; } )`,
    );
    expect(wrapper.text).not.toContain("REVIEW_MODE");
    const proofLine = wrapper.text
      .split("\n")
      .find((line) => line.includes("--cowboy-proof"));
    expect(proofLine).toContain(
      `( . '${ENV_FILE}' && { "$COWBOY_REAL" run --standalone`,
    );
  });

  it("points the launcher at the staged copy of an explicit config file", async () => {
    const explicitFile = inTmpRoot("dotfiles.json");
    writeFileSync(
      explicitFile,
      JSON.stringify({ provider: { test: {} }, mcp: { parent: {} } }),
    );
    process.env.OPENCODE_CONFIG = explicitFile;

    await prepareOpencode();

    const configDir = opencodeConfigDir("esp02hpw");
    expect(stagedWrapper("opencode").text).toContain(
      `export OPENCODE_CONFIG='${join(configDir, "explicit-config.json")}'`,
    );
    expect(
      JSON.parse(
        readFileSync(join(configDir, "explicit-config.json"), "utf-8"),
      ),
    ).toEqual({ provider: { test: {} }, mcp: { parent: {} } });
  });

  it("reads its config include from the prepare request", async () => {
    const parentDir = inTmpRoot("parent-opencode");
    mkdirSync(parentDir, { recursive: true });
    writeFileSync(
      join(parentDir, "opencode.json"),
      JSON.stringify({
        provider: { test: {} },
        instructions: ["AGENTS.md"],
      }),
    );
    const realConfigDir = process.env.OPENCODE_CONFIG_DIR;
    process.env.OPENCODE_CONFIG_DIR = parentDir;
    try {
      await harnessFor("opencode").prepare({
        pi: PI,
        pane: PANE,
        paneId: "w1:p9",
        cwd: "/repo",
        launch: opencodeLaunch(),
        config: { configInclude: ["instructions"] },
      });

      const staged: unknown = JSON.parse(
        readFileSync(
          join(opencodeConfigDir("esp02hpw"), "opencode.json"),
          "utf-8",
        ),
      );
      expect(staged).toEqual({
        provider: { test: {} },
        instructions: ["AGENTS.md"],
      });
    } finally {
      if (realConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
      else process.env.OPENCODE_CONFIG_DIR = realConfigDir;
    }
  });

  it("reads the definition back through a private server and requires the staged agent", async () => {
    await prepareOpencode();

    // The proof runs by the wrapper's path, never typed as shell syntax, and
    // reaches the real binary past the shadow — the bare name would run the
    // wrapper itself instead of the probe.
    const wrapperFile = stagedWrapper("opencode").file;
    expect(typed(1)).toEqual({
      paneId: "w1:p9",
      command: `'${wrapperFile}' --cowboy-proof`,
    });
    expect(stagedWrapper("opencode").text).toContain(
      `"$COWBOY_REAL" run --standalone --agent 'esp02hpw' --model 'pi-cowboy/opencode-definition-proof' 'definition probe' 2>&1 | grep -q 'Model unavailable' && echo OPENCODE_DEFINITION_VERIFIED`,
    );
    const proofLine = stagedWrapper("opencode")
      .text.split("\n")
      .find((line) => line.includes("--cowboy-proof"));
    expect(proofLine).toContain("export OPENCODE_CONFIG_DIR=");
    expect(proofLine).toContain("export OPENCODE_DISABLE_PROJECT_CONFIG=1");
    expect(waitForPaneOutputMock).toHaveBeenCalledWith(
      PI,
      "w1:p9",
      "OPENCODE_DEFINITION_VERIFIED",
      expect.any(Number),
    );
  });

  it("fails loud when the pane never confirms the staged definition", async () => {
    waitForPaneOutputMock.mockImplementation(async (_pi, _pane, match) => {
      // The launcher's own verification still passes; only the proof fails.
      if (match === "OPENCODE_DEFINITION_VERIFIED") {
        throw new Error("timed out waiting for pane output");
      }
    });

    await expect(prepareOpencode()).rejects.toThrow(
      /never reported the staged definition.*did not start/s,
    );
  });

  it("stages and installs again when prepare is called twice", async () => {
    await prepareOpencode();
    await expect(prepareOpencode()).resolves.toBeUndefined();

    expect(
      existsSync(join(opencodeConfigDir("esp02hpw"), "agent", "esp02hpw.md")),
    ).toBe(true);
    // Two installs, each verified: no state accumulates behind the second.
    expect(runInPaneMock).toHaveBeenCalledTimes(4);
  });

  it("fails before touching the pane when the system prompt cannot be read", async () => {
    const launch = opencodeLaunch();

    await expect(
      harnessFor("opencode").prepare({
        pi: PI,
        pane: PANE,
        paneId: "w1:p9",
        cwd: "/repo",
        launch: { ...launch, systemPromptFile: join(tmpdir(), "gone.md") },
        config: { configInclude: [] },
      }),
    ).rejects.toThrow(/ENOENT/);
    expect(runInPaneMock).not.toHaveBeenCalled();
  });
});

/**
 * The codex launch: the task cannot ride the argv, so the launcher appends it
 * as the TUI's positional prompt. These cases hand the harness a real task
 * file and read the launcher back, rather than stubbing anything out.
 */
describe("prepare: codex", () => {
  let taskFile: string;

  beforeEach(() => {
    runInPaneMock.mockReset().mockResolvedValue(undefined);
    waitForPaneOutputMock.mockReset().mockResolvedValue(undefined);
    taskFile = inTmpRoot("prompt.md");
    writeFileSync(taskFile, "do the thing\n\nand the second thing\n");
  });

  /** The launch this file prepares codex for. */
  function codexLaunch(): CodexLaunchRequest {
    return {
      ...sharedInputs(),
      family: "codex",
      projectTrusted: true,
      taskFile,
    };
  }

  /** Prepare one codex launch into a pane. */
  function prepareCodex(paneId = "w1:p9"): Promise<void> {
    return harnessFor("codex").prepare({
      pi: PI,
      pane: PANE,
      paneId,
      cwd: "/repo",
      launch: codexLaunch(),
      config: undefined,
    });
  }

  it("plants the wrapper that appends the task as the positional prompt", async () => {
    await prepareCodex();

    expect(typed(0)).toEqual({
      paneId: "w1:p9",
      command: installFor("codex"),
    });
    const wrapper = stagedWrapper("codex");
    expect(wrapper.text).toContain("# CODEX_LAUNCHER_3f8a1c");
    expect(wrapper.text).toContain(
      `exec "$COWBOY_REAL" "$@" "$(cat '${taskFile}')"`,
    );
    expect(wrapper.text).not.toContain("codex()");
    expect(wrapper.text).not.toContain("typeset");
    expect(waitForPaneOutputMock).toHaveBeenCalledWith(
      PI,
      "w1:p9",
      "CODEX_VERIFIED",
      expect.any(Number),
    );
  });

  it("sources the launch's staged env on the command that runs codex", async () => {
    await harnessFor("codex").prepare({
      pi: PI,
      pane: PANE,
      paneId: "w1:p9",
      cwd: "/repo",
      launch: { ...codexLaunch(), envFile: ENV_FILE },
      config: undefined,
    });

    expect(typed(0).paneId).toBe("w1:p9");
    expect(stagedWrapper("codex").text).toContain(
      `( . '${ENV_FILE}' && { exec "$COWBOY_REAL" "$@" "$(cat '${taskFile}')"; } )`,
    );
  });

  it("proves nothing past the wrapper: the wrapper is the whole of the pane state", async () => {
    await prepareCodex();

    // One install; codex stages nothing to read back.
    expect(runInPaneMock).toHaveBeenCalledTimes(1);
  });

  it("passes no positional prompt when the launch carries no task", async () => {
    await harnessFor("codex").prepare({
      pi: PI,
      pane: PANE,
      paneId: "w1:p9",
      cwd: "/repo",
      launch: { ...codexLaunch(), taskFile: null },
      config: undefined,
    });

    expect(typed(0).paneId).toBe("w1:p9");
    expect(stagedWrapper("codex").text).toContain('exec "$COWBOY_REAL" "$@"');
    expect(stagedWrapper("codex").text).not.toContain("cat '");
  });
});

describe("env overrides", () => {
  it("sources a launch's staged env on the pi-compatible command it runs", async () => {
    await harnessFor("pig").prepare({
      ...prepareRequest("pig", "w1:p9"),
      launch: { ...PI_FAMILY_LAUNCH, envFile: ENV_FILE },
    });

    // A subshell: the variables reach the binary and not the pane's shell.
    expect(typed(0).paneId).toBe("w1:p9");
    expect(stagedWrapper("pi").text).toContain(
      `( . '${ENV_FILE}' && { exec "$COWBOY_REAL" "$@"; } )`,
    );
  });

  it("installs the pi wrapper with the staged env when the launch carries env", async () => {
    await harnessFor("pi").prepare({
      ...prepareRequest("pi", "w1:p9"),
      launch: { ...PI_FAMILY_LAUNCH, envFile: ENV_FILE },
    });

    expect(typed(0).paneId).toBe("w1:p9");
    const wrapper = stagedWrapper("pi");
    expect(wrapper.text).toContain("# PI_ENV_LAUNCHER_4c7d19");
    expect(wrapper.text).toContain(
      `( . '${ENV_FILE}' && { exec "$COWBOY_REAL" "$@"; } )`,
    );
  });

  it.each([
    ["pi", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"],
    ["pi-bolt", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"],
    ["pig", "PIG_CODING_AGENT_DIR", "PIG_CODING_AGENT_SESSION_DIR"],
  ] as const)(
    "%s hands its child the store variables its own store reads",
    (id, agentDirEnv, sessionDirEnv) => {
      // pig's own roots and mode are cleared so only the store's names answer.
      vi.stubEnv("PIG_HOME", "");
      vi.stubEnv("XDG_CONFIG_HOME", "");
      vi.stubEnv("PIG_USE_PI_DIRS", "");
      vi.stubEnv(agentDirEnv, "/var/agent");
      vi.stubEnv(sessionDirEnv, "/var/sessions");

      // A handover export resolves the run's store out of this process, so the
      // child must be handed the names its own binary reads — pi's for the two
      // binaries on pi's store, pig's for pig.
      expect(harnessFor(id).inheritedEnv?.()).toEqual({
        [agentDirEnv]: "/var/agent",
        [sessionDirEnv]: "/var/sessions",
      });
    },
  );

  it.each(["opencode", "claude"] as const)(
    "%s inherits nothing: its own launcher resolves the state it runs with",
    (id) => {
      vi.stubEnv("PI_CODING_AGENT_DIR", "/var/agent");

      expect(harnessFor(id).inheritedEnv).toBeUndefined();
    },
  );
});

describe("buildArgs", () => {
  /** A pi-family launch request with every optional arm absent. */
  function request(
    overrides: Partial<PiFamilyLaunchRequest> = {},
  ): PiFamilyLaunchRequest {
    return {
      ...sharedInputs(),
      family: "pi",
      forkSessionFile: null,
      skills: { kind: "default" },
      extensions: { kind: "default" },
      projectTrusted: true,
      ...overrides,
    };
  }

  const BASE = [
    "--system-prompt",
    "/spawn/esp02hpw/system.md",
    "--append-system-prompt",
    "cowboy-subagent-esp02hpw",
    "--name",
    "esp02hpw",
    "--no-context-files",
    "--approve",
    "@/spawn/esp02hpw/task.md",
  ];

  // One harness belongs to the pi family; the binary behind the pane's `pi`
  // takes the same CLI, so the family shares its argv assembly.
  it.each(["pi", "pig", "pi-bolt"] as const)(
    "%s launches the pi family's argv",
    (id) => {
      expect(harnessFor(id).buildArgs(request())).toEqual(BASE);
    },
  );

  it("starts opencode's minimal interactive UI with the staged agent", () => {
    expect(
      harnessFor("opencode").buildArgs({
        ...sharedInputs(),
        family: "opencode",
      }),
    ).toEqual(["mini", "--standalone", "--agent", "esp02hpw"]);
  });

  it("carries opencode's model only when one was resolved", () => {
    expect(
      harnessFor("opencode").buildArgs({
        ...sharedInputs(),
        family: "opencode",
        modelKey: "anthropic/claude-opus-4",
      }),
    ).toEqual([
      "mini",
      "--standalone",
      "--agent",
      "esp02hpw",
      "--model",
      "anthropic/claude-opus-4",
    ]);

    expect(
      harnessFor("opencode").buildArgs({
        ...sharedInputs(),
        family: "opencode",
      }),
    ).not.toContain("--model");
  });

  it("joins opencode's variant to the model reference", () => {
    const args = harnessFor("opencode").buildArgs({
      ...sharedInputs(),
      family: "opencode",
      thinking: "high",
      modelKey: "anthropic/claude-opus-4",
    });

    expect(args).not.toContain("--variant");
    expect(args[args.indexOf("--model") + 1]).toBe(
      "anthropic/claude-opus-4#high",
    );
  });

  it("refuses opencode's variant when the launch resolved no model", () => {
    // A variant names a member of one model's catalogue, so with no model it
    // names nothing: opencode would run the session's model and drop the request.
    expect(() =>
      harnessFor("opencode").buildArgs({
        ...sharedInputs(),
        family: "opencode",
        thinking: "high",
      }),
    ).toThrow(/variant/);
  });

  /** A codex launch request with every optional arm absent. */
  function codexRequest(
    overrides: Partial<CodexLaunchRequest> = {},
  ): CodexLaunchRequest {
    return {
      ...sharedInputs(),
      family: "codex",
      projectTrusted: true,
      ...overrides,
    };
  }

  it("starts codex's interactive CLI with the staged instructions and no project docs", () => {
    expect(harnessFor("codex").buildArgs(codexRequest())).toEqual([
      "-c",
      'model_instructions_file="/spawn/esp02hpw/system.md"',
      "-c",
      "project_doc_max_bytes=0",
      "-s",
      "workspace-write",
      "--dangerously-bypass-approvals-and-sandbox",
    ]);
  });

  it("quotes the instructions path as a TOML string, so a staging path with spaces survives", () => {
    const args = harnessFor("codex").buildArgs(
      codexRequest({ systemPromptFile: "/tmp/dir with space/system.md" }),
    );

    expect(args).toEqual(
      expect.arrayContaining([
        "-c",
        'model_instructions_file="/tmp/dir with space/system.md"',
      ]),
    );
  });

  it.each([false, true])(
    "bypasses approvals whatever the trust (trusted=%s): the pane cannot answer a prompt",
    (projectTrusted) => {
      const args = harnessFor("codex").buildArgs(
        codexRequest({ projectTrusted }),
      );
      expect(args).toEqual(
        expect.arrayContaining(["--dangerously-bypass-approvals-and-sandbox"]),
      );
      expect(args).not.toContain("-a");
    },
  );

  it.each([true, false])(
    "keeps the workspace writable when trusted=%s: the report file lives outside it",
    (projectTrusted) => {
      expect(
        harnessFor("codex").buildArgs(codexRequest({ projectTrusted })),
      ).toEqual(expect.arrayContaining(["-s", "workspace-write"]));
    },
  );

  it("carries codex's model as its bare slug only when one was resolved", () => {
    expect(
      harnessFor("codex").buildArgs(
        codexRequest({ modelKey: "openai/gpt-6-sol" }),
      ),
    ).toEqual(expect.arrayContaining(["-m", "gpt-6-sol"]));

    expect(harnessFor("codex").buildArgs(codexRequest())).not.toContain("-m");
  });

  it("carries a key outside codex's own catalogue as written rather than refusing it", () => {
    expect(
      harnessFor("codex").buildArgs(codexRequest({ modelKey: "other/model" })),
    ).toEqual(expect.arrayContaining(["-m", "other/model"]));
  });

  it("carries the reasoning effort as a config override only when one was resolved", () => {
    expect(
      harnessFor("codex").buildArgs(codexRequest({ thinking: "ultra" })),
    ).toEqual(expect.arrayContaining(["-c", 'model_reasoning_effort="ultra"']));

    expect(harnessFor("codex").buildArgs(codexRequest())).not.toContain(
      "model_reasoning_effort",
    );
  });

  it("derives the report token from the subagent id, never a second field", () => {
    const args = harnessFor("pi").buildArgs(
      request({ subagentId: "another-id" }),
    );

    expect(args[args.indexOf("--append-system-prompt") + 1]).toBe(
      "cowboy-subagent-another-id",
    );
  });

  it("carries the resolved model, thinking, and fork only when they exist", () => {
    const withAll = harnessFor("pi").buildArgs(
      request({
        modelKey: "override/special-model",
        thinking: "high",
        forkSessionFile: "/sessions/parent.jsonl",
      }),
    );
    expect(withAll).toEqual(
      expect.arrayContaining([
        "--model",
        "override/special-model",
        "--thinking",
        "high",
        "--fork",
        "/sessions/parent.jsonl",
      ]),
    );

    const bare = harnessFor("pi").buildArgs(request());
    expect(bare).not.toContain("--model");
    expect(bare).not.toContain("--thinking");
    expect(bare).not.toContain("--fork");
  });

  it("maps the tool selection union onto pi's tool flags", () => {
    expect(
      harnessFor("pi").buildArgs(request({ toolSelection: { kind: "none" } })),
    ).toEqual(expect.arrayContaining(["--no-tools"]));

    const include = harnessFor("pi").buildArgs(
      request({ toolSelection: { kind: "include", names: ["read", "write"] } }),
    );
    expect(include).toEqual(expect.arrayContaining(["--tools", "read,write"]));

    const exclude = harnessFor("pi").buildArgs(
      request({ toolSelection: { kind: "exclude", names: ["read"] } }),
    );
    expect(exclude).toEqual(
      expect.arrayContaining(["--exclude-tools", "read"]),
    );

    // The default case emits no tool flag: pi's own discovery stands.
    expect(harnessFor("pi").buildArgs(request())).not.toContain("--no-tools");
  });

  it("withholds skills and extensions by their modes", () => {
    const noSkills = harnessFor("pi").buildArgs(
      request({ skills: { kind: "none" } }),
    );
    expect(noSkills).toContain("--no-skills");

    const noExt = harnessFor("pi").buildArgs(
      request({ extensions: { kind: "none" } }),
    );
    expect(noExt).toContain("--no-extensions");

    const extPaths = harnessFor("pi").buildArgs(
      request({ extensions: { kind: "paths", paths: ["npm:pi-intercom"] } }),
    );
    expect(extPaths).toEqual(
      expect.arrayContaining(["--no-extensions", "-e", "npm:pi-intercom"]),
    );
  });

  it("swaps the approve flag on an untrusted project", () => {
    const args = harnessFor("pi").buildArgs(request({ projectTrusted: false }));

    expect(args).toEqual(expect.arrayContaining(["--no-approve"]));
    expect(args).not.toContain("--approve");
  });

  it("rides the task as a trailing @file so the text never crosses argv", () => {
    const args = harnessFor("pi").buildArgs(request());

    expect(args.at(-1)).toBe("@/spawn/esp02hpw/task.md");
  });

  it("sends no initial message when the launch carries no task", () => {
    const args = harnessFor("pi").buildArgs(request({ taskFile: null }));

    expect(args).toEqual(BASE.slice(0, -1));
    expect(args.some((arg) => arg.startsWith("@"))).toBe(false);
  });
});

/** One `opencode api GET /api/model` answer in the API's own shape. */
function opencodeModels(
  models: readonly {
    providerID: string;
    id: string;
    name?: string;
    variants?: readonly string[];
  }[],
): string {
  return JSON.stringify({
    location: { directory: "/repo" },
    data: models.map((model) => ({
      providerID: model.providerID,
      id: model.id,
      ...(model.name === undefined ? {} : { name: model.name }),
      ...(model.variants === undefined
        ? {}
        : { variants: model.variants.map((id) => ({ id, settings: {} })) }),
    })),
  });
}

/** The notice a list that is not the harness's own catalog carries. */
function noticeOf(list: ModelList): string {
  const notice = modelListNotice(list);
  if (notice === undefined) {
    throw new Error("expected a list that is not the harness's own catalog");
  }
  return notice;
}

describe("listModels", () => {
  /** A pi registry: the catalog the family's list reads, in its own order. */
  const CATALOG = {
    getAvailable: () => [
      { provider: "anthropic", id: "claude-3", thinkingLevels: ["off", "low"] },
      { provider: "openai", id: "gpt-4o", thinkingLevels: ["off"] },
    ],
  };

  it.each(["pi", "pig", "pi-bolt"] as const)(
    "%s lists the pi catalog's models in the catalog's order, with their levels",
    async (id) => {
      const list = await harnessFor(id).listModels({
        pi: PI,
        modelCatalog: CATALOG,
      });

      expect(list).toEqual({
        kind: "listed",
        entries: [
          {
            key: "anthropic/claude-3",
            thinkingLevels: { kind: "closed", levels: ["off", "low"] },
          },
          {
            key: "openai/gpt-4o",
            thinkingLevels: { kind: "closed", levels: ["off"] },
          },
        ],
      });
    },
  );

  /** The opencode harness's own list, over a `pi.exec` the test supplies. */
  function opencodeListModels(exec: unknown): Promise<ModelList> {
    return harnessFor("opencode").listModels({
      pi: { exec } as unknown as ExtensionAPI,
      modelCatalog: CATALOG,
    });
  }

  /** The codex harness's own list, over a `pi.exec` the test supplies. */
  function codexListModels(exec: unknown): Promise<ModelList> {
    return harnessFor("codex").listModels({
      pi: { exec } as unknown as ExtensionAPI,
      modelCatalog: CATALOG,
    });
  }

  it("answers an empty catalog with no entries rather than an error", async () => {
    await expect(
      harnessFor("pi").listModels({
        pi: PI,
        modelCatalog: { getAvailable: () => [] },
      }),
    ).resolves.toEqual({ kind: "listed", entries: [] });
  });

  it("parses opencode's /api/model answer into entries with their variants", async () => {
    const exec = vi.fn(async () => ({
      code: 0,
      stdout: opencodeModels([
        {
          providerID: "anthropic",
          id: "claude-opus-4",
          name: "Claude Opus 4",
          variants: ["low", "high", "max"],
        },
        { providerID: "openai", id: "gpt-4o" },
      ]),
      stderr: "",
    }));

    const list = await opencodeListModels(exec);

    expect(exec).toHaveBeenCalledWith(
      "opencode",
      ["api", "--standalone", "GET", "/api/model"],
      { timeout: expect.any(Number) },
    );
    expect(list).toEqual({
      kind: "listed",
      entries: [
        {
          key: "anthropic/claude-opus-4",
          label: "Claude Opus 4",
          thinkingLevels: { kind: "advisory", levels: ["low", "high", "max"] },
        },
        // No name and no variants: the id labels it, and it has no thinking control.
        {
          key: "openai/gpt-4o",
          label: "gpt-4o",
          thinkingLevels: { kind: "advisory", levels: [] },
        },
      ],
    });
  });

  it("offers no models when a variant has no usable id", async () => {
    const exec = vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify({
        data: [
          { providerID: "anthropic", id: "claude-opus-4", variants: [{}] },
        ],
      }),
      stderr: "",
    }));

    const list = await opencodeListModels(exec);

    expect(modelListEntries(list)).toEqual([]);
    expect(noticeOf(list)).toContain("unrecognized");
  });

  it("shares one CLI run between reads from the same caller", async () => {
    const exec = vi.fn(async () => ({
      code: 0,
      stdout: opencodeModels([
        { providerID: "anthropic", id: "claude-opus-4", variants: ["high"] },
      ]),
      stderr: "",
    }));
    const pi = { exec } as unknown as ExtensionAPI;
    const request = { pi, modelCatalog: CATALOG };

    const [first, second] = await Promise.all([
      harnessFor("opencode").listModels(request),
      harnessFor("opencode").listModels(request),
    ]);

    // One run, and every joiner holds the one shared promise.
    expect(exec).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    expect(first).toEqual({
      kind: "listed",
      entries: [
        {
          key: "anthropic/claude-opus-4",
          label: "claude-opus-4",
          thinkingLevels: { kind: "advisory", levels: ["high"] },
        },
      ],
    });
  });

  it("carries the reason when opencode's list fails, and offers no models", async () => {
    const exec = vi.fn(async () => ({ code: 1, stdout: "", stderr: "boom" }));

    const list = await opencodeListModels(exec);

    expect(list).toEqual({
      kind: "unavailable",
      notice: expect.stringContaining("boom"),
    });
    expect(modelListEntries(list)).toEqual([]);
    expect(noticeOf(list)).toContain("opencode");
  });

  it("carries an unrecognized shape as the reason, and offers no models", async () => {
    const exec = vi.fn(async () => ({
      code: 0,
      stdout: "PROVIDER        MODEL\nanthropic       claude-3\n",
      stderr: "",
    }));

    const list = await opencodeListModels(exec);

    expect(modelListEntries(list)).toEqual([]);
    expect(noticeOf(list)).toContain("unrecognized");
  });

  it("carries a child that could not be started at all as the reason", async () => {
    const exec = vi.fn(async () => {
      throw new Error("ENOENT: opencode not found");
    });

    const list = await opencodeListModels(exec);

    expect(modelListEntries(list)).toEqual([]);
    expect(noticeOf(list)).toContain("ENOENT");
  });

  it("settles an empty opencode list through a private server", async () => {
    const exec = vi.fn(async (command: string) => {
      if (command === "sh") {
        return {
          code: 0,
          stdout: opencodeModels([
            {
              providerID: "anthropic",
              id: "claude-opus-4",
              variants: ["high"],
            },
          ]),
          stderr: "",
        };
      }
      return { code: 0, stdout: JSON.stringify({ data: [] }), stderr: "" };
    });

    const list = await opencodeListModels(exec);

    // The model route answers before opencode has loaded its catalogue, so an
    // empty answer is finished off by a server that is asked until it is not.
    expect(exec).toHaveBeenNthCalledWith(
      1,
      "opencode",
      ["api", "--standalone", "GET", "/api/model"],
      { timeout: expect.any(Number) },
    );
    expect(exec).toHaveBeenNthCalledWith(
      2,
      "sh",
      ["-c", expect.stringContaining("opencode serve --port 0")],
      { timeout: expect.any(Number) },
    );
    expect(list).toEqual({
      kind: "listed",
      entries: [
        {
          key: "anthropic/claude-opus-4",
          label: "claude-opus-4",
          thinkingLevels: { kind: "advisory", levels: ["high"] },
        },
      ],
    });
  });

  it("keeps the one-shot answer when the settling read finds nothing either", async () => {
    const exec = vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify({ data: [] }),
      stderr: "",
    }));

    await expect(opencodeListModels(exec)).resolves.toEqual({
      kind: "listed",
      entries: [],
    });
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("retries an opencode list that failed instead of pinning the empty row", async () => {
    let reads = 0;
    const exec = vi.fn(async (command: string) => {
      if (command === "sh") return { code: 1, stdout: "", stderr: "settle" };
      reads += 1;
      return reads === 1
        ? { code: 1, stdout: "", stderr: "boom" }
        : {
            code: 0,
            stdout: opencodeModels([
              { providerID: "anthropic", id: "claude-opus-4" },
            ]),
            stderr: "",
          };
    });
    const pi = { exec } as unknown as ExtensionAPI;
    const request = { pi, modelCatalog: CATALOG };

    expect(
      modelListEntries(await harnessFor("opencode").listModels(request)),
    ).toEqual([]);
    expect(
      modelListEntries(await harnessFor("opencode").listModels(request)),
    ).toEqual([
      {
        key: "anthropic/claude-opus-4",
        label: "claude-opus-4",
        thinkingLevels: { kind: "advisory", levels: [] },
      },
    ]);
    expect(
      exec.mock.calls.filter(([command]) => command === "opencode"),
    ).toHaveLength(2);
  });

  /** One `codex debug models --bundled` answer in the CLI's own shape. */
  function bundledCatalog(models: unknown): string {
    return JSON.stringify({ models });
  }

  it("asks codex for its bundled catalog and parses listed slugs into openai keys", async () => {
    const exec = vi.fn(async () => ({
      code: 0,
      stdout: bundledCatalog([
        {
          slug: "gpt-6-sol",
          visibility: "list",
          display_name: "GPT-6-Sol",
          supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
        },
        { slug: "gpt-5.6-terra", visibility: "list", display_name: "" },
        { slug: "daybreak-secret", visibility: "hide", display_name: "X" },
      ]),
      stderr: "",
    }));

    const list = await codexListModels(exec);

    expect(exec).toHaveBeenCalledWith(
      "codex",
      ["debug", "models", "--bundled"],
      { timeout: expect.any(Number) },
    );
    expect(list).toEqual({
      kind: "listed",
      entries: [
        {
          key: "openai/gpt-6-sol",
          label: "GPT-6-Sol",
          thinkingLevels: { kind: "closed", levels: ["low", "high"] },
        },
        // No supported levels in the catalog answer: the model has no reasoning control.
        {
          key: "openai/gpt-5.6-terra",
          label: "gpt-5.6-terra",
          thinkingLevels: { kind: "closed", levels: [] },
        },
      ],
    });
  });

  it("answers the built-in catalogue when a listed model's levels are not the assumed shape", async () => {
    const exec = vi.fn(async () => ({
      code: 0,
      stdout: bundledCatalog([
        {
          slug: "gpt-6-sol",
          visibility: "list",
          supported_reasoning_levels: "high",
        },
      ]),
      stderr: "",
    }));

    const list = await codexListModels(exec);

    expect(modelListEntries(list).length).toBeGreaterThan(0);
    expect(noticeOf(list)).toContain("unrecognized");
  });

  it("skips unlisted entries before validating, so a misshapen hidden entry costs nothing", async () => {
    const exec = vi.fn(async () => ({
      code: 0,
      stdout: bundledCatalog([
        { slug: "gpt-6-sol", visibility: "list", display_name: "GPT-6-Sol" },
        { slug: "has spaces", visibility: "hide", display_name: "X" },
        { visibility: "hide" },
        // No visibility at all is unlisted too, so it is skipped unread.
        { slug: "no-visibility" },
      ]),
      stderr: "",
    }));

    expect(modelListEntries(await codexListModels(exec))).toEqual([
      {
        key: "openai/gpt-6-sol",
        label: "GPT-6-Sol",
        thinkingLevels: { kind: "closed", levels: [] },
      },
    ]);
  });

  it("shares one codex CLI run between reads from the same caller", async () => {
    const exec = vi.fn(async () => ({
      code: 0,
      stdout: bundledCatalog([
        { slug: "gpt-6-sol", visibility: "list", display_name: "GPT-6-Sol" },
      ]),
      stderr: "",
    }));
    const pi = { exec } as unknown as ExtensionAPI;
    const request = { pi, modelCatalog: CATALOG };

    const [first, second] = await Promise.all([
      harnessFor("codex").listModels(request),
      harnessFor("codex").listModels(request),
    ]);

    // One run, and every joiner holds the one shared promise.
    expect(exec).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    expect(first).toEqual({
      kind: "listed",
      entries: [
        {
          key: "openai/gpt-6-sol",
          label: "GPT-6-Sol",
          thinkingLevels: { kind: "closed", levels: [] },
        },
      ],
    });
  });

  it("answers the built-in catalogue, with its reason, when the CLI fails", async () => {
    const exec = vi.fn(async () => ({ code: 1, stdout: "", stderr: "boom" }));

    const list = await codexListModels(exec);
    const entries = modelListEntries(list);

    // A fallback worth offering carries a key a launch can pass and the levels
    // that model accepts.
    expect(list.kind).toBe("fallback");
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((entry) => /^openai\/\S+$/.test(entry.key))).toBe(
      true,
    );
    expect(
      entries.every((entry) => entry.thinkingLevels.levels.length > 0),
    ).toBe(true);
    expect(noticeOf(list)).toContain("boom");
  });

  it("answers the same fallback to every read that joins it", async () => {
    const exec = vi.fn(async () => ({ code: 1, stdout: "", stderr: "boom" }));
    const pi = { exec } as unknown as ExtensionAPI;
    const request = { pi, modelCatalog: CATALOG };

    const first = await harnessFor("codex").listModels(request);
    const second = await harnessFor("codex").listModels(request);

    expect(second).toEqual(first);
    expect(noticeOf(first)).toContain("boom");
    // A fallback is an answer, so neither read shells out again.
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("answers the built-in catalogue when codex's output is unrecognized", async () => {
    const exec = vi.fn(async () => ({
      code: 0,
      stdout: "gpt-6-sol\nopenai/gpt-5.6-terra\n",
      stderr: "",
    }));

    const list = await codexListModels(exec);

    expect(modelListEntries(list).length).toBeGreaterThan(0);
    expect(noticeOf(list)).toContain("unrecognized");
  });
});

/** The keys one harness's entries carry. */
function keysOf(entries: readonly ModelEntry[] | undefined): string[] {
  return (entries ?? []).map((entry) => entry.key);
}

describe("the session model catalog", () => {
  /** A pi registry: the catalog the pi family's list reads. */
  const CATALOG = {
    getAvailable: () => [
      { provider: "anthropic", id: "claude-3", thinkingLevels: ["off"] },
      { provider: "openai", id: "gpt-4o", thinkingLevels: ["off"] },
    ],
  };

  /** An opencode CLI that answers with one model the catalog does not have. */
  function opencodeExec(): ReturnType<typeof vi.fn> {
    return vi.fn(async () => ({
      code: 0,
      stdout: opencodeModels([
        { providerID: "anthropic", id: "claude-opus-4" },
        { providerID: "openai", id: "gpt-4o" },
      ]),
      stderr: "",
    }));
  }

  /** Every runnable harness's list, as a menu reads them once they settle. */
  async function listsOf(
    request: { pi: ExtensionAPI; modelCatalog: { getAvailable(): unknown[] } },
    availability: ReturnType<typeof probed>,
  ): Promise<{
    options: HarnessModelOptions;
    notices: readonly string[];
  }> {
    const catalog = createHarnessModelCatalog({
      registry: harnesses,
      availability,
      cache: NO_MODEL_LIST_CACHE,
      request: request as Parameters<
        typeof createHarnessModelCatalog
      >[0]["request"],
    });
    for (const id of harnesses.runnable(availability)) {
      await catalog.loadOptions(id);
    }
    return { options: catalog.options, notices: catalog.notices() };
  }

  it("warms on a later turn: the call returns before any harness is read", () => {
    const exec = opencodeExec();
    const catalog = createHarnessModelCatalog({
      registry: harnesses,
      availability: probed(["pi", "opencode"]),
      request: {
        pi: { exec } as unknown as ExtensionAPI,
        modelCatalog: CATALOG,
      } as Parameters<typeof createHarnessModelCatalog>[0]["request"],
      cache: NO_MODEL_LIST_CACHE,
    });

    catalog.warm();

    // Warming is scheduled, not started: whatever calls it keeps the turn.
    expect(exec).not.toHaveBeenCalled();
  });

  it("warms one harness at a time, never a burst of CLIs", async () => {
    let inFlight = 0;
    let mostAtOnce = 0;
    const exec = vi.fn(async () => {
      inFlight += 1;
      mostAtOnce = Math.max(mostAtOnce, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return {
        code: 0,
        stdout: opencodeModels([
          { providerID: "anthropic", id: "claude-opus-4" },
        ]),
        stderr: "",
      };
    });
    const catalog = createHarnessModelCatalog({
      registry: harnesses,
      availability: probed(["pi", "opencode", "codex"]),
      request: {
        pi: { exec } as unknown as ExtensionAPI,
        modelCatalog: CATALOG,
      } as Parameters<typeof createHarnessModelCatalog>[0]["request"],
      cache: NO_MODEL_LIST_CACHE,
    });

    catalog.warm();
    for (let i = 0; i < 40 && catalog.options.size === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await vi.waitFor(() => expect(catalog.options.has("codex")).toBe(true));

    // Every cold harness was read, and no two reads overlapped.
    expect(mostAtOnce).toBe(1);
  });

  it("reports a harness that answers by blocking the event loop", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    harnesses.register({
      id: "blocking-harness",
      displayName: "Blocking",
      agentMultiplexerKind: "blocking",
      availability: () => ({ status: "available" }),
      prepare: async () => {},
      buildArgs: () => [],
      teardown: async () => {},
      stop: async () => {},
      steer: async () => ({ kind: "submitted" }),
      listModels: () => {
        // A synchronous shell-out: the shape the catalog must call out.
        const until = performance.now() + 150;
        while (performance.now() < until) {
          // hold the loop
        }
        return Promise.resolve({ kind: "listed", entries: [] });
      },
    });
    const catalog = createHarnessModelCatalog({
      registry: harnesses,
      availability: probed(["pi", "blocking-harness"]),
      request: {
        pi: { exec: vi.fn() } as unknown as ExtensionAPI,
        modelCatalog: CATALOG,
      } as Parameters<typeof createHarnessModelCatalog>[0]["request"],
      cache: NO_MODEL_LIST_CACHE,
    });

    await catalog.loadOptions("blocking-harness");

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'the "blocking-harness" harness held the event loop',
      ),
    );
    warn.mockRestore();
  });

  it("reads nothing until a picker asks, then reads that harness once", async () => {
    const exec = opencodeExec();
    const catalog = createHarnessModelCatalog({
      registry: harnesses,
      availability: probed(["pi", "opencode"]),
      request: {
        pi: { exec } as unknown as ExtensionAPI,
        modelCatalog: CATALOG,
      } as Parameters<typeof createHarnessModelCatalog>[0]["request"],
      cache: NO_MODEL_LIST_CACHE,
    });

    // Building the catalog costs nothing: no harness's CLI runs at startup.
    expect(exec).not.toHaveBeenCalled();

    const [, second] = await Promise.all([
      catalog.loadOptions("opencode"),
      catalog.loadOptions("opencode"),
    ]);

    // The second picker joins the first read instead of starting another.
    expect(exec).toHaveBeenCalledTimes(1);
    expect(keysOf(second)).toEqual([
      "anthropic/claude-opus-4",
      "openai/gpt-4o",
    ]);
    expect(catalog.options.has("pi")).toBe(false);
  });

  it("keeps one list per runnable harness, each key under its own harness", async () => {
    const { options: lists, notices } = await listsOf(
      {
        pi: { exec: opencodeExec() } as unknown as ExtensionAPI,
        modelCatalog: CATALOG,
      },
      probed(["pi", "opencode"]),
    );

    expect(notices).toEqual([]);
    expect([...lists.keys()]).toEqual(["pi", "pig", "pi-bolt", "opencode"]);
    expect(keysOf(lists.get("pi"))).toEqual([
      "anthropic/claude-3",
      "openai/gpt-4o",
    ]);
    expect(keysOf(lists.get("pig"))).toEqual([
      "anthropic/claude-3",
      "openai/gpt-4o",
    ]);
    expect(keysOf(lists.get("opencode"))).toEqual([
      "anthropic/claude-opus-4",
      "openai/gpt-4o",
    ]);
  });

  it("lists codex's own keys under codex once the probe has confirmed it", async () => {
    const exec = vi.fn(async (bin: string) => {
      if (bin === "codex") {
        return {
          code: 0,
          stdout: JSON.stringify({
            models: [
              { slug: "gpt-6-sol", visibility: "list", display_name: "Sol" },
              { slug: "daybreak-x", visibility: "hide", display_name: "X" },
            ],
          }),
          stderr: "",
        };
      }
      return {
        code: 0,
        stdout: opencodeModels([
          { providerID: "anthropic", id: "claude-opus-4" },
        ]),
        stderr: "",
      };
    });

    const { options: lists, notices } = await listsOf(
      {
        pi: { exec } as unknown as ExtensionAPI,
        modelCatalog: CATALOG,
      },
      probed(["pi", "opencode", "codex"]),
    );

    expect(notices).toEqual([]);
    expect([...lists.keys()]).toEqual([
      "pi",
      "pig",
      "pi-bolt",
      "opencode",
      "codex",
    ]);
    expect(keysOf(lists.get("codex"))).toEqual(["openai/gpt-6-sol"]);
  });

  it("asks only the harnesses this machine can run", async () => {
    const exec = opencodeExec();

    const { options: lists } = await listsOf(
      {
        pi: { exec } as unknown as ExtensionAPI,
        modelCatalog: CATALOG,
      },
      probed(["pi"]),
    );

    expect([...lists.keys()]).toEqual(["pi", "pig", "pi-bolt"]);
    expect(exec).not.toHaveBeenCalled();
  });

  it("answers from pi before any probe has landed", async () => {
    const exec = opencodeExec();

    const { options: lists } = await listsOf(
      {
        pi: { exec } as unknown as ExtensionAPI,
        modelCatalog: CATALOG,
      },
      unprobed(),
    );

    expect(keysOf(lists.get("pi"))).toEqual([
      "anthropic/claude-3",
      "openai/gpt-4o",
    ]);
    expect(exec).not.toHaveBeenCalled();
  });

  it("resolves every other list when one harness cannot answer", async () => {
    const throwing = {
      getAvailable: () => {
        throw new Error("catalog unavailable");
      },
    };

    const { options: lists, notices } = await listsOf(
      {
        pi: { exec: opencodeExec() } as unknown as ExtensionAPI,
        modelCatalog: throwing,
      },
      probed(["pi", "opencode"]),
    );

    // The failing harness keeps its own empty list; opencode's is untouched.
    expect(keysOf(lists.get("pi"))).toEqual([]);
    expect(keysOf(lists.get("opencode"))).toEqual([
      "anthropic/claude-opus-4",
      "openai/gpt-4o",
    ]);
    // Every pi-family harness failed on the same catalog; each says so once.
    expect(notices).toHaveLength(3);
    expect(
      notices.every((notice) => notice.includes("catalog unavailable")),
    ).toBe(true);
  });

  it("gives a harness whose CLI fails an empty list of its own, and its reason", async () => {
    const exec = vi.fn(async () => ({ code: 1, stdout: "", stderr: "boom" }));

    const { options: lists, notices } = await listsOf(
      {
        pi: { exec } as unknown as ExtensionAPI,
        modelCatalog: CATALOG,
      },
      probed(["pi", "opencode"]),
    );

    expect(keysOf(lists.get("opencode"))).toEqual([]);
    // The failure costs opencode's list alone; pi's catalog is still offered.
    expect(keysOf(lists.get("pi"))).toEqual([
      "anthropic/claude-3",
      "openai/gpt-4o",
    ]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("opencode");
    expect(notices[0]).toContain("boom");
  });

  it("keeps codex's built-in catalogue when its CLI fails, and its reason", async () => {
    const exec = vi.fn(async () => ({ code: 1, stdout: "", stderr: "boom" }));

    const { options: lists, notices } = await listsOf(
      {
        pi: { exec } as unknown as ExtensionAPI,
        modelCatalog: CATALOG,
      },
      probed(["pi", "codex"]),
    );

    expect(lists.get("codex")?.length).toBeGreaterThan(0);
    expect(
      (lists.get("codex") ?? []).every((entry) =>
        /^openai\/\S+$/.test(entry.key),
      ),
    ).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("codex");
    expect(notices[0]).toContain("boom");
  });
});

describe("runnableHarnessIds", () => {
  it("always offers the pi family: it is the binary already running the pane", () => {
    expect(runnableHarnessIds(unprobed())).toEqual(["pi", "pig", "pi-bolt"]);
  });

  it("adds another harness only once the probe has confirmed it", () => {
    expect(runnableHarnessIds(probed(["pi", "opencode"]))).toEqual([
      "pi",
      "pig",
      "pi-bolt",
      "opencode",
    ]);
    expect(runnableHarnessIds(probed(["pi", "codex"]))).toEqual([
      "pi",
      "pig",
      "pi-bolt",
      "codex",
    ]);
    expect(runnableHarnessIds(probed(["pi"]))).toEqual([
      "pi",
      "pig",
      "pi-bolt",
    ]);
  });

  it("keeps the vocabulary's order, never the probe's", () => {
    expect(runnableHarnessIds(probed(["opencode", "pi"]))).toEqual([
      "pi",
      "pig",
      "pi-bolt",
      "opencode",
    ]);
    expect(runnableHarnessIds(probed(["codex", "pi"]))).toEqual([
      "pi",
      "pig",
      "pi-bolt",
      "codex",
    ]);
  });
});

describe("teardown", () => {
  it.each(["pi", "pig", "pi-bolt", "codex"] as const)(
    "%s has no filesystem state to undo: the launcher dies with the pane",
    async (id) => {
      await expect(
        harnessFor(id).teardown({
          pi: PI,
          paneId: "w1:p1",
          cwd: "/repo",
          subagentId: "esp02hpw",
        }),
      ).resolves.toBeUndefined();
    },
  );

  it("removes the staging tree opencode reads its definition from", async () => {
    const configDir = opencodeConfigDir("esp02hpw");
    writeOpencodeStaging({
      subagentId: "esp02hpw",
      systemPromptFile: stagedPrompt(),
      toolSelection: { kind: "default" },
      configInclude: [],
    });
    expect(existsSync(configDir)).toBe(true);

    await expect(
      harnessFor("opencode").teardown({
        pi: PI,
        paneId: "w1:p1",
        cwd: "/repo",
        subagentId: "esp02hpw",
      }),
    ).resolves.toBeUndefined();

    expect(existsSync(configDir)).toBe(false);
  });

  it("tolerates an opencode teardown with nothing to remove", async () => {
    await expect(
      harnessFor("opencode").teardown({
        pi: PI,
        paneId: null,
        cwd: null,
        subagentId: "never-staged",
      }),
    ).resolves.toBeUndefined();
  });

  it("tolerates a teardown called with nothing to remove (a run that never prepared)", async () => {
    await expect(
      harnessFor("pi").teardown({
        pi: PI,
        paneId: null,
        cwd: null,
        subagentId: "esp02hpw",
      }),
    ).resolves.toBeUndefined();
  });
});

describe("stop", () => {
  /** A pane surface that records what a harness pressed, and on which pane. */
  function recordingPane() {
    const calls: Array<{ paneId: string; keys: readonly string[] }> = [];
    const pane: PaneControl = {
      kind: "test",
      run: async () => {},
      sendKeys: async (paneId, keys) => {
        calls.push({ paneId, keys });
      },
      waitForOutput: async () => {},
    };
    return { pane, calls };
  }

  it.each([
    ["pi", ["ctrl+d"]],
    ["pig", ["ctrl+d"]],
    ["pi-bolt", ["ctrl+d"]],
    ["opencode", ["ctrl+c", "ctrl+c"]],
    ["codex", ["ctrl+d"]],
    ["claude", ["ctrl+c", "ctrl+c"]],
  ] as ReadonlyArray<readonly [HarnessId, readonly string[]]>)(
    "%s presses its TUI's exit keys through the active pane",
    async (id, keys) => {
      const { pane, calls } = recordingPane();
      await harnessFor(id).stop({
        pi: PI,
        pane,
        paneId: "w1:p9",
        staged: {
          systemPromptFile: "/spawn/esp02hpw/system.md",
          taskFile: "/spawn/esp02hpw/task.md",
          resultFile: "/spawn/esp02hpw/result.md",
        },
      });
      expect(calls).toEqual([{ paneId: "w1:p9", keys }]);
    },
  );
});

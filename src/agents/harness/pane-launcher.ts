/**
 * pane-launcher.ts — the pane-side preparation a harness performs: staging an
 * executable wrapper into the pane's `PATH` and proving it runs.
 *
 * A harness whose process must launch under a name the pane does not resolve
 * by itself installs that name as an executable wrapper: a `#!/bin/sh` script
 * staged at `<staging>/bin/<command>`, with the pane's `PATH` pointed at that
 * directory so the multiplexer's command resolves to the wrapper rather than
 * to a `PATH` binary. The wrapper runs under `/bin/sh` no matter which shell
 * is interactive in the pane — a shell function definition (`pi() { ... }`)
 * and its `typeset` read-back are POSIX-interactive-shell syntax that fish and
 * nu reject, while executing a file by path works in every one of them.
 *
 * A multiplexer's `run` is fire-and-forget: it returns before the shell has
 * evaluated the command, so a run that arrives before the shell is at its
 * prompt is silently lost. The install is therefore define-then-verify,
 * retried within a bounded budget, and the verification runs the wrapper
 * rather than trusting the run that staged it. A harness whose pane state is
 * more than the wrapper asks for that too, in `proof`: opencode's staged
 * agent definition is read back by the CLI, and nothing about the wrapper
 * proves it.
 *
 * Only short lines are ever typed. The wrapper and the proof are staged as
 * files: the install types a `PATH` export plus a probe run, the proof types
 * the wrapper's own path plus a proof flag. A long line typed into an
 * interactive line editor that is still starting or redrawing its prompt (zsh
 * with a themed prompt) arrives truncated — and a truncated definition leaves
 * an open quote, a continuation prompt, and a shell that swallows every line
 * typed after it.
 *
 * Nothing here knows which harness is installing: the command name, the
 * wrapper body, the tokens and the proof belong to the caller. The pane is
 * reached through the multiplexer's `PaneControl` — never a
 * multiplexer's own client — so the same install runs under any
 * multiplexer that offers the surface and no harness holds the control-plane
 * API.
 */

import path from "node:path";
import type { PaneControl } from "../agent-host.js";
import {
  ensureResultDir,
  writeExecutableFile,
} from "../result-file-permissions.js";
import { sleep } from "../../utils.js";

/**
 * A value as one POSIX shell word: single quotes around it, and the `'\\''`
 * dance for any single quote inside. Every path a harness passes is its own
 * staging path, but a wrapper is a shell script evaluated by `/bin/sh`, so the
 * value is quoted rather than trusted.
 */
export function singleQuoteShellWord(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * A wrapper body that runs with the launch's staged variables, or the body
 * unchanged for a launch that carries none.
 *
 * The values stay in the file (see launch-env.ts): interpolating them into the
 * wrapper would put them in a file the pane runs, but the wrapper itself is
 * already owner-only — what matters is they never cross the pane's command
 * line into scrollback. The body runs in a subshell, because sourcing modifies
 * the environment of the shell that reads the file and the wrapper's own
 * shell is thrown away on `exec` anyway; `&&` keeps a launch from starting
 * without the variables it was configured with — an unreadable file stops the
 * command instead of quietly launching an unconfigured agent.
 */
export function launchEnvBody(envFile: string | null, body: string): string {
  if (envFile === null) return body;
  return `( . ${singleQuoteShellWord(envFile)} && { ${body}; } )`;
}

/** Flag that makes a staged wrapper print its ready marker and exit. */
export const LAUNCHER_PROBE_FLAG = "--cowboy-probe";

/** Flag that makes a staged wrapper run its proof body and exit. */
export const LAUNCHER_PROOF_FLAG = "--cowboy-proof";

/** Bounded install attempts: a `run` before the shell is at its prompt is silently lost. */
const INSTALL_MAX_ATTEMPTS = 5;
const INSTALL_OUTPUT_TIMEOUT_MS = 2_000;
const INSTALL_RETRY_DELAY_MS = 250;

export interface PaneLauncherSpec {
  /**
   * Where the wrapper is staged — a path inside the spawn's own `bin/`
   * staging directory, visible from the pane. The pane's `PATH` is pointed
   * at its directory, so the shadowed command resolves to it.
   */
  readonly file: string;
  /**
   * The command the multiplexer types into the pane — the harness's
   * `agentMultiplexerKind`. The install points the pane's `PATH` at the
   * wrapper's directory and probes this name, so the command the
   * multiplexer runs resolves to this wrapper instead of to a `PATH` binary.
   */
  readonly commandName: string;
  /**
   * The real binary the wrapper hands the launch to: the name the wrapper
   * resolves on the pane's `PATH`, skipping the wrapper itself. Differs
   * from `commandName` for a harness whose binary is not named `pi` (pig's
   * wrapper shadows `pi` and hands to `pig`); equal to it for a harness that
   * shadows its own binary.
   */
  readonly binary: string;
  /**
   * The wrapper's launch lines after the preamble: the harness's own
   * exports and the `exec "$COWBOY_REAL" ...` that hands the launch to the
   * real binary. Runs under `/bin/sh`, so only POSIX shell syntax belongs
   * here — never interactive-shell syntax (`typeset`, `export` is fine).
   * `"$COWBOY_REAL"` is set by the preamble to the real binary's path.
   */
  readonly script: string;
  /**
   * Signature carried by the wrapper, so a reader of the staged file can tell
   * which launcher staged it. A comment, because the file is read as a file —
   * nothing about a comment survives in a shell the way `:` did in a function.
   */
  readonly signature: string;
  /** Token the wrapper prints for the probe flag once it runs. */
  readonly readyMarker: string;
  /**
   * The launch state past the wrapper itself, proven once the wrapper has
   * landed — for a harness whose pane reads something the wrapper alone does
   * not prove. Absent when the wrapper is the whole of the state.
   */
  readonly proof?: PaneProof;
}

/**
 * One proof the wrapper runs and the output it must print, run through the
 * wrapper's own proof flag. The failure message is the caller's: only
 * the caller knows what a missing answer means for its launch.
 */
export interface PaneProof {
  /**
   * The `sh` body the wrapper runs in proof mode, after the preamble has
   * resolved `"$COWBOY_REAL"`. Must print `output` on success. Runs under
   * `/bin/sh` inside the wrapper — never typed into the pane — so `&&`
   * chains, pipes and `command -v` belong here, not on the pane's command
   * line.
   */
  readonly body: string;
  /** Output the pane's output must contain; the wrapper's proof prints it. */
  readonly output: string;
  /** Budget for the output to appear (ms). */
  readonly timeoutMs: number;
  /** Message the install fails with when the output never appears. */
  readonly failure: string;
}

/** A name safe to type into the pane unquoted and to match as a file. */
const BARE_COMMAND = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * The preamble every staged wrapper carries: the probe that prints the ready
 * marker, then the `PATH` search that resolves the real binary into
 * `"$COWBOY_REAL"`, skipping the wrapper itself. The search is a loop rather
 * than a baked absolute path so the pane's `PATH` stays the authority on
 * which binary runs — the parent's view of `PATH` need not match the
 * pane's — and rather than `command <binary>`, which would resolve to the
 * wrapper itself now that its directory is first on `PATH`.
 *
 * The variable rides under the reserved `COWBOY_` prefix so no spawn
 * environment file can override it (see `isUniversalReservedEnvVar`).
 */
function wrapperProbeLine(spec: PaneLauncherSpec): string {
  return `if [ "x$1" = "x${LAUNCHER_PROBE_FLAG}" ]; then echo ${singleQuoteShellWord(spec.readyMarker)}; exit 0; fi`;
}

function wrapperResolveLines(spec: PaneLauncherSpec): string[] {
  const self = singleQuoteShellWord(spec.file);
  return [
    'COWBOY_REAL=""',
    'COWBOY_SEARCH="$PATH:"',
    'while [ -n "$COWBOY_SEARCH" ]; do',
    '  COWBOY_DIR="${COWBOY_SEARCH%%:*}"',
    '  COWBOY_SEARCH="${COWBOY_SEARCH#*:}"',
    '  if [ -z "$COWBOY_DIR" ]; then COWBOY_DIR="."; fi',
    `  COWBOY_CANDIDATE="$COWBOY_DIR/${spec.binary}"`,
    `  if [ -f "$COWBOY_CANDIDATE" ] && [ -x "$COWBOY_CANDIDATE" ] && [ "$COWBOY_CANDIDATE" != ${self} ]; then`,
    '    COWBOY_REAL="$COWBOY_CANDIDATE"',
    "    break",
    "  fi",
    "done",
  ];
}

function wrapperRequireLine(spec: PaneLauncherSpec): string {
  const self = singleQuoteShellWord(spec.file);
  return `if [ -z "$COWBOY_REAL" ]; then echo "cowboy: no ${spec.binary} on PATH outside ${self}" >&2; exit 127; fi`;
}

/**
 * The staged wrapper: a `#!/bin/sh` script whose probe prints the ready
 * marker, whose optional proof runs the caller's proof body, and whose
 * launch hands the pane's arguments to the real binary. The probe proves
 * the wrapper is staged, executable, and reached through the pane's
 * `PATH` — the typed probe names the shadowed command, not the file, so only
 * a landed `PATH` export can answer it.
 */
export function launcherScript(spec: PaneLauncherSpec): string {
  if (!BARE_COMMAND.test(spec.commandName)) {
    throw new Error(
      `cowboy launcher: refusing to stage under the command name ${JSON.stringify(spec.commandName)}`,
    );
  }
  if (!BARE_COMMAND.test(spec.binary)) {
    throw new Error(
      `cowboy launcher: refusing to resolve the binary name ${JSON.stringify(spec.binary)}`,
    );
  }
  // The resolve runs before the proof so a proof that reaches the real
  // binary reads it through `"$COWBOY_REAL"`, but the require stays after
  // the proof: a proof whose body never touches the binary (an `echo` of a
  // staged marker) answers the same with no binary on PATH, so a unit test
  // of the proof mode needs no real binary. Only the launch requires one.
  const lines = [
    "#!/bin/sh",
    `# ${spec.signature}`,
    wrapperProbeLine(spec),
    ...wrapperResolveLines(spec),
  ];
  if (spec.proof !== undefined) {
    lines.push(
      `if [ "x$1" = "x${LAUNCHER_PROOF_FLAG}" ]; then ${spec.proof.body}; exit $?; fi`,
    );
  }
  lines.push(wrapperRequireLine(spec), spec.script, "");
  return lines.join("\n");
}

/**
 * The one line typed into the pane to install the wrapper: point the
 * pane's `PATH` at the wrapper's directory, then run the shadowed
 * command's probe. Only POSIX `export` is typed: it is the whole install in
 * every POSIX shell and in fish 4+, which answers `export` itself — while a
 * fish-style `set -gx` line would be worse than useless in zsh, where it
 * enables tracing and replaces the shell's positional parameters instead of
 * failing. A shell that understands neither (nu, older fish) fails the probe
 * loudly instead of launching an unshadowed binary.
 *
 * The probe is the whole proof, so it also proves what the install cannot fix:
 * a function or alias of the command's name outranks `PATH`, and the probe
 * then never answers.
 */
export function installCommand(spec: PaneLauncherSpec): string {
  const dir = singleQuoteShellWord(path.dirname(spec.file));
  return `export PATH=${dir}:"$PATH"; ${spec.commandName} ${LAUNCHER_PROBE_FLAG}`;
}

/** The one line typed into the pane to run the wrapper's proof: its own path, no shell syntax. */
export function proofCommand(spec: PaneLauncherSpec): string {
  return `${singleQuoteShellWord(spec.file)} ${LAUNCHER_PROOF_FLAG}`;
}

/**
 * Stage the wrapper, point the pane's `PATH` at it until the probe marker
 * proves the shadowed command answers, then run whatever proof the caller
 * asked for. Throws when the pane never takes the wrapper, or when the
 * proof's output never appears.
 *
 * Re-pointing `PATH` is idempotent, so a retry that lands after an earlier
 * attempt only prepends the same directory again. Only the install is
 * retried: a proof that failed is a statement about the launch, not about a
 * lost run.
 */
export async function installPaneLauncher(
  pane: PaneControl,
  paneId: string,
  spec: PaneLauncherSpec,
): Promise<void> {
  ensureResultDir(path.dirname(spec.file));
  writeExecutableFile(spec.file, launcherScript(spec));
  const install = installCommand(spec);

  for (let attempt = 1; attempt <= INSTALL_MAX_ATTEMPTS; attempt++) {
    await pane.run(paneId, install);
    if (
      await panePrinted(
        pane,
        paneId,
        spec.readyMarker,
        INSTALL_OUTPUT_TIMEOUT_MS,
      )
    ) {
      if (spec.proof !== undefined) {
        await requirePaneProof(pane, paneId, spec);
      }
      return;
    }
    if (attempt < INSTALL_MAX_ATTEMPTS) await sleep(INSTALL_RETRY_DELAY_MS);
  }
  // A function or alias of the same name outranks `PATH` in every shell this
  // installs into, and nothing portably asks an interactive shell what a name
  // resolves to (fish's `command -v` answers with the PATH binary regardless),
  // so a shadowed wrapper can only be named as a possibility, never detected.
  throw new Error(
    `failed to prepare pane ${paneId}: the ${spec.commandName} launcher never landed` +
      ` — if the pane's shell defines ${spec.commandName} as a function or alias,` +
      ` it shadows the staged wrapper, because a shell resolves those before PATH`,
  );
}

/** Whether the pane's output came to contain `output` within the budget. */
async function panePrinted(
  pane: PaneControl,
  paneId: string,
  output: string,
  timeoutMs: number,
): Promise<boolean> {
  try {
    await pane.waitForOutput(paneId, output, timeoutMs);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run the caller's proof through the staged wrapper and wait for its
 * output. The wrapper is run by its own path, so the proof runs in the shell
 * that will run the launch, whatever is interactive in the pane.
 */
async function requirePaneProof(
  pane: PaneControl,
  paneId: string,
  spec: PaneLauncherSpec,
): Promise<void> {
  const proof = spec.proof;
  if (proof === undefined) return;
  await pane.run(paneId, proofCommand(spec));
  try {
    await pane.waitForOutput(paneId, proof.output, proof.timeoutMs);
  } catch {
    throw new Error(proof.failure);
  }
}

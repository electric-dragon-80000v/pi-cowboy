/**
 * rex-transport.ts — the raw `rex` CLI transport.
 *
 * The only module that runs `rex` and the only one that knows its wire format:
 * `rex api call METHOD ARGS` prints the method's result as JSON on stdout, and
 * `rex block send-key` presses keys by Rex's own names. A refusal is an
 * `Error:` line on stderr with a non-zero exit. Runs through
 * pi.exec (argv, no shell), so the CLI inherits `REX_SESSION`, `REX_SERVER` and
 * `REX_BIN_DIR` — the server it talks to is the one pi runs in, and the session
 * it reports from is the terminal's own.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Per-call timeout for rex control commands (ms). */
const DEFAULT_TIMEOUT_MS = 30_000;

/** rex error text is truncated to this length. */
const ERROR_TEXT_LIMIT = 500;

/** The program this transport runs; Rex puts its own directory on the PATH first (`REX_BIN_DIR`). */
export const REX_BINARY = "rex";

/** Non-zero rex exit; carries rex's error kind and message. */
export class RexError extends Error {
  constructor(
    message: string,
    /** Rex's own error kind (`not_found`, `bad_request`, …); absent when the failure is outside rex's error contract. */
    readonly kind: string | undefined,
  ) {
    super(message);
    this.name = "RexError";
  }
}

/** The rex error kind of a failure, or undefined when there is none. */
export function rexErrorKind(err: unknown): string | undefined {
  return err instanceof RexError ? err.kind : undefined;
}

/** True when rex reported that the addressed session, window, block, or layer does not exist. */
export function isRexGoneError(err: unknown): err is RexError {
  return err instanceof RexError && err.kind === "not_found";
}

/** Runs `rex` for one pi instance and decodes its JSON. */
export class RexTransport {
  constructor(private readonly pi: ExtensionAPI) {}

  /** The parsed JSON a control method printed. */
  async call(
    method: string,
    args: Readonly<Record<string, unknown>>,
    opts?: { timeoutMs?: number },
  ): Promise<unknown> {
    const stdout = await this.run(
      ["api", "call", method, JSON.stringify(args)],
      opts,
    );
    if (stdout === "") return undefined;
    try {
      return JSON.parse(stdout) as unknown;
    } catch {
      throw new RexError(
        `rex api call ${method} printed no JSON: ${stdout.slice(0, ERROR_TEXT_LIMIT)}`,
        undefined,
      );
    }
  }

  /**
   * Press keys into one block through `rex block send-key`, which reads Rex's
   * key names (`ctrl+c`, `shift+left`) and validates every name before
   * pressing any, so an unknown key refuses the call without partial input.
   */
  async sendKeys(
    sessionId: string,
    blockId: string,
    keys: readonly string[],
    opts?: { timeoutMs?: number },
  ): Promise<void> {
    await this.run(
      ["block", "send-key", "-s", sessionId, "-b", blockId, ...keys],
      opts,
    );
  }

  private async run(
    args: readonly string[],
    opts?: { timeoutMs?: number },
  ): Promise<string> {
    const result = await this.pi.exec(REX_BINARY, [...args], {
      timeout: opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    if (result.code !== 0) {
      const failure = parseFailure(result.stderr.trim());
      const printed = (result.stderr.trim() || result.stdout.trim()).slice(
        0,
        ERROR_TEXT_LIMIT,
      );
      const message =
        failure?.message ??
        `rex ${args.join(" ")} exited with code ${result.code}${printed === "" ? "" : `: ${printed}`}`;
      throw new RexError(message.slice(0, ERROR_TEXT_LIMIT), failure?.kind);
    }
    return result.stdout.trim();
  }
}

/**
 * rex's failure, or undefined when stderr is not one. The message is the first
 * `Error:` line; a server-side refusal ends it with `(status=… code=…)`, which
 * carries the kind.
 */
function parseFailure(
  stderr: string,
): { kind: string | undefined; message: string | undefined } | undefined {
  const line = stderr
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith("Error: "));
  if (line === undefined) return undefined;
  const suffix = / \(status=\d+ code=([a-z_]+)\)$/.exec(line);
  const message = suffix === null ? line.slice(7) : line.slice(7, suffix.index);
  return {
    kind: suffix === null ? undefined : suffix[1],
    message: message.trim(),
  };
}

/**
 * harness/opencode/index.ts — the opencode harness: a binary of its own, staged
 * and launched behind the pane's `opencode`.
 *
 * opencode is not a pi-compatible binary, so nothing here can reuse the
 * pi-compatible factory: it takes no system prompt on its argv (the prompt is
 * read from a staged agent definition), and its task arrives differently too.
 * A multi-line task cannot ride the argv — herdr single-quotes every argument it
 * passes and refuses multi-line ones outright — so the launcher feeds the task
 * on stdin. `prepare` stages the config directory opencode is pointed at
 * (staging.ts and its siblings), installs that launcher into the pane, and then
 * proves the definition is live; `buildArgs` is opencode's minimal interactive
 * CLI; `teardown` removes the staged tree.
 *
 * `listModels` shells `opencode api --standalone GET /api/model` through
 * `pi.exec` (children inherit the session environment, as every other child
 * here does) and parses the output defensively. The real format — verified
 * against the installed CLI by test/opencode-staging.integration.test.ts — is a
 * JSON object whose `data` array holds one
 * `{ providerID, id, name, variants }` per enabled model, each variant of the
 * form `{ id, settings }`. A variant id is what a launch may name after `#`,
 * and opencode resolves them itself — provider transforms and the user's own
 * `variants` entries included — so they are carried as the model's thinking
 * levels rather than reconstructed here. A model with no variants has no
 * thinking control. Any other shape resolves to an empty list and reports the
 * reason through the request rather than throwing, because a settings menu
 * must never fail to open when a list command misbehaves. opencode's providers
 * are per-user, so there is no built-in catalogue to fall back to: a list that
 * cannot be read offers nothing until the command answers. The integration
 * test is what keeps the verified shape true as opencode changes. Since 2.4 the
 * route answers before opencode has loaded its provider catalogue, so an answer
 * with no models is finished off against a private server kept up until the
 * catalogue is there — the one-shot read is killed the moment it prints, which
 * is always too early then.
 *
 * The strict `[harness.opencode]` table carries `variant`, which is the level
 * this launch runs at. A variant has no flag of its own, so `buildArgs` joins it
 * to the model reference as `provider/model#variant`; a selection made from
 * opencode's own list carries the variant as picked — the list is advisory, so
 * nothing here second-guesses it — and a variant without a model has nothing to
 * join and is refused.
 */

import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import {
  modelListEntries,
  type Harness,
  type HarnessAvailability,
  type HarnessExportRequest,
  type HarnessPrepareRequest,
  type ModelEntry,
  type OpencodeLaunchRequest,
} from "../../harness.js";
import { subagentLauncherBinDirFor } from "../../../paths.js";
import {
  installPaneLauncher,
  launchEnvBody,
  singleQuoteShellWord,
  type PaneProof,
} from "../pane-launcher.js";
import { steerThroughAgentSurface } from "../steer.js";
import { stopWithKeys } from "../stop-keys.js";
import { opencodeConfigCodec, type OpencodeConfig } from "./config.js";
import { readOpencodeSessionRecords } from "./session-export.js";
import { removeOpencodeStaging, writeOpencodeStaging } from "./staging.js";
import { probeOpencode } from "./version.js";

/** Budget for the list command; a hung CLI must not hold a menu open. */
const LIST_MODELS_TIMEOUT_MS = 10_000;

/**
 * The password the settling read gives its private server. The server listens on
 * loopback for the life of one read, so the value is not a secret; it only has
 * to be one the read itself supplies instead of one it parses off the output.
 */
const SETTLING_PASSWORD = "pi-cowboy-model-list";

/** How long the settling read waits for its server's address, in 50 ms steps. */
const SERVE_STARTUP_STEPS = 60;

/** How many times the settling read asks for the catalogue before giving up. */
const SETTLE_POLL_STEPS = 16;

/** The gap between settling reads, in seconds. */
const SETTLE_POLL_INTERVAL = "0.25";

/**
 * Budget for the pane's definition proof. The probe boots the CLI and a private
 * server, so it is slower than a shell builtin but answers in a few seconds.
 */
const DEFINITION_PROOF_TIMEOUT_MS = 30_000;

/** The command herdr types into the pane; the launcher is installed under it. */
const OPENCODE_COMMAND = "opencode";

/** Signature carried by this launcher, so pane verification proves which launcher landed. */
const LAUNCHER_SIGNATURE = "OPENCODE_LAUNCHER_7d3e91";

/** Token the verify command echoes once the launcher body is confirmed. */
const LAUNCHER_READY_MARKER = "OPENCODE_VERIFIED";

/** Token the definition proof echoes once the staged definition is confirmed. */
const DEFINITION_READY_MARKER = "OPENCODE_DEFINITION_VERIFIED";

/**
 * The model the definition proof asks for: a key no catalogue can resolve, so
 * the probe is answered by the model rather than by a request.
 */
const PROOF_MODEL = "pi-cowboy/opencode-definition-proof";

/** The message the proof submits; it is never sent, because the model is not. */
const PROOF_MESSAGE = "definition probe";

/** What opencode reports when it resolved the agent but not the model. */
const MODEL_FAILURE = "Model unavailable";

/**
 * The launcher body: opencode's config directory and the switch that keeps a
 * spawn from reading anyone else's configuration, then the real binary with the
 * pane's own arguments and the task on stdin.
 *
 * `"$COWBOY_REAL"` is the binary the wrapper preamble resolved on the pane's
 * `PATH` past the wrapper itself, so the pane's `PATH` stays the authority on
 * which binary runs. The redirect is what delivers a
 * multi-line task: it becomes the initial message (opencode reads stdin as the
 * prompt when it is not a terminal), and mini mode then reopens the controlling
 * terminal for input, so later steers still reach the process. A launch with
 * no task keeps stdin on the terminal, so nobody is fed a prompt at all.
 *
 * `OPENCODE_CONFIG` names the staged copy of the parent's explicit config
 * file, when the parent had one, and is unset otherwise; either way the spawn
 * reads only files the staging assembled. `OPENCODE_CONFIG_CONTENT` would
 * point opencode at inline config the staging did not assemble, so it is
 * always unset. Update checks are off: nobody can answer an update prompt in a
 * background pane, and an install would replace the binary the parent session
 * is running.
 *
 * `--session` is the id staging recorded, so the run writes one session whose
 * id the export already knows. The store is shared with the user's own
 * sessions, so a session found by scanning it would be a guess. It rides after
 * `"$@"` because it is `mini`'s flag rather than the binary's.
 */
function opencodeEnvPrefix(
  configDir: string,
  explicitConfigFile: string | undefined,
): string {
  return [
    explicitConfigFile === undefined
      ? "unset OPENCODE_CONFIG"
      : `export OPENCODE_CONFIG=${singleQuoteShellWord(explicitConfigFile)}`,
    "unset OPENCODE_CONFIG_CONTENT",
    `export OPENCODE_CONFIG_DIR=${singleQuoteShellWord(configDir)}`,
    "export OPENCODE_DISABLE_PROJECT_CONFIG=1",
    "export OPENCODE_DISABLE_AUTOUPDATE=1",
  ].join("; ");
}

function launcherBody(
  configDir: string,
  sessionId: string,
  taskFile: string | null,
  explicitConfigFile: string | undefined,
  envFile: string | null,
): string {
  const session = `exec "$COWBOY_REAL" "$@" --session ${singleQuoteShellWord(sessionId)}`;
  const command =
    taskFile === null
      ? session
      : `${session} < ${singleQuoteShellWord(taskFile)}`;
  return [
    opencodeEnvPrefix(configDir, explicitConfigFile),
    launchEnvBody(envFile, command),
  ].join("; ");
}

/**
 * The proof that the staged definition is live, run inside the wrapper's own
 * proof mode.
 *
 * opencode runs its own default agent — no system prompt, no permission rules —
 * when the named agent is missing or is not a primary agent, and mini reports
 * that by drawing the requested name over the default agent rather than by
 * failing: nothing in the launch's argv or exit status says one happened. The
 * proof asks a private server to resolve the agent, which is the only place the
 * answer can be read. `--standalone` is load-bearing here: without it the CLI
 * answers from the shared background server, which was started with another
 * config directory and does not hold this definition at all.
 *
 * The probe names a model no catalogue can resolve, so a definition opencode
 * read is reported by the model's failure and one it did not read is reported by
 * the agent's, in that order, without a model request ever being made. The
 * proof reaches the real binary through `"$COWBOY_REAL"` — the bare name
 * would resolve to the wrapper itself and run the launch instead of the probe.
 * The typed proof command names only the wrapper's path, so the pane's echo
 * of it can never produce the token.
 */
function definitionProof(
  subagentId: string,
  configDir: string,
  explicitConfigFile: string | undefined,
  envFile: string | null,
): PaneProof {
  const probe = [
    '"$COWBOY_REAL" run --standalone',
    `--agent ${singleQuoteShellWord(subagentId)}`,
    `--model ${singleQuoteShellWord(PROOF_MODEL)}`,
    `${singleQuoteShellWord(PROOF_MESSAGE)} 2>&1`,
    `| grep -q ${singleQuoteShellWord(MODEL_FAILURE)}`,
    `&& echo ${DEFINITION_READY_MARKER}`,
  ].join(" ");
  // The proof runs inside the wrapper's proof mode, before the launch — so
  // it carries the launch's own environment with it. Without the staged
  // `OPENCODE_CONFIG_DIR` (and the staged env file) the probe would read
  // the ambient config and report the ambient agent, never the staged one.
  const body = [
    opencodeEnvPrefix(configDir, explicitConfigFile),
    launchEnvBody(envFile, probe),
  ].join("; ");
  return {
    body,
    output: DEFINITION_READY_MARKER,
    timeoutMs: DEFINITION_PROOF_TIMEOUT_MS,
    failure: `failed to prepare the pane: \`${OPENCODE_COMMAND} run --standalone --agent ${subagentId}\` never reported the staged definition — the definition staged for ${subagentId} is missing, unreadable, or not a primary agent, and opencode would run its own default agent instead. The agent did not start.`,
  };
}

/**
 * The model reference opencode takes: the key, with the variant joined to it when
 * one was requested.
 */
function modelReference(modelKey: string, variant: string | null): string {
  return variant === null ? modelKey : `${modelKey}#${variant}`;
}

/** One variant, as the API resolves it: its id is what a launch may name after `#`. */
const OpencodeVariantSchema = z.object({ id: z.string().regex(/^\S+$/) });

/**
 * One enabled model, as the API returns it. A model without `variants` has no
 * thinking control.
 */
const OpencodeModelSchema = z.object({
  providerID: z.string().regex(/^\S+$/),
  id: z.string().regex(/^\S+$/),
  name: z.string().optional(),
  variants: z.array(OpencodeVariantSchema).optional(),
});

/** One enabled model, as the schema read it. */
type OpencodeModel = z.infer<typeof OpencodeModelSchema>;

/** The model API's envelope: one entry per enabled model. */
const OpencodeModelApiSchema = z.object({
  data: z.array(OpencodeModelSchema),
});

/** One model as the catalogue entry a spawn selects. */
function opencodeEntry(model: OpencodeModel): ModelEntry {
  const name = model.name;
  return {
    key: `${model.providerID}/${model.id}`,
    label: name !== undefined && name !== "" ? name : model.id,
    // Variants are what this model advertises; the user may define more, so the
    // list is a menu, never the closed set the harness accepts.
    thinkingLevels: {
      kind: "advisory",
      levels: (model.variants ?? []).map((variant) => variant.id),
    },
  };
}

/**
 * The shell body that answers the model list from one private server that is
 * kept up until the catalogue is there.
 *
 * opencode loads its provider catalogue after the server starts listening, and
 * since 2.4 the model route answers with whatever has loaded so far rather than
 * waiting for it — so the one-shot `--standalone` read, which is killed as soon
 * as it prints, can see an empty catalogue forever. This keeps a server alive
 * and asks until an entry appears, then prints that answer and stops the
 * server. A server that never reports its address, or a catalogue that never
 * loads, prints what the last read saw, and the reader treats that like any
 * other answer rather than a failure of its own.
 */
function settlingModelsBody(): string {
  return [
    "log=$(mktemp) || exit 1",
    `export OPENCODE_PASSWORD=${SETTLING_PASSWORD}`,
    'opencode serve --port 0 >"$log" 2>&1 &',
    "server=$!",
    "trap 'kill \"$server\" 2>/dev/null' EXIT",
    "url=",
    "step=0",
    `while [ -z "$url" ] && [ "$step" -lt ${SERVE_STARTUP_STEPS} ]; do`,
    "  url=$(sed -n 's/^server listening on //p' \"$log\" | head -n 1)",
    '  [ -n "$url" ] || sleep 0.05',
    "  step=$((step + 1))",
    "done",
    '[ -n "$url" ] || exit 1',
    "answer=",
    "step=0",
    `while [ "$step" -lt ${SETTLE_POLL_STEPS} ]; do`,
    '  answer=$(opencode api --server "$url" GET /api/model 2>/dev/null)',
    "  case $answer in *'\"providerID\"'*) printf '%s' \"$answer\"; exit 0;; esac",
    `  sleep ${SETTLE_POLL_INTERVAL}`,
    "  step=$((step + 1))",
    "done",
    "printf '%s' \"$answer\"",
  ].join("\n");
}

/**
 * The parsed list, or undefined when the output is a shape this parser does
 * not recognize. One `data` entry per model: `providerID` and `id` make the
 * key, and each `variants[].id` is one level a launch may name after `#`.
 */
function parseOpencodeModels(
  stdout: string,
): readonly ModelEntry[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  const payload = OpencodeModelApiSchema.safeParse(parsed);
  if (!payload.success) return undefined;
  return payload.data.data.map(opencodeEntry);
}

/**
 * One list read: the API's own answer, or the reason there is none. opencode's
 * providers are per-user, so there is no catalogue to fall back to — the reason
 * is all this harness has to offer.
 */
type ModelListAnswer =
  | { readonly kind: "listed"; readonly entries: readonly ModelEntry[] }
  | {
      readonly kind: "unavailable";
      /** Why no models are offered, for the caller to show. */
      readonly notice: string;
    };

/** One command that answers the model route, and the name a failure reports it by. */
interface ModelRouteRead {
  readonly command: string;
  readonly args: readonly string[];
  readonly label: string;
}

/** The one-shot read: a private server that answers once and is killed. */
const ONE_SHOT_READ: ModelRouteRead = {
  command: "opencode",
  args: ["api", "--standalone", "GET", "/api/model"],
  label: "opencode api GET /api/model",
};

/** The settling read: one private server, asked until the catalogue is up. */
const SETTLING_READ: ModelRouteRead = {
  command: "sh",
  args: ["-c", settlingModelsBody()],
  label: "opencode serve /api/model",
};

/** Runs one read, then parses. A list the API cannot answer is empty. */
async function readModelRoute(
  pi: ExtensionAPI,
  read: ModelRouteRead,
): Promise<ModelListAnswer> {
  let reason: string;
  try {
    const result = await pi.exec(read.command, [...read.args], {
      timeout: LIST_MODELS_TIMEOUT_MS,
    });
    if (result.code === 0) {
      const entries = parseOpencodeModels(result.stdout);
      if (entries !== undefined) return { kind: "listed", entries };
      reason = "unrecognized output";
    } else {
      reason = `\`${read.label}\` exited ${result.code}${result.stderr ? `: ${result.stderr.trim()}` : ""}`;
    }
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }
  return {
    kind: "unavailable",
    notice: `Could not list the opencode models (${reason}).`,
  };
}

/**
 * The list, read once and, when that read carried no models, read again from a
 * server that is kept up until the catalogue loads. The one-shot is the whole
 * answer on an opencode whose model route waits for the catalogue; the
 * settling read is what answers one whose route returns before it. An empty
 * answer the second read cannot improve on is reported as the first read gave
 * it.
 */
async function listOpencodeModels(pi: ExtensionAPI): Promise<ModelListAnswer> {
  const oneShot = await readModelRoute(pi, ONE_SHOT_READ);
  if (oneShot.kind === "listed" && oneShot.entries.length > 0) return oneShot;
  const settled = await readModelRoute(pi, SETTLING_READ);
  return settled.kind === "listed" && settled.entries.length > 0
    ? settled
    : oneShot;
}

/**
 * Fetches by requesting pi instance. This is memoization of an idempotent
 * read, owned by the code that performs it — not session lifecycle state, so
 * it lives here rather than in the shell. Keying by caller means no read can
 * pin another caller's pi (the instance is process-singleton in production;
 * the keying is strictness for tests and embedders, which also keeps cases
 * from leaking answers into each other with no reset helper). An empty
 * answer reads exactly like a failed list, so it is forgotten and the next
 * read retries instead of pinning an empty row.
 */
const modelFetches = new WeakMap<ExtensionAPI, Promise<ModelListAnswer>>();

/** The models for this caller, fetching once and memoizing the answer. */
function fetchModels(pi: ExtensionAPI): Promise<ModelListAnswer> {
  const existing = modelFetches.get(pi);
  if (existing !== undefined) return existing;
  const fetch = listOpencodeModels(pi);
  modelFetches.set(pi, fetch);
  // listOpencodeModels never rejects — every failure mode resolves an answer —
  // so the rejection arm only guards the contract, never the CLI.
  void fetch.then(
    (answer) => {
      if (modelListEntries(answer).length === 0) {
        modelFetches.delete(pi);
      }
    },
    () => {
      modelFetches.delete(pi);
    },
  );
  return fetch;
}

/**
 * Whether this machine's opencode is one this harness can launch, and the line
 * the human needs when it is not: the argv this harness builds is OpenCode 2's,
 * so a binary of another major answers it with a usage dump rather than an
 * agent. An opencode that is simply not installed stays quiet — the settings row
 * omitting it already says so — while one that is there but reports nothing this
 * can read says that much, because a binary that disappears from the offer with
 * no reason given is worse than the reason itself.
 */
function opencodeAvailability(): HarnessAvailability {
  const probe = probeOpencode();
  switch (probe.kind) {
    case "supported":
      return { status: "available" };
    case "unsupported":
      return {
        status: "unavailable",
        notice: `You seem to have opencode version ${probe.version} installed, pi-cowboy only supports v2.x.x.`,
      };
    case "unreadable":
      return {
        status: "unavailable",
        notice:
          "Could not parse the version the opencode on your PATH reports, pi-cowboy only supports v2.x.x.",
      };
    case "absent":
      return { status: "unavailable" };
  }
}

export const opencodeHarness: Harness<OpencodeLaunchRequest, OpencodeConfig> = {
  config: opencodeConfigCodec,
  agentMultiplexerKind: "opencode",
  availability: opencodeAvailability,
  /**
   * Stage the config directory, install the launcher that points opencode at it
   * and feeds it the task, and prove the staged definition is live behind it. A
   * launch reaches the CLI through this pane state alone, so it is verified here
   * rather than assumed.
   */
  async prepare({
    pane,
    paneId,
    launch,
    config,
  }: HarnessPrepareRequest<
    OpencodeLaunchRequest,
    OpencodeConfig
  >): Promise<void> {
    const { configDir, explicitConfigFile, sessionId } = writeOpencodeStaging({
      subagentId: launch.subagentId,
      systemPromptFile: launch.systemPromptFile,
      toolSelection: launch.toolSelection,
      configInclude: config.configInclude,
    });
    await installPaneLauncher(pane, paneId, {
      file: path.join(
        subagentLauncherBinDirFor(launch.subagentId),
        OPENCODE_COMMAND,
      ),
      commandName: OPENCODE_COMMAND,
      binary: OPENCODE_COMMAND,
      script: launcherBody(
        configDir,
        sessionId,
        launch.taskFile,
        explicitConfigFile,
        launch.envFile,
      ),
      signature: LAUNCHER_SIGNATURE,
      readyMarker: LAUNCHER_READY_MARKER,
      proof: definitionProof(
        launch.subagentId,
        configDir,
        explicitConfigFile,
        launch.envFile,
      ),
    });
  },
  /**
   * `mini` is the minimal *interactive* UI and is load-bearing: `opencode run`
   * exits when the session goes idle and never reads the terminal again, so a
   * later steer would be typed into the pane's shell. `--standalone` is
   * load-bearing for the same reason the argv names a subcommand at all: a
   * launch without it reads the shared background server's config directory,
   * where the staged definition is not. A variant has no flag of its own — it
   * joins the model key after `#`.
   */
  buildArgs(request: OpencodeLaunchRequest): string[] {
    const args = ["mini", "--standalone", "--agent", request.subagentId];
    if (request.modelKey === null) {
      if (request.thinking !== null) {
        throw new Error(
          `the opencode variant ${JSON.stringify(request.thinking)} has no model to attach to: opencode takes a variant as part of a model reference (\`provider/model#variant\`), and this launch resolved no model. Give the agent an opencode model, or drop the variant.`,
        );
      }
      return args;
    }
    args.push("--model", modelReference(request.modelKey, request.thinking));
    return args;
  },
  /**
   * The session this run wrote, exported while the run's process is still
   * alive. The config directory comes from the spawn id and the session id from
   * the record staging pinned on the launcher, so the export is a lookup in a
   * store the user's own sessions share rather than a search of it.
   */
  readHandoverRecords(request: HarnessExportRequest) {
    return readOpencodeSessionRecords({
      pi: request.pi,
      subagentId: request.subagentId,
    });
  },
  // opencode interrupts on the first ctrl+c and exits on the second; one press
  // alone would leave the process alive.
  stop: stopWithKeys(["ctrl+c", "ctrl+c"]),
  steer: steerThroughAgentSurface,
  // opencode reads its own catalog; the injected pi catalog is the pi family's,
  // which this harness does not run. The session catalog shares this answer
  // between its boot warm and all later consumers.
  listModels: ({ pi }) => fetchModels(pi),
  // Best effort and idempotent: the staged tree is this harness's only
  // filesystem state, and a launch that failed before prepare staged nothing.
  teardown: async ({ subagentId }) => {
    removeOpencodeStaging(subagentId);
  },
};

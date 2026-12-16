/**
 * cowboy-agents.schema.ts — TypeBox schemas and derived types for the
 * cowboy_agent tool's parameters.
 *
 * One schema describes one spawn (per-item params), the other describes the
 * call shape (one or more spawns plus an optional call-level blocking flag).
 * The TS types are derived from the schemas via `Static<>` — there is no
 * parallel hand-written interface, so a schema change cannot leave the
 * types behind.
 *
 * The cross-field rule (a non-background call requires exactly one agent)
 * is not expressible in JSON Schema. It lives as a one-line guard at the
 * top of `parseDelegationBatch` in `protocol.ts` — the schema file stays
 * a single source of truth for the per-field shape.
 */

import { Type, type Static } from "typebox";
import { HARNESS_IDS } from "../harness.js";

const PROMPT_DESCRIPTION =
  "Task instructions for the agent. If the task requires code changes, the agent works in an isolated branch and will review and commit its changes upon approval. Do not instruct the agent to avoid committing when code modifications are needed.";

const TASK_NAME_DESCRIPTION =
  'REQUIRED. Short 2-3 word task name (e.g. "fix login flow"). This single value names the agent\'s branch/tab/worktree/agent so you can recognize it at a glance, and the extension appends a unique spawn id so parallel spawns — and every entry in a batch — are always distinct. Limits: 3 words, 19 characters when slugged (lowercase, dashes). A longer name throws with the exact overshoot — retry with a shorter name. Missing name throws too. The same name twice in one call is rejected before anything spawns.';

const MODEL_DESCRIPTION =
  'Optional model for THIS agent as "provider/model-id". Omit it, or pass null, to leave it unset and use the configured default for this session and agent type — the usual case, and never a value to guess at. Pass it when the user asked for a specific model for this task. When a previous attempt failed with a provider/model error, pass a different model here and instruct the agent in plain text to continue where the failed attempt left off. A model that is not in this session\'s registry fails the call before anything is spawned.';

/**
 * The `harness_type` description for the harnesses registered in one session:
 * the built-ins plus any harness a plugin registered.
 */
export function harnessTypeDescription(harnesses: readonly string[]): string {
  return `Optional harness that launches THIS agent, overriding the agent template's harness_type and the configured default harness. Available: ${harnesses.join(", ")} — the built-in harnesses and any harness a plugin registered in this session. Omit it, or pass null, to leave it unset and use the agent template's harness_type, then the configured default — never pass a harness the user did not ask for. A harness this session did not register, or this machine cannot launch, fails the call before anything is spawned — unlike the configured default, an explicit request never falls back to pi.`;
}

const BASE_BRANCH_DESCRIPTION =
  "Optional branch THIS agent's new worktree starts from, as a local branch name. Omit it, or pass null, to start from the main checkout's current branch. Unless the context or user instruction warrants it, it should not be specified. It applies only to a new worktree, so a call that passes \"inherit\" or an existing path must omit it.";

const WORKTREE_DESCRIPTION =
  'Optional worktree for THIS agent. Omit it, or pass null, for "new": an isolated, freshly named worktree, the default. Pass "inherit" to run in the parent session cwd with no worktree of its own, or {"path":"/absolute/checkout"} to run inside an existing worktree of this repository; that checkout is never removed by cleanup. Never pick a target the user did not ask for — omit the parameter to keep the default.';

/**
 * The `worktree` target's shape: a fresh worktree, the parent session's cwd,
 * or an existing checkout of this repository.
 */
export const CowboyAgentWorktree = Type.Union(
  [
    Type.Literal("new"),
    Type.Literal("inherit"),
    Type.Object(
      {
        path: Type.String({
          description:
            "Absolute path of an existing git worktree of this repository.",
        }),
      },
      { additionalProperties: false },
    ),
    Type.Null(),
  ],
  { description: WORKTREE_DESCRIPTION },
);

/**
 * One spawn's parameters: prompt + task_name required; agent_type/model/
 * harness_type/worktree/base_branch optional, where null means the same as
 * omitting them.
 * Strict constrained sampling rewrites each optional property into a required
 * `X | null`, so null is the only way to send "unset" there.
 */
const CowboyAgentParamsSchema = Type.Object(
  {
    prompt: Type.String({ description: PROMPT_DESCRIPTION }),
    task_name: Type.String({ description: TASK_NAME_DESCRIPTION }),
    agent_type: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    model: Type.Optional(
      Type.Union([Type.String(), Type.Null()], {
        description: MODEL_DESCRIPTION,
      }),
    ),
    harness_type: Type.Optional(
      Type.Union([Type.String(), Type.Null()], {
        description: harnessTypeDescription(HARNESS_IDS),
      }),
    ),
    worktree: Type.Optional(CowboyAgentWorktree),
    base_branch: Type.Optional(
      Type.Union([Type.String(), Type.Null()], {
        description: BASE_BRANCH_DESCRIPTION,
      }),
    ),
  },
  { additionalProperties: false, required: ["prompt", "task_name"] },
);

/**
 * The call shape: one or more spawns in `agents`. Delegation is always
 * non-blocking: the call returns immediately with one agent id per item,
 * and each result is delivered as a message when that agent settles.
 */
export const CowboyAgentsSchema = Type.Object(
  {
    agents: Type.Array(CowboyAgentParamsSchema, { minItems: 1 }),
  },
  { additionalProperties: false, required: ["agents"] },
);

/** Types follow the schemas. No redeclaration. */
export type CowboyAgentParams = Static<typeof CowboyAgentParamsSchema>;
export type CowboyAgents = Static<typeof CowboyAgentsSchema>;

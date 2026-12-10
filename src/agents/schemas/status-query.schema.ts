/**
 * status-query.schema.ts — TypeBox schema and derived type for the
 * cowboy_status tool's parameters.
 *
 * The query names agents to report on, or names none and reports every agent
 * the session lists. There is no scope or phase filter: the report already
 * carries each agent's phase, so a caller that wants one kind filters the
 * answer instead of asking a narrower question.
 *
 * The TS type derives from the schema via `Static<>` — there is no parallel
 * hand-written interface.
 */

import { Type, type Static } from "typebox";

const AGENT_IDS_DESCRIPTION =
  "Agent IDs to check (from `cowboy_agent`). Omit to return all agents, including finished ones. Duplicate IDs are rejected.";

/** The call shape: the ids to report on, or none for every listed agent. */
export const StatusQuerySchema = Type.Object(
  {
    agent_ids: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        description: AGENT_IDS_DESCRIPTION,
      }),
    ),
  },
  { additionalProperties: false },
);

/** Type follows the schema. No redeclaration. */
export type StatusQueryParams = Static<typeof StatusQuerySchema>;

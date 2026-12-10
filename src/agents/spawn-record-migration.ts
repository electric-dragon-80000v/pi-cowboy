/**
 * spawn-record-migration.ts — the forward-only climb of persisted spawn records.
 *
 * A session file outlives the code that wrote it, so a record read back may
 * carry a shape this build no longer writes. Migration only ever moves forward:
 * an older entry climbs one version at a time until it reaches the version this
 * build writes, and nothing is rewritten downwards. An entry from a newer
 * version is handed back untouched, so the decoder refuses it rather than
 * guessing at a shape this build has never seen.
 *
 * Every step lives in `VERSION_MIGRATIONS`, keyed by the version it starts from,
 * and a step rewrites only what its own version bump changed. A step is a pipe of
 * functions run in order, each fed the previous one's output, so a bump that
 * changes two things is two functions in that pipe rather than one function that
 * does both — the runner stamps the new version on the envelope and on the record
 * it carries once the pipe has run. A new bump is one new entry in that list;
 * nothing else in this module changes.
 *
 * The input is untrusted — a session file is hand-editable — so every step works
 * structurally on `unknown`, and the runner hands back anything it cannot read.
 * Validation stays in `spawn-record.ts`; this module only renames what a version
 * bump renamed.
 */

/** The record version this build writes and reads. */
export const CURRENT_RECORD_VERSION = 2;

/** A journal entry as migration sees it: untrusted JSON that is at least an object. */
type JournalEntryObject = Record<string, unknown>;

/** One change a version bump made to the entry it is handed. */
type MigrationStep = (entry: JournalEntryObject) => JournalEntryObject;

/** One step of the climb: the entry at version `from`, rewritten as version `from + 1`. */
interface VersionMigration {
  readonly from: number;
  /** The changes this bump made, as a pipe: each runs on the previous one's output. */
  readonly migrate: readonly MigrationStep[];
}

/**
 * The climb, in order. A step is looked up by the version it starts from, so the
 * list holds exactly the bumps that exist: v1 → v2 is the live phase rename from
 * `spawned` to `running`.
 */
export const VERSION_MIGRATIONS: readonly VersionMigration[] = [
  {
    from: 1,
    migrate: [
      (entry) => {
        if (entry.kind !== "spawn") return entry;
        const record = asObject(entry.record);
        if (record === undefined) return entry;
        const lifecycle = asObject(record.lifecycle);
        const phase =
          lifecycle === undefined || lifecycle.phase !== "spawned"
            ? record.lifecycle
            : { ...lifecycle, phase: "running" };
        return { ...entry, record: { ...record, lifecycle: phase } };
      },
    ],
  },
];

/**
 * Bring one untrusted journal entry up to `CURRENT_RECORD_VERSION`.
 *
 * The entry's own `v` says where the climb starts; every step from there to the
 * current version runs in turn, so a v1 entry climbs through v2 and v3 before it
 * is returned. An entry already at the current version, a newer one, one with an
 * unreadable envelope, and one whose climb has a step missing are all returned
 * as they arrived.
 */
export function migrateJournalEntry(data: unknown): unknown {
  const entry = asObject(data);
  if (entry === undefined) return data;
  const from = versionOf(entry);
  if (from === undefined || from >= CURRENT_RECORD_VERSION) return data;
  if (!isJournalEnvelope(entry)) return data;

  let current = entry;
  for (let version = from; version < CURRENT_RECORD_VERSION; version++) {
    const step = VERSION_MIGRATIONS.find(
      (candidate) => candidate.from === version,
    );
    if (step === undefined) return data;
    const rewritten = step.migrate.reduce(
      (entry, migrate) => migrate(entry),
      current,
    );
    current = withVersion(rewritten, version + 1);
  }
  return current;
}

/** A `v` this module can climb from: a whole number no lower than 1. */
function versionOf(entry: JournalEntryObject): number | undefined {
  const version = entry.v;
  return typeof version === "number" &&
    Number.isInteger(version) &&
    version >= 1
    ? version
    : undefined;
}

/**
 * Whether the envelope is one a step can read: a tombstone, or a spawn with a
 * record to rewrite. Anything else is left for the decoder to refuse.
 */
function isJournalEnvelope(entry: JournalEntryObject): boolean {
  if (entry.kind === "forgotten") return true;
  return entry.kind === "spawn" && asObject(entry.record) !== undefined;
}

/**
 * Stamp `version` on the entry, and on the record a spawn carries — both halves
 * travel together in the session file, so a step never has to touch either.
 */
function withVersion(
  entry: JournalEntryObject,
  version: number,
): JournalEntryObject {
  const record = asObject(entry.record);
  if (entry.kind !== "spawn" || record === undefined) {
    return { ...entry, v: version };
  }
  return { ...entry, v: version, record: { ...record, v: version } };
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

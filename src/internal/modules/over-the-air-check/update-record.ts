import { Database } from "bun:sqlite";
import { Effect, Schema, pipe } from "effect";
import { decodeValue } from "../../common/json";

/**
 * expo-updates' own record of the updates an app holds: the `updates` table of the `updates.db` in its private data, read
 * from expo-updates 58.0.20 (`db/UpdatesDatabase.kt`, `db/entity/UpdateEntity.kt`).
 */
export const UPDATES_DATABASE = "updates.db";

/** One update an app holds. */
export interface HeldUpdate {
  readonly id: string;
  /** Whether it is the code the app's APK was built with, not one it downloaded. */
  readonly isBuiltIn: boolean;
  /** Whether all of it is on the device, so the app's next launch can run it. */
  readonly isDownloaded: boolean;
  /**
   * How many launches ran it as far as its first screen (`ErrorRecoveryHandler.kt`, on React Native's CONTENT_APPEARED).
   * React Native reports that once per screen container, so a restart the app makes by itself isn't counted, and the next
   * launch from a stopped app is. The `last_accessed` column can't stand in: a download that finishes sets it too
   * (`LoaderTask.kt`), while the app still runs the code from before.
   */
  readonly launches: number;
  /** How many launches it crashed in before its first screen. One is enough for expo-updates never to launch it again. */
  readonly failedLaunches: number;
}

/** `UpdateStatus.READY` in `db/Converters.kt`, which says that these numbers never change. */
const READY = 1;

/** Only a published update's manifest names a `launchAsset`; the one built into an APK has an id, a time and assets. */
const HELD_UPDATES = `
  SELECT lower(hex(id)) AS id, json_extract(manifest, '$.launchAsset') IS NULL AS isBuiltIn, status,
    successful_launch_count AS launches, failed_launch_count AS failedLaunches
  FROM updates ORDER BY commit_time`;

const HeldUpdateRows = Schema.Array(
  Schema.Struct({
    /** The 16 bytes of a UUID. */
    id: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
    isBuiltIn: Schema.BooleanFromBit,
    status: Schema.Int,
    launches: Schema.Int,
    failedLaunches: Schema.Int,
  }),
);

/**
 * The updates in a copy of an app's `updates.db`, oldest first. The copy is opened for writing, because SQLite brings in what the
 * app had written only to the `updates.db-wal` beside it.
 */
export function readHeldUpdates(path: string): Effect.Effect<ReadonlyArray<HeldUpdate>, string> {
  const unreadable = (reason: string) => `expo-updates' record of the app's updates can't be read: ${reason}`;
  return pipe(
    Effect.try({
      try: (): unknown => {
        const database = new Database(path, { readwrite: true });
        try {
          return database.query(HELD_UPDATES).all();
        } finally {
          database.close();
        }
      },
      catch: (e) => unreadable(e instanceof Error ? e.message : String(e)),
    }),
    Effect.flatMap(decodeValue({ schema: HeldUpdateRows, wrongShape: unreadable })),
    Effect.map((rows) =>
      rows.map(({ id, status, ...held }) => ({
        ...held,
        id: id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5"),
        isDownloaded: status === READY,
      })),
    ),
  );
}

const launchCount = (count: number) => `${count} ${count === 1 ? "launch" : "launches"}`;

function describeHistory({ isBuiltIn, isDownloaded, launches, failedLaunches }: HeldUpdate): string {
  const ran = [...(launches > 0 ? [`ran in ${launchCount(launches)}`] : []), ...(failedLaunches > 0 ? [`crashed in ${launchCount(failedLaunches)}`] : [])];
  if (ran.length > 0) return ran.join(", ");
  return isBuiltIn || isDownloaded ? "no launch of it recorded" : "not fully downloaded";
}

/** The updates an app holds and what became of each, for a log or a failure. */
export function describeHeldUpdates(held: ReadonlyArray<HeldUpdate>): string {
  if (held.length === 0) return "no code at all";
  return held.map((update) => `${update.isBuiltIn ? "the code its APK was built with" : `update ${update.id}`} (${describeHistory(update)})`).join("; ");
}

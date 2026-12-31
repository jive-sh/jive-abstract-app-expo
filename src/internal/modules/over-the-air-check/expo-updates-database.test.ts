import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { UPDATES_DATABASE } from "./update-record";

/** A row of expo-updates' `updates` table, with the id written as a UUID. */
export interface UpdateRow {
  readonly id: string;
  readonly isBuiltIn: boolean;
  /** `READY` (1) or `PENDING` (3) in expo-updates' `db/Converters.kt`. */
  readonly status: 1 | 3;
  readonly launches: number;
  readonly failedLaunches: number;
}

/** The table as `MIGRATION_11_12` and `MIGRATION_12_13` in expo-updates 58.0.20 make it, without its reference to `assets`. */
const UPDATES_TABLE = `CREATE TABLE updates (
  id BLOB NOT NULL, scope_key TEXT NOT NULL, commit_time INTEGER NOT NULL, runtime_version TEXT NOT NULL, launch_asset_id INTEGER,
  manifest TEXT NOT NULL, status INTEGER NOT NULL, keep INTEGER NOT NULL, last_accessed INTEGER NOT NULL,
  successful_launch_count INTEGER NOT NULL DEFAULT 0, failed_launch_count INTEGER NOT NULL DEFAULT 0, url TEXT, headers TEXT, PRIMARY KEY(id))`;

/**
 * What `adb pull` copies into `folder` from a stopped app: the `updates.db` expo-updates keeps, oldest update first, with its
 * rows still only in the write-ahead log beside it, as an app killed before SQLite's checkpoint leaves them. This file holds
 * no test; the build leaves only `.test.ts` files out of the package.
 */
export function writePulledDatabases({ folder, rows }: { readonly folder: string; readonly rows: ReadonlyArray<UpdateRow> }): void {
  const onDevice = `${folder}-on-device`;
  for (const directory of [folder, onDevice]) mkdirSync(directory, { recursive: true });
  const database = new Database(join(onDevice, UPDATES_DATABASE), { create: true });
  database.run(UPDATES_TABLE);
  database.run("PRAGMA journal_mode = WAL");
  for (const [index, { id, isBuiltIn, status, launches, failedLaunches }] of rows.entries()) {
    const manifest = isBuiltIn ? { id, commitTime: index, assets: [] } : { id, launchAsset: { key: id, url: "https://assets.example.com/bundle" }, assets: [] };
    database.run(
      `INSERT INTO updates (id, scope_key, commit_time, runtime_version, manifest, status, keep, last_accessed, successful_launch_count, failed_launch_count)
        VALUES (?, 'https://u.expo.dev/project', ?, '1.0.0', ?, ?, 1, ?, ?, ?)`,
      [Buffer.from(id.replaceAll("-", ""), "hex"), index, JSON.stringify(manifest), status, index, launches, failedLaunches],
    );
  }
  for (const file of [UPDATES_DATABASE, `${UPDATES_DATABASE}-wal`]) copyFileSync(join(onDevice, file), join(folder, file));
  database.close();
}

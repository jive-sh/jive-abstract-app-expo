import { afterAll, describe, expect, test as buntest } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectTests, failureOf } from "../../common/test-support.test";
import { writePulledDatabases } from "./expo-updates-database.test";
import { UPDATES_DATABASE, describeHeldUpdates, readHeldUpdates } from "./update-record";

const test = effectTests(buntest);

const ROOT = mkdtempSync(join(tmpdir(), "jive-app-expo-update-record-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const BUILT_IN = "0d9c1c6e-7b1a-4c55-9d5e-2f1f3c0a9b77";
const UPDATE = "01a177ab-0c1d-7e2f-8a3b-4c5d6e7f8091";
const UNREADABLE = "expo-updates' record of the app's updates can't be read: ";

describe("reading expo-updates' record", () => {
  test("tells the code in the APK from a download, and a whole download from an unfinished one, with rows only the log has", function* () {
    const folder = join(ROOT, "rows");
    writePulledDatabases({
      folder,
      rows: [
        { id: BUILT_IN, isBuiltIn: true, status: 1, launches: 2, failedLaunches: 0 },
        { id: UPDATE, isBuiltIn: false, status: 1, launches: 0, failedLaunches: 1 },
        { id: "01a177ac-0c1d-7e2f-8a3b-4c5d6e7f8091", isBuiltIn: false, status: 3, launches: 0, failedLaunches: 0 },
      ],
    });
    expect(yield* readHeldUpdates(join(folder, UPDATES_DATABASE))).toEqual([
      { id: BUILT_IN, isBuiltIn: true, isDownloaded: true, launches: 2, failedLaunches: 0 },
      { id: UPDATE, isBuiltIn: false, isDownloaded: true, launches: 0, failedLaunches: 1 },
      { id: "01a177ac-0c1d-7e2f-8a3b-4c5d6e7f8091", isBuiltIn: false, isDownloaded: false, launches: 0, failedLaunches: 0 },
    ]);
  });

  test("fails when there is no database, and makes none", function* () {
    const path = join(ROOT, "missing.db");
    expect(failureOf(yield* Effect.result(readHeldUpdates(path)))).toStartWith(UNREADABLE);
    expect(failureOf(yield* Effect.result(readHeldUpdates(path)))).toStartWith(UNREADABLE);
  });

  test("fails on a file that is no database, and on one whose table lacks what this reads", function* () {
    const text = join(ROOT, "text.db");
    writeFileSync(text, "This is a text file, and not a database at all. ".repeat(100));
    expect(failureOf(yield* Effect.result(readHeldUpdates(text)))).toStartWith(UNREADABLE);

    const other = join(ROOT, "other.db");
    const database = new Database(other, { create: true });
    database.run("CREATE TABLE updates (id BLOB NOT NULL, manifest TEXT NOT NULL)");
    database.close();
    expect(failureOf(yield* Effect.result(readHeldUpdates(other)))).toStartWith(`${UNREADABLE}no such column: `);
  });
});

buntest("says what the app holds and what became of each update", () => {
  const held = { id: UPDATE, isBuiltIn: false, isDownloaded: true, launches: 0, failedLaunches: 0 };
  expect(describeHeldUpdates([])).toBe("no code at all");
  expect(describeHeldUpdates([{ ...held, id: BUILT_IN, isBuiltIn: true, launches: 1 }, held])).toBe(
    `the code its APK was built with (ran in 1 launch); update ${UPDATE} (no launch of it recorded)`,
  );
  expect(describeHeldUpdates([{ ...held, isDownloaded: false }])).toBe(`update ${UPDATE} (not fully downloaded)`);
  expect(describeHeldUpdates([{ ...held, launches: 3, failedLaunches: 1 }])).toBe(`update ${UPDATE} (ran in 3 launches, crashed in 1 launch)`);
});

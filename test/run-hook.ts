import { Array as Arr, Effect, Option, Order, Record, Schema, Semaphore, pipe } from "effect";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { writePulledDatabases, type UpdateRow } from "../src/internal/modules/over-the-air-check/expo-updates-database.test";
import { CommandCall, CommandResult, FAKES_URL_VARIABLE } from "./fakes/contract";

/**
 * Runs one hook of this abstract's CLI from source, the way the pipeline does: its own process, in an app's folder, with
 * only the environment given. The process can reach nothing real. Its requests go to a server here that answers for Expo
 * and the app's site, and EAS CLI, Expo CLI, Playwright, sudo and the Android SDK's tools are fakes; every request and command is
 * recorded in the order it happens.
 */

const CLI = resolve(import.meta.dir, "../src/entrypoints/jive-app-expo.ts");
const FAKE_FETCH = resolve(import.meta.dir, "fakes/fetch.ts");
const FAKE_COMMAND = resolve(import.meta.dir, "fakes/command.ts");

/** Stands for the run's own folder in an environment variable, such as `<root>/sdk`. */
const ROOT = "<root>";

export interface Reply {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
}

export interface HookInput {
  readonly hook: string;
  readonly environment: Readonly<Record<string, string>>;
  /** The app's files, by path. */
  readonly files: Readonly<Record<string, string>>;
  /** The commands that exist, by path in the run's folder. */
  readonly tools: ReadonlyArray<string>;
  /** What a request is answered, by text in its line of `calls`; the first match wins, and any other is answered 500. */
  readonly replies: ReadonlyArray<{ readonly matching: string; readonly reply: Reply }>;
  /** What a command does, by text in its command line; the first match wins, and any other succeeds silently. */
  readonly commands: ReadonlyArray<{ readonly matching: string; readonly result: CommandResult }>;
  /** Commands that run until they are killed, by text in their command line. */
  readonly keepsRunning: ReadonlyArray<string>;
  /** What expo-updates in the emulator has recorded each time the app's databases are copied; the last stands for later copies. */
  readonly updateRecords: Arr.NonEmptyReadonlyArray<ReadonlyArray<UpdateRow>>;
}

export interface HookRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /**
   * Each request and command, in order: `<METHOD> <url> (<authorization>) <body>`, or the command's argv and variables.
   * `eas deploy` is followed by the files of the export it uploads.
   */
  readonly calls: ReadonlyArray<string>;
  /** The text of each file the app's folder holds afterwards, by path, its tools left out. */
  readonly files: Readonly<Record<string, string>>;
}

/** The text of every file under a folder, by path, in path order. */
function filesUnder(folder: string): Readonly<Record<string, string>> {
  if (!existsSync(folder)) return {};
  return Object.fromEntries(
    pipe(
      readdirSync(folder, { recursive: true, withFileTypes: true }),
      Arr.filter((entry) => entry.isFile()),
      Arr.map((entry) => relative(folder, join(entry.parentPath, entry.name))),
      Arr.filter((path) => !path.startsWith("node_modules/")),
      Arr.sort(Order.String),
      Arr.map((path) => [path, readFileSync(join(folder, path), "utf8")]),
    ),
  );
}

/** Each run is several processes, and Bun starts 20 concurrent tests at once: more than a small runner has memory for. */
const RUNS_AT_ONCE = Semaphore.makeUnsafe(4);

/** Runs the hook in a new folder, which is deleted once `check` has looked at the outcome. */
export const withHookRun = (input: HookInput, check: (run: HookRun) => void): Promise<void> =>
  Effect.runPromise(RUNS_AT_ONCE.withPermit(Effect.promise(() => runAndCheck(input, check))));

async function runAndCheck(input: HookInput, check: (run: HookRun) => void): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "jive-app-expo-hook-")));
  const packageDir = join(root, "package");
  const temporary = join(root, "tmp");
  // Paths and times that differ on every run, by names that don't.
  const stable = (text: string) =>
    text
      .replace(new RegExp(`${temporary}/[^/\\s"]+`, "g"), "<temporary>")
      .replaceAll(packageDir, "<package>")
      .replaceAll(root, ROOT)
      .replace(/\b\d+ s\b/g, "<n> s");

  const calls: Array<string> = [];
  // What `eas deploy` uploaded, which the site serves from then on. A hook reads only the site's JSON files.
  let deployed: Readonly<Record<string, string>> = {};
  let copies = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // A command that keeps running waits for its answer until the hook kills it.
    idleTimeout: 0,
    async fetch(request) {
      const address = new URL(request.url);
      const text = await request.text();
      if (address.pathname === "/command") {
        const { argv, cwd, variables } = Schema.decodeUnknownSync(CommandCall)(text);
        const commandLine = argv.join(" ");
        const place = cwd === packageDir ? "" : ` in ${cwd}`;
        if (commandLine.startsWith("adb pull ")) {
          const rows = Option.getOrElse(Arr.get(input.updateRecords, copies), () => Arr.lastNonEmpty(input.updateRecords));
          writePulledDatabases({ folder: Option.getOrThrow(Arr.last(argv)), rows });
          copies += 1;
        }
        const uploads = commandLine.startsWith("eas deploy ")
          ? pipe(
              Arr.findFirstIndex(argv, (argument) => argument === "--export-dir"),
              Option.flatMap((flag) => Arr.get(argv, flag + 1)),
              Option.match({
                onNone: () => " uploads no export",
                onSome: (folder) => {
                  deployed = filesUnder(join(cwd, folder));
                  return ` uploads ${JSON.stringify(deployed)}`;
                },
              }),
            )
          : "";
        const jiveInput = commandLine.startsWith("jive ")
          ? pipe(
              Arr.findFirstIndex(argv, (argument) => argument === "--input"),
              Option.flatMap((flag) => Arr.get(argv, flag + 1)),
              Option.filter((value) => value.startsWith("@")),
              Option.map((value) => ` input ${readFileSync(value.slice(1), "utf8")}`),
              Option.getOrElse(() => ""),
            )
          : "";
        const stableCommandLine = stable(`${commandLine}${jiveInput}`);
        calls.push(stable(`${JSON.stringify(argv)}${place} ${JSON.stringify(variables)}${uploads}${jiveInput}`));
        if (input.keepsRunning.some((matching) => stableCommandLine.includes(matching))) return new Promise<Response>(() => {});
        const result = Option.match(
          Arr.findFirst(input.commands, ({ matching }) => stableCommandLine.includes(matching)),
          {
            onNone: () => ({ exitCode: 0, stdout: "", stderr: "" }),
            onSome: (command) => command.result,
          },
        );
        return new Response(Schema.encodeSync(CommandResult)(result));
      }
      const authorization = Option.getOrElse(Option.fromNullOr(request.headers.get("authorization")), () => "no authorization");
      const url = address.searchParams.getAll("url").join();
      const asked = [`${request.method} ${url} (${authorization})`, ...(text === "" ? [] : [text])].join(" ");
      calls.push(stable(asked));
      const { status, contentType, body } = pipe(
        Record.get(deployed, new URL(url).pathname.slice(1)),
        Option.map((file): Reply => ({ status: 200, contentType: "application/json", body: file })),
        Option.orElse(() =>
          Option.map(
            Arr.findFirst(input.replies, ({ matching }) => asked.includes(matching)),
            ({ reply }) => reply,
          ),
        ),
        Option.getOrElse((): Reply => ({ status: 500, contentType: "text/plain", body: `the test has no answer to ${asked}` })),
      );
      return new Response(body, { status, headers: { "content-type": contentType } });
    },
  });

  try {
    for (const directory of [packageDir, temporary]) mkdirSync(directory);
    await Promise.all(Object.entries(input.files).map(([path, text]) => Bun.write(join(packageDir, path), text)));
    for (const tool of input.tools) {
      const path = join(root, tool);
      // The address is written in, so a command that a hook runs without its own environment still reports itself.
      const report = `export ${FAKES_URL_VARIABLE}="${server.url.origin}"`;
      await Bun.write(path, `#!/bin/sh\n${report}\nexec "${process.execPath}" "${FAKE_COMMAND}" ${basename(tool)} "$@"\n`);
      chmodSync(path, 0o755);
    }
    const environment = Object.fromEntries(Object.entries(input.environment).map(([name, value]) => [name, value.replaceAll(ROOT, root)]));
    const hook = Bun.spawn([process.execPath, "--preload", FAKE_FETCH, CLI, "cicd", input.hook], {
      cwd: packageDir,
      env: { PATH: `${join(root, "bin")}:/usr/bin:/bin`, HOME: root, TMPDIR: temporary, [FAKES_URL_VARIABLE]: server.url.origin, ...environment },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([hook.exited, new Response(hook.stdout).text(), new Response(hook.stderr).text()]);
    check({ exitCode, stdout: stable(stdout), stderr: stable(stderr), calls, files: filesUnder(packageDir) });
  } finally {
    await server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}

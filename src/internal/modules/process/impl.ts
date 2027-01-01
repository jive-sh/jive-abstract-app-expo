import { Duration, Effect, Record, Scope, Stream, pipe } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { implementing, type EffectGen } from "effective-modules";
import { currentEnvironment } from "jive-abstract-library";
import { appExpoModules } from "../index";
import type { BackgroundProcess, IProcess, IsolatedProcessInput, ProcessInput, ProcessResult } from "./interface";

/** Child processes inherit this process's environment except GITHUB_TOKEN, which belongs only to pipeline history lookup. */
const childEnvironment = (overrides: Readonly<Record<string, string>>): Record<string, string> => ({
  ...Record.remove(currentEnvironment(), "GITHUB_TOKEN"),
  ...overrides,
});

const inheriting = ({ command, args, cwd, env }: ProcessInput): IsolatedProcessInput => ({ command, args, cwd, environment: childEnvironment(env) });

/** How long an interrupted `runIsolated` command has to stop by itself. Playwright catches SIGTERM to close its browser, and may not exit. */
const TIME_TO_STOP = Duration.seconds(5);

function describe(input: Pick<ProcessInput, "command" | "args">): string {
  return [input.command, ...input.args].join(" ");
}

/** The text a stream carried, written to this process's stderr as it arrives. */
function forwardToStderr<E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> {
  return pipe(
    stream,
    Stream.tap((chunk) =>
      Effect.sync(() => {
        process.stderr.write(chunk);
      }),
    ),
    Stream.decodeText(),
    Stream.mkString,
  );
}

function failure(input: ProcessInput, result: ProcessResult): string {
  const output = [result.stdout.trim(), result.stderr.trim()].filter((text) => text !== "").join("\n");
  return `${describe(input)} exited with code ${result.exitCode}${output === "" ? "" : `:\n${output}`}`;
}

export class ProcessImpl extends implementing(appExpoModules.Process).uses(ChildProcessSpawner.ChildProcessSpawner) implements IProcess {
  *result(input: ProcessInput): EffectGen<ProcessResult, string> {
    return yield* this.spawn(inheriting(input), { forwardStdout: false, kill: {} });
  }

  *output(input: ProcessInput): EffectGen<string, string> {
    const result = yield* this.spawn(inheriting(input), { forwardStdout: false, kill: {} });
    if (result.exitCode !== 0) return yield* Effect.fail(failure(input, result));
    return result.stdout;
  }

  *run(input: ProcessInput): EffectGen<void, string> {
    const result = yield* this.spawn(inheriting(input), { forwardStdout: true, kill: {} });
    if (result.exitCode !== 0) return yield* Effect.fail(`${describe(input)} exited with code ${result.exitCode}`);
  }

  *runIsolated(input: IsolatedProcessInput): EffectGen<void, string> {
    const result = yield* this.spawn(input, { forwardStdout: true, kill: { forceKillAfter: TIME_TO_STOP } });
    if (result.exitCode !== 0) return yield* Effect.fail(`${describe(input)} exited with code ${result.exitCode}`);
  }

  *background(input: ProcessInput): EffectGen<BackgroundProcess, string, Scope.Scope> {
    const handle = yield* pipe(
      this.getDependency(ChildProcessSpawner.ChildProcessSpawner).spawn(
        ChildProcess.make(input.command, [...input.args], {
          cwd: input.cwd,
          env: childEnvironment(input.env),
          extendEnv: false,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "inherit",
        }),
      ),
      Effect.mapError((e) => `Cannot start ${describe(input)}: ${e.message}`),
    );
    // The emulator prints why it can't start (an unknown AVD, no KVM) on stdout; this process's stdout isn't the log.
    yield* Effect.forkScoped(
      pipe(
        forwardToStderr(handle.stdout),
        Effect.catch((e) => Effect.logWarning(`Lost the output of ${describe(input)}: ${e.message}`)),
      ),
    );
    return {
      exitCode: pipe(
        handle.exitCode,
        Effect.map(Number),
        Effect.mapError((e) => `Lost track of ${describe(input)}: ${e.message}`),
      ),
    };
  }

  private *spawn(
    input: IsolatedProcessInput,
    options: { readonly forwardStdout: boolean; readonly kill: ChildProcess.KillOptions },
  ): EffectGen<ProcessResult, string> {
    const spawner = this.getDependency(ChildProcessSpawner.ChildProcessSpawner);
    return yield* pipe(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(input.command, [...input.args], {
            cwd: input.cwd,
            env: input.environment,
            extendEnv: false,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            ...options.kill,
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            options.forwardStdout ? forwardToStderr(handle.stdout) : pipe(handle.stdout, Stream.decodeText(), Stream.mkString),
            forwardToStderr(handle.stderr),
            handle.exitCode,
          ],
          { concurrency: 3 },
        );
        return { exitCode: Number(exitCode), stdout, stderr };
      }),
      Effect.scoped,
      Effect.mapError((e) => `Cannot run ${describe(input)}: ${e.message}`),
    );
  }
}

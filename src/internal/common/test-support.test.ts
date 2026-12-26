import { Effect, Option, Result } from "effect";
import { effunct, type EffectGen } from "effective-modules";

/** What the module tests share. This file holds no test; the build leaves only `.test.ts` files out of the package. */

/** Bun's `test` for bodies that yield the module's effects; one that fails fails its test. */
export const effectTests = (test: (name: string, body: () => Promise<void>) => void) => (name: string, body: () => EffectGen<void, unknown, never>) =>
  test(name, () => Effect.runPromise(effunct(body)()));

/** Why a run failed; throws when it succeeded. */
export const failureOf = <E>(result: Result.Result<unknown, E>): E => Result.getOrThrow(Result.flip(result));

/** Sets a variable of this process, and returns what puts back the value it had. */
export function replaceVariable({ name, value }: { readonly name: string; readonly value: string }): () => void {
  const maybeBefore = Option.fromUndefinedOr(process.env[name]);
  process.env[name] = value;
  return () =>
    Option.match(maybeBefore, {
      onNone: () => {
        delete process.env[name];
      },
      onSome: (before) => {
        process.env[name] = before;
      },
    });
}

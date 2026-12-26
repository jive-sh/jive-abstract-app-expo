import { Effect, Schema } from "effect";
import type { EffectGen } from "effective-modules";
import { ExpoApiImpl } from "./impl";
import type { ExpoApiError } from "./interface";

/** One GraphQL operation a module asked of Expo's API. */
export interface Operation {
  readonly operationName: string;
  readonly document: string;
  readonly variables: Readonly<Record<string, unknown>>;
}

/**
 * Expo's API for the tests of the modules that call it, answering each operation with the JSON text of a response's
 * `data`, so an answer can hold null where Expo's does. This file holds no test; the build leaves only `.test.ts` files
 * out of the package.
 */
export const fakeExpoApi = (answer: (operation: Operation) => Effect.Effect<string, ExpoApiError>) =>
  ExpoApiImpl.mockLayer({
    *graphql<S extends Schema.Top & { readonly DecodingServices: never }>({
      data,
      ...operation
    }: Operation & { readonly data: S }): EffectGen<S["Type"], ExpoApiError> {
      const text = yield* answer(operation);
      return yield* Effect.orDie(Schema.decodeUnknownEffect(data)(JSON.parse(text)));
    },
  });

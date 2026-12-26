import { Effect, Schema, SchemaIssue, pipe } from "effect";

const formatSchemaError = SchemaIssue.makeFormatterDefault();

/** A schema that decodes on its own, with no service to provide. */
type PlainSchema = Schema.Top & { readonly DecodingServices: never };

/** What a value from outside must be, and the error when it is something else. */
interface Expected<S extends PlainSchema, E> {
  readonly schema: S;
  /** The error for a value of another shape; `problem` says what was expected and where. */
  readonly wrongShape: (problem: string) => E;
}

/** Decodes a value that came from outside, ignoring fields the schema doesn't name. */
export function decodeValue<S extends PlainSchema, E>({ schema, wrongShape }: Expected<S, E>): (value: unknown) => Effect.Effect<S["Type"], E> {
  return (value) =>
    pipe(
      Schema.decodeUnknownEffect(schema, { onExcessProperty: "ignore" })(value),
      Effect.mapError((e) => wrongShape(formatSchemaError(e.issue))),
    );
}

/** Decodes a JSON text, telling text that is not JSON (with the parser's own reason) from JSON of another shape. */
export function decodeJsonText<S extends PlainSchema>(
  input: Expected<S, string> & { readonly text: string; readonly notJson: (reason: string) => string },
): Effect.Effect<S["Type"], string> {
  return pipe(
    Effect.try({
      try: (): unknown => JSON.parse(input.text),
      catch: (e) => input.notJson(e instanceof Error ? e.message : String(e)),
    }),
    Effect.flatMap(decodeValue(input)),
  );
}

// Effect by path: every fake command is a process of its own, and loading all of Effect in each would slow the tests down.
import * as Schema from "effect/Schema";

/** Names the test's server to the fakes a hook's process runs. */
export const FAKES_URL_VARIABLE = "HOOK_TEST_FAKES_URL";

/** One command a hook ran, as the fake command reports it. */
export const CommandCall = Schema.fromJsonString(
  Schema.Struct({
    argv: Schema.Array(Schema.String),
    cwd: Schema.String,
    /** The variables in the command's environment that a hook sets or a tool authenticates with. */
    variables: Schema.Record(Schema.String, Schema.String),
  }),
);

/** What the fake command does. */
export const CommandResult = Schema.fromJsonString(
  Schema.Struct({
    exitCode: Schema.Int,
    stdout: Schema.String,
    stderr: Schema.String,
  }),
);
export type CommandResult = typeof CommandResult.Type;

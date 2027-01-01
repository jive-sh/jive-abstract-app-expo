import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { CommandCall, CommandResult, FAKES_URL_VARIABLE } from "./contract";

/**
 * Stands in for EAS CLI, Expo CLI, Playwright, Bun, sudo and the Android SDK's tools: reports how it was run to the test's
 * server and does what that answers.
 */
const REPORTED = ["ANDROID_AVD_HOME", "PLAYWRIGHT_BROWSERS_PATH", "JIVE_PREVIEW_URL"];
const fakes = Option.getOrThrow(Option.fromUndefinedOr(process.env[FAKES_URL_VARIABLE]));
const variables = Record.getSomes(Record.map(process.env, (value) => Option.fromUndefinedOr(value)));

const reply = await fetch(`${fakes}/command`, {
  method: "POST",
  body: Schema.encodeSync(CommandCall)({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    variables: Record.filter(variables, (_, name) => name.startsWith("EXPO_") || REPORTED.includes(name)),
  }),
});
const result = Schema.decodeUnknownSync(CommandResult)(await reply.text());
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.exitCode;

import { Option, String as Str, pipe } from "effect";

/** The text the first group of `pattern` captures at its first match. */
export function firstGroup(text: string, pattern: RegExp): Option.Option<string> {
  return pipe(
    text,
    Str.match(pattern),
    Option.flatMap((match) => Option.fromUndefinedOr(match[1])),
  );
}

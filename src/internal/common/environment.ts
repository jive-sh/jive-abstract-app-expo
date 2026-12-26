import { Option, String as Str } from "effect";

/** A variable of this process's environment. An empty one is not set: no token or path is empty. */
export function environmentVariable(name: string): Option.Option<string> {
  return Option.filter(Option.fromUndefinedOr(process.env[name]), Str.isNonEmpty);
}

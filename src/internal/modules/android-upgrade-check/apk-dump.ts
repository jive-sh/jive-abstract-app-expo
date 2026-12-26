import { Array as Arr, Option, Result, pipe } from "effect";
import { firstGroup } from "./first-group";

/** The application id and version code an APK's binary manifest declares. */
export interface ApkPackage {
  readonly packageName: string;
  readonly versionCode: string;
}

/**
 * The package line of `aapt2 dump badging <apk>`, which aapt2 reads from the APK's binary manifest:
 * `package: name='sh.jive.app' versionCode='5' versionName='0.8.0' ...`. Fails with what the output lacks.
 */
export function apkPackageOf(badging: string): Result.Result<ApkPackage, string> {
  return Result.gen(function* () {
    const line = yield* Result.fromOption(firstGroup(badging, /^package: (.*)$/m), () => "no package line");
    const packageName = yield* Result.fromOption(firstGroup(line, /\bname='([^']*)'/), () => "a package line without a name");
    const versionCode = yield* Result.fromOption(firstGroup(line, /\bversionCode='(\d+)'/), () => "a package line without a version code");
    return { packageName, versionCode };
  });
}

/**
 * The default-configuration value of the string resource `name` in `aapt2 dump resources <apk>` output, where each
 * resource is a `resource 0x7f0f0062 string/<name>` line followed by one `(<config>) "<value>"` line per configuration
 * and `()` is the default one. None when the APK has no such string or no default value for it.
 */
export function defaultStringResourceOf(input: { readonly resources: string; readonly name: string }): Option.Option<string> {
  const lines = input.resources.split("\n");
  return pipe(
    lines,
    Arr.findFirstIndex((line) => Option.contains(firstGroup(line, /^\s*resource\s+\S+\s+string\/(\S+)/), input.name)),
    Option.map((start) => Arr.takeWhile(lines.slice(start + 1), (line) => !/^\s*(resource|type|Package) /.test(line))),
    Option.flatMap(Arr.findFirst((line) => firstGroup(line, /^\s*\(\) "(.*)"\s*$/))),
  );
}

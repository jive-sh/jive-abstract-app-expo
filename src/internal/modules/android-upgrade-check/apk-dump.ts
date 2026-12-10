import { Option } from "effect";

/** The application id and version code an APK's binary manifest declares. */
export interface ApkPackage {
  readonly packageName: string;
  readonly versionCode: string;
}

/**
 * The package line of `aapt2 dump badging <apk>`, which aapt2 reads from the APK's binary manifest:
 * `package: name='sh.jive.app' versionCode='5' versionName='0.8.0' ...`. None when the output has no such line.
 */
export function apkPackageOf(badging: string): Option.Option<ApkPackage> {
  const line = /^package: (.*)$/m.exec(badging)?.[1];
  const packageName = line === undefined ? undefined : /\bname='([^']*)'/.exec(line)?.[1];
  const versionCode = line === undefined ? undefined : /\bversionCode='(\d+)'/.exec(line)?.[1];
  if (packageName === undefined || versionCode === undefined) return Option.none();
  return Option.some({ packageName, versionCode });
}

/**
 * The default-configuration value of the string resource `name` in `aapt2 dump resources <apk>` output, where each
 * resource is a `resource 0x7f0f0062 string/<name>` line followed by one `(<config>) "<value>"` line per configuration
 * and `()` is the default one. None when the APK has no such string or no default value for it.
 */
export function defaultStringResourceOf(input: { readonly resources: string; readonly name: string }): Option.Option<string> {
  const lines = input.resources.split("\n");
  const start = lines.findIndex((line) => {
    const words = line.trim().split(/\s+/);
    return words[0] === "resource" && words[2] === `string/${input.name}`;
  });
  if (start === -1) return Option.none();
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(resource|type|Package) /.test(line)) return Option.none();
    const value = /^\s*\(\) "(.*)"\s*$/.exec(line)?.[1];
    if (value !== undefined) return Option.some(value);
  }
  return Option.none();
}

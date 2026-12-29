import { Array as Arr, Data, Option } from "effect";
import { EVERY_TEST_INPUT, TEST_FILE } from "jive-abstract-library";
import { posix } from "node:path";
import * as ts from "typescript";
import type { NativePlatform } from "../public/manifest";

export type ExpoTargetPlatform = "web" | NativePlatform;

/** Whether a set of changed files can change the compiled app bundle for an Expo target platform. */
export type AppBundleImpact = Data.TaggedEnum<{
  Affected: { readonly reason: string };
  Unaffected: {};
}>;
export const AppBundleImpact = Data.taggedEnum<AppBundleImpact>();

/** App-wide manifests and Expo configuration files that affect web, Android, and iOS builds alike. */
const UNIVERSAL_EXPO_CONFIG =
  /^(?:package\.json|bun\.lock|app\.json|app\.config\.[cm]?[jt]s|babel\.config\.[cm]?[jt]s|metro\.config\.[cm]?[jt]s|tamagui\.config\.[jt]sx?|eas\.json)$/;

const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const DOC_FILE = /\.(?:md|mdx|txt)$/i;

/** Metro's platform-specific extension priority per target platform. */
const PLATFORM_EXTENSIONS: Readonly<Record<ExpoTargetPlatform, ReadonlyArray<string>>> = {
  web: [".web.ts", ".web.tsx", ".web.js", ".web.jsx", ".ts", ".tsx", ".js", ".jsx", ".json"],
  android: [
    ".android.ts",
    ".android.tsx",
    ".android.js",
    ".android.jsx",
    ".native.ts",
    ".native.tsx",
    ".native.js",
    ".native.jsx",
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".json",
  ],
  ios: [".ios.ts", ".ios.tsx", ".ios.js", ".ios.jsx", ".native.ts", ".native.tsx", ".native.js", ".native.jsx", ".ts", ".tsx", ".js", ".jsx", ".json"],
};

const CONVENTIONAL_ENTRIES = ["index", "App", "src/index", "src/App"];

/** Checks whether a file path is exclusively for another platform by its React Native platform suffix. */
function isExclusiveToOtherPlatform(input: { readonly file: string; readonly platform: ExpoTargetPlatform }): boolean {
  const name = posix.basename(input.file);
  if (input.platform === "web") return /\.(?:native|android|ios)\.[cm]?[jt]sx?$/.test(name);
  if (input.platform === "android") return /\.(?:web|ios)\.[cm]?[jt]sx?$/.test(name);
  return /\.(?:web|android)\.[cm]?[jt]sx?$/.test(name);
}

/** Checks whether a changed file is a global config or native/static asset input for `platform`. */
export function findGlobalPlatformInput(input: { readonly changedFiles: ReadonlyArray<string>; readonly platform: ExpoTargetPlatform }): Option.Option<string> {
  const { changedFiles, platform } = input;
  return Arr.findFirst(changedFiles, (file) => {
    const base = posix.basename(file);
    if (EVERY_TEST_INPUT.test(base) || UNIVERSAL_EXPO_CONFIG.test(base)) return true;
    if (file.startsWith("assets/")) return true;
    if (platform === "web") return file.startsWith("public/");
    if (platform === "android") {
      if (file.startsWith("android/") || base === "google-services.json") return true;
      if (file.startsWith("plugins/") || file.startsWith("modules/")) {
        return !file.includes("/ios/") && !/\.ios\.[^/]+$/.test(file) && !file.endsWith(".swift");
      }
      return false;
    }
    if (file.startsWith("ios/") || base === "GoogleService-Info.plist") return true;
    if (file.startsWith("plugins/") || file.startsWith("modules/")) {
      return !file.includes("/android/") && !/\.android\.[^/]+$/.test(file) && !file.endsWith(".kt") && !file.endsWith(".java");
    }
    return false;
  });
}

type PlatformResolution = Data.TaggedEnum<{
  Found: { readonly path: string };
  DeletedOverride: { readonly path: string };
  Missing: {};
}>;
const PlatformResolution = Data.taggedEnum<PlatformResolution>();

/**
 * Resolves a module base path against `trackedSet` using Metro's platform priority, also detecting when a
 * higher-priority platform override (such as `*.web.ts`) was deleted in `changedSet`.
 */
function resolveWithPlatformExtensions(input: {
  readonly basePath: string;
  readonly platform: ExpoTargetPlatform;
  readonly trackedSet: ReadonlySet<string>;
  readonly changedSet: ReadonlySet<string>;
}): PlatformResolution {
  const normalized = posix.normalize(input.basePath);
  if (normalized === ".." || normalized.startsWith("../")) return PlatformResolution.Missing();
  const extensions = PLATFORM_EXTENSIONS[input.platform];
  const checkCandidate = (candidate: string): Option.Option<PlatformResolution> => {
    if (input.trackedSet.has(candidate)) return Option.some(PlatformResolution.Found({ path: candidate }));
    if (input.changedSet.has(candidate)) return Option.some(PlatformResolution.DeletedOverride({ path: candidate }));
    return Option.none();
  };
  // Strip an explicit TS/JS extension only when looking for a platform-specific override of the same basename.
  const withoutExt = normalized.replace(/\.(?:[cm]?[jt]s|[jt]sx)$/, "");
  if (withoutExt !== normalized) {
    for (const ext of extensions) {
      const maybeHit = checkCandidate(`${withoutExt}${ext}`);
      if (Option.isSome(maybeHit)) return maybeHit.value;
    }
  }
  const maybeExact = checkCandidate(normalized);
  if (Option.isSome(maybeExact)) return maybeExact.value;
  for (const ext of extensions) {
    const maybeHit = checkCandidate(`${normalized}${ext}`);
    if (Option.isSome(maybeHit)) return maybeHit.value;
  }
  for (const ext of extensions) {
    const maybeHit = checkCandidate(posix.join(normalized, `index${ext}`));
    if (Option.isSome(maybeHit)) return maybeHit.value;
  }
  return PlatformResolution.Missing();
}

/** Resolves the Expo app's entrypoints for `platform` from `package.json`'s `main` field or conventional files. */
export function resolveAppEntryPoints(input: {
  readonly maybeMain: Option.Option<string>;
  readonly trackedFiles: ReadonlyArray<string>;
  readonly platform: ExpoTargetPlatform;
}): ReadonlyArray<string> {
  const trackedSet = new Set(input.trackedFiles);
  const emptyChanged = new Set<string>();
  const routerFiles = input.trackedFiles.filter((file) => file.startsWith("app/") && CODE_FILE.test(file) && !TEST_FILE.test(file));
  if (Option.contains(input.maybeMain, "expo-router/entry")) return routerFiles;

  if (Option.isSome(input.maybeMain)) {
    const resolved = resolveWithPlatformExtensions({ basePath: input.maybeMain.value, platform: input.platform, trackedSet, changedSet: emptyChanged });
    if (resolved._tag === "Found") return [resolved.path];
  }

  for (const entry of CONVENTIONAL_ENTRIES) {
    const resolved = resolveWithPlatformExtensions({ basePath: entry, platform: input.platform, trackedSet, changedSet: emptyChanged });
    if (resolved._tag === "Found") return [resolved.path];
  }

  if (routerFiles.some((file) => /^app\/_layout\.[jt]sx?$/.test(file))) return routerFiles;
  return [];
}

interface ModuleImports {
  readonly specifiers: ReadonlyArray<string>;
  readonly computedImports: ReadonlyArray<string>;
}

function isTypeOnly(node: ts.Node): boolean {
  return (
    (ts.isImportDeclaration(node) && Option.exists(Option.fromUndefinedOr(node.importClause), ({ isTypeOnly }) => isTypeOnly)) ||
    (ts.isExportDeclaration(node) && node.isTypeOnly) ||
    (ts.isImportEqualsDeclaration(node) && node.isTypeOnly)
  );
}

function isImportCall(node: ts.CallExpression): boolean {
  return node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require");
}

function readModuleImports(input: { readonly fileName: string; readonly text: string }): ModuleImports {
  const source = ts.createSourceFile(input.fileName, input.text, ts.ScriptTarget.Latest);
  const specifiers: Array<string> = [];
  const computedImports: Array<string> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node) || isTypeOnly(node)) return;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const maybeSpecifier = Option.filter(Option.fromUndefinedOr(node.moduleSpecifier), ts.isStringLiteral);
      if (Option.isSome(maybeSpecifier)) specifiers.push(maybeSpecifier.value.text);
    } else if (ts.isExternalModuleReference(node) && ts.isStringLiteral(node.expression)) {
      specifiers.push(node.expression.text);
    } else if (ts.isCallExpression(node) && isImportCall(node)) {
      Option.match(Option.filter(Arr.head(node.arguments), ts.isStringLiteralLike), {
        onNone: () => {
          computedImports.push(node.getText(source));
        },
        onSome: ({ text }) => {
          specifiers.push(text);
        },
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { specifiers, computedImports };
}

/** Resolves a `tsconfig.json` `paths` alias pattern (e.g. `@/*` -> `./src/*`) to candidate base paths. */
function expandPathAlias(input: { readonly specifier: string; readonly pathAliases: ReadonlyMap<string, ReadonlyArray<string>> }): ReadonlyArray<string> {
  const results: Array<string> = [];
  for (const [pattern, targets] of input.pathAliases) {
    const star = pattern.indexOf("*");
    if (star === -1) {
      if (input.specifier === pattern) {
        for (const target of targets) results.push(posix.normalize(target));
      }
      continue;
    }
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (input.specifier.startsWith(prefix) && input.specifier.endsWith(suffix) && input.specifier.length >= prefix.length + suffix.length) {
      const matched = input.specifier.slice(prefix.length, input.specifier.length - suffix.length);
      for (const target of targets) results.push(posix.normalize(target.replace("*", matched)));
    }
  }
  return results;
}

/**
 * Determines whether `changedFiles` can affect the compiled Expo app bundle for `platform` (`web`, `android`, or `ios`).
 *
 * Uses Metro's platform-specific module resolution starting from the app's entrypoint so web-only (`*.web.*`) changes
 * do not trigger native Maestro suites, native-only (`*.android.*`, `*.ios.*`, `*.native.*`, or base modules shadowed
 * by `*.web.*`) changes do not trigger web E2E suites, and unit tests / docs / unrelated E2E files trigger neither.
 * Fails closed (`Affected`) on global config changes, unfollowable computed imports, or unresolved app entrypoints.
 */
export function assessAppBundleImpact(input: {
  readonly platform: ExpoTargetPlatform;
  readonly maybeMain: Option.Option<string>;
  readonly trackedFiles: ReadonlyArray<string>;
  readonly changedFiles: ReadonlyArray<string>;
  readonly fileContents: ReadonlyMap<string, string>;
  readonly pathAliases: ReadonlyMap<string, ReadonlyArray<string>>;
}): AppBundleImpact {
  const { platform, maybeMain, trackedFiles, changedFiles, fileContents, pathAliases } = input;
  if (changedFiles.length === 0) return AppBundleImpact.Unaffected();

  const maybeGlobal = findGlobalPlatformInput({ changedFiles, platform });
  if (Option.isSome(maybeGlobal)) return AppBundleImpact.Affected({ reason: `${maybeGlobal.value} changed` });

  const trackedSet = new Set(trackedFiles);
  const entryPoints = resolveAppEntryPoints({ maybeMain, trackedFiles, platform });

  if (entryPoints.length === 0) {
    // Fail closed when the app's entrypoint cannot be identified: any non-doc, non-test, non-E2E file for this platform counts.
    const maybeRelevant = Arr.findFirst(
      changedFiles,
      (file) =>
        !file.startsWith("e2e/") &&
        !TEST_FILE.test(file) &&
        !DOC_FILE.test(file) &&
        !file.startsWith(".github/") &&
        !isExclusiveToOtherPlatform({ file, platform }),
    );
    return Option.match(maybeRelevant, {
      onNone: () => AppBundleImpact.Unaffected(),
      onSome: (file) => AppBundleImpact.Affected({ reason: `${file} changed (app entrypoint could not be resolved)` }),
    });
  }

  const reachable = new Set<string>(entryPoints);
  const changedSet = new Set(changedFiles);

  for (const file of reachable) {
    if (changedSet.has(file)) {
      return AppBundleImpact.Affected({ reason: `${file} is bundled into the ${platform} app` });
    }
    if (!CODE_FILE.test(file)) continue;
    const maybeText = Option.fromUndefinedOr(fileContents.get(file));
    if (Option.isNone(maybeText)) continue;

    const { specifiers, computedImports } = readModuleImports({ fileName: file, text: maybeText.value });
    const maybeComputed = Arr.head(computedImports);
    if (Option.isSome(maybeComputed)) {
      return AppBundleImpact.Affected({
        reason: `the ${platform} bundle import graph can't follow ${file}'s ${maybeComputed.value}`,
      });
    }

    for (const specifier of specifiers) {
      if (specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..") {
        const basePath = posix.join(posix.dirname(file), specifier);
        const resolved = resolveWithPlatformExtensions({ basePath, platform, trackedSet, changedSet });
        if (resolved._tag === "Found") {
          reachable.add(resolved.path);
        } else if (resolved._tag === "DeletedOverride") {
          return AppBundleImpact.Affected({ reason: `${resolved.path} was removed from the ${platform} app` });
        } else {
          // A deleted or unresolvable relative import from bundled app code must fail closed.
          return AppBundleImpact.Affected({
            reason: `the ${platform} bundle import graph can't follow ${file}'s import of "${specifier}"`,
          });
        }
        continue;
      }

      for (const aliasTarget of expandPathAlias({ specifier, pathAliases })) {
        const resolved = resolveWithPlatformExtensions({ basePath: aliasTarget, platform, trackedSet, changedSet });
        if (resolved._tag === "Found") reachable.add(resolved.path);
        else if (resolved._tag === "DeletedOverride") {
          return AppBundleImpact.Affected({ reason: `${resolved.path} was removed from the ${platform} app` });
        }
      }
    }
  }

  return AppBundleImpact.Unaffected();
}

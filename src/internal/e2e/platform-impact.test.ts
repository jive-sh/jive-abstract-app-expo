import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { AppBundleImpact, assessAppBundleImpact, type ExpoTargetPlatform } from "./platform-impact";

const APP_FILES: Readonly<Record<string, string>> = {
  "index.ts": 'import "./src/App";\n',
  "src/App.tsx":
    'import { HomeScreen } from "./HomeScreen";\nimport { device } from "./device";\nimport type { Shape } from "./types";\nexport const app = [HomeScreen, device];\nexport type AppShape = Shape;\n',
  "src/HomeScreen.tsx": 'import { label } from "./shared/label";\nexport const HomeScreen = () => label;\n',
  "src/shared/label.ts": 'export const label = "Hello";\n',
  "src/types.ts": "export interface Shape { readonly ok: boolean }\n",
  "src/device/index.web.ts": 'export const device = "browser";\n',
  "src/device/index.ts": 'import { nativeHelper } from "./nativeHelper";\nexport const device = nativeHelper;\n',
  "src/device/nativeHelper.ts": 'export const nativeHelper = "phone";\n',
  "src/device/index.ios.ts": 'export const device = "iphone";\n',
  "src/HomeScreen.test.ts": 'import { HomeScreen } from "./HomeScreen";\nconsole.log(HomeScreen);\n',
  "e2e/app.e2e.ts": 'console.log("web e2e");\n',
  "e2e/native/home.yaml": "appId: com.example.app\n---\n- launchApp\n",
  "README.md": "# App\n",
};

const assess = (input: {
  readonly platform: ExpoTargetPlatform;
  readonly changedFiles: ReadonlyArray<string>;
  readonly files: Readonly<Record<string, string>>;
  readonly extraTracked: ReadonlyArray<string>;
  readonly pathAliases: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly maybeMain: Option.Option<string>;
}) =>
  assessAppBundleImpact({
    platform: input.platform,
    maybeMain: input.maybeMain,
    trackedFiles: [...Object.keys(input.files), ...input.extraTracked],
    changedFiles: input.changedFiles,
    fileContents: new Map(Object.entries(input.files)),
    pathAliases: input.pathAliases,
  });

const assessDefault = (platform: ExpoTargetPlatform, changedFiles: ReadonlyArray<string>) =>
  assess({
    platform,
    changedFiles,
    files: APP_FILES,
    extraTracked: [],
    pathAliases: new Map(),
    maybeMain: Option.some("index.ts"),
  });

describe("assessAppBundleImpact", () => {
  test.each([
    { file: "package.json" },
    { file: "bun.lock" },
    { file: "tsconfig.json" },
    { file: "app.json" },
    { file: "app.config.ts" },
    { file: "tamagui.config.ts" },
    { file: "assets/icon.png" },
  ])("marks web, android and ios Affected when global input $file changes", ({ file }) => {
    for (const platform of ["web", "android", "ios"] as const) {
      expect(assessDefault(platform, [file])).toEqual(AppBundleImpact.Affected({ reason: `${file} changed` }));
    }
  });

  test("isolates platform-specific static/native inputs to the matching platform", () => {
    expect(assessDefault("web", ["public/favicon.ico"])._tag).toBe("Affected");
    expect(assessDefault("android", ["public/favicon.ico"])).toEqual(AppBundleImpact.Unaffected());
    expect(assessDefault("ios", ["public/favicon.ico"])).toEqual(AppBundleImpact.Unaffected());

    expect(assessDefault("android", ["modules/passkey/android/Service.kt"])._tag).toBe("Affected");
    expect(assessDefault("web", ["modules/passkey/android/Service.kt"])).toEqual(AppBundleImpact.Unaffected());
    expect(assessDefault("ios", ["modules/passkey/android/Service.kt"])).toEqual(AppBundleImpact.Unaffected());

    expect(assessDefault("ios", ["plugins/passkey/ios/Offers.swift"])._tag).toBe("Affected");
    expect(assessDefault("web", ["plugins/passkey/ios/Offers.swift"])).toEqual(AppBundleImpact.Unaffected());
    expect(assessDefault("android", ["plugins/passkey/ios/Offers.swift"])).toEqual(AppBundleImpact.Unaffected());

    expect(assessDefault("android", ["plugins/withPasskeyProvider.js"])._tag).toBe("Affected");
    expect(assessDefault("ios", ["plugins/withPasskeyProvider.js"])._tag).toBe("Affected");
    expect(assessDefault("web", ["plugins/withPasskeyProvider.js"])).toEqual(AppBundleImpact.Unaffected());
  });

  test("follows Metro platform extension priority: web-only changes skip native and native-only changes skip web", () => {
    expect(assessDefault("web", ["src/device/index.web.ts"])).toEqual(
      AppBundleImpact.Affected({ reason: "src/device/index.web.ts is bundled into the web app" }),
    );
    expect(assessDefault("android", ["src/device/index.web.ts"])).toEqual(AppBundleImpact.Unaffected());
    expect(assessDefault("ios", ["src/device/index.web.ts"])).toEqual(AppBundleImpact.Unaffected());

    // On web, src/device resolves to index.web.ts; on ios it resolves to index.ios.ts; only android reaches index.ts -> nativeHelper.ts.
    expect(assessDefault("web", ["src/device/nativeHelper.ts"])).toEqual(AppBundleImpact.Unaffected());
    expect(assessDefault("ios", ["src/device/nativeHelper.ts"])).toEqual(AppBundleImpact.Unaffected());
    expect(assessDefault("android", ["src/device/nativeHelper.ts"])).toEqual(
      AppBundleImpact.Affected({ reason: "src/device/nativeHelper.ts is bundled into the android app" }),
    );

    expect(assessDefault("ios", ["src/device/index.ios.ts"])._tag).toBe("Affected");
    expect(assessDefault("android", ["src/device/index.ios.ts"])).toEqual(AppBundleImpact.Unaffected());
    expect(assessDefault("web", ["src/device/index.ios.ts"])).toEqual(AppBundleImpact.Unaffected());
  });

  test("marks shared UI changes Affected on every platform", () => {
    for (const platform of ["web", "android", "ios"] as const) {
      expect(assessDefault(platform, ["src/shared/label.ts"])).toEqual(
        AppBundleImpact.Affected({ reason: `src/shared/label.ts is bundled into the ${platform} app` }),
      );
    }
  });

  test("marks web Affected when a higher-priority .web.ts override is deleted", () => {
    const withoutWebOverride = Object.fromEntries(Object.entries(APP_FILES).filter(([file]) => file !== "src/device/index.web.ts"));
    expect(
      assess({
        platform: "web",
        changedFiles: ["src/device/index.web.ts"],
        files: withoutWebOverride,
        extraTracked: [],
        pathAliases: new Map(),
        maybeMain: Option.some("index.ts"),
      }),
    ).toEqual(AppBundleImpact.Affected({ reason: "src/device/index.web.ts was removed from the web app" }));
  });

  test("marks docs, unit tests, type-only files, and E2E files Unaffected for the app bundle", () => {
    for (const file of ["README.md", "src/HomeScreen.test.ts", "src/types.ts", "e2e/app.e2e.ts", "e2e/native/home.yaml"]) {
      for (const platform of ["web", "android", "ios"] as const) {
        expect(assessDefault(platform, [file])).toEqual(AppBundleImpact.Unaffected());
      }
    }
  });

  test("fails closed when bundled code has a computed dynamic import", () => {
    const files = { ...APP_FILES, "src/shared/label.ts": 'const x = "./other"; export const label = import(x);\n' };
    expect(
      assess({
        platform: "web",
        changedFiles: ["README.md"],
        files,
        extraTracked: [],
        pathAliases: new Map(),
        maybeMain: Option.some("index.ts"),
      }),
    ).toEqual(AppBundleImpact.Affected({ reason: "the web bundle import graph can't follow src/shared/label.ts's import(x)" }));
  });

  test("follows tsconfig paths aliases with platform priority", () => {
    const files = {
      "index.ts": 'import { screen } from "@/screen";\nconsole.log(screen);\n',
      "src/screen.web.ts": 'export const screen = "web";\n',
      "src/screen.ts": 'export const screen = "native";\n',
    };
    const aliases = new Map<string, ReadonlyArray<string>>([["@/*", ["./src/*"]]]);
    expect(
      assess({ platform: "web", changedFiles: ["src/screen.web.ts"], files, extraTracked: [], pathAliases: aliases, maybeMain: Option.some("index.ts") })._tag,
    ).toBe("Affected");
    expect(
      assess({ platform: "android", changedFiles: ["src/screen.web.ts"], files, extraTracked: [], pathAliases: aliases, maybeMain: Option.some("index.ts") }),
    ).toEqual(AppBundleImpact.Unaffected());
  });

  test("traces Expo Router app/ routes when main is expo-router/entry", () => {
    const files = {
      "app/_layout.tsx": 'import { theme } from "../src/theme";\nexport default () => theme;\n',
      "src/theme.ts": 'export const theme = "light";\n',
    };
    expect(
      assess({
        platform: "android",
        changedFiles: ["src/theme.ts"],
        files,
        extraTracked: [],
        pathAliases: new Map(),
        maybeMain: Option.some("expo-router/entry"),
      }),
    ).toEqual(AppBundleImpact.Affected({ reason: "src/theme.ts is bundled into the android app" }));
  });
});

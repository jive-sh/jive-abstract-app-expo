import { afterAll, describe, expect, test } from "bun:test";
import { Option, Schema } from "effect";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXAMPLE_CONFIG } from "../public/example-app.test";
import type { AppExpoConfig, NativePlatform } from "../public/manifest";
import { GENERATED_APP_CONFIG_MARKER, nativeLinkingConfig, renderAppConfig } from "./app-config";

const onDomain = (...platforms: ReadonlyArray<NativePlatform>): AppExpoConfig => ({
  ...EXAMPLE_CONFIG,
  domain: Option.some("app.example.com"),
  native: { platforms, distribution: "internal" },
});

const APP_LINK = {
  action: "VIEW",
  autoVerify: true,
  data: [{ scheme: "https", host: "app.example.com" }],
  category: ["BROWSABLE", "DEFAULT"],
};

const scratch = mkdtempSync(join(tmpdir(), "jive-abstract-app-expo-app-config-"));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const EvaluatedConfig = Schema.declare((value): value is (input: { readonly config: Record<string, unknown> }) => unknown => typeof value === "function");

/** Loads the generated source the way Expo does, as a CommonJS module exporting `({ config }) => config`. */
function evaluate(source: string, appJson: Record<string, unknown>): unknown {
  const path = join(scratch, `app.config.${Math.random().toString(36).slice(2)}.cjs`);
  writeFileSync(path, source);
  return Schema.decodeUnknownSync(EvaluatedConfig)(createRequire(import.meta.url)(path))({ config: appJson });
}

describe("nativeLinkingConfig", () => {
  test("adds the associated domain and the App Link intent filter for each built platform", () => {
    expect(nativeLinkingConfig(onDomain("ios", "android"))).toEqual(
      Option.some({
        ios: { associatedDomains: ["applinks:app.example.com"] },
        android: { intentFilters: [APP_LINK] },
      }),
    );
    expect(Object.keys(Option.getOrThrow(nativeLinkingConfig(onDomain("android"))))).toEqual(["android"]);
  });

  test("is none without a domain or without native apps, so nothing is generated", () => {
    expect(nativeLinkingConfig({ ...onDomain("ios", "android"), domain: Option.none() })).toEqual(Option.none());
    expect(nativeLinkingConfig(onDomain())).toEqual(Option.none());
  });
});

describe("the generated app config", () => {
  const source = renderAppConfig(Option.getOrThrow(nativeLinkingConfig(onDomain("ios", "android"))));

  test("starts with the marker that tells it apart from an app's own", () => {
    expect(source.startsWith(GENERATED_APP_CONFIG_MARKER)).toBe(true);
  });

  test("adds the entries to app.json's config and keeps everything else", () => {
    const result = evaluate(source, { name: "my-app", ios: { bundleIdentifier: "sh.jive.app" }, android: { package: "sh.jive.app" } });
    expect(result).toEqual({
      name: "my-app",
      ios: { bundleIdentifier: "sh.jive.app", associatedDomains: ["applinks:app.example.com"] },
      android: { package: "sh.jive.app", intentFilters: [APP_LINK] },
    });
  });

  test("adds the sections app.json doesn't have", () => {
    expect(evaluate(source, { name: "my-app" })).toEqual({
      name: "my-app",
      ios: { associatedDomains: ["applinks:app.example.com"] },
      android: { intentFilters: [APP_LINK] },
    });
  });

  test("keeps the app's own entries and adds none twice", () => {
    const own = { action: "VIEW", data: [{ scheme: "myapp" }], category: ["DEFAULT"] };
    const withOwn = {
      ios: { associatedDomains: ["applinks:app.example.com", "webcredentials:app.example.com"] },
      android: { intentFilters: [own, APP_LINK] },
    };
    expect(evaluate(source, withOwn)).toEqual(withOwn);
  });
});

import { describe, expect, test } from "bun:test";
import { discoverMaestroFlows, discoverPreviewTestFiles, discoverWebE2eFiles, isMaestroConfigFile, isMaestroTopLevelFlow, isWebE2eFile } from "./conventions";

describe("web E2E conventions", () => {
  test("discovers e2e/**/*.e2e.{ts,tsx,js,jsx} in sorted order and leaves out support and unit tests", () => {
    const files = [
      "src/HomeScreen.test.ts",
      "e2e/support/browser.ts",
      "e2e/signIn.e2e.ts",
      "e2e/nested/profile.e2e.tsx",
      "e2e/app.e2e.ts",
      "e2e/native/home.yaml",
    ];
    expect(discoverWebE2eFiles(files)).toEqual(["e2e/app.e2e.ts", "e2e/nested/profile.e2e.tsx", "e2e/signIn.e2e.ts"]);
    expect(isWebE2eFile("e2e/support/browser.ts")).toBe(false);
    expect(isWebE2eFile("src/app.e2e.ts")).toBe(false);
  });

  test("tells the tests of a preview, which a deploy runs, from those the audit runs", () => {
    const files = [
      "src/signIn.preview.ts",
      "e2e/support/preview.ts",
      "e2e/signIn.preview.ts",
      "e2e/signIn.e2e.ts",
      "e2e/nested/pay.preview.tsx",
      "e2e/support/server/node_modules/library/e2e/own.preview.ts",
    ];
    expect(discoverPreviewTestFiles(files)).toEqual(["e2e/nested/pay.preview.tsx", "e2e/signIn.preview.ts"]);
    expect(discoverWebE2eFiles(files)).toEqual(["e2e/signIn.e2e.ts"]);
  });
});

describe("native Maestro conventions", () => {
  const files = [
    "e2e/native/config.yaml",
    "e2e/native/subflows/login.yaml",
    "e2e/native/auth/subflows/otp.yml",
    "e2e/native/home.yaml",
    "e2e/native/settings.yml",
    "e2e/native/android/passkey.yaml",
    "e2e/native/ios/universal-link.yaml",
    "e2e/native/scripts/seed.js",
    "e2e/app.e2e.ts",
  ];

  test("excludes config.yaml and subflows/ from top-level flows", () => {
    expect(isMaestroConfigFile("e2e/native/config.yaml")).toBe(true);
    expect(isMaestroTopLevelFlow("e2e/native/config.yaml")).toBe(false);
    expect(isMaestroTopLevelFlow("e2e/native/subflows/login.yaml")).toBe(false);
    expect(isMaestroTopLevelFlow("e2e/native/auth/subflows/otp.yml")).toBe(false);
    expect(isMaestroTopLevelFlow("e2e/native/home.yaml")).toBe(true);
  });

  test("filters android-only and ios-only flows while keeping shared flows on both platforms", () => {
    expect(discoverMaestroFlows({ files, platform: "android" })).toEqual([
      "e2e/native/android/passkey.yaml",
      "e2e/native/home.yaml",
      "e2e/native/settings.yml",
    ]);
    expect(discoverMaestroFlows({ files, platform: "ios" })).toEqual(["e2e/native/home.yaml", "e2e/native/ios/universal-link.yaml", "e2e/native/settings.yml"]);
  });
});

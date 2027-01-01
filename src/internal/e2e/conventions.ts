import { Array as Arr, Order, pipe } from "effect";
import type { NativePlatform } from "../public/manifest";

/**
 * File-layout conventions for Expo app E2E tests owned by this abstract:
 * - Web E2E tests (Playwright + Bun): `e2e/**\/*.e2e.ts` (also `.e2e.tsx`, `.e2e.js`, `.e2e.jsx`).
 * - Native E2E flows (Maestro): `e2e/native/**\/*.yaml` (and `.yml`), excluding `config.yaml` and any `subflows/`
 *   directory. Flows under `e2e/native/android/` run only on Android, flows under `e2e/native/ios/` run only on iOS,
 *   and all other top-level flows under `e2e/native/` run on every configured native platform.
 * - Tests of a deployed preview (Playwright + Bun): `e2e/**\/*.preview.ts` (also `.preview.tsx`, `.preview.js`, `.preview.jsx`).
 *   A pull request's deploy runs them, and the audit, which has no preview yet, doesn't.
 */

export const WEB_E2E_DIR = "e2e";
export const NATIVE_E2E_DIR = "e2e/native";
export const PLAYWRIGHT_BROWSERS_RELATIVE_DIR = ".e2e/browsers";

/** Where a test of a preview finds the preview: its address, ending in `/`. */
export const PREVIEW_URL_VARIABLE = "JIVE_PREVIEW_URL";

export const WEB_E2E_FILE = /^e2e\/.*\.e2e\.[jt]sx?$/i;
export const PREVIEW_TEST_FILE = /^e2e\/.*\.preview\.[jt]sx?$/i;
export const MAESTRO_FLOW_FILE = /^e2e\/native\/.+\.ya?ml$/i;
export const MAESTRO_CONFIG_FILE = /^e2e\/native\/config\.ya?ml$/i;
const MAESTRO_SUBFLOW_SEGMENT = /(?:^|\/)subflows\//i;
const ANDROID_FLOW_PREFIX = "e2e/native/android/";
const IOS_FLOW_PREFIX = "e2e/native/ios/";

export const isWebE2eFile = (path: string): boolean => WEB_E2E_FILE.test(path);

export const isMaestroYamlFile = (path: string): boolean => MAESTRO_FLOW_FILE.test(path);

export const isMaestroConfigFile = (path: string): boolean => MAESTRO_CONFIG_FILE.test(path);

export const isMaestroTopLevelFlow = (path: string): boolean =>
  MAESTRO_FLOW_FILE.test(path) && !MAESTRO_CONFIG_FILE.test(path) && !MAESTRO_SUBFLOW_SEGMENT.test(path);

export function maestroFlowMatchesPlatform(input: { readonly path: string; readonly platform: NativePlatform }): boolean {
  if (input.path.startsWith(ANDROID_FLOW_PREFIX)) return input.platform === "android";
  if (input.path.startsWith(IOS_FLOW_PREFIX)) return input.platform === "ios";
  return true;
}

export const discoverWebE2eFiles = (files: ReadonlyArray<string>): ReadonlyArray<string> => pipe(files, Arr.filter(isWebE2eFile), Arr.sort(Order.String));

/** Unlike the others, `files` is what a folder holds, not what git tracks, so it can have a nested package's dependencies. */
export const discoverPreviewTestFiles = (files: ReadonlyArray<string>): ReadonlyArray<string> =>
  pipe(
    files,
    Arr.filter((path) => PREVIEW_TEST_FILE.test(path) && !path.split("/").includes("node_modules")),
    Arr.sort(Order.String),
  );

export const discoverMaestroFlows = (input: { readonly files: ReadonlyArray<string>; readonly platform: NativePlatform }): ReadonlyArray<string> =>
  pipe(
    input.files,
    Arr.filter((path) => isMaestroTopLevelFlow(path) && maestroFlowMatchesPlatform({ path, platform: input.platform })),
    Arr.sort(Order.String),
  );

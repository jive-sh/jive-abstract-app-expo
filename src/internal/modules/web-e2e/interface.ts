import type { EffectGen } from "effective-modules";

export interface IWebE2e {
  /**
   * Ensures Playwright's headless Chromium shell is installed and runs the selected `e2e/**\/*.e2e.ts` files with
   * `bun test`. Fails closed if Playwright is missing or any E2E test exits nonzero.
   */
  run(input: { readonly files: ReadonlyArray<string> }): EffectGen<void, string>;
  /**
   * The same for the `e2e/**\/*.preview.ts` files, which get the preview's address in `JIVE_PREVIEW_URL`. A deploy calls this,
   * and its environment holds credentials, so neither Playwright nor the tests inherit it: they get only `PATH`, `HOME`,
   * `TMPDIR` and where the browser is.
   */
  runOnPreview(input: { readonly files: ReadonlyArray<string>; readonly previewUrl: string }): EffectGen<void, string>;
}

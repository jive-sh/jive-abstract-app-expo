import type { EffectGen } from "effective-modules";

export interface IWebE2e {
  /**
   * Ensures Playwright's headless Chromium shell is installed and runs the selected `e2e/**\/*.e2e.ts` files with
   * `bun test`. Fails closed if Playwright is missing or any E2E test exits nonzero.
   */
  run(input: { readonly files: ReadonlyArray<string> }): EffectGen<void, string>;
}

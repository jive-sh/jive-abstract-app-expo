import type { EffectGen } from "effective-modules";

/** Runs the tests an app has for its deployed preview, which a file's name alone turns on. */
export interface IPreviewTests {
  /**
   * Runs the app's `e2e/**\/*.preview.ts` files against the preview just deployed at `previewUrl`, once it answers, and
   * fails when one of them fails or they don't finish. Only reaching the preview is tried again, never a test. An app with no
   * such file gets one log line.
   */
  run(input: { readonly previewUrl: string }): EffectGen<void, string>;
}

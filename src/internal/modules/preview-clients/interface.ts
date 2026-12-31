import type { Option } from "effect";
import type { EffectGen } from "effective-modules";

/** The client package a preview is built with, which says the server it talks to. */
export interface PreviewClient {
  readonly name: string;
  readonly version: string;
  /** The npm tag of the app's branch it was found by; none for the app's own dependency, as it was installed. */
  readonly maybeBranchTag: Option.Option<string>;
}

export interface IPreviewClients {
  /**
   * Puts the client npm lists under the branch's tag in place of the app's installed one, or leaves that one when the
   * branch has none, and answers which it is. The package's name is the app's own dependency and everything else comes from
   * npm's registry: nothing is installed, so no install script runs, and package.json and the lockfile are left alone. It
   * fails, with the installed one still there, when npm can't be asked or what it sends isn't that preview.
   */
  useForBranch(input: { readonly appDir: string; readonly packageName: string; readonly branch: string }): EffectGen<PreviewClient, string>;
}

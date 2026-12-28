import type { Option } from "effect";
import type { EffectGen } from "effective-modules";
import type { NativePlatform } from "../../public/manifest";

export interface MaestroRunInput {
  readonly platform: NativePlatform;
  readonly flows: ReadonlyArray<string>;
  /** The app's Android package or iOS bundle identifier, passed to Maestro as `-e APP_ID=<id>` when set. */
  readonly maybeAppId: Option.Option<string>;
}

export interface IMaestro {
  /**
   * Resolves the Maestro CLI (`maestro` on PATH or `~/.maestro/bin/maestro`), checks that it runs, and executes the
   * selected native Maestro flows for `platform`. Fails closed when Maestro is missing or any flow fails.
   */
  runFlows(input: MaestroRunInput): EffectGen<void, string>;
}

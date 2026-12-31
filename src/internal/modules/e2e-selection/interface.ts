import { Data, type Option } from "effect";
import type { EffectGen } from "effective-modules";
import type { AuditContext } from "jive-abstract-library";
import type { NativePlatform } from "../../public/manifest";

/** Selection outcome for one E2E suite (web Playwright tests or one native platform's Maestro flows). */
export type E2eSuiteSelection = Data.TaggedEnum<{
  /** The package has no test/flow files for this suite. */
  Empty: {};
  /** Every discovered test/flow file must run, because of `reason`. */
  Everything: { readonly files: ReadonlyArray<string>; readonly reason: string };
  /** Only the files affected by the change run, out of `total` discovered files; empty when none is affected. */
  Affected: { readonly files: ReadonlyArray<string>; readonly total: number };
}>;
export const E2eSuiteSelection = Data.taggedEnum<E2eSuiteSelection>();

export interface PlatformMaestroPlan {
  readonly platform: NativePlatform;
  readonly selection: E2eSuiteSelection;
}

export interface E2ePlan {
  readonly web: E2eSuiteSelection;
  readonly native: ReadonlyArray<PlatformMaestroPlan>;
}

export interface E2eSelectionInput {
  readonly nativePlatforms: ReadonlyArray<NativePlatform>;
  readonly maybeAuditContext: Option.Option<AuditContext>;
}

export interface IE2eSelection {
  /**
   * Decides which web E2E tests (`e2e/**\/*.e2e.ts`) and native Maestro flows (`e2e/native/**\/*.yaml`) need to run
   * for the current change, reusing jive-abstract-library's pipeline history, git diff and TS import graph
   * (or a pre-resolved `AuditContext` when invoked from `defineAuditCommand`).
   */
  plan(input: E2eSelectionInput): EffectGen<E2ePlan, string>;
}

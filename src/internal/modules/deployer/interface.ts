import type { EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";

export interface IDeployer {
  /**
   * Deploys one environment. For a branch environment it first starts each native platform's build when none
   * exists for the runtime version, and before naming a new Android build in install-links.json proves in an
   * emulator that it upgrades the build named there today; with a custom domain it then writes the domain's association files into
   * the web export; it uploads that export to EAS Hosting at the URL `deploy:plan` announced; for production
   * it makes sure the custom domain is registered, reconciles its DNS records through the organization's domain host
   * (`domain-host.recordSet`), and reports its status; for a branch environment it then
   * publishes each platform's update and logs it; and for production it then checks, whatever the first of these finds, that the
   * Android build people install runs its update in an emulator, and that the live site serves the
   * certificate and install links of this release. For a preview it runs the app's own tests of it, which no other
   * environment does. Fails if EAS serves the web app anywhere but the announced URL.
   */
  deploy(input: { readonly environment: string; readonly context: PipelineContext }): EffectGen<void, string>;
}

import { Layer, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { BunChildProcessSpawner, BunFileSystem, BunPath } from "@effect/platform-bun";
import { GitHubActionsPipelineHistoryImpl, GitImpl, OSPlatformImpl, TestSelectionImpl } from "jive-abstract-library";
import { AndroidSdkImpl } from "../modules/android-sdk/impl";
import { AndroidUpgradeCheckImpl } from "../modules/android-upgrade-check/impl";
import { CustomDomainsImpl } from "../modules/custom-domains/impl";
import { DeployerImpl } from "../modules/deployer/impl";
import { DomainHostImpl } from "../modules/domain-host/impl";
import { E2eSelectionImpl } from "../modules/e2e-selection/impl";
import { EasImpl } from "../modules/eas/impl";
import { ExpoImpl } from "../modules/expo/impl";
import { ExpoApiImpl } from "../modules/expo-api/impl";
import { JiveCliImpl } from "../modules/jive-cli/impl";
import { LiveSiteCheckImpl } from "../modules/live-site-check/impl";
import { MaestroImpl } from "../modules/maestro/impl";
import { OverTheAirCheckImpl } from "../modules/over-the-air-check/impl";
import { PackageImpl } from "../modules/package/impl";
import { PreviewClientsImpl } from "../modules/preview-clients/impl";
import { PreviewTestsImpl } from "../modules/preview-tests/impl";
import { ProcessImpl } from "../modules/process/impl";
import { SigningCredentialsImpl } from "../modules/signing-credentials/impl";
import { SiteFilesImpl } from "../modules/site-files/impl";
import { SiteInstallLinksImpl } from "../modules/site-install-links/impl";
import { WebE2eImpl } from "../modules/web-e2e/impl";

const baseLayers = pipe(
  BunChildProcessSpawner.layer,
  Layer.provideMerge(FetchHttpClient.layer),
  Layer.provideMerge(BunFileSystem.layer),
  Layer.provideMerge(BunPath.layer),
);

const libraryLayers = pipe(
  TestSelectionImpl.Layer,
  Layer.provideMerge(GitHubActionsPipelineHistoryImpl.Layer),
  Layer.provideMerge(GitImpl.Layer),
  Layer.provideMerge(OSPlatformImpl.Layer),
  Layer.provideMerge(baseLayers),
);

const customDomainLayers = pipe(CustomDomainsImpl.Layer, Layer.provideMerge(DomainHostImpl.Layer), Layer.provideMerge(JiveCliImpl.Layer));

/** Every module this abstract owns, composed most-dependent first. */
export const layerLive = pipe(
  DeployerImpl.Layer,
  Layer.provideMerge(LiveSiteCheckImpl.Layer),
  Layer.provideMerge(OverTheAirCheckImpl.Layer),
  Layer.provideMerge(AndroidUpgradeCheckImpl.Layer),
  Layer.provideMerge(AndroidSdkImpl.Layer),
  Layer.provideMerge(E2eSelectionImpl.Layer),
  Layer.provideMerge(PreviewTestsImpl.Layer),
  Layer.provideMerge(WebE2eImpl.Layer),
  Layer.provideMerge(MaestroImpl.Layer),
  Layer.provideMerge(SiteInstallLinksImpl.Layer),
  Layer.provideMerge(SiteFilesImpl.Layer),
  Layer.provideMerge(customDomainLayers),
  Layer.provideMerge(SigningCredentialsImpl.Layer),
  Layer.provideMerge(ExpoApiImpl.Layer),
  Layer.provideMerge(EasImpl.Layer),
  Layer.provideMerge(ExpoImpl.Layer),
  Layer.provideMerge(PreviewClientsImpl.Layer),
  Layer.provideMerge(PackageImpl.Layer),
  Layer.provideMerge(ProcessImpl.Layer),
  Layer.provideMerge(libraryLayers),
) satisfies Layer.Layer<never, unknown, never>;

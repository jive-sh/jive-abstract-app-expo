import { interfaces } from "effective-modules";
import type { IAndroidSdk } from "./android-sdk/interface";
import type { IAndroidUpgradeCheck } from "./android-upgrade-check/interface";
import type { ICustomDomains } from "./custom-domains/interface";
import type { IDeployer } from "./deployer/interface";
import type { IDomainHost } from "./domain-host/interface";
import type { IE2eSelection } from "./e2e-selection/interface";
import type { IEas } from "./eas/interface";
import type { IExpo } from "./expo/interface";
import type { IExpoApi } from "./expo-api/interface";
import type { IJiveCli } from "./jive-cli/interface";
import type { ILiveSiteCheck } from "./live-site-check/interface";
import type { IMaestro } from "./maestro/interface";
import type { IOverTheAirCheck } from "./over-the-air-check/interface";
import type { IPackage } from "./package/interface";
import type { IPreviewClients } from "./preview-clients/interface";
import type { IPreviewTests } from "./preview-tests/interface";
import type { IProcess } from "./process/interface";
import type { ISigningCredentials } from "./signing-credentials/interface";
import type { ISiteFiles } from "./site-files/interface";
import type { ISiteInstallLinks } from "./site-install-links/interface";
import type { IWebE2e } from "./web-e2e/interface";

export enum AppExpoModules {
  Process = "Process",
  Package = "Package",
  Expo = "Expo",
  PreviewClients = "PreviewClients",
  Eas = "Eas",
  ExpoApi = "ExpoApi",
  CustomDomains = "CustomDomains",
  JiveCli = "JiveCli",
  DomainHost = "DomainHost",
  SigningCredentials = "SigningCredentials",
  SiteFiles = "SiteFiles",
  SiteInstallLinks = "SiteInstallLinks",
  AndroidSdk = "AndroidSdk",
  AndroidUpgradeCheck = "AndroidUpgradeCheck",
  OverTheAirCheck = "OverTheAirCheck",
  LiveSiteCheck = "LiveSiteCheck",
  E2eSelection = "E2eSelection",
  WebE2e = "WebE2e",
  PreviewTests = "PreviewTests",
  Maestro = "Maestro",
  Deployer = "Deployer",
}

export const appExpoModules = interfaces<
  AppExpoModules,
  {
    Process: IProcess;
    Package: IPackage;
    Expo: IExpo;
    PreviewClients: IPreviewClients;
    Eas: IEas;
    ExpoApi: IExpoApi;
    CustomDomains: ICustomDomains;
    JiveCli: IJiveCli;
    DomainHost: IDomainHost;
    SigningCredentials: ISigningCredentials;
    SiteFiles: ISiteFiles;
    SiteInstallLinks: ISiteInstallLinks;
    AndroidSdk: IAndroidSdk;
    AndroidUpgradeCheck: IAndroidUpgradeCheck;
    OverTheAirCheck: IOverTheAirCheck;
    LiveSiteCheck: ILiveSiteCheck;
    E2eSelection: IE2eSelection;
    WebE2e: IWebE2e;
    PreviewTests: IPreviewTests;
    Maestro: IMaestro;
    Deployer: IDeployer;
  }
>(AppExpoModules);

import { interfaces } from "effective-modules";
import type { IAndroidUpgradeCheck } from "./android-upgrade-check/interface";
import type { ICustomDomains } from "./custom-domains/interface";
import type { IDeployer } from "./deployer/interface";
import type { IEas } from "./eas/interface";
import type { IExpo } from "./expo/interface";
import type { IExpoApi } from "./expo-api/interface";
import type { IPackage } from "./package/interface";
import type { IProcess } from "./process/interface";
import type { ISigningCredentials } from "./signing-credentials/interface";
import type { ISiteInstallLinks } from "./site-install-links/interface";

export enum AppExpoModules {
  Process = "Process",
  Package = "Package",
  Expo = "Expo",
  Eas = "Eas",
  ExpoApi = "ExpoApi",
  CustomDomains = "CustomDomains",
  SigningCredentials = "SigningCredentials",
  SiteInstallLinks = "SiteInstallLinks",
  AndroidUpgradeCheck = "AndroidUpgradeCheck",
  Deployer = "Deployer",
}

export const appExpoModules = interfaces<
  AppExpoModules,
  {
    Process: IProcess;
    Package: IPackage;
    Expo: IExpo;
    Eas: IEas;
    ExpoApi: IExpoApi;
    CustomDomains: ICustomDomains;
    SigningCredentials: ISigningCredentials;
    SiteInstallLinks: ISiteInstallLinks;
    AndroidUpgradeCheck: IAndroidUpgradeCheck;
    Deployer: IDeployer;
  }
>(AppExpoModules);

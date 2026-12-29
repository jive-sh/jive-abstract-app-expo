/**
 * The public surface of this abstract: the package.json shape an Expo app extending it must have. The
 * hooks themselves ship as the `jive-app-expo` command, and the web E2E export server helper ships as
 * `jive-abstract-app-expo/web-e2e.ts`.
 */
export {
  ABSTRACT_KEY,
  BASE_BUILD_TARGET,
  DEFAULT_BUILD_RUNNER,
  DEFAULT_DEPLOY_BRANCH,
  DEFAULT_DEVICE_AUDIT_RUNNERS,
  EXPO_TOKEN_SECRET,
  AppExpoSchema,
  AuditsSchema,
  DeviceAuditTargetSchema,
  JivePackageConfig,
  NativePlatform,
  PREVIEW_ENVIRONMENT,
  PackageJsonSchema,
  WEB_BUILD_TARGET,
  type AppExpoConfig,
  type AuditsConfig,
  type DeviceAuditTargetConfig,
  type EnvironmentConfig,
  type NativeConfig,
  type PackageJson,
  type PreviewConfig,
  type WebAuditConfig,
} from "./internal/public/manifest";

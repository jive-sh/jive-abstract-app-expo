import { Option, Record, Schema } from "effect";
import { RunsOn, makeJivePackageJsonSchema, type CicdConfig } from "jive-abstract-library";
import { CHANNEL_PATTERN, nativeChannel } from "../native/eas-json";

/**
 * The shape a package.json must have to be built and deployed by this abstract: everything every Jive
 * package has, plus the `app-expo` block under `jive` (alongside the optional transitional `cicd` block for
 * unmigrated apps). The dev server renders it to `package.schema.json` for the editor, and every hook decodes
 * against it.
 */

/** The environment Jive's pipeline deploys for a pull request, when `preview` is configured. */
export const PREVIEW_ENVIRONMENT = "Preview";

/** The secret an app extending this abstract must give its pipeline: an Expo access token for its EAS project. */
export const EXPO_TOKEN_SECRET = "EXPO_TOKEN";

/** The key this abstract's block has under `jive`, and the `<kind>` in `jive-abstract-<kind>`. */
export const ABSTRACT_KEY = "app-expo";

/** Primary build/audit target id emitted by `jive-app-expo cicd build-plan`. */
export const WEB_BUILD_TARGET = "web";

/** Post-matrix assembly target id passed by Jive's `assemble` job (`JIVE_BUILD_TARGET=base`). */
export const BASE_BUILD_TARGET = "base";

/** Default GitHub Actions runner for web builds, assembly, Android device audits, and deploys. */
export const DEFAULT_BUILD_RUNNER = "ubuntu-latest";

/** Default branch that deploys configured environments when `jive.cicd` is omitted. */
export const DEFAULT_DEPLOY_BRANCH = "main";

const ARTIFACT_UNSAFE_PATTERN = /[/\\:"<>|*?\s]/;

/**
 * A lowercase DNS label, the form EAS Hosting accepts for preview subdomains and aliases. eas-cli lowercases
 * what it is given and rejects anything else, so the schema asks for the final form rather than letting the
 * URL this abstract predicts differ from the one EAS assigns.
 */
const DnsLabel = Schema.NonEmptyString.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/));

/**
 * A bare lowercase hostname of two or more DNS labels, such as "app.example.com": no scheme, port or path. It
 * becomes `applinks:<hostname>` and an intent filter's `host`, where a scheme is the documented mistake that
 * silently breaks universal links (https://docs.expo.dev/linking/ios-universal-links/).
 */
const Hostname = Schema.NonEmptyString.check(
  Schema.isMaxLength(253),
  Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/),
);

const EasEnvironment = Schema.Literals(["production", "preview", "development"]).annotate({
  description:
    "The EAS environment whose server-side variables EAS applies to this environment's deploys, builds and updates (https://docs.expo.dev/eas/environment-variables/). eas.json accepts only these three.",
});

const PUBLIC_VARIABLE_NAME = /^EXPO_PUBLIC_[A-Z0-9_]+$/;

/**
 * A record whose key schema has a pattern skips non-matching keys instead of rejecting them, so the names
 * are checked here; the JSON Schema gets the same rule as `propertyNames` for the editor.
 */
const Variables = Schema.Record(Schema.String, Schema.String)
  .check(
    Schema.makeFilter(
      (variables: Readonly<Record<string, string>>) => {
        const rejected = Object.keys(variables).filter((name) => !PUBLIC_VARIABLE_NAME.test(name));
        return rejected.length === 0 ? true : `${rejected.map((name) => `"${name}"`).join(", ")}: only EXPO_PUBLIC_ variables are inlined into the app`;
      },
      { toJsonSchema: () => ({ propertyNames: { pattern: PUBLIC_VARIABLE_NAME.source } }) },
    ),
  )
  .annotate({
    description:
      'Variables Expo inlines into the app bundle for this environment, e.g. {"EXPO_PUBLIC_SERVER_URL": "https://api.example.com"}. Only EXPO_PUBLIC_ names are inlined, so others are rejected rather than silently dropped. They are readable by anyone who loads the app; never put a secret here.',
  });

/**
 * Where an environment's web build is served. Every EAS Hosting deployment is immutable and reachable at its
 * own URL; an alias is a name that points at the newest one, and production is the one alias served at the
 * project's own subdomain and its domain.
 */
const WebTarget = Schema.Union([
  Schema.Literal("production").annotate({
    description: "Promote this environment's deployment to production, served at https://<subdomain>.expo.app and the domain.",
  }),
  Schema.Struct({
    alias: DnsLabel.annotate({ description: 'Alias served at https://<subdomain>--<alias>.expo.app, e.g. "staging".' }),
  }),
]);

const EnvironmentSchema = Schema.Struct({
  web: WebTarget,
  easEnvironment: EasEnvironment,
  variables: Variables,
  branch: Schema.OptionFromOptionalKey(Schema.NonEmptyString).annotate({
    description: 'Branch that deploys this environment in unified plan mode. Defaults to "main".',
  }),
});
export type EnvironmentConfig = Schema.Schema.Type<typeof EnvironmentSchema>;

/** An npm package's name, which is also its folder in node_modules, so it can't lead out of it. */
const NpmPackageName = Schema.NonEmptyString.check(Schema.isPattern(/^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/));

const PreviewSchema = Schema.Struct({
  easEnvironment: EasEnvironment,
  variables: Variables,
  client: Schema.OptionFromOptionalKey(
    NpmPackageName.annotate({
      description:
        'The dependency through which the app reaches its server, e.g. "@example/server-client", when the server publishes a client for each branch (as jive-abstract-backend-convex does). A preview is then built with the client of the branch of the same name, and so talks to that branch\'s server; with none for the branch, it is built with the installed dependency. Omit it when the app has no such client.',
    }),
  ),
});
export type PreviewConfig = Schema.Schema.Type<typeof PreviewSchema>;

export const NativePlatform = Schema.Literals(["android", "ios"]);
export type NativePlatform = Schema.Schema.Type<typeof NativePlatform>;

/** Default GitHub Actions runner per native platform for parallel device-audit matrix legs. */
export const DEFAULT_DEVICE_AUDIT_RUNNERS: Readonly<Record<NativePlatform, string>> = {
  android: "ubuntu-latest",
  ios: "macos-latest",
};

const NativeSchema = Schema.Struct({
  platforms: Schema.Array(NativePlatform).annotate({
    description:
      'Native apps to build and update for every environment, e.g. ["android"]. [] deploys the web app only. iOS needs an Apple Developer Program membership linked to the EAS project.',
  }),
  distribution: Schema.Literals(["internal", "store"]).annotate({
    description:
      '"internal" builds installable straight from an EAS link (an APK on Android; ad hoc on iOS, limited to registered devices). "store" builds for Google Play and the App Store, which submitting to needs those accounts.',
  }),
});
export type NativeConfig = Schema.Schema.Type<typeof NativeSchema>;

export function isValidDeviceAuditId(id: string): boolean {
  return id.length > 0 && id !== WEB_BUILD_TARGET && id !== BASE_BUILD_TARGET && !ARTIFACT_UNSAFE_PATTERN.test(id);
}

export const DeviceAuditTargetSchema = Schema.Struct({
  platform: NativePlatform.annotate({
    description: 'Native platform audited on this matrix leg ("android" or "ios").',
  }),
  runsOn: Schema.OptionFromOptionalKey(RunsOn).annotate({
    description: 'GitHub Actions runner for this device audit leg. Defaults to "ubuntu-latest" for android and "macos-latest" for ios.',
  }),
  requiredSecrets: Schema.OptionFromOptionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
    description: "Secrets needed by this device audit leg, if any. Defaults to [].",
  }),
});
export type DeviceAuditTargetConfig = Schema.Schema.Type<typeof DeviceAuditTargetSchema>;

const WebAuditSchema = Schema.Struct({
  runsOn: Schema.OptionFromOptionalKey(RunsOn).annotate({
    description: 'GitHub Actions runner for the primary "web" build and audit leg. Defaults to "ubuntu-latest".',
  }),
  requiredSecrets: Schema.OptionFromOptionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
    description: 'Secrets needed by the primary "web" build and audit leg, if any. Defaults to [].',
  }),
});
export type WebAuditConfig = Schema.Schema.Type<typeof WebAuditSchema>;

const DeviceAuditsRecord = Schema.Record(Schema.String, DeviceAuditTargetSchema)
  .check(
    Schema.makeFilter((devices: Readonly<Record<string, DeviceAuditTargetConfig>>) => {
      const rejected = Object.keys(devices).filter((id) => !isValidDeviceAuditId(id));
      return rejected.length === 0
        ? true
        : `${rejected.map((id) => `"${id}"`).join(", ")}: device audit target id must be non-empty, not "${WEB_BUILD_TARGET}" or "${BASE_BUILD_TARGET}", and contain no whitespace or artifact-unsafe characters (/ \\ : " < > | * ?)`;
    }),
  )
  .annotate({
    description:
      'Additional parallel device-audit matrix legs run alongside the primary "web" leg, keyed by target id (e.g. {"android": {"platform": "android"}, "ios": {"platform": "ios"}} or named device profiles like "android-pixel-8").',
  });

export const AuditsSchema = Schema.Struct({
  web: Schema.OptionFromOptionalKey(WebAuditSchema).annotate({
    description: 'Optional runner and secret overrides for the primary "web" build and audit leg.',
  }),
  devices: Schema.OptionFromOptionalKey(DeviceAuditsRecord).annotate({
    description: "Optional device-audit matrix legs run in parallel with the web leg.",
  }),
});
export type AuditsConfig = Schema.Schema.Type<typeof AuditsSchema>;

/** Everything this abstract owns in an extending package's manifest. */
export const AppExpoSchema = Schema.Struct({
  web: Schema.Struct({
    subdomain: DnsLabel.check(Schema.isMinLength(3)).annotate({
      description:
        "The EAS Hosting preview subdomain name: production is served at https://<subdomain>.expo.app. EAS reserves it on the first deploy and it can never be reused, even after the project is deleted.",
    }),
  }),
  domain: Schema.OptionFromNullOr(Hostname).annotate({
    description:
      "The app's domain, e.g. \"app.example.com\", or null. The production deploy registers it on the EAS project (a paid-plan feature) and reconciles the DNS records it needs through the organization's domain-host connector (domain-host.recordSet). With native platforms on, the build also makes it the apps' universal link (iOS) and App Link (Android) domain, and every web export serves the files that let the apps open its links and use its passkeys. null changes nothing: production stays at https://<subdomain>.expo.app.",
  }),
  native: NativeSchema,
  environments: Schema.Record(Schema.String, EnvironmentSchema).annotate({
    description:
      'Deployable environments keyed by name, e.g. {"Production": {...}}. In unified plan mode each environment deploys on its branch (default "main").',
  }),
  preview: Schema.OptionFromNullOr(PreviewSchema).annotate({
    description: 'Configuration for the "Preview" environment deployed for pull requests, or null to disable preview deployments.',
  }),
  audits: Schema.OptionFromOptionalKey(AuditsSchema).annotate({
    description:
      'Optional CI build and device-audit matrix configuration. Omit for a single "web" leg on ubuntu-latest, or add entries under "devices" to run parallel Android/iOS device-audit legs.',
  }),
});
export type AppExpoConfig = Schema.Schema.Type<typeof AppExpoSchema>;

/**
 * Rules that span `app-expo` fields (and transitional `cicd` when present), which no field-level check can see.
 * Returned as a message per broken rule so a manifest that breaks several is fixed in one pass.
 */
export function crossFieldErrors(maybeCicd: Option.Option<CicdConfig>, appExpo: AppExpoConfig): ReadonlyArray<string> {
  const errors: Array<string> = [];
  const configured = new Set(Object.keys(appExpo.environments));

  if (Option.isSome(maybeCicd)) {
    const cicd = maybeCicd.value;
    const deployed = new Set(Object.values(cicd.deploy.branches).flat());
    for (const name of deployed) {
      if (!configured.has(name)) errors.push(`cicd.deploy.branches deploys "${name}", which has no entry in jive.${ABSTRACT_KEY}.environments`);
    }
    for (const name of configured) {
      if (!deployed.has(name)) errors.push(`jive.${ABSTRACT_KEY}.environments has "${name}", which no branch in cicd.deploy.branches deploys`);
    }
    if (!Option.exists(Option.fromUndefinedOr(cicd.requiredSecrets), (secrets) => secrets.includes(EXPO_TOKEN_SECRET))) {
      errors.push(
        `cicd.requiredSecrets must include "${EXPO_TOKEN_SECRET}": every deploy runs EAS CLI, which authenticates with that access token (https://docs.expo.dev/accounts/programmatic-access/), and the pipeline only passes listed secrets to the hooks`,
      );
    }
    if (cicd.deploy.previews && Option.isNone(appExpo.preview)) {
      errors.push(`cicd.deploy.previews is true, so jive.${ABSTRACT_KEY}.preview must be set`);
    }
    if (!cicd.deploy.previews && Option.isSome(appExpo.preview)) {
      errors.push(`cicd.deploy.previews is false, so jive.${ABSTRACT_KEY}.preview must be null`);
    }
  }

  if (configured.has(PREVIEW_ENVIRONMENT)) {
    errors.push(`"${PREVIEW_ENVIRONMENT}" is the pull request environment; configure it under jive.${ABSTRACT_KEY}.preview`);
  }

  if (appExpo.native.platforms.length > 0) {
    for (const name of configured) {
      if (!CHANNEL_PATTERN.test(nativeChannel(name)))
        errors.push(`"${name}" cannot name an EAS Update channel: in lowercase it must match ${CHANNEL_PATTERN.source}`);
    }
    for (const [channel, names] of Map.groupBy(configured, nativeChannel)) {
      if (names.length > 1) errors.push(`${names.map((name) => `"${name}"`).join(", ")} would share the EAS Update channel "${channel}"`);
    }
  }

  const maybeDevices = Option.flatMap(appExpo.audits, (audits) => audits.devices);
  if (Option.isSome(maybeDevices)) {
    for (const [id, target] of Object.entries(maybeDevices.value)) {
      if (!appExpo.native.platforms.includes(target.platform)) {
        errors.push(`jive.${ABSTRACT_KEY}.audits.devices["${id}"] audits "${target.platform}", which is not in jive.${ABSTRACT_KEY}.native.platforms`);
      }
    }
  }

  const targets = Object.entries(appExpo.environments).map(([name, { web }]) => ({ name, web }));
  const production = targets.filter(({ web }) => web === "production").map(({ name }) => name);
  if (production.length > 1) {
    errors.push(`Only one environment can be served as production; ${production.map((name) => `"${name}"`).join(", ")} all are`);
  }
  if (production.length === 0 && Option.isSome(appExpo.domain)) {
    errors.push(`jive.${ABSTRACT_KEY}.domain serves production, so one environment must have "web": "production"`);
  }
  const aliased = targets.flatMap(({ name, web }) => (web === "production" ? [] : [{ name, alias: web.alias }]));
  for (const [alias, sharing] of Map.groupBy(aliased, ({ alias }) => alias)) {
    if (sharing.length > 1) errors.push(`Alias "${alias}" is used by ${sharing.map(({ name }) => `"${name}"`).join(", ")}; each environment needs its own`);
  }
  return errors;
}

export const PackageJsonSchema = makeJivePackageJsonSchema({ [ABSTRACT_KEY]: AppExpoSchema });
export type PackageJson = Schema.Schema.Type<typeof PackageJsonSchema>;

/** A preview's client must be a dependency of the app, since a branch without one of its own is built with that. */
export function previewClientErrors(packageJson: PackageJson): ReadonlyArray<string> {
  const maybeClient = Option.flatMap(packageJson.jive[ABSTRACT_KEY].preview, (preview) => preview.client);
  const isDependency = (name: string) => Option.exists(packageJson.dependencies, (dependencies) => Record.has(dependencies, name));
  return Option.toArray(Option.filter(maybeClient, (name) => !isDependency(name))).map(
    (name) => `jive.${ABSTRACT_KEY}.preview.client is "${name}", which is not in dependencies: a branch without a client of its own is previewed with that one`,
  );
}

/** The `jive` block, which transitional `jive:cicd:get-config` prints. */
export const JivePackageConfig = PackageJsonSchema.fields.jive;

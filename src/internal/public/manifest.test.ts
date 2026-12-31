import { describe, expect, test } from "bun:test";
import { Option, Record, Schema } from "effect";
import type { CicdConfig } from "jive-abstract-library";
import { EXAMPLE_CONFIG, exampleApp, examplePlanApp, packageJsonText } from "./example-app.test";
import { ABSTRACT_KEY, AppExpoSchema, PackageJsonSchema, crossFieldErrors, previewClientErrors, type AppExpoConfig, type EnvironmentConfig } from "./manifest";

/** The `app-expo` block as package.json holds it, each field as its JSON text, so a test can write a field's null. */
const FIELDS = {
  web: '{ "subdomain": "my-app" }',
  domain: "null",
  native: '{ "platforms": ["android"], "distribution": "internal" }',
  environments: "{}",
  preview: "null",
};
const decodeText = Schema.decodeUnknownSync(Schema.fromJsonString(AppExpoSchema));
const decode = (fields: Readonly<Record<string, string>>) =>
  decodeText(
    `{${Object.entries({ ...FIELDS, ...fields })
      .map(([name, text]) => `"${name}": ${text}`)
      .join(", ")}}`,
  );

describe("AppExpoSchema", () => {
  test("reads a null domain, null preview, and omitted audits as none", () => {
    expect(decode({})).toEqual({
      web: { subdomain: "my-app" },
      domain: Option.none(),
      native: { platforms: ["android"], distribution: "internal" },
      environments: {},
      preview: Option.none(),
      audits: Option.none(),
    });
  });

  test("decodes optional environment branch and audits configuration", () => {
    const decoded = decode({
      environments: '{ "Staging": { "web": { "alias": "staging" }, "easEnvironment": "preview", "variables": {}, "branch": "develop" } }',
      audits:
        '{ "web": { "runsOn": "ubuntu-24.04" }, "devices": { "android": { "platform": "android" }, "ios-iphone": { "platform": "ios", "runsOn": ["self-hosted", "macos"], "requiredSecrets": ["DEVICE_FARM_KEY"] } } }',
    });
    expect(Option.flatMap(Record.get(decoded.environments, "Staging"), (env) => env.branch)).toEqual(Option.some("develop"));
    expect(decoded.audits).toEqual(
      Option.some({
        web: Option.some({ runsOn: Option.some("ubuntu-24.04"), requiredSecrets: Option.none() }),
        devices: Option.some({
          android: { platform: "android", runsOn: Option.none(), requiredSecrets: Option.none() },
          "ios-iphone": {
            platform: "ios",
            runsOn: Option.some(["self-hosted", "macos"]),
            requiredSecrets: Option.some(["DEVICE_FARM_KEY"]),
          },
        }),
      }),
    );
  });

  test("rejects reserved or artifact-unsafe device audit target ids", () => {
    for (const badId of ["web", "base", "", "bad id", "android/pixel", "ios:16"]) {
      expect(() => decode({ audits: JSON.stringify({ devices: { [badId]: { platform: "android" } } }) })).toThrow();
    }
  });

  test("rejects a variable Expo would not inline, and takes those it would", () => {
    const environments = (name: string) => `{ "Production": { "web": "production", "easEnvironment": "production", "variables": { "${name}": "x" } } }`;
    expect(() => decode({ environments: environments("SERVER_URL") })).toThrow("only EXPO_PUBLIC_ variables are inlined into the app");
    expect(Object.keys(decode({ environments: environments("EXPO_PUBLIC_SERVER_URL") }).environments)).toEqual(["Production"]);
  });

  test("rejects a subdomain or alias EAS would rewrite", () => {
    expect(() => decode({ web: '{ "subdomain": "My_App" }' })).toThrow();
    expect(() => decode({ environments: '{ "Staging": { "web": { "alias": "Staging" }, "easEnvironment": "preview", "variables": {} } }' })).toThrow();
  });

  test("takes a domain only as a bare lowercase hostname", () => {
    expect(decode({ domain: '"app.example.com"' }).domain).toEqual(Option.some("app.example.com"));
    for (const domain of ["https://app.example.com", "app.example.com/", "App.Example.com", "localhost", "app.example.com:443", ""]) {
      expect(() => decode({ domain: JSON.stringify(domain) })).toThrow();
    }
  });

  test("rejects an EAS environment eas.json cannot name", () => {
    expect(() => decode({ environments: '{ "Production": { "web": "production", "easEnvironment": "staging", "variables": {} } }' })).toThrow();
  });
});

describe("PackageJsonSchema", () => {
  const decodePackage = Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema));

  test("accepts a migrated plan-mode manifest without jive.cicd or get-config", () => {
    const text = packageJsonText(examplePlanApp(EXAMPLE_CONFIG));
    expect(text).not.toContain('"cicd"');
    expect(text).not.toContain("jive:cicd:get-config");
    expect(text).toContain("jive:cicd:build:plan");
    expect(decodePackage(text).jive.cicd).toEqual(Option.none());
  });

  test("a preview's client may be left out, and is an npm package's name among the app's dependencies", () => {
    const appWith = (client: string, dependencies: Readonly<Record<string, string>>) => {
      const maybePreview = Option.map(EXAMPLE_CONFIG.preview, (settings) => ({ ...settings, client: Option.some(client) }));
      return decodePackage(packageJsonText({ ...examplePlanApp({ ...EXAMPLE_CONFIG, preview: maybePreview }), dependencies: Option.some(dependencies) }));
    };
    expect(previewClientErrors(decodePackage(packageJsonText(examplePlanApp(EXAMPLE_CONFIG))))).toEqual([]);
    expect(previewClientErrors(appWith("@example/server-client", { "@example/server-client": "1.3.0" }))).toEqual([]);
    expect(previewClientErrors(appWith("@example/server-client", { expo: "58.0.0" }))).toEqual([
      'jive.app-expo.preview.client is "@example/server-client", which is not in dependencies: a branch without a client of its own is previewed with that one',
    ]);
  });

  test("a preview's client is no path, tag, version or address", () => {
    const named = (client: string) => () => {
      const preview = JSON.stringify({ easEnvironment: "preview", variables: {}, client });
      return Schema.decodeUnknownSync(Schema.fromJsonString(AppExpoSchema))(
        `{ "web": { "subdomain": "my-app" }, "domain": null, "native": { "platforms": [], "distribution": "internal" }, "environments": {}, "preview": ${preview} }`,
      );
    };
    expect(named("@example/server-client")).not.toThrow();
    for (const client of ["", "..", "../x", "@example/..", "@example/x/../../y", "x@latest", "@example/x@1.0.0", "https://evil.example/x.tgz", "npm:x"]) {
      expect(named(client)).toThrow();
    }
  });

  test("still accepts a legacy manifest with jive.cicd and get-config", () => {
    const text = packageJsonText(exampleApp(EXAMPLE_CONFIG));
    expect(Option.isSome(decodePackage(text).jive.cicd)).toBe(true);
  });
});

describe("crossFieldErrors", () => {
  const production: EnvironmentConfig = { web: "production", easEnvironment: "production", variables: {}, branch: Option.none() };
  const aliased = (alias: string): EnvironmentConfig => ({ ...production, web: { alias } });

  const cicd = Option.getOrThrow(exampleApp(EXAMPLE_CONFIG).jive.cicd);
  const deploying = (...environments: readonly [string, ...ReadonlyArray<string>]): Option.Option<CicdConfig> =>
    Option.some({
      ...cicd,
      deploy: { ...cicd.deploy, branches: { main: environments }, previews: false },
    });
  const ANDROID: AppExpoConfig = { ...EXAMPLE_CONFIG, native: { platforms: ["android"], distribution: "internal" }, preview: Option.none() };
  const configuring = (environments: AppExpoConfig["environments"]): AppExpoConfig => ({ ...ANDROID, environments });
  const PRODUCTION = configuring({ Production: production });

  test("accepts a migrated manifest without jive.cicd", () => {
    expect(crossFieldErrors(Option.none(), PRODUCTION)).toEqual([]);
  });

  test("rejects device audit targets whose platform is not enabled in native.platforms", () => {
    const withIosAudit: AppExpoConfig = {
      ...PRODUCTION,
      audits: Option.some({
        web: Option.none(),
        devices: Option.some({
          android: { platform: "android", runsOn: Option.none(), requiredSecrets: Option.none() },
          "ios-iphone": { platform: "ios", runsOn: Option.none(), requiredSecrets: Option.none() },
        }),
      }),
    };
    expect(crossFieldErrors(Option.none(), withIosAudit)).toEqual([
      'jive.app-expo.audits.devices["ios-iphone"] audits "ios", which is not in jive.app-expo.native.platforms',
    ]);
    expect(crossFieldErrors(Option.none(), { ...withIosAudit, native: { platforms: ["android", "ios"], distribution: "internal" } })).toEqual([]);
  });

  test("accepts a manifest whose environments match its branches", () => {
    expect(crossFieldErrors(deploying("Production"), PRODUCTION)).toEqual([]);
  });

  test("names every environment deployed but not configured, and configured but not deployed", () => {
    expect(crossFieldErrors(deploying("Production", "Staging"), configuring({ Production: production, Old: aliased("old") }))).toEqual([
      'cicd.deploy.branches deploys "Staging", which has no entry in jive.app-expo.environments',
      'jive.app-expo.environments has "Old", which no branch in cicd.deploy.branches deploys',
    ]);
  });

  test("requires the preview block exactly when previews are on", () => {
    const prodCicd = Option.getOrThrow(deploying("Production"));
    expect(crossFieldErrors(Option.some({ ...prodCicd, deploy: { ...prodCicd.deploy, previews: true } }), PRODUCTION)).toEqual([
      "cicd.deploy.previews is true, so jive.app-expo.preview must be set",
    ]);
    expect(crossFieldErrors(Option.some(prodCicd), { ...PRODUCTION, preview: EXAMPLE_CONFIG.preview })).toEqual([
      "cicd.deploy.previews is false, so jive.app-expo.preview must be null",
    ]);
  });

  test("requires a production environment for the domain to serve", () => {
    const onDomain = (config: AppExpoConfig): AppExpoConfig => ({ ...config, domain: Option.some("app.example.com") });
    expect(crossFieldErrors(deploying("Staging"), onDomain(configuring({ Staging: aliased("staging") })))).toEqual([
      'jive.app-expo.domain serves production, so one environment must have "web": "production"',
    ]);
    expect(crossFieldErrors(deploying("Production"), onDomain(PRODUCTION))).toEqual([]);
    expect(crossFieldErrors(Option.none(), onDomain(configuring({ Staging: aliased("staging") })))).toEqual([
      'jive.app-expo.domain serves production, so one environment must have "web": "production"',
    ]);
  });

  test("allows one production environment and one environment per alias", () => {
    expect(crossFieldErrors(deploying("A", "B", "C", "D"), configuring({ A: production, B: production, C: aliased("same"), D: aliased("same") }))).toEqual([
      'Only one environment can be served as production; "A", "B" all are',
      'Alias "same" is used by "C", "D"; each environment needs its own',
    ]);
  });

  test("requires the Expo token among the secrets the pipeline passes to the hooks when jive.cicd is present", () => {
    const prodCicd = Option.getOrThrow(deploying("Production"));
    expect(crossFieldErrors(Option.some({ ...prodCicd, requiredSecrets: ["NPM_TOKEN"] }), PRODUCTION).join("\n")).toContain(
      'cicd.requiredSecrets must include "EXPO_TOKEN"',
    );
  });

  test("rejects environments that share a native channel or cannot name one, for an app with native platforms", () => {
    const sharing = configuring({ Staging: aliased("a"), staging: aliased("b"), "My Env": aliased("c") });
    expect(crossFieldErrors(deploying("Staging", "staging", "My Env"), sharing)).toEqual([
      '"My Env" cannot name an EAS Update channel: in lowercase it must match ^[a-z\\d][a-z\\d._-]*$',
      '"Staging", "staging" would share the EAS Update channel "staging"',
    ]);
    expect(crossFieldErrors(deploying("Staging", "staging", "My Env"), { ...sharing, native: EXAMPLE_CONFIG.native })).toEqual([]);
  });
});

test("the rendered package.schema.json describes each environment's fields, so the editor checks them as they are typed", () => {
  const { schema } = Schema.toJsonSchemaDocument(PackageJsonSchema);
  expect(schema).toMatchObject({
    properties: {
      jive: {
        properties: {
          [ABSTRACT_KEY]: {
            properties: {
              environments: {
                additionalProperties: {
                  required: ["web", "easEnvironment", "variables"],
                  properties: { variables: { propertyNames: { pattern: "^EXPO_PUBLIC_[A-Z0-9_]+$" } } },
                },
              },
            },
          },
        },
      },
    },
  });
});

import { describe, expect, test } from "bun:test";
import { Option, Schema } from "effect";
import type { CicdConfig } from "jive-abstract-library";
import { EXAMPLE_CONFIG, exampleApp } from "./example-app.test";
import { ABSTRACT_KEY, AppExpoSchema, PackageJsonSchema, crossFieldErrors, type AppExpoConfig, type EnvironmentConfig } from "./manifest";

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
  test("reads a null domain and preview as none", () => {
    expect(decode({})).toEqual({
      web: { subdomain: "my-app" },
      domain: Option.none(),
      native: { platforms: ["android"], distribution: "internal" },
      environments: {},
      preview: Option.none(),
    });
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

describe("crossFieldErrors", () => {
  const production: EnvironmentConfig = { web: "production", easEnvironment: "production", variables: {} };
  const aliased = (alias: string): EnvironmentConfig => ({ ...production, web: { alias } });

  const { cicd } = exampleApp(EXAMPLE_CONFIG).jive;
  const deploying = (...environments: readonly [string, ...ReadonlyArray<string>]): CicdConfig => ({
    ...cicd,
    deploy: { ...cicd.deploy, branches: { main: environments }, previews: false },
  });
  const ANDROID: AppExpoConfig = { ...EXAMPLE_CONFIG, native: { platforms: ["android"], distribution: "internal" }, preview: Option.none() };
  const configuring = (environments: AppExpoConfig["environments"]): AppExpoConfig => ({ ...ANDROID, environments });
  const PRODUCTION = configuring({ Production: production });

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
    const production = deploying("Production");
    expect(crossFieldErrors({ ...production, deploy: { ...production.deploy, previews: true } }, PRODUCTION)).toEqual([
      "cicd.deploy.previews is true, so jive.app-expo.preview must be set",
    ]);
    expect(crossFieldErrors(production, { ...PRODUCTION, preview: EXAMPLE_CONFIG.preview })).toEqual([
      "cicd.deploy.previews is false, so jive.app-expo.preview must be null",
    ]);
  });

  test("requires a production environment for the domain to serve", () => {
    const onDomain = (config: AppExpoConfig): AppExpoConfig => ({ ...config, domain: Option.some("app.example.com") });
    expect(crossFieldErrors(deploying("Staging"), onDomain(configuring({ Staging: aliased("staging") })))).toEqual([
      'jive.app-expo.domain serves production, so one environment must have "web": "production"',
    ]);
    expect(crossFieldErrors(deploying("Production"), onDomain(PRODUCTION))).toEqual([]);
  });

  test("allows one production environment and one environment per alias", () => {
    expect(crossFieldErrors(deploying("A", "B", "C", "D"), configuring({ A: production, B: production, C: aliased("same"), D: aliased("same") }))).toEqual([
      'Only one environment can be served as production; "A", "B" all are',
      'Alias "same" is used by "C", "D"; each environment needs its own',
    ]);
  });

  test("requires the Expo token among the secrets the pipeline passes to the hooks", () => {
    expect(crossFieldErrors({ ...deploying("Production"), requiredSecrets: ["NPM_TOKEN"] }, PRODUCTION).join("\n")).toContain(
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

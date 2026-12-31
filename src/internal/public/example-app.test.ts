import { Option, Schema } from "effect";
import { ABSTRACT_KEY, PackageJsonSchema, type AppExpoConfig, type PackageJson } from "./manifest";

/**
 * The package.json of an app that extends this abstract, for the tests to spread and change what they are about.
 *
 * This file holds no test. The build leaves only `.test.ts` files out of the published package, hence its name.
 */

/** Deploys the web app only, to Staging, Production and a preview per pull request, with no domain. */
export const EXAMPLE_CONFIG: AppExpoConfig = {
  web: { subdomain: "my-app" },
  domain: Option.none(),
  native: { platforms: [], distribution: "internal" },
  environments: {
    Staging: { web: { alias: "staging" }, easEnvironment: "preview", variables: { EXPO_PUBLIC_LABEL: "Staging" }, branch: Option.none() },
    Production: { web: "production", easEnvironment: "production", variables: { EXPO_PUBLIC_LABEL: "Production" }, branch: Option.none() },
  },
  preview: Option.some({ easEnvironment: "preview", variables: { EXPO_PUBLIC_LABEL: "Preview" }, client: Option.none() }),
  audits: Option.none(),
};

/** A transitional app whose `jive["app-expo"]` block is `config` and still carries `jive.cicd` + `get-config`. */
export function exampleApp(config: AppExpoConfig): PackageJson {
  return {
    $schema: "./package.schema.json",
    name: "my-app",
    version: "1.0.0",
    license: "MIT",
    description: Option.none(),
    type: Option.none(),
    private: Option.none(),
    scripts: {
      "jive:cicd:get-config": "jive-app-expo cicd get-config",
      "jive:cicd:build": "jive-app-expo cicd build",
      "jive:cicd:audit": "jive-app-expo cicd audit",
      "jive:cicd:deploy:plan": "jive-app-expo cicd deploy-plan",
      "jive:cicd:upload-artifacts": "jive-app-expo cicd upload-artifacts",
      "jive:cicd:deploy": "jive-app-expo cicd deploy",
    },
    dependencies: Option.none(),
    devDependencies: Option.none(),
    peerDependencies: Option.none(),
    peerDependenciesMeta: Option.none(),
    publishConfig: Option.none(),
    jive: {
      cicd: Option.some({
        deploy: { verb: "Deploy to", branches: { main: ["Staging", "Production"] }, previews: true, sequentially: true },
        runsOnPullRequests: true,
        runsOn: "ubuntu-latest",
        requiredSecrets: ["EXPO_TOKEN"],
      }),
      [ABSTRACT_KEY]: config,
    },
  };
}

/** A migrated plan-mode app whose `jive["app-expo"]` block is `config`, with `jive:cicd:build:plan` and no `jive.cicd`. */
export function examplePlanApp(config: AppExpoConfig): PackageJson {
  return {
    $schema: "./package.schema.json",
    name: "my-app",
    version: "1.0.0",
    license: "MIT",
    description: Option.none(),
    type: Option.none(),
    private: Option.none(),
    scripts: {
      "jive:cicd:build:plan": "jive-app-expo cicd build-plan",
      "jive:cicd:build": "jive-app-expo cicd build",
      "jive:cicd:audit": "jive-app-expo cicd audit",
      "jive:cicd:deploy:plan": "jive-app-expo cicd deploy-plan",
      "jive:cicd:upload-artifacts": "jive-app-expo cicd upload-artifacts",
      "jive:cicd:deploy": "jive-app-expo cicd deploy",
    },
    dependencies: Option.none(),
    devDependencies: Option.none(),
    peerDependencies: Option.none(),
    peerDependenciesMeta: Option.none(),
    publishConfig: Option.none(),
    jive: {
      cicd: Option.none(),
      [ABSTRACT_KEY]: config,
    },
  };
}

/** The text of the app's package.json file. */
export const packageJsonText = Schema.encodeSync(Schema.fromJsonString(PackageJsonSchema));

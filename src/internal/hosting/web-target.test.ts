import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import type { PipelineContext } from "jive-abstract-library";
import { EXAMPLE_CONFIG } from "../public/example-app.test";
import type { AppExpoConfig } from "../public/manifest";
import { Promotion, deployableEnvironments, deploymentId, environmentSettings, planWebDeployment } from "./web-target";

const WITHOUT_PREVIEW: AppExpoConfig = { ...EXAMPLE_CONFIG, preview: Option.none() };

const sha = "1A2B3C4D5E6F708192a3b4c5d6e7f80912345678";
const pullRequest: PipelineContext = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "app" },
  sourceBranch: "feature/x",
  sourceCommitSha: sha,
  event: { type: "PULL_REQUEST", id: "42", destinationBranch: "main" },
};
const manualRun: PipelineContext = { ...pullRequest, sourceBranch: "Feature/Some_Thing", event: { type: "DIRECT_WORKFLOW_RUN" } };

describe("planWebDeployment", () => {
  const plan = (environment: string, context: PipelineContext = pullRequest, config: AppExpoConfig = EXAMPLE_CONFIG) =>
    planWebDeployment({ config, environment, context });

  test("production is promoted and served at the project's own subdomain", () => {
    expect(plan("Production")).toEqual(
      Option.some({
        id: "production-1a2b3c4d",
        promotion: Promotion.Production(),
        url: "https://my-app.expo.app/",
      }),
    );
  });

  test("production is served at the domain once one is configured", () => {
    const maybePlan = plan("Production", pullRequest, { ...EXAMPLE_CONFIG, domain: Option.some("example.com") });
    expect(Option.getOrThrow(maybePlan).url).toBe("https://example.com/");
  });

  test("an aliased environment is served at <subdomain>--<alias>", () => {
    expect(plan("Staging")).toEqual(
      Option.some({
        id: "alias-staging-1a2b3c4d",
        promotion: Promotion.Alias({ alias: "staging" }),
        url: "https://my-app--staging.expo.app/",
      }),
    );
  });

  test("a pull request preview is its own deployment per commit, with no alias", () => {
    expect(plan("Preview")).toEqual(
      Option.some({
        id: "pr-42-1a2b3c4d",
        promotion: Promotion.None(),
        url: "https://my-app--pr-42-1a2b3c4d.expo.app/",
      }),
    );
  });

  test("a manual run's preview is named after its branch, as a DNS label", () => {
    expect(Option.getOrThrow(plan("Preview", manualRun)).id).toBe("branch-feature-some-thing-1a2b3c4d");
  });

  test("an id is cut so the whole <subdomain>--<id> host label stays within 63 characters", () => {
    const subdomain = "a-fairly-long-subdomain";
    const id = deploymentId({ source: `branch-${"x".repeat(200)}`, context: manualRun, subdomain });
    expect(`${subdomain}--${id}`.length).toBeLessThanOrEqual(63);
    expect(id.endsWith("-1a2b3c4d")).toBe(true);
  });

  test("an environment the package does not configure has no plan", () => {
    expect(plan("Elsewhere")).toEqual(Option.none());
    expect(plan("Preview", pullRequest, WITHOUT_PREVIEW)).toEqual(Option.none());
  });
});

describe("deployableEnvironments", () => {
  test("lists configured environments, then Preview only when previews are configured", () => {
    expect(deployableEnvironments(EXAMPLE_CONFIG).map(({ name }) => name)).toEqual(["Staging", "Production", "Preview"]);
    expect(deployableEnvironments(WITHOUT_PREVIEW).map(({ name }) => name)).toEqual(["Staging", "Production"]);
  });

  test("each has its own settings, and an environment the package lacks has none", () => {
    expect(environmentSettings(EXAMPLE_CONFIG, "Preview")).toEqual(Option.some({ easEnvironment: "preview", variables: { EXPO_PUBLIC_LABEL: "Preview" } }));
    expect(environmentSettings(WITHOUT_PREVIEW, "Preview")).toEqual(Option.none());
  });
});

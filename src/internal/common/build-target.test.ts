import { describe, expect, test } from "bun:test";
import { Effect, Option, Schema } from "effect";
import { BuildPlan, UnifiedDeployPlan, type CicdConfig, type PipelineContext } from "jive-abstract-library";
import { EXAMPLE_CONFIG, exampleApp } from "../public/example-app.test";
import type { AppExpoConfig } from "../public/manifest";
import { ExpoBuildTarget, computeExpoBuildPlan, computeUnifiedExpoDeployPlan, deviceAuditTargetIdsByPlatform, resolveBuildTarget } from "./build-target";

const SHA = "1a2b3c4d5e6f708192a3b4c5d6e7f80912345678";

const contextFor = (sourceBranch: string, event: PipelineContext["event"]): PipelineContext => ({
  provider: "Github",
  repository: { owner: "jive-sh", name: "example-app" },
  sourceBranch,
  sourceCommitSha: SHA,
  event,
});

const validateBuildPlan = Schema.encodeUnknownSync(BuildPlan, { onExcessProperty: "error" });
const validateUnifiedDeployPlan = Schema.encodeUnknownSync(UnifiedDeployPlan, { onExcessProperty: "error" });

describe("computeExpoBuildPlan", () => {
  test("plans a single web leg and assemble runner for a web-only app", () => {
    const plan = computeExpoBuildPlan({
      config: EXAMPLE_CONFIG,
      maybeCicd: Option.none(),
      maybeContext: Option.some(contextFor("main", { type: "COMMIT" })),
    });
    expect(validateBuildPlan(plan)).toEqual({
      tasks: [{ id: "web", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
      assemble: { runsOn: "ubuntu-latest", requiredSecrets: [] },
    });
  });

  test("plans parallel web and multi-device audit matrix legs with platform-appropriate default runners", () => {
    const multiDevice: AppExpoConfig = {
      ...EXAMPLE_CONFIG,
      native: { platforms: ["android", "ios"], distribution: "internal" },
      audits: Option.some({
        web: Option.some({ runsOn: Option.some("ubuntu-24.04"), requiredSecrets: Option.some(["WEB_AUDIT_KEY"]) }),
        devices: Option.some({
          android: { platform: "android", runsOn: Option.none(), requiredSecrets: Option.none() },
          ios: { platform: "ios", runsOn: Option.none(), requiredSecrets: Option.none() },
          "android-pixel-8": {
            platform: "android",
            runsOn: Option.some(["self-hosted", "android", "pixel-8"]),
            requiredSecrets: Option.some(["DEVICE_TOKEN"]),
          },
        }),
      }),
    };
    const plan = computeExpoBuildPlan({
      config: multiDevice,
      maybeCicd: Option.none(),
      maybeContext: Option.some(contextFor("feature", { type: "PULL_REQUEST", id: "12", destinationBranch: "main" })),
    });
    expect(validateBuildPlan(plan)).toEqual({
      tasks: [
        { id: "web", runsOn: "ubuntu-24.04", requiredSecrets: ["WEB_AUDIT_KEY"] },
        { id: "android", runsOn: "ubuntu-latest", requiredSecrets: [] },
        { id: "ios", runsOn: "macos-latest", requiredSecrets: [] },
        { id: "android-pixel-8", runsOn: ["self-hosted", "android", "pixel-8"], requiredSecrets: ["DEVICE_TOKEN"] },
      ],
      ordering: "parallel",
      assemble: { runsOn: "ubuntu-latest", requiredSecrets: [] },
    });
  });

  test("skips pull requests when transitional jive.cicd disables runsOnPullRequests", () => {
    const cicd: CicdConfig = {
      ...Option.getOrThrow(exampleApp(EXAMPLE_CONFIG).jive.cicd),
      runsOnPullRequests: false,
      runsOn: "ubuntu-24.04",
    };
    const prPlan = computeExpoBuildPlan({
      config: EXAMPLE_CONFIG,
      maybeCicd: Option.some(cicd),
      maybeContext: Option.some(contextFor("feature", { type: "PULL_REQUEST", id: "7", destinationBranch: "main" })),
    });
    expect(validateBuildPlan(prPlan)).toEqual({ tasks: [], ordering: "parallel" });

    const commitPlan = computeExpoBuildPlan({
      config: EXAMPLE_CONFIG,
      maybeCicd: Option.some(cicd),
      maybeContext: Option.some(contextFor("main", { type: "COMMIT" })),
    });
    expect(validateBuildPlan(commitPlan)).toEqual({
      tasks: [{ id: "web", runsOn: "ubuntu-24.04", requiredSecrets: [] }],
      ordering: "parallel",
      assemble: { runsOn: "ubuntu-24.04", requiredSecrets: [] },
    });
  });
});

describe("resolveBuildTarget", () => {
  const nativeWithDevices: AppExpoConfig = {
    ...EXAMPLE_CONFIG,
    native: { platforms: ["android", "ios"], distribution: "internal" },
    audits: Option.some({
      web: Option.none(),
      devices: Option.some({
        "android-pixel": { platform: "android", runsOn: Option.none(), requiredSecrets: Option.none() },
        ios: { platform: "ios", runsOn: Option.none(), requiredSecrets: Option.none() },
      }),
    }),
  };

  test("resolves unset, web, base, named device targets, and configured native platforms", () => {
    expect(Effect.runSync(resolveBuildTarget(nativeWithDevices, Option.none()))).toEqual(ExpoBuildTarget.Local());
    expect(Effect.runSync(resolveBuildTarget(nativeWithDevices, Option.some("   ")))).toEqual(ExpoBuildTarget.Local());
    expect(Effect.runSync(resolveBuildTarget(nativeWithDevices, Option.some("web")))).toEqual(ExpoBuildTarget.Web());
    expect(Effect.runSync(resolveBuildTarget(nativeWithDevices, Option.some("base")))).toEqual(ExpoBuildTarget.Base());
    expect(Effect.runSync(resolveBuildTarget(nativeWithDevices, Option.some("android-pixel")))).toEqual(
      ExpoBuildTarget.Device({ id: "android-pixel", platform: "android" }),
    );
    expect(Effect.runSync(resolveBuildTarget(nativeWithDevices, Option.some("ios")))).toEqual(ExpoBuildTarget.Device({ id: "ios", platform: "ios" }));
    expect(Effect.runSync(resolveBuildTarget(nativeWithDevices, Option.some("android")))).toEqual(
      ExpoBuildTarget.Device({ id: "android", platform: "android" }),
    );
  });

  test("maps dedicated device audit target ids by platform", () => {
    const byPlatform = deviceAuditTargetIdsByPlatform(nativeWithDevices);
    expect(Option.fromUndefinedOr(byPlatform.get("android"))).toEqual(Option.some(["android-pixel"]));
    expect(Option.fromUndefinedOr(byPlatform.get("ios"))).toEqual(Option.some(["ios"]));
  });

  test("fails with valid targets when JIVE_BUILD_TARGET is unknown or unconfigured", () => {
    expect(() => Effect.runSync(resolveBuildTarget(EXAMPLE_CONFIG, Option.some("ios")))).toThrow('Unknown JIVE_BUILD_TARGET "ios". Expected one of: web, base');
    expect(() => Effect.runSync(resolveBuildTarget(nativeWithDevices, Option.some("banana")))).toThrow(
      'Unknown JIVE_BUILD_TARGET "banana". Expected one of: web, base, android-pixel, ios, android',
    );
  });
});

describe("computeUnifiedExpoDeployPlan", () => {
  const onDomain: AppExpoConfig = {
    ...EXAMPLE_CONFIG,
    domain: Option.some("app.example.com"),
  };

  test("schedules Staging and Production sequentially on main COMMIT with EXPO_TOKEN", () => {
    const plan = Effect.runSync(
      computeUnifiedExpoDeployPlan({
        config: onDomain,
        maybeCicd: Option.none(),
        context: contextFor("main", { type: "COMMIT" }),
      }),
    );
    expect(validateUnifiedDeployPlan(plan)).toEqual({
      tasks: [
        {
          name: "Deploy Staging",
          environment: "Staging",
          url: "https://my-app--staging.expo.app/",
          runsOn: "ubuntu-latest",
          requiredSecrets: ["EXPO_TOKEN"],
        },
        {
          name: "Deploy Production",
          environment: "Production",
          url: "https://app.example.com/",
          runsOn: "ubuntu-latest",
          requiredSecrets: ["EXPO_TOKEN"],
        },
      ],
      ordering: "sequential",
    });
  });

  test("schedules Deploy Preview on pull requests when preview is configured, and skips when null", () => {
    const prContext = contextFor("feature/login", { type: "PULL_REQUEST", id: "42", destinationBranch: "main" });
    const withPreview = Effect.runSync(
      computeUnifiedExpoDeployPlan({
        config: EXAMPLE_CONFIG,
        maybeCicd: Option.none(),
        context: prContext,
      }),
    );
    expect(validateUnifiedDeployPlan(withPreview)).toEqual({
      tasks: [
        {
          name: "Deploy Preview",
          environment: "Preview",
          url: "https://my-app--pr-42-1a2b3c4d.expo.app/",
          runsOn: "ubuntu-latest",
          requiredSecrets: ["EXPO_TOKEN"],
        },
      ],
      ordering: "sequential",
    });

    const withoutPreview = Effect.runSync(
      computeUnifiedExpoDeployPlan({
        config: { ...EXAMPLE_CONFIG, preview: Option.none() },
        maybeCicd: Option.none(),
        context: prContext,
      }),
    );
    expect(validateUnifiedDeployPlan(withoutPreview)).toEqual({ tasks: [], ordering: "sequential" });
  });

  test("skips non-main branch commits and deploys Preview on manual workflow dispatch of unmapped branches", () => {
    const featureCommit = Effect.runSync(
      computeUnifiedExpoDeployPlan({
        config: EXAMPLE_CONFIG,
        maybeCicd: Option.none(),
        context: contextFor("feature/foo", { type: "COMMIT" }),
      }),
    );
    expect(validateUnifiedDeployPlan(featureCommit)).toEqual({ tasks: [], ordering: "sequential" });

    const featureDispatch = Effect.runSync(
      computeUnifiedExpoDeployPlan({
        config: EXAMPLE_CONFIG,
        maybeCicd: Option.none(),
        context: contextFor("feature/foo", { type: "DIRECT_WORKFLOW_RUN" }),
      }),
    );
    expect(validateUnifiedDeployPlan(featureDispatch)).toEqual({
      tasks: [
        {
          name: "Deploy Preview",
          environment: "Preview",
          url: "https://my-app--branch-feature-foo-1a2b3c4d.expo.app/",
          runsOn: "ubuntu-latest",
          requiredSecrets: ["EXPO_TOKEN"],
        },
      ],
      ordering: "sequential",
    });
  });

  test("supports per-environment branch overrides without jive.cicd", () => {
    const multiBranch: AppExpoConfig = {
      ...EXAMPLE_CONFIG,
      environments: {
        Staging: { web: { alias: "staging" }, easEnvironment: "preview", variables: {}, branch: Option.some("develop") },
        Production: { web: "production", easEnvironment: "production", variables: {}, branch: Option.none() },
      },
    };
    const developPlan = Effect.runSync(
      computeUnifiedExpoDeployPlan({
        config: multiBranch,
        maybeCicd: Option.none(),
        context: contextFor("develop", { type: "COMMIT" }),
      }),
    );
    expect(developPlan.tasks.map((task) => task.environment)).toEqual(["Staging"]);

    const mainPlan = Effect.runSync(
      computeUnifiedExpoDeployPlan({
        config: multiBranch,
        maybeCicd: Option.none(),
        context: contextFor("main", { type: "COMMIT" }),
      }),
    );
    expect(mainPlan.tasks.map((task) => task.environment)).toEqual(["Production"]);
  });

  test("honors transitional jive.cicd ordering, verb, runner, and secrets when present", () => {
    const cicd: CicdConfig = {
      ...Option.getOrThrow(exampleApp(EXAMPLE_CONFIG).jive.cicd),
      deploy: { verb: "Ship", branches: { main: ["Staging", "Production"] }, previews: true, sequentially: false },
      runsOn: "ubuntu-24.04",
      requiredSecrets: ["EXPO_TOKEN", "EXTRA_SECRET"],
    };
    const plan = Effect.runSync(
      computeUnifiedExpoDeployPlan({
        config: EXAMPLE_CONFIG,
        maybeCicd: Option.some(cicd),
        context: contextFor("main", { type: "COMMIT" }),
      }),
    );
    expect(validateUnifiedDeployPlan(plan)).toEqual({
      tasks: [
        {
          name: "Ship Staging",
          environment: "Staging",
          url: "https://my-app--staging.expo.app/",
          runsOn: "ubuntu-24.04",
          requiredSecrets: ["EXPO_TOKEN", "EXTRA_SECRET"],
        },
        {
          name: "Ship Production",
          environment: "Production",
          url: "https://my-app.expo.app/",
          runsOn: "ubuntu-24.04",
          requiredSecrets: ["EXPO_TOKEN", "EXTRA_SECRET"],
        },
      ],
      ordering: "parallel",
    });
  });
});

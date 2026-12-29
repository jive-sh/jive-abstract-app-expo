import { Data, Effect, Option, Record, pipe } from "effect";
import type { BuildPlan, BuildPlanTask, CicdConfig, PipelineContext, UnifiedDeployPlan, UnifiedDeployPlanTask } from "jive-abstract-library";
import { planWebDeployment } from "../hosting/web-target";
import {
  BASE_BUILD_TARGET,
  DEFAULT_BUILD_RUNNER,
  DEFAULT_DEPLOY_BRANCH,
  DEFAULT_DEVICE_AUDIT_RUNNERS,
  EXPO_TOKEN_SECRET,
  PREVIEW_ENVIRONMENT,
  WEB_BUILD_TARGET,
  type AppExpoConfig,
  type DeviceAuditTargetConfig,
  type NativePlatform,
} from "../public/manifest";

export const BUILD_TARGET_ENV_VAR_NAME = "JIVE_BUILD_TARGET";
export const DEPLOY_ENVIRONMENT_ENV_VAR_NAME = "JIVE_DEPLOY_ENVIRONMENT";

export type ExpoBuildTarget = Data.TaggedEnum<{
  /** `JIVE_BUILD_TARGET` is unset: local dev or legacy single-job CI (full build & full audit). */
  Local: {};
  /** `JIVE_BUILD_TARGET=web`: primary web build & audit leg (plus any native platform without its own device leg). */
  Web: {};
  /** `JIVE_BUILD_TARGET=base`: post-matrix `assemble` job (preserves downloaded `dist/web/` without wiping). */
  Base: {};
  /** `JIVE_BUILD_TARGET=<id>`: dedicated device-audit leg running Maestro flows for `platform`. */
  Device: { readonly id: string; readonly platform: NativePlatform };
}>;
export const ExpoBuildTarget = Data.taggedEnum<ExpoBuildTarget>();

export interface ConfiguredDeviceAudit {
  readonly id: string;
  readonly target: DeviceAuditTargetConfig;
}

/** Configured device-audit legs from `jive["app-expo"].audits.devices`, in declared order. */
export function configuredDeviceAudits(config: AppExpoConfig): ReadonlyArray<ConfiguredDeviceAudit> {
  return Option.match(
    Option.flatMap(config.audits, (audits) => audits.devices),
    {
      onNone: () => [],
      onSome: (devices) => Object.entries(devices).map(([id, target]) => ({ id, target })),
    },
  );
}

/** Native platforms covered by at least one dedicated device-audit leg in `jive["app-expo"].audits.devices`. */
export function deviceAuditTargetIdsByPlatform(config: AppExpoConfig): ReadonlyMap<NativePlatform, ReadonlyArray<string>> {
  const byPlatform = new Map<NativePlatform, Array<string>>();
  for (const { id, target } of configuredDeviceAudits(config)) {
    const maybeExisting = Option.fromUndefinedOr(byPlatform.get(target.platform));
    if (Option.isSome(maybeExisting)) {
      maybeExisting.value.push(id);
    } else {
      byPlatform.set(target.platform, [id]);
    }
  }
  return byPlatform;
}

function isNativePlatform(value: string): value is NativePlatform {
  return value === "android" || value === "ios";
}

/** Resolves `JIVE_BUILD_TARGET` against this app's configured targets, failing on unknown targets. */
export function resolveBuildTarget(config: AppExpoConfig, maybeRawTarget: Option.Option<string>): Effect.Effect<ExpoBuildTarget, string> {
  const maybeTarget = pipe(
    maybeRawTarget,
    Option.map((value) => value.trim()),
    Option.filter((value) => value.length > 0),
  );
  if (Option.isNone(maybeTarget)) return Effect.succeed(ExpoBuildTarget.Local());
  const target = maybeTarget.value;
  if (target === WEB_BUILD_TARGET) return Effect.succeed(ExpoBuildTarget.Web());
  if (target === BASE_BUILD_TARGET) return Effect.succeed(ExpoBuildTarget.Base());

  const devices = configuredDeviceAudits(config);
  const maybeDevice = Option.fromUndefinedOr(devices.find(({ id }) => id === target));
  if (Option.isSome(maybeDevice)) {
    return Effect.succeed(ExpoBuildTarget.Device({ id: maybeDevice.value.id, platform: maybeDevice.value.target.platform }));
  }

  if (isNativePlatform(target) && config.native.platforms.includes(target)) {
    return Effect.succeed(ExpoBuildTarget.Device({ id: target, platform: target }));
  }

  const valid = [...new Set([WEB_BUILD_TARGET, BASE_BUILD_TARGET, ...devices.map(({ id }) => id), ...config.native.platforms])];
  return Effect.fail(`Unknown ${BUILD_TARGET_ENV_VAR_NAME} "${target}". Expected one of: ${valid.join(", ")}`);
}

/** Computes the plan-driven `BuildPlan` for an Expo app: the primary `web` leg plus any configured device-audit legs. */
export function computeExpoBuildPlan(input: {
  readonly config: AppExpoConfig;
  readonly maybeCicd: Option.Option<CicdConfig>;
  readonly maybeContext: Option.Option<PipelineContext>;
}): BuildPlan {
  const isPullRequest = Option.exists(input.maybeContext, (context) => context.event.type === "PULL_REQUEST");
  if (isPullRequest && Option.exists(input.maybeCicd, (cicd) => !cicd.runsOnPullRequests)) {
    return { tasks: [], ordering: "parallel" };
  }

  const fallbackRunner = Option.match(input.maybeCicd, {
    onNone: () => DEFAULT_BUILD_RUNNER,
    onSome: (cicd) => cicd.runsOn,
  });

  const maybeWebAudit = Option.flatMap(input.config.audits, (audits) => audits.web);
  const webRunsOn = Option.getOrElse(
    Option.flatMap(maybeWebAudit, (web) => web.runsOn),
    () => fallbackRunner,
  );
  const webRequiredSecrets = Option.getOrElse(
    Option.flatMap(maybeWebAudit, (web) => web.requiredSecrets),
    () => [],
  );

  const webTask: BuildPlanTask = {
    id: WEB_BUILD_TARGET,
    runsOn: webRunsOn,
    requiredSecrets: [...webRequiredSecrets],
  };

  const deviceTasks: ReadonlyArray<BuildPlanTask> = configuredDeviceAudits(input.config).map(({ id, target }) => ({
    id,
    runsOn: Option.getOrElse(target.runsOn, () => DEFAULT_DEVICE_AUDIT_RUNNERS[target.platform]),
    requiredSecrets: [...Option.getOrElse(target.requiredSecrets, () => [])],
  }));

  return {
    tasks: [webTask, ...deviceTasks],
    ordering: "parallel",
    assemble: {
      runsOn: fallbackRunner,
      requiredSecrets: [],
    },
  };
}

/** Selects the environments to deploy for a pipeline run in unified `plan` mode. */
function selectDeployEnvironments(input: {
  readonly config: AppExpoConfig;
  readonly maybeCicd: Option.Option<CicdConfig>;
  readonly context: PipelineContext;
}): ReadonlyArray<string> {
  const { config, maybeCicd, context } = input;
  if (Option.isSome(maybeCicd)) {
    const cicd = maybeCicd.value;
    if (context.event.type === "PULL_REQUEST") {
      return cicd.deploy.previews && Option.isSome(config.preview) ? [PREVIEW_ENVIRONMENT] : [];
    }
    const maybeMapped = Record.get(cicd.deploy.branches, context.sourceBranch);
    if (Option.isSome(maybeMapped)) return maybeMapped.value;
    if (context.event.type === "DIRECT_WORKFLOW_RUN" && cicd.deploy.previews && Option.isSome(config.preview)) {
      return [PREVIEW_ENVIRONMENT];
    }
    return [];
  }

  if (context.event.type === "PULL_REQUEST") {
    return Option.isSome(config.preview) ? [PREVIEW_ENVIRONMENT] : [];
  }

  const branchEnvironments = Object.entries(config.environments)
    .filter(([, environment]) => Option.getOrElse(environment.branch, () => DEFAULT_DEPLOY_BRANCH) === context.sourceBranch)
    .map(([name]) => name);

  if (branchEnvironments.length > 0) return branchEnvironments;
  if (context.event.type === "DIRECT_WORKFLOW_RUN" && Option.isSome(config.preview)) {
    return [PREVIEW_ENVIRONMENT];
  }
  return [];
}

/**
 * Computes the unified `UnifiedDeployPlan` for an Expo app (when `JIVE_DEPLOY_ENVIRONMENT` is unset),
 * preserving every deploy target, URL, runner, ordering, and required secret (`EXPO_TOKEN`).
 */
export function computeUnifiedExpoDeployPlan(input: {
  readonly config: AppExpoConfig;
  readonly maybeCicd: Option.Option<CicdConfig>;
  readonly context: PipelineContext;
}): Effect.Effect<UnifiedDeployPlan, string> {
  const environments = selectDeployEnvironments(input);
  const ordering = Option.match(input.maybeCicd, {
    onNone: () => "sequential" as const,
    onSome: (cicd) => (cicd.deploy.sequentially ? ("sequential" as const) : ("parallel" as const)),
  });
  const runsOn = Option.match(input.maybeCicd, {
    onNone: () => DEFAULT_BUILD_RUNNER,
    onSome: (cicd) => cicd.runsOn,
  });
  const requiredSecrets = Option.match(input.maybeCicd, {
    onNone: () => [EXPO_TOKEN_SECRET],
    onSome: (cicd) => [...Option.getOrElse(Option.fromUndefinedOr(cicd.requiredSecrets), () => [EXPO_TOKEN_SECRET])],
  });
  const verb = Option.match(input.maybeCicd, {
    onNone: () => "Deploy",
    onSome: (cicd) => cicd.deploy.verb,
  });

  const tasks: Array<UnifiedDeployPlanTask> = [];
  for (const environment of environments) {
    const maybePlan = planWebDeployment({ config: input.config, environment, context: input.context });
    if (Option.isNone(maybePlan)) {
      return Effect.fail(`"${environment}" is not an environment this package deploys`);
    }
    tasks.push({
      name: `${verb} ${environment}`,
      environment,
      url: maybePlan.value.url,
      runsOn,
      requiredSecrets,
    });
  }

  return Effect.succeed({ tasks, ordering });
}

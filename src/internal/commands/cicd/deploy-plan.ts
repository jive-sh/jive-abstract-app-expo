import { Effect, Option, Schema, pipe } from "effect";
import { DeployPlan, UnifiedDeployPlan } from "jive-abstract-library";
import { DEPLOY_ENVIRONMENT_ENV_VAR_NAME, computeUnifiedExpoDeployPlan } from "../../common/build-target";
import { makePipelineCommand } from "../../common/command";
import { environmentVariable } from "../../common/environment";
import { planWebDeployment } from "../../hosting/web-target";
import { appExpoModules } from "../../modules";
import { ABSTRACT_KEY } from "../../public/manifest";

export const deployPlan = makePipelineCommand(
  "deploy-plan",
  "print the unified deploy plan (or, when JIVE_DEPLOY_ENVIRONMENT is set, the legacy per-environment deploy decision) as JSON",
  function* (context) {
    const { jive } = yield* (yield* appExpoModules.Package).load();
    const config = jive[ABSTRACT_KEY];
    const maybeEnvironment = yield* Effect.sync(() => environmentVariable(DEPLOY_ENVIRONMENT_ENV_VAR_NAME));

    if (Option.isSome(maybeEnvironment)) {
      const environment = maybeEnvironment.value;
      const maybePlan = planWebDeployment({ config, environment, context });
      if (Option.isNone(maybePlan)) return yield* Effect.fail(`"${environment}" is not an environment this package deploys`);
      yield* Effect.log(`${environment} is served at ${maybePlan.value.url}`);
      const encoded = yield* pipe(
        Schema.encodeUnknownEffect(DeployPlan, { onExcessProperty: "error" })({ deploy: true, url: maybePlan.value.url } as const),
        Effect.mapError((e) => `deploy-plan produced an invalid plan: ${e.message}`),
      );
      process.stdout.write(`${JSON.stringify(encoded)}\n`);
      return;
    }

    const unifiedPlan = yield* computeUnifiedExpoDeployPlan({ config, maybeCicd: jive.cicd, context });
    if (unifiedPlan.tasks.length === 0) {
      yield* Effect.log(`No deployments scheduled for branch "${context.sourceBranch}" on event ${context.event.type}`);
    } else {
      for (const task of unifiedPlan.tasks) {
        yield* Effect.log(`${task.environment} is served at ${task.url}`);
      }
    }
    const encoded = yield* pipe(
      Schema.encodeUnknownEffect(UnifiedDeployPlan, { onExcessProperty: "error" })(unifiedPlan),
      Effect.mapError((e) => `deploy-plan produced an invalid unified plan: ${e.message}`),
    );
    process.stdout.write(`${JSON.stringify(encoded)}\n`);
  },
);

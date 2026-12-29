import { Effect } from "effect";
import { computeExpoBuildPlan } from "../../common/build-target";
import { makeBuildPlanCommand } from "../../common/command";
import { appExpoModules } from "../../modules";
import { ABSTRACT_KEY } from "../../public/manifest";

export const buildPlan = makeBuildPlanCommand(
  "build-plan",
  "print the CI/CD build plan (primary web target, any configured device-audit targets, and assemble runner) as JSON for Jive's context job",
  function* (maybeContext) {
    const { jive } = yield* (yield* appExpoModules.Package).load();
    const plan = computeExpoBuildPlan({
      config: jive[ABSTRACT_KEY],
      maybeCicd: jive.cicd,
      maybeContext,
    });
    const summary = plan.tasks.length === 0 ? "0 build tasks" : `${plan.tasks.length} build task(s): ${plan.tasks.map((task) => task.id).join(", ")}`;
    yield* Effect.log(`Planned ${summary}`);
    return plan;
  },
);

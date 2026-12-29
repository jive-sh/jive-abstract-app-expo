import type { Layer } from "effect";
import { makeCicdCommandFactory, type CicdCommandFactory } from "jive-abstract-library";
import { name as PACKAGE_NAME } from "../../../package.json";
import { layerLive } from "./layer";

/** Every hook runs against this abstract's whole module graph, platform services included. */
export const {
  makeCicdCommand,
  makeBuildPlanCommand,
  makePipelineCommand,
  makeDeployCommand,
  makeDeployPlanCommand,
  makeUnifiedDeployPlanCommand,
}: CicdCommandFactory<Layer.Success<typeof layerLive>> = makeCicdCommandFactory(layerLive, { abstraction: PACKAGE_NAME });

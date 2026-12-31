import { Formatter, Option } from "effect";
import type { PipelineContext } from "jive-abstract-library";
import type { PreviewClient } from "../modules/preview-clients/interface";

/**
 * Which client a preview was built with, and so which server it talks to, served at the preview's root. A person opens it to
 * see that, and the app can read it to show it. Only a preview whose package.json names a client has the file.
 */
export const PREVIEW_CLIENT_PATH = "preview-client.json";

export function renderPreviewClient(input: { readonly client: PreviewClient; readonly context: PipelineContext }): string {
  const { client, context } = input;
  return `${Formatter.formatJson(
    {
      branch: context.sourceBranch,
      commit: context.sourceCommitSha,
      client: `${client.name}@${client.version}`,
      isOfSameBranch: Option.isSome(client.maybeBranchTag),
    },
    { space: 2 },
  )}\n`;
}

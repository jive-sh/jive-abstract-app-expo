import { expect, test } from "bun:test";
import { Option, Record } from "effect";
import { EXAMPLE_CONFIG } from "../public/example-app.test";
import { publicVariableNames, renderProcessEnvDeclaration } from "./process-env-declaration";

/** The variables of every environment, and of the preview, or no preview. */
interface Variables {
  readonly environments: Readonly<Record<string, string>>;
  readonly maybePreview: Option.Option<Readonly<Record<string, string>>>;
}

/** EXAMPLE_CONFIG with `input`'s variables. */
const withVariables = (input: Variables) => ({
  ...EXAMPLE_CONFIG,
  environments: Record.map(EXAMPLE_CONFIG.environments, (environment) => ({ ...environment, variables: input.environments })),
  preview: Option.flatMap(input.maybePreview, (variables) => Option.map(EXAMPLE_CONFIG.preview, (preview) => ({ ...preview, variables }))),
});

test("names each variable any environment or the preview sets, once, in order", () => {
  const config = withVariables({
    environments: { EXPO_PUBLIC_SERVER_URL: "https://staging.example.com", EXPO_PUBLIC_LABEL: "Staging" },
    maybePreview: Option.some({ EXPO_PUBLIC_SERVER_URL: "https://preview.example.com", EXPO_PUBLIC_BRANCH: "main" }),
  });
  expect(publicVariableNames(config)).toEqual(["EXPO_PUBLIC_BRANCH", "EXPO_PUBLIC_LABEL", "EXPO_PUBLIC_SERVER_URL"]);
});

test("types each as a property of process.env that can be undefined", () => {
  const config = withVariables({ environments: { EXPO_PUBLIC_SERVER_URL: "https://staging.example.com" }, maybePreview: Option.none() });
  expect(renderProcessEnvDeclaration(config)).toBe(
    [
      "// Written from package.json by every build of jive-abstract-app-expo: the EXPO_PUBLIC_ variables Expo inlines into the app.",
      "declare namespace NodeJS {",
      "  interface ProcessEnv {",
      "    readonly EXPO_PUBLIC_SERVER_URL: string | undefined;",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
});

test("declares no property for an app that sets no variable", () => {
  const config = withVariables({ environments: {}, maybePreview: Option.none() });
  expect(renderProcessEnvDeclaration(config)).toContain("  interface ProcessEnv {\n  }\n");
});

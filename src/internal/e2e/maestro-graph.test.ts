import { describe, expect, test } from "bun:test";
import { Option, Result } from "effect";
import { TestSelection } from "jive-abstract-library";
import { parseMaestroReferences, selectMaestroFlowsAffectedBy } from "./maestro-graph";

const BASE_YAMLS: Readonly<Record<string, string>> = {
  "e2e/native/login.yaml": ["appId: ${APP_ID}", "---", "- launchApp", "- runFlow: subflows/sign-in.yaml", '- assertVisible: "Signed in"', ""].join("\n"),
  "e2e/native/profile.yaml": [
    "appId: ${APP_ID}",
    "---",
    "- launchApp",
    "- runFlow:",
    "    when:",
    "      platform: Android",
    "    file: subflows/sign-in.yaml",
    "    env:",
    "      ROLE: member",
    "- runScript:",
    "    file: scripts/seed.js",
    '- assertVisible: "Profile"',
    "",
  ].join("\n"),
  "e2e/native/settings.yaml": [
    "appId: ${APP_ID}",
    "---",
    "- launchApp",
    "- runFlow:",
    "    when:",
    '      visible: "Banner"',
    "    commands:",
    "      - runFlow: subflows/dismiss.yaml",
    '- assertVisible: "Settings"',
    "",
  ].join("\n"),
  "e2e/native/subflows/sign-in.yaml": ["appId: ${APP_ID}", "---", "- runFlow: ./enter-passkey.yaml", '- tapOn: "Sign in"', ""].join("\n"),
  "e2e/native/subflows/enter-passkey.yaml": ["appId: ${APP_ID}", "---", '- tapOn: "Continue"', ""].join("\n"),
  "e2e/native/subflows/dismiss.yaml": ["appId: ${APP_ID}", "---", '- tapOn: "Dismiss"', ""].join("\n"),
};

const FLOWS = ["e2e/native/login.yaml", "e2e/native/profile.yaml", "e2e/native/settings.yaml"];
const TRACKED = [...Object.keys(BASE_YAMLS), "e2e/native/scripts/seed.js", "e2e/native/config.yaml", "README.md"];

const select = (
  input: { readonly changedFiles: ReadonlyArray<string> },
  overrides: Readonly<Record<string, string>> = {},
  extraTracked: ReadonlyArray<string> = [],
) => {
  const merged = { ...BASE_YAMLS, ...overrides };
  return selectMaestroFlowsAffectedBy({
    flows: FLOWS,
    trackedFiles: [...TRACKED, ...extraTracked],
    yamlContents: new Map(Object.entries(merged)),
    changedFiles: input.changedFiles,
  });
};

describe("parseMaestroReferences", () => {
  test("extracts shorthand, expanded file, and nested commands runFlow and runScript references", () => {
    const profileYaml = Option.getOrThrow(Option.fromUndefinedOr(BASE_YAMLS["e2e/native/profile.yaml"]));
    const settingsYaml = Option.getOrThrow(Option.fromUndefinedOr(BASE_YAMLS["e2e/native/settings.yaml"]));
    expect(parseMaestroReferences(profileYaml)).toEqual(
      Result.succeed([
        { kind: "runFlow", target: "subflows/sign-in.yaml" },
        { kind: "runScript", target: "scripts/seed.js" },
      ]),
    );
    expect(parseMaestroReferences(settingsYaml)).toEqual(Result.succeed([{ kind: "runFlow", target: "subflows/dismiss.yaml" }]));
  });

  test("handles empty YAML documents without failing", () => {
    expect(parseMaestroReferences("")).toEqual(Result.succeed([]));
  });
});

describe("selectMaestroFlowsAffectedBy", () => {
  test.each([
    { name: "a single top-level flow", changedFiles: ["e2e/native/login.yaml"], expected: ["e2e/native/login.yaml"] },
    { name: "a shared subflow", changedFiles: ["e2e/native/subflows/sign-in.yaml"], expected: ["e2e/native/login.yaml", "e2e/native/profile.yaml"] },
    {
      name: "a transitively referenced subflow",
      changedFiles: ["e2e/native/subflows/enter-passkey.yaml"],
      expected: ["e2e/native/login.yaml", "e2e/native/profile.yaml"],
    },
    { name: "a nested commands subflow", changedFiles: ["e2e/native/subflows/dismiss.yaml"], expected: ["e2e/native/settings.yaml"] },
    { name: "a referenced runScript helper", changedFiles: ["e2e/native/scripts/seed.js"], expected: ["e2e/native/profile.yaml"] },
    { name: "an unrelated file", changedFiles: ["README.md"], expected: [] },
    { name: "no changed files", changedFiles: [], expected: [] },
  ])("selects affected flows for $name", ({ changedFiles, expected }) => {
    expect(select({ changedFiles })).toEqual(TestSelection.Affected({ testFiles: expected, total: 3 }));
  });

  test("handles cyclic subflows without looping forever", () => {
    const result = select(
      { changedFiles: ["e2e/native/subflows/enter-passkey.yaml"] },
      {
        "e2e/native/subflows/enter-passkey.yaml": "appId: ${APP_ID}\n---\n- runFlow: ./sign-in.yaml\n",
      },
    );
    expect(result).toEqual(TestSelection.Affected({ testFiles: ["e2e/native/login.yaml", "e2e/native/profile.yaml"], total: 3 }));
  });

  test("falls back to Everything when e2e/native/config.yaml changes", () => {
    expect(select({ changedFiles: ["e2e/native/config.yaml"] })).toEqual(TestSelection.Everything({ reason: "e2e/native/config.yaml changed" }));
  });

  test("falls back to Everything when a flow uses a dynamic runFlow path", () => {
    const result = select({ changedFiles: ["README.md"] }, { "e2e/native/subflows/sign-in.yaml": "appId: ${APP_ID}\n---\n- runFlow: ./${PLATFORM}.yaml\n" });
    expect(result).toEqual(
      TestSelection.Everything({
        reason:
          "the Maestro flow graph can't follow e2e/native/subflows/sign-in.yaml's dynamic runFlow \"./${PLATFORM}.yaml\", which e2e/native/login.yaml depends on",
      }),
    );
  });

  test("falls back to Everything when a referenced subflow is missing", () => {
    const result = select({ changedFiles: ["README.md"] }, { "e2e/native/login.yaml": "appId: ${APP_ID}\n---\n- runFlow: subflows/missing.yaml\n" });
    expect(result).toEqual(
      TestSelection.Everything({
        reason: "the Maestro flow graph can't follow e2e/native/login.yaml's runFlow of \"subflows/missing.yaml\"",
      }),
    );
  });

  test("falls back to Everything when a flow has malformed YAML", () => {
    const result = select({ changedFiles: ["README.md"] }, { "e2e/native/settings.yaml": "appId: [unterminated\n" });
    expect(result._tag).toBe("Everything");
  });

  test("ignores unfollowable YAML in an unreferenced subflow", () => {
    const result = select(
      { changedFiles: ["e2e/native/settings.yaml"] },
      { "e2e/native/subflows/unused.yaml": "appId: ${APP_ID}\n---\n- runFlow: ./${DYNAMIC}.yaml\n" },
      ["e2e/native/subflows/unused.yaml"],
    );
    expect(result).toEqual(TestSelection.Affected({ testFiles: ["e2e/native/settings.yaml"], total: 3 }));
  });

  test("returns empty Affected when no flows exist", () => {
    expect(
      selectMaestroFlowsAffectedBy({
        flows: [],
        trackedFiles: TRACKED,
        yamlContents: new Map(),
        changedFiles: ["e2e/native/config.yaml"],
      }),
    ).toEqual(TestSelection.Affected({ testFiles: [], total: 0 }));
  });
});

import { afterAll, describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, pipe } from "effect";
import {
  ChangeImpact,
  ChangedFiles,
  ChangesSince,
  GitImpl,
  LastPassedRun,
  LocalBaseCommit,
  OSPlatformImpl,
  PipelineHistory,
  TestSelection,
  TestSelectionImpl,
  withCiStepTiming,
  type AuditContext,
} from "jive-abstract-library";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { NativePlatform } from "../../public/manifest";
import { appExpoModules } from "../index";
import { E2eSelectionImpl } from "./impl";
import { E2eSuiteSelection, type E2ePlan } from "./interface";

const tempDirs: Array<string> = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const SAMPLE_APP: Readonly<Record<string, string>> = {
  "package.json": JSON.stringify({ name: "sample-expo", main: "index.ts" }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "preserve", moduleResolution: "bundler", noEmit: true } }),
  "app.json": JSON.stringify({ expo: { name: "Sample", slug: "sample", version: "1.0.0" } }),
  "index.ts": 'import "./src/App";\n',
  "src/App.tsx": 'import { device } from "./device";\nimport { Home } from "./Home";\nexport const App = [device, Home];\n',
  "src/Home.tsx": 'export const Home = "home";\n',
  "src/device/index.web.ts": 'export const device = "web";\n',
  "src/device/index.ts": 'export const device = "native";\n',
  "e2e/support/shared.ts": 'export const shared = "ok";\n',
  "e2e/support/profileHelper.ts": 'export const profile = "ok";\n',
  "e2e/signIn.e2e.ts": 'import { shared } from "./support/shared";\nconsole.log(shared);\n',
  "e2e/profile.e2e.ts": 'import { shared } from "./support/shared";\nimport { profile } from "./support/profileHelper";\nconsole.log(shared, profile);\n',
  "e2e/native/subflows/auth.yaml": 'appId: ${APP_ID}\n---\n- tapOn: "Sign in"\n',
  "e2e/native/home.yaml": "appId: ${APP_ID}\n---\n- launchApp\n- runFlow: subflows/auth.yaml\n",
  "e2e/native/settings.yaml": 'appId: ${APP_ID}\n---\n- launchApp\n- assertVisible: "Settings"\n',
  "e2e/native/android/passkey.yaml": 'appId: ${APP_ID}\n---\n- launchApp\n- assertVisible: "Passkey"\n',
  "README.md": "# Sample\n",
};

function makeAppDir(files: Readonly<Record<string, string>>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "expo-e2e-selection-")));
  tempDirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

async function planE2e(input: {
  readonly files: Readonly<Record<string, string>>;
  readonly nativePlatforms: ReadonlyArray<NativePlatform>;
  readonly lastPassed: LastPassedRun;
  readonly changedFiles: ReadonlyArray<string>;
}): Promise<E2ePlan> {
  const dir = makeAppDir(input.files);
  const previousCwd = process.cwd();
  const maybePreviousGitHubActions = Option.fromUndefinedOr(process.env["GITHUB_ACTIONS"]);
  process.chdir(dir);
  process.env["GITHUB_ACTIONS"] = "true";
  try {
    const filePaths = Object.keys(input.files);
    const gitLayer = GitImpl.mockLayer({
      *listFiles() {
        return filePaths;
      },
      *listTrackedFiles() {
        return filePaths;
      },
      *listFilesChangedSince() {
        return ChangesSince.Listed({ files: input.changedFiles });
      },
      *findLocalBaseCommit() {
        return LocalBaseCommit.NotFound({ reason: "no remote base" });
      },
    });
    const historyLayer = Layer.succeed(PipelineHistory, {
      *findLastPassedRun() {
        return input.lastPassed;
      },
    });
    const osLayer = OSPlatformImpl.mockLayer({
      *getCurrentDirectory() {
        return dir;
      },
    });
    const layer = pipe(
      E2eSelectionImpl.Layer,
      Layer.provideMerge(TestSelectionImpl.Layer),
      Layer.provideMerge(historyLayer),
      Layer.provideMerge(gitLayer),
      Layer.provideMerge(osLayer),
      Layer.provideMerge(BunFileSystem.layer),
    );
    return await Effect.runPromise(
      pipe(
        Effect.gen(function* () {
          return yield* (yield* appExpoModules.E2eSelection).plan({ nativePlatforms: input.nativePlatforms, maybeAuditContext: Option.none() });
        }),
        Effect.provide(layer),
      ),
    );
  } finally {
    process.chdir(previousCwd);
    if (Option.isSome(maybePreviousGitHubActions)) {
      process.env["GITHUB_ACTIONS"] = maybePreviousGitHubActions.value;
    } else {
      delete process.env["GITHUB_ACTIONS"];
    }
  }
}

const FOUND = LastPassedRun.Found({ commitSha: "abc123", url: "https://github.com/jive-sh/app/actions/runs/1" });

describe("E2eSelectionImpl", () => {
  test("returns Empty for web and native when no E2E files exist", async () => {
    const plan = await planE2e({
      files: { "package.json": JSON.stringify({ name: "empty-app" }) },
      nativePlatforms: ["android"],
      lastPassed: LastPassedRun.NotFound({ reason: "unused" }),
      changedFiles: [],
    });
    expect(plan).toEqual({
      web: E2eSuiteSelection.Empty(),
      native: [{ platform: "android", selection: E2eSuiteSelection.Empty() }],
    });
  });

  test("falls back to Everything for both web and native when no passed baseline exists", async () => {
    const plan = await planE2e({
      files: SAMPLE_APP,
      nativePlatforms: ["android", "ios"],
      lastPassed: LastPassedRun.NotFound({ reason: "no push run has passed on main" }),
      changedFiles: [],
    });
    expect(plan).toEqual({
      web: E2eSuiteSelection.Everything({
        files: ["e2e/profile.e2e.ts", "e2e/signIn.e2e.ts"],
        reason: "there is no passed run to compare with: no push run has passed on main",
      }),
      native: [
        {
          platform: "android",
          selection: E2eSuiteSelection.Everything({
            files: ["e2e/native/android/passkey.yaml", "e2e/native/home.yaml", "e2e/native/settings.yaml"],
            reason: "there is no passed run to compare with: no push run has passed on main",
          }),
        },
        {
          platform: "ios",
          selection: E2eSuiteSelection.Everything({
            files: ["e2e/native/home.yaml", "e2e/native/settings.yaml"],
            reason: "there is no passed run to compare with: no push run has passed on main",
          }),
        },
      ],
    });
  });

  test("selects only the affected web E2E test when an E2E helper changes, skipping native Maestro flows", async () => {
    const plan = await planE2e({
      files: SAMPLE_APP,
      nativePlatforms: ["android"],
      lastPassed: FOUND,
      changedFiles: ["e2e/support/profileHelper.ts"],
    });
    expect(plan).toEqual({
      web: E2eSuiteSelection.Affected({ files: ["e2e/profile.e2e.ts"], total: 2 }),
      native: [{ platform: "android", selection: E2eSuiteSelection.Affected({ files: [], total: 3 }) }],
    });
  });

  test("selects only Maestro flows referencing a changed subflow, skipping web E2E tests", async () => {
    const plan = await planE2e({
      files: SAMPLE_APP,
      nativePlatforms: ["android"],
      lastPassed: FOUND,
      changedFiles: ["e2e/native/subflows/auth.yaml"],
    });
    expect(plan).toEqual({
      web: E2eSuiteSelection.Affected({ files: [], total: 2 }),
      native: [{ platform: "android", selection: E2eSuiteSelection.Affected({ files: ["e2e/native/home.yaml"], total: 3 }) }],
    });
  });

  test("runs all web E2E and skips native Maestro flows when a .web.ts app file changes", async () => {
    const plan = await planE2e({
      files: SAMPLE_APP,
      nativePlatforms: ["android"],
      lastPassed: FOUND,
      changedFiles: ["src/device/index.web.ts"],
    });
    expect(plan).toEqual({
      web: E2eSuiteSelection.Everything({
        files: ["e2e/profile.e2e.ts", "e2e/signIn.e2e.ts"],
        reason: "src/device/index.web.ts is bundled into the web app",
      }),
      native: [{ platform: "android", selection: E2eSuiteSelection.Affected({ files: [], total: 3 }) }],
    });
  });

  test("runs all native Maestro flows and skips web E2E when a native-only app file changes", async () => {
    const plan = await planE2e({
      files: SAMPLE_APP,
      nativePlatforms: ["android"],
      lastPassed: FOUND,
      changedFiles: ["src/device/index.ts"],
    });
    expect(plan).toEqual({
      web: E2eSuiteSelection.Affected({ files: [], total: 2 }),
      native: [
        {
          platform: "android",
          selection: E2eSuiteSelection.Everything({
            files: ["e2e/native/android/passkey.yaml", "e2e/native/home.yaml", "e2e/native/settings.yaml"],
            reason: "src/device/index.ts is bundled into the android app",
          }),
        },
      ],
    });
  });

  test("runs both web E2E and native Maestro flows when global app.json changes", async () => {
    const plan = await planE2e({
      files: SAMPLE_APP,
      nativePlatforms: ["android"],
      lastPassed: FOUND,
      changedFiles: ["app.json"],
    });
    expect(plan.web).toEqual(E2eSuiteSelection.Everything({ files: ["e2e/profile.e2e.ts", "e2e/signIn.e2e.ts"], reason: "app.json changed" }));
    expect(plan.native).toEqual([
      {
        platform: "android",
        selection: E2eSuiteSelection.Everything({
          files: ["e2e/native/android/passkey.yaml", "e2e/native/home.yaml", "e2e/native/settings.yaml"],
          reason: "app.json changed",
        }),
      },
    ]);
  });

  test("skips both web and native E2E when only README.md changes", async () => {
    const plan = await planE2e({
      files: SAMPLE_APP,
      nativePlatforms: ["android"],
      lastPassed: FOUND,
      changedFiles: ["README.md"],
    });
    expect(plan).toEqual({
      web: E2eSuiteSelection.Affected({ files: [], total: 2 }),
      native: [{ platform: "android", selection: E2eSuiteSelection.Affected({ files: [], total: 3 }) }],
    });
  });

  test("reuses a pre-resolved AuditContext without invoking PipelineHistory, Git.listFiles, or TestSelection again", async () => {
    const dir = makeAppDir(SAMPLE_APP);
    const previousCwd = process.cwd();
    process.chdir(dir);
    try {
      const filePaths = Object.keys(SAMPLE_APP);
      const changedFiles = ["e2e/support/profileHelper.ts"];
      const auditContext: AuditContext = {
        rootDir: dir,
        trackedFiles: filePaths,
        changed: ChangedFiles.Compared({ commitSha: "abc123", runUrl: "https://github.com/jive-sh/app/actions/runs/1", files: changedFiles }),
        impact: ChangeImpact.Scoped({ dirtyFiles: changedFiles, dirtyPackages: [], notes: [] }),
        changedFiles,
        maybeAffectedFiles: Option.some(["e2e/profile.e2e.ts", ...changedFiles]),
        affectedFiles: ["e2e/profile.e2e.ts", ...changedFiles],
        isFullAudit: false,
        maybeFullAuditReason: Option.none(),
        selectAffected: (candidateFiles) => TestSelection.Affected({ testFiles: ["e2e/profile.e2e.ts"], total: candidateFiles.length }),
        withScratchDir: (_name, use) => use(dir),
        withCiStepTiming,
      };
      const gitLayer = GitImpl.mockLayer({
        *listFiles() {
          return yield* Effect.fail("Git.listFiles should not be called when AuditContext is provided");
        },
        *listTrackedFiles() {
          return filePaths;
        },
      });
      const historyLayer = Layer.succeed(PipelineHistory, {
        *findLastPassedRun() {
          return yield* Effect.die("PipelineHistory should not be called when AuditContext is provided");
        },
      });
      const testSelectionLayer = TestSelectionImpl.mockLayer({
        *selectFilesAffectedBy() {
          return yield* Effect.fail("TestSelection should not be called when AuditContext is provided");
        },
      });
      const osLayer = OSPlatformImpl.mockLayer({
        *getCurrentDirectory() {
          return dir;
        },
      });
      const layer = pipe(
        E2eSelectionImpl.Layer,
        Layer.provideMerge(testSelectionLayer),
        Layer.provideMerge(historyLayer),
        Layer.provideMerge(gitLayer),
        Layer.provideMerge(osLayer),
        Layer.provideMerge(BunFileSystem.layer),
      );
      const plan = await Effect.runPromise(
        pipe(
          Effect.gen(function* () {
            return yield* (yield* appExpoModules.E2eSelection).plan({ nativePlatforms: ["android"], maybeAuditContext: Option.some(auditContext) });
          }),
          Effect.provide(layer),
        ),
      );
      expect(plan).toEqual({
        web: E2eSuiteSelection.Affected({ files: ["e2e/profile.e2e.ts"], total: 2 }),
        native: [{ platform: "android", selection: E2eSuiteSelection.Affected({ files: [], total: 3 }) }],
      });
    } finally {
      process.chdir(previousCwd);
    }
  });
});

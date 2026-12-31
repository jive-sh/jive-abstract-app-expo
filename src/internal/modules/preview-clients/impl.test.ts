import { describe, expect, test as buntest } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, Result, pipe } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { effunct } from "effective-modules";
import { previewBranchTag } from "jive-abstract-library";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectTests, failureOf } from "../../common/test-support.test";
import { appExpoModules } from "../index";
import { PreviewClientsImpl, packedPath } from "./impl";

/** PreviewClientsImpl on a real app folder, against a fake npm; no request leaves the process. */

const test = effectTests(buntest);

const NAME = "@example/server-client";
const BRANCH = "feature/New Login";
const TAG = previewBranchTag(BRANCH);
const VERSION = "1.4.0-preview-1a2b3c4d";
const TAG_URL = `https://registry.npmjs.org/@example%2fserver-client/${TAG}`;
const TARBALL_URL = `https://registry.npmjs.org/${NAME}/-/server-client-${VERSION}.tgz`;

const manifest = (name: string, version: string) => JSON.stringify({ name, version, scripts: { postinstall: "touch installed-by-script" } });
const FILES = {
  "package/package.json": manifest(NAME, VERSION),
  "package/index.js": "export const from = 'the branch';\n",
  "package/_generated/api.js": "// api\n",
};
const packed = (files: Readonly<Record<string, string>>) => Effect.promise(() => new Bun.Archive({ ...files }, { compress: "gzip" }).bytes());
const integrityOf = (archive: Uint8Array) => `sha512-${createHash("sha512").update(archive).digest("base64")}`;

interface Answer {
  readonly status: number;
  readonly body: Uint8Array<ArrayBuffer>;
}
const text = (body: string, status = 200): Answer => ({ status, body: new TextEncoder().encode(body) });
const listed = (archive: Uint8Array, changes: object = {}) =>
  text(JSON.stringify({ name: NAME, version: VERSION, dist: { tarball: TARBALL_URL, integrity: integrityOf(archive) }, ...changes }));

interface Outcome {
  readonly result: Result.Result<unknown, string>;
  readonly requested: ReadonlyArray<string>;
  /** The app's folder, before it is deleted. */
  readonly read: (path: string) => string;
  readonly exists: (path: string) => boolean;
  readonly packages: ReadonlyArray<string>;
  readonly elsewhere: string;
}

/** Runs it in an app that has 1.3.0 of the client installed, as a link into a store when `linked`, as Bun may install it. */
const useWith = (
  input: { readonly answers: Readonly<Record<string, Answer>>; readonly linked: boolean; readonly installedName: string },
  check: (outcome: Outcome) => void,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "jive-preview-client-"))),
    (appDir) => {
      const folder = join(appDir, "node_modules", NAME);
      const store = join(appDir, "store");
      for (const directory of [join(appDir, "node_modules/@example"), store, ...(input.linked ? [] : [folder])]) mkdirSync(directory, { recursive: true });
      if (input.linked) symlinkSync(store, folder);
      writeFileSync(join(folder, "package.json"), manifest(input.installedName, "1.3.0"));
      writeFileSync(join(folder, "index.js"), "installed");
      writeFileSync(join(appDir, "package.json"), "the app's");
      writeFileSync(join(appDir, "bun.lock"), "the lockfile");

      const requested: Array<string> = [];
      const npm = HttpClient.make((request, url) =>
        Effect.sync(() => {
          requested.push(url.href);
          const { status, body } = Option.getOrElse(Option.fromUndefinedOr(input.answers[url.href]), () => text(`no answer to ${url.href}`, 500));
          return HttpClientResponse.fromWeb(request, new Response(body, { status }));
        }),
      );
      const read = (path: string) => readFileSync(join(appDir, path), "utf8");
      return pipe(
        Effect.result(
          effunct(function* () {
            return yield* (yield* appExpoModules.PreviewClients).useForBranch({ appDir, packageName: NAME, branch: BRANCH });
          })(),
        ),
        Effect.provide(pipe(PreviewClientsImpl.Layer, Layer.provide(Layer.succeed(HttpClient.HttpClient, npm)), Layer.provide(BunFileSystem.layer))),
        Effect.map((result) => {
          expect(read("package.json")).toBe("the app's");
          expect(read("bun.lock")).toBe("the lockfile");
          const elsewhere = input.linked ? readFileSync(join(store, "index.js"), "utf8") : "";
          const packages = readdirSync(join(appDir, "node_modules/@example"));
          check({ result, requested, read, exists: (path) => existsSync(join(appDir, path)), packages, elsewhere });
        }),
      );
    },
    (appDir) => Effect.sync(() => rmSync(appDir, { recursive: true, force: true })),
  );
const INSTALLED = { linked: false, installedName: NAME };
const CLIENT = `node_modules/${NAME}`;

describe("useForBranch", () => {
  test("puts the branch's client in place of the installed one, running none of its scripts", function* () {
    const archive = yield* packed(FILES);
    const answers = { [TAG_URL]: listed(archive), [TARBALL_URL]: { status: 200, body: archive } };
    yield* useWith({ ...INSTALLED, answers }, ({ result, requested, read, exists, packages }) => {
      expect(result).toEqual(Result.succeed({ name: NAME, version: VERSION, maybeBranchTag: Option.some(TAG) }));
      expect(requested).toEqual([TAG_URL, TARBALL_URL]);
      expect(read(`${CLIENT}/index.js`)).toBe("export const from = 'the branch';\n");
      expect(read(`${CLIENT}/_generated/api.js`)).toBe("// api\n");
      expect(exists(`${CLIENT}/installed-by-script`)).toBe(false);
      expect(packages).toEqual(["server-client"]);
    });
  });

  test("replaces a linked package's link, and leaves what it links to as it was", function* () {
    const archive = yield* packed(FILES);
    const answers = { [TAG_URL]: listed(archive), [TARBALL_URL]: { status: 200, body: archive } };
    yield* useWith({ ...INSTALLED, linked: true, answers }, ({ read, elsewhere }) => {
      expect(read(`${CLIENT}/index.js`)).toContain("the branch");
      expect(elsewhere).toBe("installed");
    });
  });

  test("keeps the installed client when npm has none for the branch", function* () {
    yield* useWith({ ...INSTALLED, answers: { [TAG_URL]: text(`"version not found: ${TAG}"`, 404) } }, ({ result, requested, read }) => {
      expect(result).toEqual(Result.succeed({ name: NAME, version: "1.3.0", maybeBranchTag: Option.none() }));
      expect(requested).toEqual([TAG_URL]);
      expect(read(`${CLIENT}/index.js`)).toBe("installed");
    });
  });

  test("fails, with the installed client still there, on anything but that package's own preview", function* () {
    const archive = yield* packed(FILES);
    const download = { [TARBALL_URL]: { status: 200, body: archive } };
    const elsewhere = { tarball: "https://evil.example/server-client.tgz", integrity: integrityOf(archive) };
    const otherPackage = { tarball: "https://registry.npmjs.org/@example/other/-/other-1.0.0.tgz", integrity: integrityOf(archive) };
    const renamed = yield* packed({ ...FILES, "package/package.json": manifest("@example/other", VERSION) });
    const otherVersion = yield* packed({ ...FILES, "package/package.json": manifest(NAME, "1.4.0") });
    const outside = yield* packed({ ...FILES, "elsewhere/index.js": "x" });
    const refusals: ReadonlyArray<{ readonly answers: Readonly<Record<string, Answer>>; readonly why: string }> = [
      { answers: { [TAG_URL]: text("busy", 503) }, why: "Cannot tell whether npm has a preview for this branch" },
      { answers: { [TAG_URL]: text("<html>") }, why: "did not answer JSON" },
      { answers: { ...download, [TAG_URL]: listed(archive, { name: "@example/other" }) }, why: "is not on a preview of @example/server-client" },
      { answers: { ...download, [TAG_URL]: listed(archive, { version: "1.4.0" }) }, why: "is not on a preview of @example/server-client" },
      { answers: { ...download, [TAG_URL]: listed(archive, { dist: elsewhere }) }, why: "is not on a preview of @example/server-client" },
      { answers: { ...download, [TAG_URL]: listed(archive, { dist: otherPackage }) }, why: "is not on a preview of @example/server-client" },
      { answers: { [TAG_URL]: listed(archive), [TARBALL_URL]: text("gone", 404) }, why: "npm answered 404" },
      { answers: { [TAG_URL]: listed(archive), [TARBALL_URL]: { status: 200, body: renamed } }, why: "its integrity is" },
      { answers: { [TAG_URL]: listed(renamed), [TARBALL_URL]: { status: 200, body: renamed } }, why: `it holds @example/other@${VERSION}` },
      { answers: { [TAG_URL]: listed(otherVersion), [TARBALL_URL]: { status: 200, body: otherVersion } }, why: `it holds ${NAME}@1.4.0` },
      { answers: { [TAG_URL]: listed(outside), [TARBALL_URL]: { status: 200, body: outside } }, why: "which is outside the package" },
    ];
    for (const { answers, why } of refusals) {
      yield* useWith({ ...INSTALLED, answers }, ({ result, read, packages }) => {
        expect(failureOf(result)).toContain(why);
        expect(read(`${CLIENT}/index.js`)).toBe("installed");
        expect(packages).toEqual(["server-client"]);
      });
    }
  });

  test("fails, asking npm nothing, when the app installs another package under the client's name", function* () {
    yield* useWith({ ...INSTALLED, installedName: "@example/fork", answers: {} }, ({ result, requested }) => {
      expect(failureOf(result)).toContain("is installed from another package, @example/fork");
      expect(requested).toEqual([]);
    });
  });
});

buntest("a packed file goes in the package's folder, and none goes anywhere else", () => {
  expect(packedPath("package/index.js")).toEqual(Option.some("index.js"));
  expect(packedPath("package/_generated/api.js")).toEqual(Option.some("_generated/api.js"));
  const outside = ["package", "package/", "/package/x", "package/../x", "package/a/../../x", "package//x", "package/./x", "package/..\\x", "packages/x"];
  for (const path of outside) expect(packedPath(path)).toEqual(Option.none());
});

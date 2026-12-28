import { afterAll, describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveWebExport } from "../web-e2e.ts";

const tempDirs: Array<string> = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("serveWebExport", () => {
  test("serves static files, falls back to index.html for SPA routes, and rejects path traversal", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "serve-web-export-")));
    tempDirs.push(dir);
    mkdirSync(join(dir, "dist/web/Production/assets"), { recursive: true });
    writeFileSync(join(dir, "dist/web/Production/index.html"), "<html><body>App</body></html>");
    writeFileSync(join(dir, "dist/web/Production/assets/info.txt"), "asset-ok");
    writeFileSync(join(dir, "secret.txt"), "top-secret");

    const previousCwd = process.cwd();
    process.chdir(dir);
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* serveWebExport({ environment: "Production" });
            const indexBody = yield* Effect.promise(() => fetch(`${server.origin}/`).then((res) => res.text()));
            expect(indexBody).toBe("<html><body>App</body></html>");

            const assetBody = yield* Effect.promise(() => fetch(`${server.origin}/assets/info.txt`).then((res) => res.text()));
            expect(assetBody).toBe("asset-ok");

            const spaBody = yield* Effect.promise(() => fetch(`${server.origin}/organizations/settings`).then((res) => res.text()));
            expect(spaBody).toBe("<html><body>App</body></html>");

            const traversalBody = yield* Effect.promise(() => fetch(`${server.origin}/../../../secret.txt`).then((res) => res.text()));
            expect(traversalBody).toBe("<html><body>App</body></html>");
          }),
        ),
      );
    } finally {
      process.chdir(previousCwd);
    }
  });

  test("fails cleanly when the web export is missing", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "serve-web-export-missing-")));
    tempDirs.push(dir);
    const previousCwd = process.cwd();
    process.chdir(dir);
    try {
      const result = await Effect.runPromise(Effect.result(Effect.scoped(serveWebExport({ environment: "Production" }))));
      expect(result).toEqual(Result.fail(`No web export at ${join(dir, "dist/web/Production")}; run jive:cicd:build first`));
    } finally {
      process.chdir(previousCwd);
    }
  });
});

import { Effect, Option, type Scope } from "effect";
import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export interface WebExportServer {
  readonly origin: string;
  readonly domain: string;
  readonly exportDir: string;
}

function decodePathname(pathname: string): Option.Option<string> {
  try {
    return Option.some(decodeURIComponent(pathname));
  } catch {
    return Option.none();
  }
}

/**
 * Serves one environment's built web export (`dist/web/<environment>`, written by `jive:cicd:build`) on a free
 * localhost port the way EAS Hosting serves `expo.web.output: "single"`: static files at their path, falling back to
 * `index.html`. Closes the server when the Effect scope ends.
 *
 * Shipped as a standalone subpath (`jive-abstract-app-expo/web-e2e.ts`) so Expo apps on TypeScript 6 can import it
 * in `e2e/*.e2e.ts` without pulling in the abstract's internal CLI dependencies.
 */
export function serveWebExport(input: { readonly environment: string }): Effect.Effect<WebExportServer, string, Scope.Scope> {
  return Effect.gen(function* () {
    const exportDir = resolve(process.cwd(), join("dist/web", input.environment));
    const indexHtml = resolve(exportDir, "index.html");
    if (!existsSync(indexHtml)) {
      return yield* Effect.fail(`No web export at ${exportDir}; run jive:cicd:build first`);
    }
    const prefix = `${exportDir}${sep}`;
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          port: 0,
          hostname: "localhost",
          async fetch(request) {
            const maybeRawPath = decodePathname(new URL(request.url).pathname);
            if (Option.isSome(maybeRawPath) && maybeRawPath.value !== "/") {
              const candidate = resolve(exportDir, `.${maybeRawPath.value}`);
              if (candidate.startsWith(prefix)) {
                const file = Bun.file(candidate);
                if (await file.exists()) return new Response(file);
              }
            }
            return new Response(Bun.file(indexHtml), { headers: { "content-type": "text/html" } });
          },
        }),
      ),
      (running) => Effect.promise(() => running.stop(true)),
    );
    return { origin: server.url.origin, domain: server.url.host, exportDir };
  });
}

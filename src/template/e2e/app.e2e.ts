import { expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { serveWebExport } from "jive-abstract-app-expo/web-e2e.ts";
import { chromium } from "playwright";

/**
 * Verifies the exported Production web app (`dist/web/Production`, built by `jive:cicd:build`) in headless Chromium.
 * `jive-app-expo cicd audit` installs Chromium into `.e2e/browsers` and runs affected `e2e/*.e2e.ts` files automatically.
 */
test("renders the home screen and counts taps", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const website = yield* serveWebExport({ environment: "Production" });
        const browser = yield* Effect.acquireRelease(
          Effect.promise(() => chromium.launch({ headless: true })),
          (running) => Effect.promise(() => running.close()),
        );
        const page = yield* Effect.promise(() => browser.newPage());
        const pageErrors: Array<string> = [];
        page.on("pageerror", (error) => {
          pageErrors.push(error.message);
        });
        const tapsText = () => Effect.promise(async () => Option.fromNullOr(await page.getByLabel("Taps", { exact: true }).textContent()));

        yield* Effect.promise(() => page.goto(website.origin));
        yield* Effect.promise(() => page.getByText("example-app-expo", { exact: true }).waitFor());
        yield* Effect.promise(() => page.getByText("An Expo app built with Tamagui and deployed by Jive.", { exact: true }).waitFor());
        expect(yield* tapsText()).toEqual(Option.some("0 taps"));

        yield* Effect.promise(() => page.getByRole("button", { name: "Tap me", exact: true }).click());
        expect(yield* tapsText()).toEqual(Option.some("1 tap"));

        yield* Effect.promise(() => page.getByRole("button", { name: "Tap me", exact: true }).click());
        expect(yield* tapsText()).toEqual(Option.some("2 taps"));

        expect(pageErrors).toEqual([]);
      }),
    ),
  );
}, 60_000);

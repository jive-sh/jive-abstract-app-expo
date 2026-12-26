import { expect, test } from "bun:test";
import { EXAMPLE_CONFIG } from "../public/example-app.test";
import { renderEasJson } from "./eas-json";

test("each environment becomes a build profile and update channel named in lowercase, preview excluded", () => {
  const easJson = renderEasJson({ ...EXAMPLE_CONFIG, native: { platforms: ["android"], distribution: "internal" } });
  const profile = { distribution: "internal", autoIncrement: true, android: { buildType: "apk" } };
  expect(JSON.parse(easJson)).toEqual({
    cli: { version: ">= 25.3.0", appVersionSource: "remote" },
    build: {
      staging: { ...profile, channel: "staging", environment: "preview", env: { EXPO_PUBLIC_LABEL: "Staging" } },
      production: { ...profile, channel: "production", environment: "production", env: { EXPO_PUBLIC_LABEL: "Production" } },
    },
  });
});

import { describe, expect, test as buntest } from "bun:test";
import { Effect, Layer, Option, Result, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { effectTests, failureOf } from "../../common/test-support.test";
import { fakeExpoApi, type Operation } from "../expo-api/fake-expo-api.test";
import { AppExpoModules, appExpoModules } from "../index";
import { SigningCredentialsImpl, formatSha256Fingerprint } from "./impl";
import { AppleTeam } from "./interface";

/**
 * SigningCredentialsImpl against a fake Expo API answering in the shape of eas-cli 25.3.0's generated GraphQL
 * types (`AndroidAppCredentials`, `IosAppCredentials`).
 */

const test = effectTests(buntest);

const HEX = "0123456789abcdef".repeat(4);
const FORMATTED = Array.from({ length: 4 }, () => "01:23:45:67:89:AB:CD:EF").join(":");

/** Runs `program` against an API that answers every operation with `data`, the JSON text of a GraphQL response's data. */
function withData<A>(data: string, program: () => EffectGen<A, string, AppExpoModules.SigningCredentials>) {
  const requests: Array<Operation> = [];
  const api = fakeExpoApi((operation) =>
    Effect.sync(() => {
      requests.push(operation);
      return data;
    }),
  );
  return pipe(
    Effect.result(effunct(program)()),
    Effect.map((result) => ({ result, requests })),
    Effect.provide(pipe(SigningCredentialsImpl.Layer, Layer.provide(api))),
  );
}

const ofProject = (field: string, entries: ReadonlyArray<string>) => `{ "app": { "byId": { "id": "p", "${field}": [${entries.join(", ")}] } } }`;

describe("androidKeystores", () => {
  const read = function* () {
    return yield* (yield* appExpoModules.SigningCredentials).androidKeystores({ projectId: "p", packageName: "sh.jive.app" });
  };
  const keystore = (fingerprint: string) => `{ "androidKeystore": { "sha256CertificateFingerprint": ${fingerprint} } }`;
  const android = (...keystores: ReadonlyArray<string>) =>
    ofProject("androidAppCredentials", [`{ "androidAppBuildCredentialsList": [${keystores.join(", ")}] }`]);

  test("lists every keystore's fingerprint once, as colon-separated uppercase hex, never asking for keystore secrets", function* () {
    const { result, requests } = yield* withData(android(keystore(`"${HEX}"`), keystore(`"${FORMATTED}"`), '{ "androidKeystore": null }'), read);
    expect(result).toEqual(Result.succeed({ sha256Fingerprints: [FORMATTED], someWithoutFingerprint: false }));
    expect(requests).toEqual([
      {
        operationName: "JiveAppExpoAndroidSigning",
        variables: { appId: "p", packageName: "sh.jive.app" },
        document: expect.stringContaining("androidKeystore { sha256CertificateFingerprint }"),
      },
    ]);
    expect(requests.map(({ document }) => document).join()).not.toContain("Password");
  });

  test("tells a keystore without a fingerprint from no keystore", function* () {
    const none = { sha256Fingerprints: [], someWithoutFingerprint: false };
    expect((yield* withData(ofProject("androidAppCredentials", []), read)).result).toEqual(Result.succeed(none));
    expect((yield* withData(android('{ "androidKeystore": null }'), read)).result).toEqual(Result.succeed(none));
    expect((yield* withData(android(keystore("null")), read)).result).toEqual(Result.succeed({ sha256Fingerprints: [], someWithoutFingerprint: true }));
    expect((yield* withData(android(keystore("null"), keystore(`"${HEX}"`)), read)).result).toEqual(
      Result.succeed({ sha256Fingerprints: [FORMATTED], someWithoutFingerprint: true }),
    );
  });

  test("fails on a fingerprint that is not 32 bytes", function* () {
    const { result } = yield* withData(android(keystore('"AB:CD"')), read);
    expect(failureOf(result)).toBe('EAS reported "AB:CD" as a keystore\'s SHA-256 fingerprint for sh.jive.app, which is not 32 bytes of hex');
  });
});

describe("appleTeam", () => {
  const read = function* () {
    return yield* (yield* appExpoModules.SigningCredentials).appleTeam({ projectId: "p", bundleIdentifier: "sh.jive.app" });
  };
  const team = (id: string) => `{ "appleTeamIdentifier": "${id}" }`;
  const credentials = (input: { readonly bundleIdentifier: string; readonly appleTeam: string; readonly identifierTeam: string }) =>
    `{ "appleTeam": ${input.appleTeam}, "appleAppIdentifier": { "bundleIdentifier": "${input.bundleIdentifier}", "appleTeam": ${input.identifierTeam} } }`;
  const OTHER_APP = credentials({ bundleIdentifier: "sh.jive.other", appleTeam: team("OTHER00000"), identifierTeam: "null" });

  const cases = [
    {
      name: "is the team of the credentials for this bundle identifier",
      appleTeam: team("ABCDE12345"),
      identifierTeam: team("OTHER00000"),
      expected: AppleTeam.Team({ id: "ABCDE12345" }),
    },
    {
      name: "is the app identifier's team when the credentials name none",
      appleTeam: "null",
      identifierTeam: team("ABCDE12345"),
      expected: AppleTeam.Team({ id: "ABCDE12345" }),
    },
    { name: "says so when EAS holds credentials that name no team", appleTeam: "null", identifierTeam: "null", expected: AppleTeam.NoTeam() },
  ];
  for (const { name, appleTeam, identifierTeam, expected } of cases) {
    test(name, function* () {
      const { result } = yield* withData(
        ofProject("iosAppCredentials", [OTHER_APP, credentials({ bundleIdentifier: "sh.jive.app", appleTeam, identifierTeam })]),
        read,
      );
      expect(result).toEqual(Result.succeed(expected));
    });
  }

  test("says so before the app's iOS credentials are set up", function* () {
    expect((yield* withData(ofProject("iosAppCredentials", []), read)).result).toEqual(Result.succeed(AppleTeam.NoCredentials()));
    expect((yield* withData(ofProject("iosAppCredentials", [OTHER_APP]), read)).result).toEqual(Result.succeed(AppleTeam.NoCredentials()));
  });
});

test("formatSha256Fingerprint accepts EAS's spellings and rejects anything else", function* () {
  expect(formatSha256Fingerprint(HEX)).toEqual(Option.some(FORMATTED));
  expect(formatSha256Fingerprint(FORMATTED.toLowerCase())).toEqual(Option.some(FORMATTED));
  expect(formatSha256Fingerprint("not a fingerprint")).toEqual(Option.none());
});

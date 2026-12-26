import { describe, expect, test as buntest } from "bun:test";
import { Effect, Layer, Option, Result, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { effectTests, failureOf } from "../../common/test-support.test";
import { fakeExpoApi } from "../expo-api/fake-expo-api.test";
import { ExpoApiRejected } from "../expo-api/interface";
import { AppExpoModules, appExpoModules } from "../index";
import { CustomDomainsImpl } from "./impl";
import { CustomDomainChange, type CustomDomain } from "./interface";

/**
 * CustomDomainsImpl against a fake Expo API holding at most one registered domain, the way EAS does per
 * project. The response shapes follow eas-cli 25.3.0's generated GraphQL types; none were recorded live,
 * since registering a domain on a real project is an outward change this library's tests never make.
 */

const test = effectTests(buntest);

const PROJECT_ID = "project-1";

interface Registered {
  readonly id: string;
  readonly hostname: string;
}

/** A domain as Expo's API writes it, with null for what EAS hasn't got. */
const workerCustomDomain = ({ id, hostname }: Registered) => `{
  "id": "${id}", "hostname": "${hostname}",
  "dnsRecord": { "dnsName": "${hostname}", "dnsType": "CNAME", "dnsContent": "my-app.expo.app", "isConfigured": true },
  "verificationRecord": { "dnsName": "_cf-custom-hostname.${hostname}", "dnsType": "TXT", "dnsContent": "token", "isConfigured": false },
  "dcvDelegationRecord": null,
  "setup": { "status": "PENDING", "verificationStatus": "PENDING", "sslStatus": null, "verificationErrors": null, "sslErrors": ["waiting for DNS"] }
}`;

/** The same domain as this module describes it. */
const customDomain = ({ id, hostname }: Registered): CustomDomain => ({
  id,
  hostname,
  records: [
    { purpose: "routing", type: "CNAME", name: hostname, content: "my-app.expo.app", isConfigured: true },
    { purpose: "ownership verification", type: "TXT", name: `_cf-custom-hostname.${hostname}`, content: "token", isConfigured: false },
  ],
  setup: Option.some({ status: "PENDING", verificationStatus: Option.some("PENDING"), sslStatus: Option.none(), errors: ["waiting for DNS"] }),
});

const HOSTNAME = "app.example.com";
const NEW_DOMAIN: Registered = { id: "new-domain", hostname: HOSTNAME };

/** Runs `ensure` against a fake API whose project starts with `maybeRegistered`, returning operations in order. */
function ensureWith(input: { readonly maybeRegistered: Option.Option<Registered>; readonly refusesRegistration: boolean }) {
  const operations: Array<{ readonly name: string; readonly variables: unknown }> = [];
  let maybeCurrent = input.maybeRegistered;
  const answerTo = (operationName: string): string => {
    switch (operationName) {
      case "JiveAppExpoFindCustomDomain":
        return `{ "app": { "byId": { "id": "${PROJECT_ID}", "workerCustomDomain": ${Option.match(maybeCurrent, { onNone: () => "null", onSome: workerCustomDomain })} } } }`;
      case "JiveAppExpoRefreshCustomDomain":
        return `{ "customDomain": { "refreshCustomDomain": ${workerCustomDomain(Option.getOrThrow(maybeCurrent))} } }`;
      case "JiveAppExpoDeleteCustomDomain":
        maybeCurrent = Option.none();
        return '{ "customDomain": { "deleteCustomDomain": { "id": "deleted" } } }';
      case "JiveAppExpoRegisterCustomDomain":
        maybeCurrent = Option.some(NEW_DOMAIN);
        return `{ "customDomain": { "registerCustomDomain": ${workerCustomDomain(NEW_DOMAIN)} } }`;
      default:
        throw new Error(`the fake API has no operation ${operationName}`);
    }
  };
  const api = fakeExpoApi(({ operationName, variables }) => {
    operations.push({ name: operationName.replace("JiveAppExpo", ""), variables });
    if (operationName === "JiveAppExpoRegisterCustomDomain" && input.refusesRegistration) {
      return Effect.fail(
        new ExpoApiRejected({
          operationName,
          errors: [{ message: "Custom domains are not available on the free plan", errorCode: Option.none(), errorType: Option.some("USER") }],
        }),
      );
    }
    return Effect.sync(() => answerTo(operationName));
  });
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<{ readonly change: CustomDomainChange; readonly domain: CustomDomain }, string, AppExpoModules.CustomDomains> {
        return yield* (yield* appExpoModules.CustomDomains).ensure({ projectId: PROJECT_ID, hostname: HOSTNAME });
      })(),
    ),
    Effect.map((result) => ({ result, operations })),
    Effect.provide(pipe(CustomDomainsImpl.Layer, Layer.provide(api))),
  );
}

const FIND = { name: "FindCustomDomain", variables: { appId: PROJECT_ID } };
const REGISTER = { name: "RegisterCustomDomain", variables: { appId: PROJECT_ID, hostname: HOSTNAME } };

describe("ensure", () => {
  test("registers the domain when the project has none, reading first", function* () {
    const { result, operations } = yield* ensureWith({ maybeRegistered: Option.none(), refusesRegistration: false });
    expect(operations).toEqual([FIND, REGISTER]);
    expect(result).toEqual(Result.succeed({ change: CustomDomainChange.Registered(), domain: customDomain(NEW_DOMAIN) }));
  });

  test("is idempotent: a domain already registered is only checked again, never registered twice", function* () {
    const registered = { id: "domain-1", hostname: "App.Example.com" };
    const { result, operations } = yield* ensureWith({ maybeRegistered: Option.some(registered), refusesRegistration: false });
    expect(operations).toEqual([FIND, { name: "RefreshCustomDomain", variables: { customDomainId: "domain-1" } }]);
    expect(result).toEqual(Result.succeed({ change: CustomDomainChange.Refreshed(), domain: customDomain(registered) }));
  });

  test("replaces another hostname, since EAS holds one custom domain per project", function* () {
    const { result, operations } = yield* ensureWith({
      maybeRegistered: Option.some({ id: "domain-1", hostname: "old.example.com" }),
      refusesRegistration: false,
    });
    expect(operations).toEqual([FIND, { name: "DeleteCustomDomain", variables: { customDomainId: "domain-1" } }, REGISTER]);
    expect(result).toEqual(Result.succeed({ change: CustomDomainChange.Replaced({ previousHostname: "old.example.com" }), domain: customDomain(NEW_DOMAIN) }));
  });

  test("a refused registration fails with EAS's reason and the paid-plan requirement", function* () {
    const { result } = yield* ensureWith({ maybeRegistered: Option.none(), refusesRegistration: true });
    expect(failureOf(result)).toContain("Custom domains are not available on the free plan");
    expect(failureOf(result)).toContain("paid EAS plan");
  });
});

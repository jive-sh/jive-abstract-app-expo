import { afterAll, describe, expect, test as buntest } from "bun:test";
import { Effect, Layer, Option, Result, Schema, pipe } from "effect";
import { Headers, HttpClient, HttpClientResponse } from "effect/http";
import { effunct } from "effective-modules";
import { effectTests, failureOf, replaceVariable } from "../../common/test-support.test";
import { appExpoModules } from "../index";
import { EXPO_GRAPHQL_URL, ExpoApiImpl } from "./impl";
import { ExpoApiRejected } from "./interface";

/**
 * ExpoApiImpl against a fake HTTP client: it checks the request EAS CLI's own client would send (URL, bearer
 * token, GraphQL body) and how each kind of answer is classified. No request leaves the process.
 */

const test = effectTests(buntest);

interface SentRequest {
  readonly url: string;
  readonly maybeAuthorization: Option.Option<string>;
  readonly body: string;
}

/** Runs one operation whose request is answered `body`. */
function queryAnswered(answer: { readonly status: number; readonly body: string }) {
  const sent: Array<SentRequest> = [];
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const body = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : `a body of kind ${request.body._tag}`;
      sent.push({ url: url.href, maybeAuthorization: Headers.get(request.headers, "authorization"), body });
      return HttpClientResponse.fromWeb(request, new Response(answer.body, { status: answer.status }));
    }),
  );
  return pipe(
    Effect.result(
      effunct(function* () {
        return yield* (yield* appExpoModules.ExpoApi).graphql({
          operationName: "Probe",
          document: "query Probe($appId: String!) { app { byId(appId: $appId) { id } } }",
          variables: { appId: "project-1" },
          data: Schema.Struct({ app: Schema.Struct({ byId: Schema.Struct({ id: Schema.String }) }) }),
        });
      })(),
    ),
    Effect.map((result) => ({ result, sent })),
    Effect.provide(pipe(ExpoApiImpl.Layer, Layer.provide(Layer.succeed(HttpClient.HttpClient, client)))),
  );
}

afterAll(replaceVariable({ name: "EXPO_TOKEN", value: "test-token" }));

describe("graphql", () => {
  test("posts the operation to Expo's GraphQL endpoint with the token as a bearer token, and decodes data", function* () {
    const { result, sent } = yield* queryAnswered({ status: 200, body: JSON.stringify({ data: { app: { byId: { id: "project-1" } } } }) });
    expect(result).toEqual(Result.succeed({ app: { byId: { id: "project-1" } } }));
    expect(sent).toEqual([
      {
        url: EXPO_GRAPHQL_URL,
        maybeAuthorization: Option.some("Bearer test-token"),
        body: '{"operationName":"Probe","query":"query Probe($appId: String!) { app { byId(appId: $appId) { id } } }","variables":{"appId":"project-1"}}',
      },
    ]);
  });

  test("reports GraphQL errors as a refusal with Expo's classification, even under a 4xx status", function* () {
    const { result } = yield* queryAnswered({
      status: 400,
      body: '{ "data": null, "errors": [{ "message": "This feature requires a paid plan", "extensions": { "errorCode": "PLAN_REQUIRED", "errorType": "USER" } }, { "message": "Unclassified", "extensions": { "errorCode": null } }] }',
    });
    expect(failureOf(result)).toEqual(
      new ExpoApiRejected({
        operationName: "Probe",
        errors: [
          { message: "This feature requires a paid plan", errorCode: Option.some("PLAN_REQUIRED"), errorType: Option.some("USER") },
          { message: "Unclassified", errorCode: Option.none(), errorType: Option.none() },
        ],
      }),
    );
  });

  const unusable = [
    { name: "a body that is not JSON", status: 502, body: "<html>Bad gateway</html>", reason: "HTTP 502 with a body that is not JSON" },
    { name: "a null body", status: 200, body: "null", reason: "HTTP 200 with a body that is not a GraphQL response:\nExpected object" },
    { name: "neither data nor errors", status: 200, body: '{ "data": null }', reason: "HTTP 200 with neither data nor errors" },
    {
      name: "data of an unexpected shape",
      status: 200,
      body: '{ "data": { "app": null } }',
      reason: 'data of an unexpected shape:\nExpected object\n  at ["app"]',
    },
  ];
  for (const { name, status, body, reason } of unusable) {
    test(`reports ${name} as a failed request, not a refusal`, function* () {
      const failure = failureOf((yield* queryAnswered({ status, body })).result);
      expect(failure._tag).toBe("ExpoApiRequestFailed");
      expect(failure.description).toBe(`Probe against Expo's API failed: ${reason}`);
    });
  }

  test("sends nothing without a token", function* () {
    delete process.env["EXPO_TOKEN"];
    const { result, sent } = yield* queryAnswered({ status: 200, body: "{}" });
    process.env["EXPO_TOKEN"] = "test-token";
    expect(failureOf(result).description).toContain("EXPO_TOKEN is not set");
    expect(sent).toEqual([]);
  });
});

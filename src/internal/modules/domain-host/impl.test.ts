import { describe, expect, test } from "bun:test";
import { Effect, Layer, Option, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { AppExpoModules, appExpoModules } from "../index";
import { JiveCliImpl } from "../jive-cli/impl";
import type { OrganizationAction } from "../jive-cli/interface";
import { DomainHostImpl, ZONE_RESOURCE, recordSetId } from "./impl";
import type { IDomainHost } from "./interface";

/** DomainHostImpl against a recording of Jive's command line: `domain-host.zone` and `domain-host.record-set` actions. */

const ORG = "jive-sh";

function host<A>(answers: ReadonlyArray<unknown>, use: (host: IDomainHost) => EffectGen<A, string>) {
  const asked: Array<OrganizationAction> = [];
  let remaining = answers;
  const layer = pipe(
    DomainHostImpl.Layer,
    Layer.provide(
      JiveCliImpl.mockLayer({
        *on(action: OrganizationAction): EffectGen<unknown, string> {
          asked.push(action);
          const [answer, ...rest] = remaining;
          remaining = rest;
          return answer;
        },
      }),
    ),
  );
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<A, string, AppExpoModules.DomainHost> {
        return yield* use(yield* appExpoModules.DomainHost);
      })(),
    ),
    Effect.provide(layer),
    Effect.map((result) => ({ result, asked })),
    Effect.runPromise,
  );
}

function refusingHost<A>(reason: string, use: (host: IDomainHost) => EffectGen<A, string>) {
  const asked: Array<OrganizationAction> = [];
  const layer = pipe(
    DomainHostImpl.Layer,
    Layer.provide(
      JiveCliImpl.mockLayer({
        *on(action: OrganizationAction): EffectGen<unknown, string> {
          asked.push(action);
          return yield* Effect.fail(reason);
        },
      }),
    ),
  );
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<A, string, AppExpoModules.DomainHost> {
        return yield* use(yield* appExpoModules.DomainHost);
      })(),
    ),
    Effect.provide(layer),
    Effect.map((result) => ({ result, asked })),
    Effect.runPromise,
  );
}

const onZone = (action: string, input: object): OrganizationAction => ({
  organization: ORG,
  resource: ZONE_RESOURCE,
  action,
  input,
});

const onRecordSet = (action: string, input: object): OrganizationAction => ({
  organization: ORG,
  resource: "domain-host.record-set",
  action,
  input,
});

describe("recordSetId", () => {
  test("formats lowercase <zone>/<relativeName>/<type> without trailing dots", () => {
    expect(recordSetId({ zone: "Jive.Sh.", name: "App.", type: "CNAME" })).toBe("jive.sh/app/cname");
    expect(recordSetId({ zone: "jive.sh", name: "@", type: "CNAME" })).toBe("jive.sh/@/cname");
    expect(recordSetId({ zone: "example.com", name: "_cf-custom-hostname.app", type: "TXT" })).toBe("example.com/_cf-custom-hostname.app/txt");
  });
});

describe("domain-host.zone", () => {
  test("getZone reads found and missing zones via domain-host.zone get", async () => {
    const zone = { id: "jive.sh", name: "jive.sh", nameServers: ["ns1.cloudflare.com", "ns2.cloudflare.com"] };
    const found = await host([{ status: "found", resource: zone }], (dns) => dns.getZone(ORG, "jive.sh"));
    expect(found.result).toEqual(expect.objectContaining({ _tag: "Success", success: Option.some(zone) }));
    expect(found.asked).toEqual([onZone("get", { id: "jive.sh" })]);

    const missing = await host([{ status: "missing" }], (dns) => dns.getZone(ORG, "app.jive.sh"));
    expect(missing.result).toEqual(expect.objectContaining({ _tag: "Success", success: Option.none() }));
    expect(missing.asked).toEqual([onZone("get", { id: "app.jive.sh" })]);
  });

  test("getZone fails clearly when refused, naming the required read permission", async () => {
    const { result } = await refusingHost('repository:1 has no grant of "read" on the zone "jive.sh"', (dns) => dns.getZone(ORG, "jive.sh"));
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('domain-host.zone get requires the "read" permission on "jive.sh"'),
      }),
    );
  });
});

describe("domain-host.record-set", () => {
  test("getRecordSet sends canonical id, handles found (automatic and explicit TTL) and missing, and names read permission on refusal", async () => {
    const subdomain = {
      id: "jive.sh/app/cname",
      zone: "jive.sh",
      name: "app",
      type: "CNAME",
      values: ["my-app.expo.app"],
      ttlSeconds: JSON.parse("null"),
    };
    const foundSubdomain = await host([{ status: "found", resource: subdomain }], (dns) => dns.getRecordSet(ORG, "jive.sh/app/cname"));
    expect(foundSubdomain.result).toEqual(
      expect.objectContaining({
        _tag: "Success",
        success: Option.some({
          id: "jive.sh/app/cname",
          zone: "jive.sh",
          name: "app",
          type: "CNAME",
          values: ["my-app.expo.app"],
          maybeTtlSeconds: Option.none(),
        }),
      }),
    );
    expect(foundSubdomain.asked).toEqual([onRecordSet("get", { id: "jive.sh/app/cname" })]);

    const verificationTxt = {
      id: "jive.sh/_cf-custom-hostname.app/txt",
      zone: "jive.sh",
      name: "_cf-custom-hostname.app",
      type: "TXT",
      values: ["verification-token"],
      ttlSeconds: 300,
    };
    const foundTxt = await host([{ status: "found", resource: verificationTxt }], (dns) => dns.getRecordSet(ORG, "jive.sh/_cf-custom-hostname.app/txt"));
    expect(foundTxt.result).toEqual(
      expect.objectContaining({
        _tag: "Success",
        success: Option.some({
          id: "jive.sh/_cf-custom-hostname.app/txt",
          zone: "jive.sh",
          name: "_cf-custom-hostname.app",
          type: "TXT",
          values: ["verification-token"],
          maybeTtlSeconds: Option.some(300),
        }),
      }),
    );
    expect(foundTxt.asked).toEqual([onRecordSet("get", { id: "jive.sh/_cf-custom-hostname.app/txt" })]);

    const missing = await host([{ status: "missing" }], (dns) => dns.getRecordSet(ORG, "jive.sh/@/cname"));
    expect(missing.result).toEqual(expect.objectContaining({ _tag: "Success", success: Option.none() }));
    expect(missing.asked).toEqual([onRecordSet("get", { id: "jive.sh/@/cname" })]);

    const refused = await refusingHost('has no grant of "read" on the recordSet "jive.sh/app/cname"', (dns) => dns.getRecordSet(ORG, "jive.sh/app/cname"));
    expect(refused.result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('domain-host.record-set get requires the "read" permission on "jive.sh/app/cname"'),
      }),
    );
  });

  test("createRecordSet sends spec, decodes the created record set, and names exact write permission on refusal or conflict", async () => {
    const spec = { zone: "jive.sh", name: "_cf-custom-hostname.app", type: "TXT", values: ["token"] };
    const created = { id: "jive.sh/_cf-custom-hostname.app/txt", ...spec, ttlSeconds: JSON.parse("null") };
    const { result, asked } = await host([{ status: "ready", resource: created }], (dns) => dns.createRecordSet(ORG, spec));
    expect(result).toEqual(
      expect.objectContaining({ _tag: "Success", success: { id: "jive.sh/_cf-custom-hostname.app/txt", ...spec, maybeTtlSeconds: Option.none() } }),
    );
    expect(asked).toEqual([onRecordSet("create", { spec })]);

    const refused = await refusingHost('has no grant of "write" on the recordSet "jive.sh/_cf-custom-hostname.app/txt"', (dns) =>
      dns.createRecordSet(ORG, spec),
    );
    expect(refused.result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('domain-host.record-set create requires the "write" permission on "jive.sh/_cf-custom-hostname.app/txt"'),
      }),
    );

    const conflict = await refusingHost('Conflicting A record exists at "@" in zone "jive.sh"', (dns) =>
      dns.createRecordSet(ORG, { zone: "jive.sh", name: "@", type: "CNAME", values: ["my-app.expo.app"] }),
    );
    expect(conflict.result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('domain-host.record-set create requires the "write" permission on "jive.sh/@/cname"'),
      }),
    );
  });

  test("rejects a response for another record set even when the values match", async () => {
    const spec = { zone: "jive.sh", name: "app", type: "CNAME", values: ["my-app.expo.app"] };
    const id = recordSetId(spec);
    const base = { ...spec, id, ttlSeconds: 300 };
    for (const resource of [
      { ...base, id: "jive.sh/other/cname" },
      { ...base, name: "other" },
      { ...base, zone: "example.com" },
      { ...base, type: "TXT" },
    ]) {
      const { result } = await host([{ status: "found", resource }], (dns) => dns.getRecordSet(ORG, id));
      expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining(id) }));
    }
    const ready = { status: "ready", resource: { ...base, name: "other" } };
    const created = await host([ready], (dns) => dns.createRecordSet(ORG, spec));
    expect(created.result).toEqual(expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining(id) }));
  });

  test("preserves the connector's refusal reason on create", async () => {
    const refused = { status: "refused", reason: "Conflicting A record" };
    const spec = { zone: "jive.sh", name: "app", type: "CNAME", values: ["my-app.expo.app"] };
    const created = await host([refused], (dns) => dns.createRecordSet(ORG, spec));
    expect(created.result).toEqual(expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining(refused.reason) }));
  });

  test("fails when a connector answer does not match the expected schema", async () => {
    const { result } = await host([{ status: "bogus" }], (dns) => dns.getRecordSet(ORG, "jive.sh/app/cname"));
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining("answered in a shape this abstract doesn't read") }));
  });
});

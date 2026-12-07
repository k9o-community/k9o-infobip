import { describe, expect, test } from "bun:test";
import type { BffRequest } from "@k9o/extension-runtime";
import { manifest } from "../manifest.ts";
import { MAX_ANSWER_BYTES, senderDomain, verifySender, type VerifyDeps } from "../src/sender-verify.ts";

const platform = { kind: "platform", purpose: "setting_verify" };
const req = (over: Record<string, unknown> = {}): BffRequest =>
  ({ method: "POST", path: "/email-sender/verify", params: {}, query: {}, headers: {}, body: { value: "News@Mail.Example.com", installId: "inst_1" }, caller: platform, ...over }) as unknown as BffRequest;
const SETTINGS = { accountHostLabel: "abc123", smsSenders: [], emailSenders: [] };
const domainJson = (over: Record<string, unknown> = {}) => ({
  domainId: 1, domainName: "mail.example.com", active: true, blocked: false,
  dnsRecords: [{ recordType: "CNAME", name: "a", expectedValue: "b", verified: true }, { recordType: "TXT", name: "c", expectedValue: "d", verified: true }],
  ...over,
});
function deps(res: () => Response | Promise<Response>): { d: VerifyDeps; calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  return { calls, d: { settings: SETTINGS, fetch: async (url, init) => { calls.push({ url, init }); return res(); } } };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("senderDomain", () => {
  test("everything after the last @, lowercased, exactly as written", () => {
    expect(senderDomain("News@Mail.Example.com")).toBe("mail.example.com");
    expect(senderDomain("a@example.com")).toBe("example.com");
  });
  test.each(["", "x", "a@b", "a@@example.com", "a@exa mple.com", "a@example.com/../x", "a@-example.com", "a b@example.com", "x".repeat(300) + "@example.com", 5, null])("%j is not a sender", (v) => {
    expect(senderDomain(v)).toBeUndefined();
  });
});

describe("verifySender", () => {
  test("one GET to the account host's domain path; active and every record verified: verified", async () => {
    const { d, calls } = deps(() => json(200, domainJson()));
    expect(await verifySender(req(), d)).toEqual({ status: 200, body: { result: "verified" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://abc123.api.infobip.com/email/1/domains/mail.example.com");
    expect(calls[0]?.init.method).toBe("GET");
    expect(JSON.stringify(calls[0]?.init.headers ?? {})).not.toMatch(/authorization/i);
  });
  test.each([
    ["inactive", domainJson({ active: false })],
    ["blocked", domainJson({ blocked: true })],
    ["a record unverified", domainJson({ dnsRecords: [{ verified: true }, { verified: false }] })],
    ["no records", domainJson({ dnsRecords: [] })],
    ["no record list", { domainName: "x", active: true }],
    ["not an object", ["x"]],
  ])("200 but %s: not_verified", async (_n, body) => {
    expect(await verifySender(req(), deps(() => json(200, body)).d)).toEqual({ status: 200, body: { result: "not_verified" } });
  });
  test("404: not_verified", async () => {
    expect(await verifySender(req(), deps(() => json(404, { requestError: { serviceException: { messageId: "NOT_FOUND", text: "secret text" } } })).d)).toEqual({ status: 200, body: { result: "not_verified" } });
  });
  test.each([401, 403, 429, 500, 503])("%d is could-not-tell, never not_verified, and is called once", async (status) => {
    const { d, calls } = deps(() => json(status, {}));
    const out = await verifySender(req(), d);
    expect(out.status).toBe(502);
    expect(JSON.stringify(out.body)).not.toContain("result");
    expect(calls).toHaveLength(1);
  });
  test("a transport error, an unreadable 200 and an unset account host are could-not-tell", async () => {
    expect((await verifySender(req(), deps(() => { throw new Error("down"); }).d)).status).toBe(502);
    expect((await verifySender(req(), deps(() => new Response("not json", { status: 200 })).d)).status).toBe(502);
    const noHost = deps(() => json(200, domainJson()));
    expect((await verifySender(req(), { ...noHost.d, settings: { ...SETTINGS, accountHostLabel: "" } })).status).toBe(502);
    expect(noHost.calls).toHaveLength(0);
  });
  test("only the platform's setting_verify caller; an operator or any other caller is refused with no call", async () => {
    for (const over of [{ caller: undefined }, { caller: { kind: "platform", purpose: "password_range" } }, { caller: { kind: "end_user" } }, { operator: { sub: "u", roles: ["PROJECT_ADMIN"] } }]) {
      const { d, calls } = deps(() => json(200, domainJson()));
      expect((await verifySender(req(over), d)).status).toBe(403);
      expect(calls).toHaveLength(0);
    }
  });
  test("an answer longer than the cap is could-not-check, declared or streamed", async () => {
    const big = JSON.stringify({ domainName: "example.com", active: true, blocked: false, dnsRecords: [{ verified: true, pad: "x".repeat(MAX_ANSWER_BYTES) }] });
    const declared = new Response("{}", { status: 200, headers: { "content-length": String(MAX_ANSWER_BYTES + 1) } });
    expect(await verifySender(req(), deps(() => declared).d)).toEqual({ status: 502, body: { error: "could_not_check" } });
    expect(await verifySender(req(), deps(() => new Response(big, { status: 200 })).d)).toEqual({ status: 502, body: { error: "could_not_check" } });
  });
  test.each([null, "x", [], {}, { value: "a@example.com" }, { value: "nope", installId: "i" }, { value: "a@example.com", installId: "bad id" }, { value: "a@example.com", installId: 5 }])("a bad body %j is refused with no call", async (body) => {
    const { d, calls } = deps(() => json(200, domainJson()));
    expect((await verifySender(req({ body }), d)).status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe("manifest", () => {
  test("declares the platform endpoint, and the sender setting is required and names it", () => {
    const ep = (manifest.external_endpoints ?? []).find((e) => e.path === "/email-sender/verify") as unknown as Record<string, unknown>;
    expect(ep).toMatchObject({ method: "POST", auth: "platform" });
    const s = (manifest.install_config ?? []).find((e) => e.key === "email_sender") as unknown as Record<string, unknown>;
    expect(s).toMatchObject({ required: true, verify: "POST:/email-sender/verify" });
  });
});

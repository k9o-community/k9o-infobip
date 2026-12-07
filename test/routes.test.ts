/**
 * k9o-infobip: the served routes, through the real `k9o.bff` namespace (what the invoke server dispatches a `bff` frame into).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createExtensionClient, type BffRequest, type DispatchContext, type ExtensionClient } from "@k9o/extension-runtime";
import { manifest } from "../manifest.ts";
import { registerBff } from "../src/bff.ts";
import { OPERATOR_BFF_MAX_BYTES } from "../src/email.ts";
import { ROUTES, registerRoutes, type RouteDeps } from "../src/routes.ts";
import { UNCONFIGURED_SETTINGS, makeDepsFor } from "../src/wiring.ts";
import type { InstallSettings } from "../src/send.ts";
import { FakeTables } from "./fake-tables.ts";

const NOW = Date.parse("2026-11-11T12:00:00.000Z");
const SETTINGS: InstallSettings = { accountHostLabel: "abc123", smsSenders: [], emailSenders: ["hello@acme.example"] };
const ctx: DispatchContext = { kind: "bff", client: {} };
const ADMIN = { sub: "usr_1", roles: ["PROJECT_ADMIN"], org_id: "o", project_id: "p", request_id: "r" };

type Call = { url: string; init: RequestInit };
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const accepted = (id = "k1") => json(200, { bulkId: "bulk-1", messages: [{ messageId: id, status: { groupName: "PENDING", id: 26 } }] });

function mount(answers: Array<Response | Error> = [accepted()], settings: InstallSettings = SETTINGS) {
  const tables = new FakeTables();
  const calls: Call[] = [];
  let i = 0;
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const a = answers[Math.min(i++, answers.length - 1)];
    if (a instanceof Error) throw a;
    return (a as Response).clone();
  };
  const deps: RouteDeps = {
    send: { tables: tables as unknown as RouteDeps["send"]["tables"], fetch, settings, nowMs: () => NOW, sleep: async () => {} },
    templates: { fetch, settings, sleep: async () => {} },
  };
  const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
  registerRoutes(bff, ROUTES, () => deps);
  return { bff, tables, calls, deps };
}

type M = ReturnType<typeof mount>;
async function call(m: M, method: string, path: string, body: unknown = null, opts: { params?: Record<string, string>; query?: Record<string, string>; operator?: BffRequest["operator"] | null } = {}) {
  const operator = opts.operator === undefined ? ADMIN : opts.operator;
  const req: BffRequest = { path, params: opts.params ?? {}, method, query: opts.query ?? {}, headers: {}, body, ...(operator !== null ? { operator } : {}) };
  return m.bff.dispatch(req, ctx);
}
const send = (m: M, body: unknown, opts = {}) => call(m, "POST", "/email/send", body, opts);
const MAIL = { idempotency_key: "k1", to: "ada@example.com", subject: "Your invoice", text: "It is ready." };

let globalFetchCalls = 0;
const realFetch = globalThis.fetch;
beforeEach(() => {
  globalFetchCalls = 0;
  globalThis.fetch = (async () => {
    globalFetchCalls += 1;
    throw new Error("global fetch must not be used");
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("the declared routes and the registered routes are one list", () => {
  test("the manifest's endpoints are the status route plus exactly the ROUTES table, and the bff registers exactly those paths", () => {
    const declared = (manifest.external_endpoints ?? []).map((e) => `${e.method} ${e.path}`).sort();
    expect(declared).toEqual(["GET /sync/status", "POST /email-sender/verify", ...ROUTES.map((r) => `${r.method} ${r.path}`)].sort());
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerBff(bff, "infobip");
    registerRoutes(bff, ROUTES, () => mount().deps);
    // The platform-only sender check is registered by the function itself (next test).
    expect([...bff.registeredPaths()].sort()).toEqual([...new Set((manifest.external_endpoints ?? []).filter((e) => (e as { auth: string }).auth !== "platform").map((e) => e.path))].sort());
  });

  test("the function registers both: registerBff and registerRoutes with the production wiring", () => {
    const main = readFileSync(new URL("../function/main.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(main).toContain("registerBff(");
    expect(main).toContain("registry.bff.handle(SENDER_VERIFY_PATH");
    expect(main).toMatch(/registerRoutes\(\s*registry\.bff,\s*ROUTES,\s*makeDepsFor\(/);
  });

  test("the new routes are operator-jwt and PROJECT_ADMIN; none is anonymous or on a webhook path", () => {
    for (const r of ROUTES) {
      const e = (manifest.external_endpoints ?? []).find((x) => x.method === r.method && x.path === r.path);
      expect(e).toBeDefined();
      expect([e?.auth, e?.min_role]).toEqual(["operator-jwt", "PROJECT_ADMIN"]);
      expect(r.path.startsWith("/webhooks")).toBe(false);
    }
  });

  test("a method a path does not serve is 405", async () => {
    const m = mount();
    expect((await call(m, "DELETE", "/email/send")).status).toBe(405);
    expect((await call(m, "POST", "/email/templates/:id")).status).toBe(405);
  });
});

describe("every route needs an operator with an admin role", () => {
  const cases: Array<[string, string, Record<string, string>, unknown]> = [
    ["POST", "/email/send", {}, MAIL],
    ["GET", "/email/templates", {}, null],
    ["POST", "/email/templates", {}, { html: "<p>x</p>" }],
    ["GET", "/email/templates/:id", { id: "41" }, null],
    ["PUT", "/email/templates/:id", { id: "41" }, { name: "n" }],
    ["DELETE", "/email/templates/:id", { id: "41" }, null],
  ];

  test("the cases are the whole table", () => {
    expect(cases.map((c) => `${c[0]} ${c[1]}`).sort()).toEqual(ROUTES.map((r) => `${r.method} ${r.path}`).sort());
  });

  test("no operator is 401, an operator without the role is 403; nothing is sent and nothing is claimed", async () => {
    for (const [method, path, params, body] of cases) {
      const m = mount();
      const anon = await call(m, method, path, body, { params, operator: null });
      expect([method, path, anon.status, (anon.body as { error: { code: string } }).error.code]).toEqual([method, path, 401, "OPERATOR_REQUIRED"]);
      for (const roles of [[], ["PROJECT_VIEWER"], ["PROJECT_MEMBER", "PROJECT_EDITOR"]]) {
        const low = await call(m, method, path, body, { params, operator: { ...ADMIN, roles } });
        expect([method, path, low.status, (low.body as { error: { code: string } }).error.code]).toEqual([method, path, 403, "FORBIDDEN"]);
      }
      expect(m.calls.length).toBe(0);
      expect(m.tables.writes.length).toBe(0);
    }
  });

  test("PROJECT_ADMIN, ORG_ADMIN and ORG_OWNER pass the check", async () => {
    for (const roles of [["PROJECT_ADMIN"], ["ORG_ADMIN"], ["ORG_OWNER"]]) {
      const m = mount();
      expect((await send(m, MAIL, { operator: { ...ADMIN, roles } })).status).toBe(200);
    }
  });
});

describe("POST /email/send", () => {
  test("a valid send claims the send id, calls the injected egress fetch exactly once, and answers the acceptance", async () => {
    const m = mount();
    const r = await send(m, { ...MAIL, html: "<h1>Invoice</h1>", cc: ["finance@example.com"] });
    expect(r).toEqual({ status: 200, body: { status: "accepted", sendId: "k1", message_id: "k1", bulk_id: "bulk-1" } });
    expect(m.calls.length).toBe(1);
    expect(m.calls[0]?.url).toBe("https://abc123.api.infobip.com/email/4/messages");
    expect(m.calls[0]?.init.method).toBe("POST");
    expect(Object.keys(m.calls[0]?.init.headers as object).map((k) => k.toLowerCase())).not.toContain("authorization");
    expect(m.tables.writes[0]).toMatchObject({ op: "upsert", table: "infobip_messages", values: { send_id: "k1", status: "pending" } });
    expect(m.tables.rows("infobip_messages")[0]).toMatchObject({ send_id: "k1", status: "accepted", recipient: "ada@example.com" });
    expect(globalFetchCalls).toBe(0);
  });

  test("a repeat of the same idempotency_key is answered from the stored row: no second call", async () => {
    const m = mount();
    const first = await send(m, MAIL);
    expect(await send(m, MAIL)).toEqual(first);
    expect(m.calls.length).toBe(1);
  });

  test("several `to` recipients: one call each, listed in `results` by send id", async () => {
    const m = mount([accepted("k1-r0"), accepted("k1-r1")]);
    const r = await send(m, { ...MAIL, to: ["a@example.com", "b@example.com"] });
    expect(r.status).toBe(200);
    expect(m.calls.length).toBe(2);
    expect((r.body as { results: Array<{ sendId: string }> }).results.map((x) => x.sendId)).toEqual(["k1-r0", "k1-r1"]);
  });

  test("attachments cause no fetch other than the one Infobip call; one from a URL is refused and nothing is fetched at all", async () => {
    const m = mount();
    const ok = await send(m, { ...MAIL, html: "<p>x</p>", attachments: [{ file_name: "a.pdf", content_type: "application/pdf", content: "UERG" }] });
    expect(ok.status).toBe(200);
    expect(m.calls.length).toBe(1);
    expect(globalFetchCalls).toBe(0);

    const n = mount();
    for (const attachment of [{ file_name: "a.pdf", content_type: "application/pdf", url: "https://evil.example/a.pdf" }, { uploadedReference: "ref" }, { file_name: "a.pdf", content_type: "application/pdf", content: "UERG", uploadedReference: "ref" }]) {
      const r = await send(n, { ...MAIL, k: 1, idempotency_key: "k2", attachments: [attachment] });
      expect(r.status).toBe(422);
    }
    expect(n.calls.length).toBe(0);
    expect(globalFetchCalls).toBe(0);
    expect(n.tables.writes.length).toBe(0);
  });

  test("invalid bodies are refused with the existing codes and nothing is sent or claimed", async () => {
    const m = mount();
    for (const body of ["text", 5, [], null]) expect([body, (await send(m, body)).status]).toEqual([body, 400]);
    expect(await send(m, { ...MAIL, idempotency_key: undefined })).toMatchObject({ status: 400, body: { error: { code: "INVALID_REQUEST_BODY" } } });
    expect((await send(m, { ...MAIL, idempotency_key: "" })).status).toBe(400);
    expect((await send(m, { ...MAIL, idempotency_key: 7 })).status).toBe(400);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ to: Array.from({ length: 51 }, (_, i) => `a${i}@example.com`) }, "recipients_over_limit"],
      [{ attachments: Array.from({ length: 21 }, () => ({ file_name: "a.pdf", content_type: "application/pdf", content: "UERG" })) }, "attachment_count"],
      [{ attachments: [{ file_name: "a.exe", content_type: "application/pdf", content: "UERG" }] }, "attachment_type_blocked"],
      [{ headers: { Subject: "x" } }, "header_not_allowed"],
      [{ subject: "a\r\nBcc: x@y.co" }, "subject_invalid"],
      [{ reply_to: "bad" }, "reply_to_invalid"],
      [{ track_opens: true }, "tracking_not_allowed"],
      [{ template_id: 4, html: "<p>x</p>" }, "template_with_content"],
      [{ html: "a".repeat(512 * 1024 + 1) }, "html_too_large"],
      [{ attachments: [{ file_name: "a.pdf", content_type: "application/pdf", content: Buffer.alloc(400 * 1024).toString("base64") }] }, "request_too_large"],
    ];
    for (const [extra, reason] of cases) {
      const r = await send(m, { ...MAIL, ...extra });
      expect([reason, r.status, (r.body as { error: { code: string; context: { reason: string } } }).error.code, (r.body as { error: { context: { reason: string } } }).error.context.reason]).toEqual([reason, 422, "INFOBIP_EMAIL_INVALID", reason]);
    }
    expect((await send(m, { ...MAIL, to: "not an address" })).body).toMatchObject({ error: { code: "INFOBIP_INVALID_PARAMETER" } });
    expect(m.calls.length).toBe(0);
    expect(m.tables.writes.length).toBe(0);
  });

  test("a send carrying sendAt is refused as an unknown field before any claim or egress, and the message is not sent without it", async () => {
    for (const sendAt of ["2026-11-12T10:00:00Z", "", null, 0, 1790000000000, { at: "x" }]) {
      const m = mount();
      const r = await send(m, { ...MAIL, sendAt });
      expect(r).toEqual({ status: 400, body: { error: { code: "INVALID_REQUEST_BODY", message: "sendAt is not a field of this call" } } });
      expect(m.calls.length).toBe(0);
      expect(m.tables.writes.length).toBe(0);
    }
    // The same body without sendAt is sent.
    const ok = mount();
    expect((await send(ok, MAIL)).status).toBe(200);
    expect(ok.calls.length).toBe(1);
  });

  test("an operator body over 1 MiB is a 413 before anything is read, sent or claimed; exactly 1 MiB is not refused for its size", async () => {
    const m = mount();
    const over = await send(m, { ...MAIL, html: "a".repeat(OPERATOR_BFF_MAX_BYTES) });
    expect(over).toEqual({ status: 413, body: { error: { code: "REQUEST_TOO_LARGE", message: "the request body is over the 1 MiB limit for a request to this route" } } });
    expect(m.calls.length).toBe(0);
    expect(m.tables.writes.length).toBe(0);
    for (const [method, path, params] of [["POST", "/email/templates", {}], ["PUT", "/email/templates/:id", { id: "4" }]] as const) {
      expect((await call(m, method, path, { html: "a".repeat(OPERATOR_BFF_MAX_BYTES) }, { params })).status).toBe(413);
    }
    // Exactly 1 MiB of serialised body passes the route's size check (it is then refused by the 512 KiB send limit, a 422, not a 413).
    const pad = "a".repeat(OPERATOR_BFF_MAX_BYTES - Buffer.byteLength(JSON.stringify({ ...MAIL, html: "" }), "utf8"));
    expect(Buffer.byteLength(JSON.stringify({ ...MAIL, html: pad }), "utf8")).toBe(OPERATOR_BFF_MAX_BYTES);
    expect(await send(m, { ...MAIL, html: pad })).toMatchObject({ status: 422, body: { error: { code: "INFOBIP_EMAIL_INVALID", context: { reason: "html_too_large" } } } });
    expect(await send(m, { ...MAIL, html: pad + "a" })).toMatchObject({ status: 413 });
    expect(m.calls.length).toBe(0);
  });

  test("the sender, host and other settings never come from the body", async () => {
    const m = mount();
    await send(m, { ...MAIL, sender: "evil@evil.example", accountHostLabel: "evil", host: "evil.example", ipPoolId: "p", webhooks: { delivery: { url: "https://evil.example" } }, callbackData: "x", region: "eu", sendId: "other" });
    const body = JSON.parse(String(m.calls[0]?.init.body));
    expect(m.calls[0]?.url).toBe("https://abc123.api.infobip.com/email/4/messages");
    expect(body.messages[0].sender).toBe("hello@acme.example");
    expect(body.messages[0].messageId).toBe("k1");
    for (const banned of ["evil", "ipPoolId", "webhooks", "callbackData"]) expect(String(m.calls[0]?.init.body)).not.toContain(banned);
  });

  test("`identity: true` in the body only adds a refusal; `false`, absent and any other value never relax one", async () => {
    const html = { ...MAIL, html: "<a href='https://x.co'>go</a>", track_clicks: true };
    const asIdentity = await send(mount(), { ...html, identity: true });
    expect(asIdentity).toMatchObject({ status: 422, body: { error: { code: "INFOBIP_EMAIL_INVALID", context: { reason: "tracking_not_allowed" } } } });
    const noHtml = await send(mount(), { ...MAIL, track_opens: true, identity: false });
    expect(noHtml).toMatchObject({ status: 422, body: { error: { context: { reason: "tracking_not_allowed" } } } }); // no html: still refused
    // false, absent, and a non-boolean behave the same: the same acceptance.
    const outcomes: unknown[] = [];
    for (const identity of [undefined, false, "true", 1, null]) {
      const r = await send(mount(), { ...html, ...(identity !== undefined ? { identity } : {}) });
      outcomes.push([r.status]);
    }
    expect(new Set(outcomes.map((o) => JSON.stringify(o))).size).toBe(1);
    expect(outcomes[0]).toEqual([200]);
    // identity:true with tracking explicitly off is fine.
    expect((await send(mount(), { ...MAIL, identity: true })).status).toBe(200);
  });

  test("nothing in any answer echoes the html, attachment bytes, file names, subject or addresses", async () => {
    const HTML = "<p>SECRET-HTML-MARKER-77</p>";
    const BYTES = Buffer.from("SECRET-ATTACHMENT-BYTES-77").toString("base64");
    const FILE = "secret-filename-marker-77.pdf";
    const rich = { ...MAIL, subject: "SECRET-SUBJECT-77", to: "secret-recipient-77@example.com", html: HTML, attachments: [{ file_name: FILE, content_type: "application/pdf", content: BYTES }] };
    const answers: Array<[string, Array<Response | Error>, Record<string, unknown>]> = [
      ["ok", [accepted()], {}],
      ["refused by Infobip", [json(200, { messages: [{ messageId: "k1", status: { groupName: "REJECTED", id: 6006 } }] })], {}],
      ["400 echoing", [json(400, { requestError: { text: `${HTML} ${BYTES} ${FILE}` } })], {}],
      ["500 echoing", [json(500, { text: HTML })], {}],
      ["egress thrown", [new Error(`proxy failed on ${HTML} ${BYTES} ${FILE}`)], {}],
      ["blocked type", [accepted()], { attachments: [{ file_name: "secret-filename-marker-77.exe", content_type: "application/pdf", content: BYTES }] }],
      ["url attachment", [accepted()], { attachments: [{ file_name: FILE, content_type: "application/pdf", url: `https://evil.example/${FILE}` }] }],
      ["bad header", [accepted()], { headers: { Subject: HTML } }],
    ];
    for (const [label, a, extra] of answers) {
      const m = mount(a);
      const r1 = await send(m, { ...rich, ...extra });
      const r2 = await send(m, { ...rich, ...extra });
      const all = JSON.stringify([r1, r2]);
      for (const marker of [HTML, "SECRET-HTML", BYTES, FILE, "secret-filename", "SECRET-SUBJECT", "secret-recipient"]) expect({ label, leaked: all.includes(marker) ? marker : null }).toEqual({ label, leaked: null });
    }
  });

  test("an unconfigured install answers INFOBIP_ACCOUNT_HOST_INVALID (409) and calls nothing", async () => {
    const m = mount([accepted()], UNCONFIGURED_SETTINGS);
    expect(await send(m, MAIL)).toMatchObject({ status: 409, body: { error: { code: "INFOBIP_ACCOUNT_HOST_INVALID" } } });
    expect(m.calls.length).toBe(0);
  });

  test("when the platform egress refuses or cannot reach the host, the answer is K9O_MESSAGING_PROVIDER_UNAVAILABLE provider_unreachable, not a crash; the claim stays", async () => {
    const proxyRefusal = Object.assign(new Error("EGRESS_NOT_GRANTED: no destination bound for abc123.api.infobip.com"), { name: "RuntimeKError" });
    const m = mount([proxyRefusal]);
    const r = await send(m, MAIL);
    expect(r).toMatchObject({ status: 502, body: { error: { code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", context: { reason: "provider_unreachable" } } } });
    expect(JSON.stringify(r)).not.toContain("EGRESS_NOT_GRANTED");
    expect(m.tables.rows("infobip_messages")[0]).toMatchObject({ send_id: "k1", status: "pending" });
    expect(await send(m, MAIL)).toMatchObject({ status: 502, body: { error: { context: { reason: "send_outcome_unknown" } } } });
    expect(m.calls.length).toBe(1);
  });

  test("an unexpected failure (the tables client throws) is a closed 500 that carries nothing", async () => {
    const m = mount();
    m.tables.failNextWriteOn = "infobip_messages";
    const r = await send(m, { ...MAIL, html: "<p>SECRET-HTML-MARKER</p>" });
    expect(r).toEqual({ status: 500, body: { error: { code: "INTERNAL_ERROR", message: "the request could not be completed" } } });
  });
});

describe("template routes", () => {
  const tpl = (id = 41) => json(200, { id, name: "Invoice", subject: "Hi", createdAt: "2026-11-01", html: "<p>SECRET-HTML-MARKER</p>" });

  test("GET /email/templates: reachable, page and size passed, the body is the list without html", async () => {
    const m = mount([json(200, { templates: [{ id: 41, name: "Invoice", html: "<p>SECRET-HTML-MARKER</p>" }], paging: { totalPages: 1 } })]);
    const r = await call(m, "GET", "/email/templates", null, { query: { page: "1", size: "5" } });
    expect(r).toEqual({ status: 200, body: { templates: [{ id: 41, name: "Invoice" }], page: 1, size: 5, total_pages: 1 } });
    expect(m.calls[0]).toMatchObject({ url: "https://abc123.api.infobip.com/email/1/templates?page=1&size=5", init: { method: "GET" } });
    expect(JSON.stringify(r)).not.toContain("SECRET");
    expect((await call(m, "GET", "/email/templates", null, { query: { page: "x" } })).status).toBe(400);
    expect((await call(m, "GET", "/email/templates", null, { query: { size: "0" } })).status).toBe(422);
  });

  test("POST /email/templates: 201 with the cut-down template; unknown body fields are ignored; an invalid body is 400 or 422 with nothing sent", async () => {
    const m = mount([json(201, { id: 42, name: "Welcome", html: "<p>SECRET-HTML-MARKER</p>" })]);
    const r = await call(m, "POST", "/email/templates", { html: "<p>SECRET-HTML-MARKER</p>", name: "Welcome", landingPage: "x", ipPoolId: "p" });
    expect(r).toEqual({ status: 201, body: { id: 42, name: "Welcome" } });
    expect(m.calls[0]).toMatchObject({ url: "https://abc123.api.infobip.com/email/1/templates", init: { method: "POST" } });
    expect(String(m.calls[0]?.init.body)).toContain("SECRET-HTML-MARKER");
    expect(String(m.calls[0]?.init.body)).not.toContain("landingPage");
    expect(JSON.stringify(r)).not.toContain("SECRET");
    const bad = mount();
    expect((await call(bad, "POST", "/email/templates", "x")).status).toBe(400);
    expect(await call(bad, "POST", "/email/templates", {})).toMatchObject({ status: 422, body: { error: { code: "INFOBIP_INVALID_PARAMETER" } } });
    expect(await call(bad, "POST", "/email/templates", { html: "<p>x</p>", from: "evil@evil.example" })).toMatchObject({ status: 422 });
    expect(bad.calls.length).toBe(0);
  });

  test("GET, PUT and DELETE /email/templates/:id use the id from the path and the right method", async () => {
    const m = mount([tpl(), tpl(), json(200, {})]);
    expect(await call(m, "GET", "/email/templates/:id", null, { params: { id: "41" } })).toEqual({ status: 200, body: { id: 41, name: "Invoice", subject: "Hi", created_at: "2026-11-01" } });
    expect((await call(m, "PUT", "/email/templates/:id", { name: "Renamed", id: 99 }, { params: { id: "41" } })).status).toBe(200);
    expect(await call(m, "DELETE", "/email/templates/:id", null, { params: { id: "41" } })).toEqual({ status: 200, body: { id: 41 } });
    expect(m.calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      "GET https://abc123.api.infobip.com/email/1/templates/41",
      "PUT https://abc123.api.infobip.com/email/1/templates/41",
      "DELETE https://abc123.api.infobip.com/email/1/templates/41",
    ]);
  });

  test("a bad id is a 400 and nothing is called: no path injection", async () => {
    const m = mount();
    for (const id of ["0", "-1", "1.5", "abc", "41/../x", "", "00", "99999999999999999999"]) {
      for (const method of ["GET", "PUT", "DELETE"]) {
        const r = await call(m, method, "/email/templates/:id", { name: "x" }, { params: { id } });
        expect([method, id, r.status]).toEqual([method, id, 400]);
      }
    }
    expect(m.calls.length).toBe(0);
  });

  test("an Infobip refusal on a template route keeps its code and status", async () => {
    expect(await call(mount([json(401, {})]), "GET", "/email/templates")).toMatchObject({ status: 401, body: { error: { code: "INFOBIP_KEY_INVALID" } } });
    expect(await call(mount([new Error("down")]), "GET", "/email/templates/:id", null, { params: { id: "4" } })).toMatchObject({ status: 502, body: { error: { code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", context: { reason: "provider_unreachable" } } } });
    expect(await call(mount([json(200, {})], UNCONFIGURED_SETTINGS), "GET", "/email/templates")).toMatchObject({ status: 409, body: { error: { code: "INFOBIP_ACCOUNT_HOST_INVALID" } } });
  });
});

describe("the production wiring", () => {
  test("calls to Infobip go through credentials.send on the declared role, with no authorization header; unreadable settings stay unconfigured", async () => {
    const seen: Array<{ role: string; request: Record<string, unknown> }> = [];
    const credentials = {
      send: async (role: string, request: Record<string, unknown>) => {
        seen.push({ role, request });
        return { status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify({ templates: [] })) };
      },
    };
    const client = { credentials, tables: new FakeTables() } as unknown as ExtensionClient;
    const unread = await makeDepsFor(() => client, () => ({ read: async () => undefined }))(ctx);
    expect(unread.send.settings).toEqual(UNCONFIGURED_SETTINGS);
    const wired = await makeDepsFor(() => client, () => ({ read: async () => SETTINGS }))(ctx);
    expect(wired.send.settings).toEqual(SETTINGS);
    const res = await wired.templates.fetch("https://abc123.api.infobip.com/email/1/templates", { method: "GET", headers: { Authorization: "App nope", accept: "application/json" } });
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ role: "infobip-api", request: { method: "GET", url: "https://abc123.api.infobip.com/email/1/templates", headers: { accept: "application/json" } } }]);
    for (const f of ["wiring.ts", "send-wiring.ts"]) {
      const src = readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(src).not.toMatch(/globalThis\.fetch\(|\bfetch\(["'`]|client\.fetch/);
    }
  });
});

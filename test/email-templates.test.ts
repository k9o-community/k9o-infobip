import { describe, expect, test } from "bun:test";
import { multipartBody, createTemplate, deleteTemplate, getTemplate, listTemplates, updateTemplate, type TemplateDeps } from "../src/templates.ts";
import { CREDENTIALED_SEND_MAX_BYTES, MAX_HTML_BYTES } from "../src/email.ts";

const SETTINGS = { accountHostLabel: "abc123", smsSenders: [], emailSenders: ["hello@acme.example"] };

type Call = { url: string; init: RequestInit };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function harness(answers: Array<Response | Error>, settings = SETTINGS) {
  const calls: Call[] = [];
  const audit: Array<Record<string, unknown>> = [];
  let i = 0;
  const deps: TemplateDeps = {
    settings,
    sleep: async () => {},
    audit: (e) => audit.push(e),
    fetch: async (url, init) => {
      calls.push({ url, init });
      const a = answers[Math.min(i++, answers.length - 1)];
      if (a instanceof Error) throw a;
      return (a as Response).clone();
    },
  };
  return { calls, audit, deps };
}

const BASE = "https://abc123.api.infobip.com/email/1/templates";
/** Parses the multipart string back into fields, checking its framing. */
function parseMultipart(c: Call): Record<string, string> {
  const ct = String((c.init.headers as Record<string, string>)["content-type"]);
  const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(ct)?.[1] ?? "";
  expect(boundary).not.toBe("");
  const body = c.init.body as string;
  expect(typeof body).toBe("string");
  expect(body.endsWith(`--${boundary}--\r\n`)).toBe(true);
  const out: Record<string, string> = {};
  for (const part of body.split(`--${boundary}\r\n`).slice(1)) {
    const m = /^Content-Disposition: form-data; name="(\w+)"\r\n\r\n([\s\S]*)\r\n(?:--.*)?$/.exec(part.replace(`--${boundary}--\r\n`, ""));
    out[m?.[1] ?? "?"] = m?.[2] ?? "";
  }
  return out;
}
const headersOf = (c: Call) => Object.keys((c.init.headers ?? {}) as Record<string, string>).map((k) => k.toLowerCase());

describe("template management over the account host", () => {
  test("list: GET with page and size, no body, only ids, names and times come back (never html)", async () => {
    const h = harness([
      json(200, {
        templates: [{ id: 41, name: "Invoice", imagePreviewUrl: "https://img.example/41.png", createdAt: "2026-11-01T10:00:00.000+0000", updatedAt: "2026-11-02T10:00:00.000+0000", html: "<p>SECRET-HTML</p>" }, { name: "no id" }],
        paging: { page: 0, size: 20, totalPages: 1, totalResults: 1 },
      }),
    ]);
    const r = await listTemplates(h.deps, { page: 0, size: 20 });
    expect(h.calls[0]?.url).toBe(`${BASE}?page=0&size=20`);
    expect(h.calls[0]?.init.method).toBe("GET");
    expect(h.calls[0]?.init.body).toBeUndefined();
    expect(headersOf(h.calls[0] as Call)).not.toContain("authorization");
    expect(r).toEqual({
      ok: true,
      value: { templates: [{ id: 41, name: "Invoice", image_preview_url: "https://img.example/41.png", created_at: "2026-11-01T10:00:00.000+0000", updated_at: "2026-11-02T10:00:00.000+0000" }], page: 0, size: 20, total_pages: 1, total_results: 1 },
    });
    expect(JSON.stringify(r)).not.toContain("SECRET-HTML");
  });

  test("list: the container key is parsed defensively (results), and a bad page or size is refused with no call", async () => {
    const h = harness([json(200, { results: [{ id: "7", name: "A" }] })]);
    expect(await listTemplates(h.deps)).toMatchObject({ ok: true, value: { templates: [{ id: 7, name: "A" }] } });
    expect(h.calls[0]?.url).toBe(`${BASE}?page=0&size=20`);
    const bad = harness([json(200, {})]);
    for (const a of [{ page: -1 }, { size: 0 }, { size: 101 }, { page: 1.5 }]) expect(await listTemplates(bad.deps, a)).toMatchObject({ ok: false, error: { code: "INFOBIP_INVALID_PARAMETER" } });
    expect(bad.calls.length).toBe(0);
  });

  test("get: GET the template by id", async () => {
    const h = harness([json(200, { id: 41, name: "Invoice", subject: "Hi", html: "<p>SECRET-HTML</p>" })]);
    const r = await getTemplate(h.deps, { id: 41 });
    expect(h.calls[0]?.url).toBe(`${BASE}/41`);
    expect(h.calls[0]?.init.method).toBe("GET");
    expect(r).toEqual({ ok: true, value: { id: 41, name: "Invoice", subject: "Hi" } });
  });

  test("create: POST multipart with html and the optional fields; the audit event carries the id only", async () => {
    const h = harness([json(201, { id: 42, name: "Welcome", subject: "Hello" })]);
    const r = await createTemplate(h.deps, { html: "<p>SECRET-HTML</p>", name: "Welcome", subject: "Hello", preheader: "Hi", reply_to: "r@example.com", from: "hello@acme.example" });
    expect(h.calls[0]?.url).toBe(BASE);
    expect(h.calls[0]?.init.method).toBe("POST");
    expect(parseMultipart(h.calls[0] as Call)).toEqual({ html: "<p>SECRET-HTML</p>", name: "Welcome", subject: "Hello", preheader: "Hi", replyTo: "r@example.com", from: "hello@acme.example" });
    expect(String((h.calls[0]?.init.headers as Record<string, string>)["content-type"])).toStartWith("multipart/form-data; boundary=");
    expect(headersOf(h.calls[0] as Call)).not.toContain("authorization");
    expect(r).toEqual({ ok: true, value: { id: 42, name: "Welcome", subject: "Hello" } });
    expect(h.audit).toEqual([{ type: "extension.infobip.email.template_created", template_id: 42 }]);
    expect(JSON.stringify(h.audit) + JSON.stringify(r)).not.toContain("SECRET-HTML");
  });

  test("create: html required and within the 512 KiB send limit; from must be a configured sender; landing pages and attachments are not supported; no call is made", async () => {
    const h = harness([json(201, { id: 1 })]);
    for (const a of [
      {},
      { html: "" },
      { html: "a".repeat(MAX_HTML_BYTES + 1) },
      { html: "<p>x</p>", from: "evil@evil.example" },
      { html: "<p>x</p>", reply_to: "not an address" },
      { html: "<p>x</p>", subject: "a\r\nb" },
      { html: "<p>x</p>", landingPage: "https://x.example" },
      { html: "<p>x</p>", attachments: [] },
    ]) {
      expect(await createTemplate(h.deps, a as never)).toMatchObject({ ok: false, error: { code: "INFOBIP_INVALID_PARAMETER", httpStatus: 422 } });
    }
    expect(h.calls.length).toBe(0);
    expect(h.audit.length).toBe(0);
  });

  test("a template write over the 512 KiB send limit once the multipart is counted is refused before any call: exactly at the limit passes", async () => {
    const h = harness([json(201, { id: 5 }), json(200, { id: 5 })]);
    const framing = Buffer.byteLength(multipartBody({ html: "" }).body, "utf8") - 0; // boundary length is fixed (k9o- plus a UUID)
    const html = "a".repeat(CREDENTIALED_SEND_MAX_BYTES - framing);
    expect(Buffer.byteLength(multipartBody({ html }).body, "utf8")).toBe(CREDENTIALED_SEND_MAX_BYTES);
    expect(await createTemplate(h.deps, { html })).toMatchObject({ ok: true });
    expect(await updateTemplate(h.deps, { id: 5, html })).toMatchObject({ ok: true });
    expect(h.calls.length).toBe(2);
    expect(await createTemplate(h.deps, { html: html + "a" })).toMatchObject({ ok: false, error: { code: "INFOBIP_EMAIL_INVALID", context: { reason: "request_too_large" } } });
    expect(await updateTemplate(h.deps, { id: 5, html: html + "a" })).toMatchObject({ ok: false, error: { code: "INFOBIP_EMAIL_INVALID", context: { reason: "request_too_large" } } });
    expect(await createTemplate(h.deps, { html: "a".repeat(CREDENTIALED_SEND_MAX_BYTES + 1) })).toMatchObject({ ok: false });
    expect(h.calls.length).toBe(2);
  });

  test("update: PUT multipart with the changed fields only; delete: DELETE; both audit the id only", async () => {
    const h = harness([json(200, { id: 42, name: "Renamed" }), json(200, {})]);
    expect(await updateTemplate(h.deps, { id: 42, name: "Renamed" })).toEqual({ ok: true, value: { id: 42, name: "Renamed" } });
    expect(h.calls[0]?.url).toBe(`${BASE}/42`);
    expect(h.calls[0]?.init.method).toBe("PUT");
    expect(parseMultipart(h.calls[0] as Call)).toEqual({ name: "Renamed" });
    expect(await deleteTemplate(h.deps, { id: 42 })).toEqual({ ok: true, value: { id: 42 } });
    expect(h.calls[1]?.url).toBe(`${BASE}/42`);
    expect(h.calls[1]?.init.method).toBe("DELETE");
    expect(h.calls[1]?.init.body).toBeUndefined();
    expect(h.audit).toEqual([
      { type: "extension.infobip.email.template_updated", template_id: 42 },
      { type: "extension.infobip.email.template_deleted", template_id: 42 },
    ]);
  });

  test("an id that is not a positive integer is refused without a call (no path injection)", async () => {
    const h = harness([json(200, {})]);
    for (const id of [0, -1, 1.5, "41", "41/../x", NaN] as unknown as number[]) {
      expect(await getTemplate(h.deps, { id })).toMatchObject({ ok: false, error: { code: "INFOBIP_INVALID_PARAMETER" } });
      expect(await updateTemplate(h.deps, { id, name: "x" })).toMatchObject({ ok: false });
      expect(await deleteTemplate(h.deps, { id })).toMatchObject({ ok: false });
    }
    expect(await updateTemplate(h.deps, { id: 4 })).toMatchObject({ ok: false });
    expect(h.calls.length).toBe(0);
  });

  test("failures: a refused key, an unreachable host, a 5xx, an invalid host label; 429 is retried twice and no audit is written", async () => {
    expect(await listTemplates(harness([json(401, {})]).deps)).toMatchObject({ ok: false, error: { code: "INFOBIP_KEY_INVALID" } });
    expect(await getTemplate(harness([new Error("down")]).deps, { id: 1 })).toMatchObject({ ok: false, error: { code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", context: { reason: "provider_unreachable" } } });
    const five = harness([json(500, {})]);
    expect(await deleteTemplate(five.deps, { id: 1 })).toMatchObject({ ok: false, error: { code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE" } });
    expect(five.calls.length).toBe(1);
    expect(five.audit.length).toBe(0);
    const limited = harness([json(429, {}), json(429, {}), json(200, { templates: [] })]);
    expect(await listTemplates(limited.deps)).toMatchObject({ ok: true });
    expect(limited.calls.length).toBe(3);
    const hostless = harness([json(200, {})], { ...SETTINGS, accountHostLabel: "evil.example.com/" });
    expect(await listTemplates(hostless.deps)).toMatchObject({ ok: false, error: { code: "INFOBIP_ACCOUNT_HOST_INVALID", httpStatus: 409 } });
    expect(hostless.calls.length).toBe(0);
  });
});

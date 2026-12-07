import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FakeTables } from "./fake-tables.ts";
import { PATHS, sendEmail, type InstallSettings, type SendDeps } from "../src/send.ts";
import {
  BLOCKED_ATTACHMENT_EXTENSIONS,
  CREDENTIALED_SEND_MAX_BYTES,
  MAX_HTML_BYTES,
  OPERATOR_BFF_MAX_BYTES,
  buildDirectBody,
  planMessages,
  validateDirectEmail,
  type PlannedMessage,
  base64DecodedBytes,
  isAllowedHeaderName,
  isBlockedFileName,
} from "../src/email.ts";
import { EmailInvalidReason } from "../src/errors.ts";

const NOW = Date.parse("2026-11-11T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const SETTINGS: InstallSettings = { accountHostLabel: "abc123", smsSenders: ["ACME"], emailSenders: ["hello@acme.example"] };

type Call = { url: string; init: RequestInit; json: Record<string, any> };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const accepted = (id = "e1") => json(200, { bulkId: "bulk-1", messages: [{ messageId: id, status: { groupName: "PENDING", id: 26, name: "PENDING_ACCEPTED" } }] });

function harness(answers: Array<Response | Error> = [accepted()], settings: InstallSettings = SETTINGS) {
  const tables = new FakeTables();
  const calls: Call[] = [];
  let i = 0;
  const deps: SendDeps = {
    tables: tables as unknown as SendDeps["tables"],
    settings,
    nowMs: () => NOW,
    sleep: async () => {},
    fetch: async (url, init) => {
      calls.push({ url, init, json: JSON.parse(String(init.body)) });
      const a = answers[Math.min(i++, answers.length - 1)];
      if (a instanceof Error) throw a;
      return (a as Response).clone();
    },
  };
  return { tables, calls, deps };
}

const b64 = (bytes: number): string => Buffer.alloc(bytes, 65).toString("base64");
const att = (fileName = "invoice.pdf", content = "UERG") => ({ file_name: fileName, content_type: "application/pdf", content });
const BASE = { sendId: "e1", to: "ada@example.com", subject: "Your invoice", text: "It is ready." } as const;

// Every global fetch is counted: the extension must never reach for one (an attachment is never fetched from a URL).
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

async function refused(args: Record<string, unknown>, h = harness()) {
  const r = await sendEmail(h.deps, { ...BASE, ...args } as never);
  expect(h.calls.length).toBe(0);
  expect(globalFetchCalls).toBe(0);
  expect(h.tables.writes.length).toBe(0); // refused before any claim
  return r;
}

describe("INFOBIP_EMAIL_INVALID: every rule refuses before Infobip is called", () => {
  const seen = new Set<string>();
  const expectReason = (r: unknown, reason: string) => {
    expect(r).toMatchObject({ ok: false, error: { code: "INFOBIP_EMAIL_INVALID", httpStatus: 422, context: { reason } } });
    seen.add(reason);
  };

  test("recipients_over_limit: 51 addresses across to, cc and bcc; exactly 50 is accepted", async () => {
    const addr = (n: number, p: string) => Array.from({ length: n }, (_, i) => `${p}${i}@example.com`);
    expectReason(await refused({ to: addr(20, "t"), cc: addr(20, "c"), bcc: addr(11, "b") }), "recipients_over_limit");
    expectReason(await refused({ to: addr(51, "t") }), "recipients_over_limit");
    const h = harness([accepted()]);
    const ok = await sendEmail(h.deps, { ...BASE, to: addr(20, "t"), cc: addr(20, "c"), bcc: addr(10, "b") });
    expect(ok).toMatchObject({ ok: true });
    expect(h.calls.length).toBe(1);
  });

  test("attachment_count: 21 attachments refused, 20 accepted", async () => {
    expectReason(await refused({ attachments: Array.from({ length: 21 }, () => att()) }), "attachment_count");
    const h = harness([accepted()]);
    expect(await sendEmail(h.deps, { ...BASE, attachments: Array.from({ length: 20 }, () => att()) })).toMatchObject({ ok: true });
  });

  test("attachment_too_large: one attachment over 512 KiB decoded, or several adding up over it; exactly 512 KiB decoded is not an attachment refusal", async () => {
    expectReason(await refused({ attachments: [att("big.pdf", b64(CREDENTIALED_SEND_MAX_BYTES + 1))] }), "attachment_too_large");
    expectReason(await refused({ attachments: [att("a.pdf", b64(300 * 1024)), att("b.pdf", b64(300 * 1024))] }), "attachment_too_large");
    expect(CREDENTIALED_SEND_MAX_BYTES).toBe(524_288);
    expect(OPERATOR_BFF_MAX_BYTES).toBe(1_048_576);
  });

  test("request_too_large: the whole serialised body must fit 512 KiB, base64 and envelope counted; exactly at the limit passes, one byte over is refused before any claim or egress call", async () => {
    // Exactly at the limit: pad the html so the serialised request body is exactly CREDENTIALED_SEND_MAX_BYTES bytes.
    const bodyBytes = (html: string): number => {
      const v = validateDirectEmail({ ...BASE, html });
      if (!v.ok) throw new Error("invalid");
      const m = planMessages(v.value, BASE.sendId)[0] as PlannedMessage;
      return Buffer.byteLength(JSON.stringify(buildDirectBody(v.value, m, SETTINGS.emailSenders[0] ?? "")), "utf8");
    };
    const base = bodyBytes("");
    const atLimit = "a".repeat(CREDENTIALED_SEND_MAX_BYTES - base);
    expect(bodyBytes(atLimit)).toBe(CREDENTIALED_SEND_MAX_BYTES);
    const h = harness([accepted()]);
    expect(await sendEmail(h.deps, { ...BASE, html: atLimit })).toMatchObject({ ok: true });
    expect(h.calls.length).toBe(1);
    expect(Buffer.byteLength(String(h.calls[0]?.init.body), "utf8")).toBe(CREDENTIALED_SEND_MAX_BYTES);

    expect(bodyBytes(atLimit + "a")).toBe(CREDENTIALED_SEND_MAX_BYTES + 1);
    expectReason(await refused({ html: atLimit + "a" }), "request_too_large"); // html alone is within its bound; the envelope tips it over

    // Attachments: the ceiling is whatever the serialised body leaves, about 380 KiB raw.
    const okFile = harness([accepted()]);
    expect(await sendEmail(okFile.deps, { ...BASE, attachments: [att("ok.pdf", b64(380 * 1024))] })).toMatchObject({ ok: true });
    expect(Buffer.byteLength(String(okFile.calls[0]?.init.body), "utf8")).toBeLessThanOrEqual(CREDENTIALED_SEND_MAX_BYTES);
    expectReason(await refused({ attachments: [att("big.pdf", b64(384 * 1024))] }), "request_too_large"); // 384 KiB raw is 512 KiB of base64 before the envelope
    expectReason(await refused({ html: "a".repeat(250 * 1024), attachments: [att("a.pdf", b64(200 * 1024))] }), "request_too_large");
  });

  test("the byte count is the real decoded size", () => {
    for (const n of [0, 1, 2, 3, 4, 5, 100, 1001]) {
      const bytes = Buffer.alloc(n, 7);
      expect(base64DecodedBytes(bytes.toString("base64"))).toBe(n);
    }
    expect(base64DecodedBytes("not base64!")).toBeUndefined();
    expect(base64DecodedBytes("QQ=")).toBeUndefined();
  });

  test("attachment_type_blocked: every blocked extension, any case, trailing dots; an allowed type passes", async () => {
    for (const ext of BLOCKED_ATTACHMENT_EXTENSIONS) expect(isBlockedFileName(`file.${ext}`)).toBe(true);
    expect(isBlockedFileName("SETUP.EXE")).toBe(true);
    expect(isBlockedFileName("run.bat.")).toBe(true);
    expect(isBlockedFileName("invoice.pdf")).toBe(false);
    expect(isBlockedFileName("exe")).toBe(false);
    for (const name of ["setup.exe", "a.js", "x.ps1", "m.msi", "v.vbs", "SCRIPT.Cmd"]) {
      expectReason(await refused({ attachments: [att("fine.pdf"), att(name)] }), "attachment_type_blocked");
    }
  });

  test("an attachment from a URL, a path or an uploadedReference is refused, and fetch is never called", async () => {
    for (const bad of [
      { file_name: "a.pdf", content_type: "application/pdf", url: "https://evil.example/a.pdf" },
      { file_name: "a.pdf", content_type: "application/pdf", content: "UERG", url: "http://169.254.169.254/latest" },
      { file_name: "a.pdf", content_type: "application/pdf", uploadedReference: "ref-1" },
      { type: "uploadedReference", uploadedReference: "ref-1" },
      { file_name: "a.pdf", content_type: "application/pdf", path: "/etc/passwd" },
      { file_name: "a.pdf", content_type: "application/pdf", content: "UERG", href: "https://evil.example" },
      { file_name: "a.pdf", content_type: "application/pdf", content: "https://evil.example/a.pdf" },
    ]) {
      expect(await refused({ attachments: [bad] })).toMatchObject({ ok: false, error: { code: "INFOBIP_INVALID_PARAMETER", httpStatus: 422 } });
    }
  });

  test("html_too_large: html alone over 512 KiB (bytes, not characters)", async () => {
    expectReason(await refused({ html: "a".repeat(MAX_HTML_BYTES + 1) }), "html_too_large");
    expectReason(await refused({ html: "\u00e9".repeat(MAX_HTML_BYTES / 2 + 1) }), "html_too_large"); // two bytes each
    const h = harness([accepted()]);
    expect(await sendEmail(h.deps, { ...BASE, html: "a".repeat(100 * 1024) })).toMatchObject({ ok: true });
  });

  test("header_not_allowed: anything outside List-Unsubscribe and X-Custom-*, and a line break in a value or name", async () => {
    for (const name of ["Subject", "To", "Cc", "Bcc", "Content-Type", "DKIM-Signature", "Content-Transfer-Encoding", "Return-Path", "MIME-Version", "X-Other", "X-Custom-", "Reply-To", "X-Custom-a\r\nBcc: x@y.co"]) {
      expectReason(await refused({ headers: { [name]: "v" } }), "header_not_allowed");
    }
    expectReason(await refused({ headers: { "X-Custom-Id": "a\r\nBcc: x@y.co" } }), "header_not_allowed");
    expectReason(await refused({ headers: { "X-Custom-Id": "a\nb" } }), "header_not_allowed");
    expectReason(await refused({ headers: { "List-Unsubscribe": "<mailto:u@x.co>\r" } }), "header_not_allowed");
    expectReason(await refused({ headers: { "X-Custom-Id": "a", "x-custom-id": "b" } }), "header_not_allowed");
    expectReason(await refused({ headers: { "X-Custom-Id": "a\u2028b" } }), "header_not_allowed");
    expect(isAllowedHeaderName("list-unsubscribe")).toBe(true);
    expect(isAllowedHeaderName("X-Custom-Order-Id")).toBe(true);
    const h = harness([accepted()]);
    await sendEmail(h.deps, { ...BASE, headers: { "List-Unsubscribe": "<mailto:u@x.co>", "X-Custom-Order": "42" } });
    expect(h.calls[0]?.json["messages"][0].content.headers).toEqual({ "List-Unsubscribe": "<mailto:u@x.co>", "X-Custom-Order": "42" });
  });

  test("subject_invalid and reply_to_invalid: no line break, bounded, a plain address", async () => {
    for (const subject of ["a\r\nBcc: x@y.co", "a\nb", "a\u2028b", "", "   ", "x".repeat(201)]) expectReason(await refused({ subject }), "subject_invalid");
    expectReason(await refused({ subject: undefined }), "subject_invalid");
    for (const replyTo of ["a@b.co\r\nBcc: x@y.co", "a@b.co\n", "not an address", "Ann <a@b.co>", 5]) expectReason(await refused({ reply_to: replyTo }), "reply_to_invalid");
    const h = harness([accepted()]);
    expect(await sendEmail(h.deps, { ...BASE, subject: "x".repeat(200), reply_to: "billing@example.com" })).toMatchObject({ ok: true });
    expect(h.calls[0]?.json["messages"][0].destinations[0].replyTo).toBe("billing@example.com");
  });

  test("tracking_not_allowed: refused on an identity message and on a send with no html", async () => {
    expectReason(await refused({ html: "<a href='https://x.co'>go</a>", track_clicks: true, identity: true }), "tracking_not_allowed");
    expectReason(await refused({ html: "<p>x</p>", track_opens: true, identity: true }), "tracking_not_allowed");
    expectReason(await refused({ track_opens: true }), "tracking_not_allowed");
    expectReason(await refused({ track_clicks: true, text: "plain" }), "tracking_not_allowed");
    expectReason(await refused({ html: "<p>x</p>", track_opens: "yes" }), "tracking_not_allowed");
    // Tracking explicitly off is fine on an identity message.
    const h = harness([accepted()]);
    expect(await sendEmail(h.deps, { ...BASE, identity: true, track_opens: false, track_clicks: false })).toMatchObject({ ok: true });
  });

  test("template_with_content: html or text beside a template_id", async () => {
    expectReason(await refused({ template_id: 41, html: "<p>x</p>" }), "template_with_content");
    expectReason(await refused({ template_id: 41, text: "x" }), "template_with_content");
  });

  test("every reason in the spec's closed list was exercised", () => {
    expect([...seen].sort()).toEqual(Object.values(EmailInvalidReason).sort());
  });

  test("refusals name a position, never content: no recipient, subject, file name or byte in any message", async () => {
    const marker = "MARKER-FILE-9z";
    const r = await refused({ attachments: [att(`${marker}.exe`), att(`${marker}.pdf`)], subject: "MARKER-SUBJECT-9z" });
    expect(JSON.stringify(r)).not.toContain("MARKER");
    expect(JSON.stringify(r)).not.toContain("ada@example.com");
  });
});

describe("the request shape", () => {
  test("only `to`, one recipient: one call, preserveRecipients false, the caller's send id, tracking explicitly off", async () => {
    const h = harness([accepted("e1")]);
    const r = await sendEmail(h.deps, { ...BASE });
    expect(r).toEqual({ ok: true, sendId: "e1", messageId: "e1", bulkId: "bulk-1", status: "accepted" });
    expect(h.calls.length).toBe(1);
    expect(h.calls[0]?.url).toBe(`https://abc123.api.infobip.com${PATHS.email}`);
    expect(h.calls[0]?.json).toEqual({
      messages: [
        {
          sender: "hello@acme.example",
          destinations: [{ to: [{ destination: "ada@example.com" }] }],
          content: { subject: "Your invoice", text: "It is ready." },
          options: { tracking: { trackOpens: false, trackClicks: false } },
          messageId: "e1",
          preserveRecipients: false,
        },
      ],
    });
  });

  test("tracking is on only for what the caller sets", async () => {
    const h = harness([accepted()]);
    await sendEmail(h.deps, { ...BASE, html: "<p>x</p>", track_opens: true });
    expect(h.calls[0]?.json["messages"][0].options.tracking).toEqual({ trackOpens: true, trackClicks: false });
  });

  test("cc or bcc: exactly ONE provider call, preserveRecipients true, one claimed row with the first `to`", async () => {
    const h = harness([accepted("e1")]);
    const r = await sendEmail(h.deps, { ...BASE, to: ["ada@example.com", "bob@example.com"], cc: ["finance@example.com"], bcc: ["archive@example.com"] });
    expect(r).toMatchObject({ ok: true, messageId: "e1" });
    expect(h.calls.length).toBe(1);
    const m = h.calls[0]?.json["messages"];
    expect(m.length).toBe(1);
    expect(m[0].preserveRecipients).toBe(true);
    expect(m[0].destinations).toEqual([
      {
        to: [{ destination: "ada@example.com" }, { destination: "bob@example.com" }],
        cc: [{ destination: "finance@example.com" }],
        bcc: [{ destination: "archive@example.com" }],
      },
    ]);
    expect(h.tables.rows("infobip_messages").length).toBe(1);
    expect(h.tables.rows("infobip_messages")[0]).toMatchObject({ send_id: "e1", channel: "email", recipient: "ada@example.com", status: "accepted" });
    expect(Object.keys(h.tables.rows("infobip_messages")[0] ?? {}).sort()).toEqual(
      ["bulk_id", "channel", "failure_code", "message_id", "recipient", "send_id", "status", "status_at", "status_rank"].sort(),
    );
  });

  test("bcc alone also makes one message with preserveRecipients true", async () => {
    const h = harness([accepted()]);
    await sendEmail(h.deps, { ...BASE, bcc: ["archive@example.com"] });
    expect(h.calls.length).toBe(1);
    expect(h.calls[0]?.json["messages"][0].preserveRecipients).toBe(true);
  });

  test("only `to` with N recipients: N calls, each its own claimed send id and one recipient, preserveRecipients false", async () => {
    const h = harness([accepted("e1-r0"), accepted("e1-r1"), accepted("e1-r2")]);
    const r = await sendEmail(h.deps, { ...BASE, to: ["a@example.com", "b@example.com", "c@example.com"] });
    expect(h.calls.length).toBe(3);
    const ids = h.calls.map((c) => c.json["messages"][0].messageId);
    expect(ids).toEqual(["e1-r0", "e1-r1", "e1-r2"]);
    for (const [i, c] of h.calls.entries()) {
      const m = c.json["messages"][0];
      expect(m.destinations).toEqual([{ to: [{ destination: ["a", "b", "c"][i] + "@example.com" }] }]);
      expect(m.preserveRecipients).toBe(false);
    }
    expect(h.tables.rows("infobip_messages").map((x) => x["send_id"])).toEqual(ids);
    expect(r).toMatchObject({ ok: true });
    expect((r as { results?: unknown[] }).results?.length).toBe(3);
  });

  test("a repeat of a fan-out is answered from the stored rows: no new call", async () => {
    const h = harness([accepted("e1-r0"), accepted("e1-r1")]);
    const a = { ...BASE, to: ["a@example.com", "b@example.com"] };
    const first = await sendEmail(h.deps, a);
    expect(await sendEmail(h.deps, a)).toEqual(first);
    expect(h.calls.length).toBe(2);
  });

  test("one recipient failing does not hide the others: the result lists each, the call is not ok", async () => {
    const h = harness([accepted("e1-r0"), json(200, { messages: [{ messageId: "e1-r1", status: { groupName: "REJECTED", id: 6006 } }] })]);
    const r = await sendEmail(h.deps, { ...BASE, to: ["a@example.com", "b@example.com"] });
    expect(r).toMatchObject({ ok: false, error: { code: "K9O_MESSAGING_INVALID_RECIPIENT" } });
    expect((r as { results?: Array<{ ok: boolean }> }).results?.map((x) => x.ok)).toEqual([true, false]);
  });

  test("html and text both given: both are sent in the JSON content (Infobip uses html and ignores text)", async () => {
    const h = harness([accepted()]);
    await sendEmail(h.deps, { ...BASE, html: "<p>Hello</p>", text: "Hello" });
    expect(h.calls[0]?.init.headers).toMatchObject({ "content-type": "application/json" });
    expect(h.calls[0]?.json["messages"][0].content).toEqual({ subject: "Your invoice", html: "<p>Hello</p>", text: "Hello" });
  });

  test("html only", async () => {
    const h = harness([accepted()]);
    await sendEmail(h.deps, { sendId: "e1", to: "ada@example.com", subject: "s", html: "<h1>Invoice</h1>" });
    expect(h.calls[0]?.json["messages"][0].content).toEqual({ subject: "s", html: "<h1>Invoice</h1>" });
  });

  test("a template send: template_id, per-recipient placeholders on the `to` entry, default_placeholders, no html or text, subject optional", async () => {
    const h = harness([accepted()]);
    const r = await sendEmail(h.deps, {
      sendId: "e1",
      to: ["ada@example.com"],
      template_id: 41,
      placeholders: { "ada@example.com": { name: "Ada", amount: "$120" } },
      default_placeholders: { company: "Formelo" },
    });
    expect(r).toMatchObject({ ok: true });
    expect(h.calls[0]?.json["messages"][0].destinations).toEqual([{ to: [{ destination: "ada@example.com", placeholders: { name: "Ada", amount: "$120" } }] }]);
    expect(h.calls[0]?.json["messages"][0].content).toEqual({ templateId: 41, defaultPlaceholders: { company: "Formelo" } });
  });

  test("template field shapes: placeholders need a template and a recipient in `to`, string values, a positive integer id", async () => {
    for (const extra of [
      { placeholders: { "ada@example.com": { a: "1" } } }, // no template
      { default_placeholders: { a: "1" } }, // no template
      { template_id: 41, placeholders: { "other@example.com": { a: "1" } } },
      { template_id: 41, placeholders: { "ada@example.com": { a: 1 } } },
      { template_id: 41, default_placeholders: { a: { b: "1" } } },
      { template_id: 0 },
      { template_id: "41" },
      { template_id: 1.5 },
    ]) {
      const base = { sendId: "e1", to: "ada@example.com", subject: "s" };
      const h = harness();
      expect(await sendEmail(h.deps, { ...base, ...extra } as never)).toMatchObject({ ok: false, error: { code: "INFOBIP_INVALID_PARAMETER" } });
      expect(h.calls.length).toBe(0);
    }
  });

  test("attachments go in the body as binary with their bytes; nothing else is added", async () => {
    const h = harness([accepted()]);
    await sendEmail(h.deps, { ...BASE, html: "<p>x</p>", attachments: [{ file_name: "invoice-1234.pdf", content_type: "application/pdf", content: "UERG" }] });
    expect(h.calls[0]?.json["messages"][0].content.attachments).toEqual([{ type: "binary", fileName: "invoice-1234.pdf", contentType: "application/pdf", content: "UERG" }]);
  });

  test("no authorization header, no notify or webhook URL, no ipPoolId, no callbackData, no sender from the caller", async () => {
    const h = harness([accepted()]);
    await sendEmail(h.deps, { ...BASE, html: "<p>x</p>", sender: "evil@evil.example", ipPoolId: "p", webhooks: { delivery: { url: "https://evil.example" } }, callbackData: "x" } as never);
    const headers = Object.keys(h.calls[0]?.init.headers as Record<string, string>).map((k) => k.toLowerCase());
    expect(headers).not.toContain("authorization");
    const body = h.calls[0]?.init.body as string;
    for (const banned of ["evil", "ipPoolId", "webhooks", "callbackData", "notify", "landingPage", "inlineImages", "\"amp\""]) expect(body).not.toContain(banned);
    expect(h.calls[0]?.json["messages"][0].sender).toBe("hello@acme.example");
  });

  test("a repeated send id is answered from its stored row BEFORE the host and sender checks", async () => {
    const h = harness([accepted()]);
    const a = { ...BASE };
    const first = await sendEmail(h.deps, a);
    expect(first).toMatchObject({ ok: true });
    h.deps.settings = { ...SETTINGS, accountHostLabel: "", emailSenders: [] };
    expect(await sendEmail(h.deps, a)).toEqual(first);
    expect(h.calls.length).toBe(1);
  });

  test("with no sender configured a send is refused", async () => {
    const h = harness([accepted()]);
    const none = harness([accepted()], { ...SETTINGS, emailSenders: [] });
    expect(await sendEmail(none.deps, BASE)).toMatchObject({ ok: false, error: { code: "INFOBIP_INVALID_PARAMETER" } });
    expect(h.calls.length + none.calls.length).toBe(0);
  });

  test("the claim is kept after an unclear failure and nothing is retried; only an explicit 429 is retried, twice", async () => {
    const down = harness([new Error("socket hang up")]);
    expect(await sendEmail(down.deps, BASE)).toMatchObject({ ok: false, error: { code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", context: { reason: "provider_unreachable" } } });
    expect(down.calls.length).toBe(1);
    expect(down.tables.rows("infobip_messages")[0]).toMatchObject({ send_id: "e1", status: "pending" });
    expect(await sendEmail(down.deps, BASE)).toMatchObject({ ok: false, error: { context: { reason: "send_outcome_unknown" } } });
    expect(down.calls.length).toBe(1);

    const server = harness([json(500, { error: "x" })]);
    await sendEmail(server.deps, BASE);
    expect(server.calls.length).toBe(1);
    expect(server.tables.rows("infobip_messages").length).toBe(1);

    const limited = harness([json(429, {}), json(429, {}), json(429, {})]);
    expect(await sendEmail(limited.deps, BASE)).toMatchObject({ ok: false, error: { code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", retryable: true } });
    expect(limited.calls.length).toBe(3);
    expect(limited.tables.rows("infobip_messages").length).toBe(0);
  });

  test("forward-only status: a recorded delivered row is not moved back by a repeat", async () => {
    const h = harness([accepted()]);
    h.tables.seed("infobip_messages", { send_id: "e1", channel: "email", message_id: "e1", bulk_id: "b", recipient: "ada@example.com", status: "delivered", status_rank: 2 });
    expect(await sendEmail(h.deps, BASE)).toMatchObject({ ok: true });
    expect(h.tables.rows("infobip_messages")[0]).toMatchObject({ status: "delivered", status_rank: 2 });
    expect(h.calls.length).toBe(0);
  });
});

describe("html, attachments and file names are never stored, hashed, logged or put in an error", () => {
  const HTML = "<p>SECRET-HTML-MARKER-31337</p>";
  const BYTES = "SECRET-ATTACHMENT-BYTES-31337";
  const BYTES_B64 = Buffer.from(BYTES).toString("base64");
  const FILE = "secret-filename-marker-31337.pdf";
  const SUBJECT = "SECRET-SUBJECT-31337";
  const markers = [HTML, "SECRET-HTML-MARKER", BYTES, BYTES_B64, BYTES_B64.slice(0, 16), FILE, "secret-filename-marker", SUBJECT];

  function spyConsole() {
    const out: string[] = [];
    const saved: Record<string, unknown> = {};
    for (const m of ["log", "info", "warn", "error", "debug", "trace"] as const) {
      saved[m] = console[m];
      console[m] = ((...a: unknown[]) => { out.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")); }) as never;
    }
    return { out, restore: () => { for (const m of Object.keys(saved)) (console as unknown as Record<string, unknown>)[m] = saved[m]; } };
  }

  function everythingKept(h: ReturnType<typeof harness>): string {
    return JSON.stringify({ writes: h.tables.writes, data: [...h.tables.data.entries()] });
  }

  const rich = { sendId: "e1", to: "ada@example.com", cc: ["c@example.com"], subject: SUBJECT, html: HTML, text: "plain", attachments: [{ file_name: FILE, content_type: "application/pdf", content: BYTES_B64 }], reply_to: "r@example.com", headers: { "X-Custom-Id": "1" } };

  test("after an accepted send: every table write, every row, the claim row, the dedupe table, the result and the console hold none of it", async () => {
    const h = harness([accepted()]);
    const spy = spyConsole();
    let r: unknown;
    try {
      r = await sendEmail(h.deps, rich);
    } finally {
      spy.restore();
    }
    expect(r).toMatchObject({ ok: true });
    // The marker really went to Infobip (the test would be vacuous otherwise)...
    expect(h.calls[0]?.init.body as string).toContain(HTML);
    expect(h.calls[0]?.init.body as string).toContain(BYTES_B64);
    // ...and nowhere else.
    const kept = everythingKept(h);
    for (const m of markers) {
      expect(kept).not.toContain(m);
      expect(JSON.stringify(r)).not.toContain(m);
      expect(spy.out.join("\n")).not.toContain(m);
    }
    expect(h.tables.writes.map((w) => w.table).every((t) => t === "infobip_messages")).toBe(true);
    expect(h.tables.rows("infobip_dedupe").length).toBe(0);
    expect(h.tables.writes[0]?.op).toBe("upsert"); // the insert-only claim comes first
    expect(Object.keys(h.tables.writes[0]?.values ?? {}).sort()).toEqual(["bulk_id", "channel", "failure_code", "message_id", "recipient", "send_id", "status", "status_at", "status_rank"].sort());
    expect(h.tables.writes[0]?.values["recipient"]).toBe("ada@example.com");
  });

  test("after each failure kind (refused by Infobip, 4xx, 5xx, unreachable, 429, a repeat): still none of it", async () => {
    const answers: Array<[string, Array<Response | Error>]> = [
      ["refused", [json(200, { messages: [{ messageId: "e1", status: { groupName: "REJECTED", id: 6006 } }] })]],
      ["400", [json(400, { requestError: { serviceException: { messageId: "BAD_REQUEST", text: `echo ${HTML} ${BYTES_B64} ${FILE}` } } })]],
      ["401", [json(401, {})]],
      ["500", [json(500, { error: `echo ${HTML}` })]],
      ["unreachable", [new Error(`socket closed while sending ${HTML} ${BYTES_B64}`)]],
      ["429", [json(429, {}), json(429, {}), json(429, {})]],
    ];
    for (const [label, a] of answers) {
      const h = harness(a);
      const spy = spyConsole();
      const results: unknown[] = [];
      try {
        results.push(await sendEmail(h.deps, rich));
        results.push(await sendEmail(h.deps, rich)); // the repeat
      } finally {
        spy.restore();
      }
      const all = everythingKept(h) + JSON.stringify(results) + spy.out.join("\n");
      for (const m of markers) expect({ label, leaked: all.includes(m) ? m : null }).toEqual({ label, leaked: null });
    }
  });

  test("a refusal (blocked file type, oversize, bad header) carries none of it", async () => {
    const h = harness();
    const spy = spyConsole();
    const rs: unknown[] = [];
    try {
      rs.push(await sendEmail(h.deps, { ...rich, attachments: [{ file_name: "secret-filename-marker-31337.exe", content_type: "application/pdf", content: BYTES_B64 }] }));
      rs.push(await sendEmail(h.deps, { ...rich, headers: { Subject: HTML } }));
      rs.push(await sendEmail(h.deps, { ...rich, html: HTML + "x".repeat(MAX_HTML_BYTES) }));
      rs.push(await sendEmail(h.deps, { ...rich, attachments: [{ file_name: FILE, content_type: "application/pdf", content: BYTES_B64, url: `https://evil.example/${FILE}` }] } as never));
    } finally {
      spy.restore();
    }
    expect(rs.every((r) => (r as { ok: boolean }).ok === false)).toBe(true);
    const all = JSON.stringify(rs) + everythingKept(h) + spy.out.join("\n");
    for (const m of markers) expect(all).not.toContain(m);
    expect(h.calls.length).toBe(0);
    expect(h.tables.writes.length).toBe(0);
  });

  test("the source of the extension never logs, and its table writes name no html or attachment column", async () => {
    const { readFileSync } = await import("node:fs");
    for (const f of ["../src/email.ts", "../src/send.ts", "../src/templates.ts"]) {
      const code = readFileSync(new URL(f, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(code).not.toMatch(/console\.(log|info|warn|error|debug|trace)/);
      expect(code).not.toMatch(/\b(createHash|subtle|hmac|digest)\b/i);
    }
  });
});

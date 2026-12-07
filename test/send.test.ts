import { describe, expect, test } from "bun:test";
import { FakeTables } from "./fake-tables.ts";
import { PATHS, accountBaseUrl, buildBody, dispatch, normaliseRecipient, placeCall, sendSms, type InstallSettings, type SendDeps, type SendRequest } from "../src/send.ts";

const NOW = Date.parse("2026-11-10T12:00:00.000Z");
const SETTINGS: InstallSettings = {
  accountHostLabel: "abc123",
  smsSenders: ["ACME"],
  voiceSender: "442071838750",
  emailSenders: ["hello@acme.example"],
  whatsappSender: "447860099299",
};

type Call = { url: string; init: RequestInit; json: Record<string, any> };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function harness(answers: Array<Response | Error>, settings: InstallSettings = SETTINGS) {
  const tables = new FakeTables();
  const calls: Call[] = [];
  const sleeps: number[] = [];
  let i = 0;
  const deps: SendDeps = {
    tables: tables as unknown as SendDeps["tables"],
    settings,
    nowMs: () => NOW,
    sleep: async (ms) => { sleeps.push(ms); },
    fetch: async (url, init) => {
      calls.push({ url, init, json: JSON.parse(String(init.body)) });
      const a = answers[Math.min(i++, answers.length - 1)];
      if (a instanceof Error) throw a;
      return a as Response;
    },
  };
  return { tables, calls, sleeps, deps };
}

const smsOk = (id = "s1") => json(200, { bulkId: "bulk-1", messages: [{ messageId: id, status: { groupId: 1, groupName: "PENDING", id: 26, name: "PENDING_ACCEPTED" } }] });

describe("SMS", () => {
  test("posts to the v3 route on the account host, with the send id as messageId and callbackData, and records only ids", async () => {
    const h = harness([smsOk("s1")]);
    const r = await sendSms(h.deps, { sendId: "s1", to: "+1 (415) 555-0100", text: "Your order shipped" });
    expect(r).toEqual({ ok: true, sendId: "s1", messageId: "s1", bulkId: "bulk-1", status: "accepted" });
    expect(h.calls[0]?.url).toBe(`https://abc123.api.infobip.com${PATHS.sms}`);
    expect(h.calls[0]?.json).toEqual({
      messages: [{ sender: "ACME", destinations: [{ to: "14155550100", messageId: "s1" }], content: { text: "Your order shipped" }, callbackData: "s1" }],
    });
    const row = h.tables.rows("infobip_messages")[0];
    expect(row).toMatchObject({ send_id: "s1", channel: "sms", recipient: "14155550100", status: "accepted", status_rank: 0, bulk_id: "bulk-1" });
    expect(JSON.stringify(h.tables.writes)).not.toContain("Your order shipped");
  });

  test("the extension sets no authorization header, notify URL or callback URL", async () => {
    const h = harness([smsOk()]);
    await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" });
    const headers = Object.keys(h.calls[0]?.init.headers as Record<string, string>).map((k) => k.toLowerCase());
    expect(headers).not.toContain("authorization");
    const body = h.calls[0]?.init.body as string;
    for (const banned of ["notifyUrl", "webhooks", "url", "callbackUrl"]) expect(body).not.toContain(banned);
  });

  test("a repeated send id returns the original acceptance with the stored id and Infobip is not called again", async () => {
    const h = harness([smsOk()]);
    const first = await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" });
    expect(first).toEqual({ ok: true, sendId: "s1", messageId: "s1", bulkId: "bulk-1", status: "accepted" });
    const again = await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" });
    expect(again).toEqual(first);
    expect(h.calls.length).toBe(1);
  });

  test("a repeat returns the id Infobip answered with, not a recomputed one, even after delivery moved the status on", async () => {
    const h = harness([smsOk()]);
    h.tables.seed("infobip_messages", { send_id: "s1", channel: "sms", message_id: "INFOBIP-ID-9", bulk_id: "bulk-9", recipient: "14155550100", status: "delivered", status_rank: 2 });
    expect(await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" })).toEqual({ ok: true, sendId: "s1", messageId: "INFOBIP-ID-9", bulkId: "bulk-9", status: "accepted" });
    expect(h.calls.length).toBe(0);
  });

  test("a repeat of a failed send returns the original failure (provider_rejected, the stored code) and makes no call", async () => {
    const h = harness([json(200, { messages: [{ messageId: "s1", status: { groupName: "REJECTED", id: 6006 } }] })]);
    expect(await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" })).toMatchObject({ ok: false, error: { code: "K9O_MESSAGING_INVALID_RECIPIENT" } });
    const again = await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" });
    expect(again).toMatchObject({
      ok: false,
      error: { code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", httpStatus: 502, context: { reason: "provider_rejected", provider_code: "6006" } },
    });
    expect(h.calls.length).toBe(1);
  });

  test("a repeat of a pending send (original attempt unclear) is send_outcome_unknown and makes no call", async () => {
    const h = harness([smsOk()]);
    h.tables.seed("infobip_messages", { send_id: "s1", channel: "sms", message_id: "s1", recipient: "14155550100", status: "pending", status_rank: -1 });
    expect(await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" })).toMatchObject({
      ok: false,
      error: { code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", httpStatus: 502, context: { reason: "send_outcome_unknown" } },
    });
    expect(h.calls.length).toBe(0);
  });

  test("a repeat is answered even if the settings changed since: no sender, an invalid host label", async () => {
    const h = harness([smsOk()]);
    const first = await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" });
    h.deps.settings = { ...SETTINGS, smsSenders: [], accountHostLabel: "" };
    expect(await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" })).toEqual(first);
    expect(h.calls.length).toBe(1);
  });

  test("the same three repeat cases hold for a call, read from infobip_calls", async () => {
    const h = harness([json(200, { messages: [{ messageId: "c1", status: { groupName: "PENDING", id: 26 } }] })]);
    const call = { sendId: "c1", to: "14155550100", text: "hi" };
    const first = await placeCall(h.deps, call);
    expect(first).toEqual({ ok: true, sendId: "c1", messageId: "c1", bulkId: "", status: "accepted" });
    expect(await placeCall(h.deps, call)).toEqual(first);
    expect(h.calls.length).toBe(1);

    h.tables.seed("infobip_calls", { send_id: "c2", message_id: "c2", recipient: "14155550100", status: "reported", outcome: "answered" });
    expect(await placeCall(h.deps, { ...call, sendId: "c2" })).toMatchObject({ ok: true, messageId: "c2", status: "accepted" });
    h.tables.seed("infobip_calls", { send_id: "c3", message_id: "c3", recipient: "14155550100", status: "failed", failure_code: "7036" });
    expect(await placeCall(h.deps, { ...call, sendId: "c3" })).toMatchObject({ ok: false, error: { context: { reason: "provider_rejected", provider_code: "7036" } } });
    h.tables.seed("infobip_calls", { send_id: "c4", message_id: "c4", recipient: "14155550100", status: "pending" });
    expect(await placeCall(h.deps, { ...call, sendId: "c4" })).toMatchObject({ ok: false, error: { context: { reason: "send_outcome_unknown" } } });
    expect(h.calls.length).toBe(1);
  });

  test("a sender is never taken from the caller: the request has no sender field and the first configured one is used", async () => {
    const h = harness([smsOk()], { ...SETTINGS, smsSenders: ["FIRST", "SECOND"] });
    await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi", sender: "EVIL" } as never);
    expect(h.calls[0]?.json["messages"][0].sender).toBe("FIRST");
  });

  test("no sender configured, or an invalid host label: refused before any call", async () => {
    const none = harness([smsOk()], { ...SETTINGS, smsSenders: [] });
    expect(await sendSms(none.deps, { sendId: "s1", to: "14155550100", text: "hi" })).toMatchObject({ ok: false, error: { code: "INFOBIP_INVALID_PARAMETER" } });
    const badHost = harness([smsOk()], { ...SETTINGS, accountHostLabel: "evil.example.com/" });
    expect(await sendSms(badHost.deps, { sendId: "s1", to: "14155550100", text: "hi" })).toMatchObject({ ok: false, error: { code: "INFOBIP_ACCOUNT_HOST_INVALID", httpStatus: 409 } });
    expect(none.calls.length + badHost.calls.length).toBe(0);
    expect(none.tables.rows("infobip_messages").length + badHost.tables.rows("infobip_messages").length).toBe(0);
  });

  test("a refused destination in a 200 answer is recorded failed with the mapped error", async () => {
    const h = harness([json(200, { messages: [{ messageId: "s1", status: { groupId: 5, groupName: "REJECTED", id: 6006, name: "REJECTED_X" } }] })]);
    const r = await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" });
    expect(r).toMatchObject({ ok: false, error: { code: "K9O_MESSAGING_INVALID_RECIPIENT", infobipId: "6006" } });
    expect(h.tables.rows("infobip_messages")[0]).toMatchObject({ status: "failed", status_rank: 2, failure_code: "6006" });
  });
});

describe("failure handling: no blind retry", () => {
  test("a transport error keeps the claim and is not retried; a later report can still tie to the row", async () => {
    const h = harness([new Error("socket hang up")]);
    const r = await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" });
    expect(r).toMatchObject({ ok: false, error: { code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", retryable: false, context: { reason: "provider_unreachable" } } });
    expect(h.calls.length).toBe(1);
    expect(h.tables.rows("infobip_messages")[0]).toMatchObject({ send_id: "s1", message_id: "s1", status: "pending", status_rank: -1 });
    const retry = await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" });
    expect(retry).toMatchObject({ ok: false, error: { code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", context: { reason: "send_outcome_unknown" } } });
    expect(h.calls.length).toBe(1);
  });

  test("a 5xx is not retried: one call, provider_server_error, the claim is kept", async () => {
    const h = harness([json(503, {})]);
    const r = await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" });
    expect(r).toMatchObject({ ok: false, error: { code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", retryable: false, context: { reason: "provider_server_error" } } });
    expect(h.calls.length).toBe(1);
    expect(h.tables.rows("infobip_messages").length).toBe(1);
  });

  test("an explicit 429 is retried with backoff (Retry-After honoured), then succeeds", async () => {
    const h = harness([json(429, {}, { "retry-after": "2" }), json(429, {}), smsOk()]);
    const r = await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" });
    expect(r.ok).toBe(true);
    expect(h.calls.length).toBe(3);
    expect(h.sleeps).toEqual([2000, 1000]);
  });

  test("429 past the retry limit releases the claim so the platform's retry is not refused, and is marked retryable", async () => {
    const h = harness([json(429, {})]);
    const r = await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" });
    expect(r).toMatchObject({ ok: false, error: { code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", retryable: true, context: { reason: "provider_rate_limited" } } });
    expect(h.calls.length).toBe(3);
    expect(h.tables.rows("infobip_messages").length).toBe(0);
  });

  test("401 and 403 mean the key or scope was refused: INFOBIP_KEY_INVALID, failed row carries the HTTP status (reads as reconnect)", async () => {
    for (const status of [401, 403]) {
      const h = harness([json(status, {})]);
      const r = await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" });
      expect(r).toMatchObject({ ok: false, error: { code: "INFOBIP_KEY_INVALID", httpStatus: 401, context: { reason: "provider_unauthorized" } } });
      expect(h.tables.rows("infobip_messages")[0]).toMatchObject({ status: "failed", failure_code: String(status) });
    }
  });

  test("an unexplained 4xx is provider_rejected, is not retried, and is recorded failed", async () => {
    const h = harness([json(400, { requestError: {} })]);
    expect(await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" })).toMatchObject({
      ok: false,
      error: { code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", httpStatus: 502, retryable: false, context: { reason: "provider_rejected" } },
    });
    expect(h.calls.length).toBe(1);
    expect(h.tables.rows("infobip_messages")[0]).toMatchObject({ status: "failed", failure_code: "400" });
  });

  test("a refused message in a 200 answer with an unknown id is provider_rejected and keeps Infobip's id", async () => {
    const h = harness([json(200, { messages: [{ messageId: "s1", status: { groupName: "REJECTED", id: 9999 } }] })]);
    expect(await sendSms(h.deps, { sendId: "s1", to: "14155550100", text: "hi" })).toMatchObject({
      ok: false,
      error: { code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", infobipId: "9999", context: { reason: "provider_rejected", provider_code: "9999" } },
    });
  });
});

describe("voice", () => {
  const ok = json(200, { bulkId: "b", messages: [{ messageId: "c1", status: { groupName: "PENDING", id: 26, name: "PENDING_ACCEPTED" } }] });

  test("posts one-way text to the tts route with only the fixed bounds, records the call, stores no call text", async () => {
    const h = harness([ok]);
    const r = await placeCall(h.deps, { sendId: "c1", to: "+14155550100", text: "Your code is 1 2 3 4 5 6.", language: "en-GB" });
    expect(r.ok).toBe(true);
    expect(h.calls[0]?.url).toBe(`https://abc123.api.infobip.com${PATHS.voice}`);
    expect(h.calls[0]?.json["messages"][0]).toEqual({
      from: "442071838750",
      destinations: [{ to: "14155550100", messageId: "c1" }],
      text: "Your code is 1 2 3 4 5 6.",
      language: "en-GB",
      speechRate: 1,
      callTimeout: 30,
    });
    expect(h.tables.rows("infobip_calls")[0]).toMatchObject({ send_id: "c1", recipient: "14155550100", status: "accepted", outcome: "" });
    expect(JSON.stringify(h.tables.writes)).not.toContain("1 2 3 4");
  });

  test("markup, SSML and template braces are refused, never stripped; a language outside the closed set is refused", async () => {
    const h = harness([ok]);
    for (const text of ["<speak>hi</speak>", "a < b", "Hello {{name}}", "close }} only"]) {
      expect(await placeCall(h.deps, { sendId: "c1", to: "14155550100", text })).toMatchObject({ ok: false, error: { code: "INFOBIP_INVALID_PARAMETER" } });
    }
    expect(await placeCall(h.deps, { sendId: "c1", to: "14155550100", text: "hi", language: "xx-XX" })).toMatchObject({ ok: false });
    expect(h.calls.length).toBe(0);
    expect(h.tables.rows("infobip_calls").length).toBe(0);
  });

  test("the body carries no DTMF option, transfer, notify URL or callback URL", async () => {
    const h = harness([ok]);
    await placeCall(h.deps, { sendId: "c1", to: "14155550100", text: "hi" });
    const body = h.calls[0]?.init.body as string;
    for (const banned of ["maxDtmf", "dtmfTimeout", "callTransfers", "notify", "callback", "url", "ssml"]) expect(body.toLowerCase()).not.toContain(banned.toLowerCase());
  });
});

describe("email (the platform path: dispatch, plain text and a subject)", () => {
  const sendEmail = (deps: SendDeps, a: { sendId: string; to: string; subject?: string; text: string }) => dispatch(deps, { kind: "email", from: "hello@acme.example", ...a });
  const ok = json(200, { bulkId: "eb", messages: [{ to: "ada@example.com", messageId: "e1", status: { groupName: "PENDING", id: 26, name: "PENDING_ACCEPTED" } }] });

  test("posts plain text to the v4 route, one entry for one recipient, subject and text only", async () => {
    const h = harness([ok]);
    const r = await sendEmail(h.deps, { sendId: "e1", to: "ada@example.com", subject: "Your invoice", text: "It is ready." });
    expect(r).toMatchObject({ ok: true, bulkId: "eb", messageId: "e1" });
    expect(h.calls[0]?.url).toBe(`https://abc123.api.infobip.com${PATHS.email}`);
    expect(h.calls[0]?.json).toEqual({
      messages: [{ sender: "hello@acme.example", destinations: [{ to: [{ destination: "ada@example.com" }] }], content: { subject: "Your invoice", text: "It is ready." }, messageId: "e1" }],
    });
    expect(h.tables.rows("infobip_messages")[0]).toMatchObject({ channel: "email", recipient: "ada@example.com" });
    const stored = JSON.stringify(h.tables.writes);
    expect(stored).not.toContain("Your invoice");
    expect(stored).not.toContain("It is ready.");
  });

  test("an email without a subject is refused until the platform carries one; so is a bad address or a header-injecting subject", async () => {
    const h = harness([ok]);
    expect(await sendEmail(h.deps, { sendId: "e1", to: "ada@example.com", text: "x" })).toMatchObject({ ok: false, error: { code: "INFOBIP_INVALID_PARAMETER" } });
    expect(await sendEmail(h.deps, { sendId: "e1", to: "not an address", subject: "s", text: "x" })).toMatchObject({ ok: false });
    expect(await sendEmail(h.deps, { sendId: "e1", to: "ada@example.com", subject: "s\r\nBcc: x@y.z", text: "x" })).toMatchObject({ ok: false });
    expect(h.calls.length).toBe(0);
  });

  test("the body has no html, attachment, cc, bcc, replyTo, tracking or per-request webhook field", async () => {
    const h = harness([ok]);
    await sendEmail(h.deps, { sendId: "e1", to: "ada@example.com", subject: "s", text: "x" });
    const body = h.calls[0]?.init.body as string;
    for (const banned of ["html", "attachment", "cc", "bcc", "replyTo", "tracking", "webhooks", "templateId", "ipPoolId", "preserveRecipients"]) expect(body).not.toContain(`"${banned}`);
  });

  test("the platform path refuses html, cc, bcc, attachments, reply-to, headers, templates and tracking if they are passed: no call, no claim", async () => {
    for (const extra of [{ html: "<b>x</b>" }, { cc: ["a@b.co"] }, { bcc: ["a@b.co"] }, { attachments: [{ fileName: "a.pdf", contentType: "application/pdf", content: "QQ==" }] }, { replyTo: "a@b.co" }, { headers: { "X-Custom-A": "1" } }, { templateId: 4 }, { trackOpens: true }]) {
      const h = harness([ok]);
      const r = await dispatch(h.deps, { kind: "email", sendId: "e1", to: "ada@example.com", subject: "s", text: "x", from: "hello@acme.example", ...extra } as never);
      expect(r).toMatchObject({ ok: false, error: { code: "INFOBIP_INVALID_PARAMETER" } });
      expect(h.calls.length).toBe(0);
      expect(h.tables.rows("infobip_messages").length).toBe(0);
    }
  });

  test("a dropped message for an unverified sending domain (6036) maps to INFOBIP_SENDER_DOMAIN_UNVERIFIED", async () => {
    const h = harness([json(200, { messages: [{ messageId: "e1", status: { groupName: "DROPPED", id: 6036, name: "EC_SENDER_DOMAIN_UNVERIFIED" } }] })]);
    const r = await sendEmail(h.deps, { sendId: "e1", to: "ada@example.com", subject: "s", text: "x" });
    expect(r).toMatchObject({ ok: false, error: { code: "INFOBIP_SENDER_DOMAIN_UNVERIFIED", httpStatus: 409, infobipId: "6036" } });
  });

  test("a suppressed address (6034, 6035) maps to K9O_MESSAGING_DESTINATION_SUPPRESSED", async () => {
    for (const id of [6034, 6035]) {
      const h = harness([json(200, { messages: [{ messageId: "e1", status: { groupName: "DROPPED", id } }] })]);
      expect(await sendEmail(h.deps, { sendId: "e1", to: "ada@example.com", subject: "s", text: "x" })).toMatchObject({ ok: false, error: { code: "K9O_MESSAGING_DESTINATION_SUPPRESSED" } });
    }
  });
});

describe("WhatsApp", () => {
  const okTemplate = json(200, { to: "14155550100", messageCount: 1, messageId: "w1", status: { groupName: "PENDING", id: 7, name: "PENDING_ENROUTE" } });
  const insideWindow = (h: ReturnType<typeof harness>) => h.tables.seed("infobip_windows", { recipient: "14155550100", last_inbound_at: new Date(NOW - 3_600_000).toISOString() });
  const text: SendRequest = { kind: "whatsapp_text", sendId: "w1", to: "+14155550100", text: "Thanks, we have your reply." };
  const buttons: SendRequest = {
    kind: "whatsapp_buttons", sendId: "w2", to: "14155550100", body: "Approve the refund?",
    buttons: [{ id: "A".repeat(22), title: "Approve" }, { id: "B".repeat(22), title: "Reject" }],
  };

  test("a template goes to the template route with positional placeholders and needs no window", async () => {
    const h = harness([okTemplate]);
    const r = await dispatch(h.deps, { kind: "whatsapp_template", sendId: "w1", to: "14155550100", name: "order_shipped", language: "en", values: ["TRACK-ABC", "Tue"] });
    expect(r.ok).toBe(true);
    expect(h.calls[0]?.url).toBe(`https://abc123.api.infobip.com${PATHS.whatsappTemplate}`);
    expect(h.calls[0]?.json["messages"][0]).toEqual({
      from: "447860099299", to: "14155550100", messageId: "w1",
      content: { templateName: "order_shipped", language: "en", templateData: { body: { placeholders: ["TRACK-ABC", "Tue"] } } },
    });
    const stored = JSON.stringify(h.tables.writes);
    expect(stored).not.toContain("TRACK-ABC");
  });

  test("free-form text and buttons outside the 24-hour window are refused before Infobip is called", async () => {
    const h = harness([okTemplate]);
    for (const req of [text, buttons]) {
      expect(await dispatch(h.deps, req)).toMatchObject({ ok: false, error: { code: "K9O_MESSAGING_TEMPLATE_REQUIRED", httpStatus: 422 } });
    }
    expect(h.calls.length).toBe(0);
    expect(h.tables.rows("infobip_messages").length).toBe(0);
  });

  test("a window older than 24 hours is closed; one just inside is open", async () => {
    const old = harness([okTemplate]);
    old.tables.seed("infobip_windows", { recipient: "14155550100", last_inbound_at: new Date(NOW - 24 * 3_600_000).toISOString() });
    expect(await dispatch(old.deps, text)).toMatchObject({ ok: false, error: { code: "K9O_MESSAGING_TEMPLATE_REQUIRED" } });
    const fresh = harness([okTemplate]);
    fresh.tables.seed("infobip_windows", { recipient: "14155550100", last_inbound_at: new Date(NOW - 24 * 3_600_000 + 1000).toISOString() });
    expect((await dispatch(fresh.deps, text)).ok).toBe(true);
  });

  test("inside the window, text goes to the text route and buttons to the buttons route; recorded as whatsapp", async () => {
    const h = harness([okTemplate]);
    insideWindow(h);
    expect((await dispatch(h.deps, text)).ok).toBe(true);
    expect(h.calls[0]?.url).toBe(`https://abc123.api.infobip.com${PATHS.whatsappText}`);
    expect(h.tables.rows("infobip_messages")[0]).toMatchObject({ channel: "whatsapp", recipient: "14155550100" });
    expect((await dispatch(h.deps, buttons)).ok).toBe(true);
    expect(h.calls[1]?.url).toBe(`https://abc123.api.infobip.com${PATHS.whatsappButtons}`);
    expect(h.calls[1]?.json["content"].action.buttons).toEqual([
      { type: "REPLY", id: "A".repeat(22), title: "Approve" },
      { type: "REPLY", id: "B".repeat(22), title: "Reject" },
    ]);
  });

  test("an accepted free-form WhatsApp send repeated after the 24-hour window closed returns the original acceptance: stored id, no call, no TEMPLATE_REQUIRED", async () => {
    let now = NOW;
    const h = harness([okTemplate]);
    h.deps.nowMs = () => now;
    insideWindow(h);
    const first = await dispatch(h.deps, text);
    expect(first).toEqual({ ok: true, sendId: "w1", messageId: "w1", bulkId: "", status: "accepted" });
    now = NOW + 25 * 3_600_000;
    expect(await dispatch(h.deps, text)).toEqual(first);
    expect(h.calls.length).toBe(1);
  });

  test("a repeat of a send a pre-check refused (no row exists) is refused by that pre-check again", async () => {
    const h = harness([okTemplate]);
    for (let i = 0; i < 2; i++) {
      expect(await dispatch(h.deps, text)).toMatchObject({ ok: false, error: { code: "K9O_MESSAGING_TEMPLATE_REQUIRED" } });
    }
    expect(h.calls.length).toBe(0);
    expect(h.tables.rows("infobip_messages").length).toBe(0);
  });

  test("button limits: at most 3, unique titles of at most 20, ids of 22 to 256 URL-safe characters", async () => {
    const h = harness([okTemplate]);
    insideWindow(h);
    const mk = (b: Array<{ id: string; title: string }>): SendRequest => ({ ...buttons, sendId: "x", buttons: b } as SendRequest);
    const id = (c: string) => c.repeat(22);
    for (const bad of [
      mk([]),
      mk([1, 2, 3, 4].map((n) => ({ id: id(String(n)), title: `T${n}` }))),
      mk([{ id: id("a"), title: "Same" }, { id: id("b"), title: "Same" }]),
      mk([{ id: id("a"), title: "x".repeat(21) }]),
      mk([{ id: "short", title: "Ok" }]),
      mk([{ id: "has space".repeat(3), title: "Ok" }]),
      mk([{ id: id("a"), title: "One" }, { id: id("a"), title: "Two" }]),
    ]) {
      expect(await dispatch(h.deps, bad)).toMatchObject({ ok: false, error: { code: "INFOBIP_INVALID_PARAMETER" } });
    }
    expect(h.calls.length).toBe(0);
  });

  test("an unmapped 4xx on a template send is INFOBIP_TEMPLATE_REJECTED; on text it is a provider_rejected failure", async () => {
    const t = harness([json(400, {})]);
    expect(await dispatch(t.deps, { kind: "whatsapp_template", sendId: "w1", to: "14155550100", name: "n", language: "en" })).toMatchObject({ ok: false, error: { code: "INFOBIP_TEMPLATE_REJECTED", httpStatus: 422 } });
    const x = harness([json(400, {})]);
    insideWindow(x);
    expect(await dispatch(x.deps, text)).toMatchObject({ ok: false, error: { code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", context: { reason: "provider_rejected" } } });
  });

  test("documented WhatsApp error ids map as the spec says", async () => {
    const cases: Array<[number, string]> = [
      [7034, "INFOBIP_SENDER_REJECTED"], [7038, "INFOBIP_SENDER_REJECTED"],
      [7002, "K9O_MESSAGING_INVALID_RECIPIENT"], [351, "K9O_MESSAGING_INVALID_RECIPIENT"],
      [7036, "K9O_MESSAGING_PROVIDER_UNAVAILABLE"], [7037, "K9O_MESSAGING_PROVIDER_UNAVAILABLE"], [7032, "K9O_MESSAGING_PROVIDER_UNAVAILABLE"],
      [7033, "K9O_MESSAGING_DESTINATION_SUPPRESSED"], [7030, "K9O_MESSAGING_DESTINATION_SUPPRESSED"],
    ];
    for (const [id, code] of cases) {
      const h = harness([json(200, { to: "14155550100", messageId: "w1", status: { groupName: "REJECTED", id } })]);
      const r = await dispatch(h.deps, { kind: "whatsapp_template", sendId: "w1", to: "14155550100", name: "n", language: "en" });
      expect(r).toMatchObject({ ok: false, error: { code, infobipId: String(id) } });
    }
  });
});

describe("helpers", () => {
  test("recipients: digits only for numbers (no + or 00), addresses and user ids untouched", () => {
    expect(normaliseRecipient("+1 (415) 555-0100")).toBe("14155550100");
    expect(normaliseRecipient("0044 20 7183 8750")).toBe("442071838750");
    expect(normaliseRecipient("ada@example.com")).toBe("ada@example.com");
    expect(normaliseRecipient("US.13491208655302741918")).toBe("US.13491208655302741918");
  });

  test("the host is built from the label in one place", () => {
    expect(accountBaseUrl("abc123")).toBe("https://abc123.api.infobip.com");
    expect(buildBody({ kind: "sms", sendId: "s", to: "1", text: "t" }, SETTINGS)["messages"]).toBeDefined();
  });
});

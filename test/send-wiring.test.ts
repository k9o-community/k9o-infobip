import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";
import { FakeTables } from "./fake-tables.ts";
import { CODE_RE, configSettingsReader, parseEmailTemplates, credentialsFetch, INFOBIP_ROLE, isPlatformSend, MESSAGE_ID_RE, recipientKey, serveSend, type FetchFn, type ServeDeps } from "../src/send-wiring.ts";
import type { InstallSettings } from "../src/send.ts";

const SETTINGS: InstallSettings = { accountHostLabel: "abc123", smsSenders: ["ACME"], voiceSender: "442071838750", emailSenders: ["hello@acme.example"], whatsappSender: "447860099299" };
const CTX = { kind: "messaging.send", pluginToken: "t" };
const BASE = { kind: "messaging.send", sendId: "msg_abc", recipientIndex: 0, to: "+14155550100" };
const frames = {
  sms: { ...BASE, channel: "sms", text: "hi" },
  voice: { ...BASE, channel: "voice", voice: { format: "infobip-tts", instruction: { text: "Your code is 1 2 3 <4>", language: "en" } } },
  email: { ...BASE, channel: "email", to: "a@b.example", subject: "Hello", text: "body", from: "hello@acme.example" },
  whatsapp: { ...BASE, channel: "whatsapp", text: "hi" },
};

type Sent = { role: string; request: { method: string; url: string; headers?: Record<string, string>; body?: string; path?: string } };
function setup(answers: Array<{ status: number; body?: unknown; headers?: Record<string, string> } | Error> = [], settings: InstallSettings | null = SETTINGS) {
  const sent: Sent[] = [];
  const sleeps: number[] = [];
  const tables = new FakeTables();
  tables.seed("infobip_windows", { recipient: "14155550100", last_inbound_at: new Date(Date.now() - 60_000).toISOString() });
  let reads = 0;
  let i = 0;
  const credentials = {
    async send(role: string, request: Sent["request"]) {
      sent.push({ role, request });
      const a = answers[Math.min(i++, answers.length - 1)] ?? { status: 200, body: { bulkId: "b1", messages: [{ messageId: "ignored" }] } };
      if (a instanceof Error) throw a;
      return { status: a.status, headers: a.headers ?? {}, body: new TextEncoder().encode(JSON.stringify(a.body ?? {})) };
    },
  };
  const deps: ServeDeps = {
    depsFor: () => ({
      fetch: credentialsFetch(credentials),
      tables: tables as never,
      settings: { read: async () => (reads++, settings ?? undefined) },
      nowMs: () => Date.now(),
      sleep: async (ms) => { sleeps.push(ms); },
    }),
  };
  return { sent, sleeps, tables, deps, reads: () => reads };
}
const ok = (id: string) => ({ status: 200, body: { bulkId: "b1", messages: [{ messageId: id, status: { groupName: "PENDING", id: 26 } }] } });
const upstream = (sent: boolean | undefined) => Object.assign(new Error("down"), { code: "K9O_UPSTREAM_UNAVAILABLE", context: sent === undefined ? {} : { sent } });

describe("the guard", () => {
  test("a forged frame on any other context sends nothing and reads no settings", async () => {
    for (const context of [undefined, null, {}, { kind: "function" }, { kind: "mcp_tool" }, { kind: "bff" }, "messaging.send"]) {
      const h = setup();
      const r = await serveSend({ payload: frames.sms, context }, h.deps);
      expect(r).toMatchObject({ result: "failed", code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", reason: "not_a_platform_dispatch" });
      expect(h.sent.length).toBe(0);
      expect(h.reads()).toBe(0);
      expect(h.tables.writes.length).toBe(0);
    }
    expect(isPlatformSend({ kind: "messaging.send" })).toBe(true);
  });
  test("a malformed frame on a platform context sends nothing and reads nothing", async () => {
    for (const payload of [null, "x", {}, { ...frames.sms, sendId: "bad id" }, { ...frames.sms, recipientIndex: -1 }, { ...frames.sms, recipientIndex: 1.5 }, { ...frames.sms, to: "" }, { ...frames.sms, text: undefined }, { ...frames.email, subject: undefined }, { ...frames.voice, voice: undefined }, { ...frames.sms, channel: "chat" }]) {
      const h = setup();
      const r = await serveSend({ payload, context: CTX }, h.deps);
      expect(r).toMatchObject({ result: "failed", code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE" });
      expect(h.sent.length).toBe(0);
      expect(h.reads()).toBe(0);
    }
  });
});

describe("settings", () => {
  test("an unreadable setting refuses the send with settings_unavailable and sends nothing", async () => {
    const h = setup([], null);
    expect(await serveSend({ payload: frames.sms, context: CTX }, h.deps)).toMatchObject({ result: "failed", code: "settings_unavailable" });
    expect(h.sent.length).toBe(0);
  });
  test("an unset account label refuses the send and sends nothing", async () => {
    const h = setup([], { ...SETTINGS, accountHostLabel: "" });
    expect(await serveSend({ payload: frames.sms, context: CTX }, h.deps)).toMatchObject({ result: "failed", code: "INFOBIP_ACCOUNT_HOST_INVALID" });
    expect(h.sent.length).toBe(0);
  });

  const client = { baseUrl: "https://api.example.test", projectSlug: "p", extensionSlug: "infobip", pluginToken: "tok" };
  const values = { account_label: "abc123", sms_sender: "ACME", voice_sender: "442071838750", whatsapp_sender: "" };
  const fetchOf = (status: number, body: unknown, seen?: { url?: string; auth?: string }): FetchFn => async (url, init) => {
    if (seen !== undefined) { seen.url = url; seen.auth = init.headers["authorization"] as string; }
    return { status, json: async () => body };
  };
  test("reads this install's config with the dispatch token", async () => {
    const seen: { url?: string; auth?: string } = {};
    const s = await configSettingsReader(client, fetchOf(200, { data: { values, needsReview: false } }, seen)).read();
    expect(s).toEqual({ accountHostLabel: "abc123", smsSenders: ["ACME"], voiceSender: "442071838750", emailSenders: [], emailTemplates: {}, whatsappSender: "" });
    expect(seen.url).toBe("https://api.example.test/@p/extensions/infobip/config");
    expect(seen.auth).toBe("Bearer tok");
  });
  test("fails closed: non-200, needsReview, missing keys, bad body, throw", async () => {
    expect(await configSettingsReader(client, fetchOf(404, {})).read()).toBeUndefined();
    expect(await configSettingsReader(client, fetchOf(200, { data: { values, needsReview: true } })).read()).toBeUndefined();
    expect(await configSettingsReader(client, fetchOf(200, { data: { values: { account_label: "abc123" } } })).read()).toBeUndefined();
    expect(await configSettingsReader(client, fetchOf(200, { nope: 1 })).read()).toBeUndefined();
    expect(await configSettingsReader(client, async () => { throw new Error("down"); }).read()).toBeUndefined();
  });
  test("every declared install setting except the email From address is read; that one reaches the function as frame.from", async () => {
    const declared = (manifest.install_config ?? []).map((e) => e.key).filter((k) => k !== "email_sender" && k !== "email_templates").sort();
    expect(declared).toEqual(Object.keys(values).sort());
    const d = (manifest.install_config ?? []).find((e) => e.key === "email_sender") as unknown as Record<string, unknown>;
    expect(d).toMatchObject({ type: "email_address", sink: "email_from", default: null });
  });
});

describe("one send per channel through the credentials client", () => {
  test("sms: role, host from the settings, path, no authorization header, per-recipient message id", async () => {
    const h = setup([ok("msg_abc-r0")]);
    const r = await serveSend({ payload: frames.sms, context: CTX }, h.deps);
    expect(r).toEqual({ result: "accepted", providerMessageId: "msg_abc-r0" });
    expect(h.sent.length).toBe(1);
    expect(h.sent[0]?.role).toBe(INFOBIP_ROLE);
    expect(h.sent[0]?.request.url).toBe("https://abc123.api.infobip.com/sms/3/messages");
    expect(Object.keys(h.sent[0]?.request.headers ?? {}).map((k) => k.toLowerCase())).not.toContain("authorization");
    expect(JSON.parse(h.sent[0]?.request.body ?? "{}").messages[0].destinations).toEqual([{ to: "14155550100", messageId: "msg_abc-r0" }]);
  });
  test("voice: the platform's instruction goes through unchanged", async () => {
    const h = setup([ok("msg_abc-r0")]);
    const r = await serveSend({ payload: frames.voice, context: CTX }, h.deps);
    expect(r.result).toBe("accepted");
    expect(h.sent[0]?.request.url).toBe("https://abc123.api.infobip.com/tts/3/advanced");
    expect(JSON.parse(h.sent[0]?.request.body ?? "{}").messages[0]).toMatchObject({ from: "442071838750", text: "Your code is 1 2 3 <4>", language: "en" });
    expect(h.tables.rows("infobip_calls")[0]).toMatchObject({ send_id: "msg_abc-r0", status: "accepted" });
  });
  test("email: subject and text", async () => {
    const h = setup([ok("msg_abc-r0")]);
    expect((await serveSend({ payload: frames.email, context: CTX }, h.deps)).result).toBe("accepted");
    expect(h.sent[0]?.request.url).toBe("https://abc123.api.infobip.com/email/4/messages");
    expect(JSON.parse(h.sent[0]?.request.body ?? "{}").messages[0]).toMatchObject({ sender: "hello@acme.example", content: { subject: "Hello", text: "body" }, messageId: "msg_abc-r0" });
  });
  test("email: frame.from is the sender on the Infobip call, with no email setting read from the config", async () => {
    const h = setup([ok("msg_abc-r0")], { ...SETTINGS, emailSenders: [] });
    expect((await serveSend({ payload: { ...frames.email, from: "ops@acme.example" }, context: CTX }, h.deps)).result).toBe("accepted");
    expect(h.sent).toHaveLength(1);
    expect(JSON.parse(h.sent[0]?.request.body ?? "{}").messages[0]).toMatchObject({ sender: "ops@acme.example" });
    expect(h.sent[0]?.request.body).toContain("a@b.example");
  });
  test("email with no usable frame.from fails before any call, as sender_not_set", async () => {
    for (const from of [undefined, "", "no-at-sign", "a@b", "Ada <a@b.example>", "a@b.example, c@d.example", "a@b.example\nbcc:x@y.example", "x".repeat(250) + "@b.example"]) {
      const h = setup([ok("msg_abc-r0")]);
      expect(await serveSend({ payload: { ...frames.email, from }, context: CTX }, h.deps)).toMatchObject({ result: "failed", code: "sender_not_set" });
      expect(h.sent).toHaveLength(0);
    }
  });
  test("an unverified sending domain (6036) answers sender_not_verified", async () => {
    const h = setup([{ status: 200, body: { bulkId: "b1", messages: [{ messageId: "m", status: { groupName: "REJECTED", id: 6036 } }] } }]);
    expect(await serveSend({ payload: frames.email, context: CTX }, h.deps)).toMatchObject({ result: "failed", code: "sender_not_verified" });
  });
  test("email without a subject is refused before any call", async () => {
    const h = setup();
    expect(await serveSend({ payload: { ...frames.email, subject: "  " }, context: CTX }, h.deps)).toMatchObject({ result: "failed", code: "INFOBIP_INVALID_PARAMETER" });
    expect(h.sent.length).toBe(0);
  });
  test("whatsapp: free-form text is refused as whatsapp_unsupported, even inside a recorded window, nothing sent", async () => {
    const h = setup([ok("msg_abc-r0")]);
    expect(await serveSend({ payload: frames.whatsapp, context: CTX }, h.deps)).toEqual({ result: "failed", code: "whatsapp_unsupported", reason: "whatsapp_unsupported" });
    expect(h.sent.length).toBe(0);
    expect(h.tables.rows("infobip_messages").length).toBe(0);
  });
  test("a template on sms or voice is refused as template_unsupported; whatsapp stays whatsapp_unsupported or template_unsupported, nothing sent", async () => {
    for (const f of [frames.sms, frames.voice]) {
      const h = setup();
      expect(await serveSend({ payload: { ...f, template: { name: "n", values: { a: 1 } } }, context: CTX }, h.deps)).toMatchObject({ result: "failed", code: "template_unsupported" });
      expect(h.sent.length).toBe(0);
    }
    const w = setup();
    expect(await serveSend({ payload: { ...frames.whatsapp, template: { name: "n", values: {} } }, context: CTX }, w.deps)).toMatchObject({ result: "failed", code: "template_unsupported" });
    expect(w.sent.length).toBe(0);
  });
});

describe("email templates: named values only", () => {
  test("the email_templates setting is declared as a list of name:id entries and is read from the config route", async () => {
    const d = (manifest.install_config ?? []).find((e) => e.key === "email_templates") as unknown as Record<string, unknown>;
    expect(d).toMatchObject({ type: "list", label: "Email templates", default: [], max_items: 100, item_pattern: "^[a-z][a-z0-9_]{0,79}:[1-9][0-9]{0,17}$", sink: "header_value" });
    const client = { baseUrl: "https://api.example.test", projectSlug: "p", extensionSlug: "infobip", pluginToken: "tok" };
    const body = { data: { values: { account_label: "abc123", sms_sender: "", voice_sender: "", whatsapp_sender: "", email_templates: ["welcome_mail:123456"] }, needsReview: false } };
    expect((await configSettingsReader(client, async () => ({ status: 200, json: async () => body })).read())?.emailTemplates).toEqual({ welcome_mail: 123456 });
    const bad = { data: { values: { ...body.data.values, email_templates: ["a:1", "a:2"] }, needsReview: false } };
    expect(await configSettingsReader(client, async () => ({ status: 200, json: async () => bad })).read()).toBeUndefined();
  });
  const withTemplates = { ...SETTINGS, emailTemplates: { welcome_mail: 123456 } };
  const tplEmail = (values: Record<string, unknown>, name = "welcome_mail") => ({ ...frames.email, subject: undefined, text: undefined, template: { name, values } });
  test("a listed template posts its id and the named values, to the one recipient, with the frame's from", async () => {
    const h = setup([ok("msg_abc-r0")], withTemplates);
    expect((await serveSend({ payload: tplEmail({ first_name: "Ada", n: 3 }), context: CTX }, h.deps)).result).toBe("accepted");
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.request.url).toBe("https://abc123.api.infobip.com/email/4/messages");
    expect(JSON.parse(h.sent[0]?.request.body ?? "{}").messages[0]).toMatchObject({
      sender: "hello@acme.example",
      content: { templateId: 123456 },
      destinations: [{ to: [{ destination: "a@b.example", placeholders: { first_name: "Ada", n: "3" } }] }],
      messageId: "msg_abc-r0",
    });
    expect(h.sent[0]?.request.body).not.toContain("subject");
  });
  test("an unlisted name is refused as template_not_listed with no call and no claim", async () => {
    for (const settings of [withTemplates, { ...SETTINGS }]) {
      const h = setup([ok("x")], settings);
      expect(await serveSend({ payload: tplEmail({ a: "b" }, "other_mail"), context: CTX }, h.deps)).toMatchObject({ result: "failed", code: "template_not_listed" });
      expect(h.sent).toHaveLength(0);
      expect(h.tables.rows("infobip_messages")).toHaveLength(0);
    }
  });
  test("a digit key, alone or mixed, is refused as template_unsupported_positional with no call", async () => {
    for (const values of [{ "1": "a" }, { "1": "a", name: "b" }, { "01": "a" }, { name: "b", "2": "c" }]) {
      const h = setup([ok("x")], withTemplates);
      expect(await serveSend({ payload: tplEmail(values), context: CTX }, h.deps)).toMatchObject({ result: "failed", code: "template_unsupported_positional" });
      expect(h.sent).toHaveLength(0);
    }
  });
  test("bad names, nested or oversize values and a bad template name are refused as template_params_invalid with no call", async () => {
    for (const values of [{ Name: "a" }, { "a-b": "x" }, { a: { x: 1 } }, { a: null }, { a: "x".repeat(1025) }, Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, "v"]))]) {
      const h = setup([ok("x")], withTemplates);
      expect(await serveSend({ payload: tplEmail(values), context: CTX }, h.deps)).toMatchObject({ result: "failed", code: "template_params_invalid" });
      expect(h.sent).toHaveLength(0);
    }
    const h = setup([ok("x")], withTemplates);
    expect(await serveSend({ payload: tplEmail({ a: "b" }, "Bad Name"), context: CTX }, h.deps)).toMatchObject({ result: "failed", code: "template_params_invalid" });
  });
  test("a template send still needs a usable frame.from", async () => {
    const h = setup([ok("x")], withTemplates);
    expect(await serveSend({ payload: { ...tplEmail({ a: "b" }), from: undefined }, context: CTX }, h.deps)).toMatchObject({ result: "failed", code: "sender_not_set" });
    expect(h.sent).toHaveLength(0);
  });
  test("a 5xx on a template send makes exactly one call", async () => {
    const h = setup([{ status: 503, body: {} }, ok("x")], withTemplates);
    expect(await serveSend({ payload: tplEmail({ a: "b" }), context: CTX }, h.deps)).toMatchObject({ result: "failed", code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE" });
    expect(h.sent).toHaveLength(1);
  });
  test("the email_templates setting: entries are name:id, a repeat or a bad entry makes it unusable, absent means none listed", () => {
    expect(parseEmailTemplates(["welcome_mail:123456", "b2:7"])).toEqual({ welcome_mail: 123456, b2: 7 });
    expect(parseEmailTemplates(undefined)).toEqual({});
    for (const bad of [["a:1", "a:2"], ["A:1"], ["a:0"], ["a:01"], ["a:"], ["a"], ["a:1:2"], [1], "a:1", ["a:999999999999999999"]]) expect(parseEmailTemplates(bad)).toBeUndefined();
  });
});

describe("one send, two recipients", () => {
  test("each recipient has its own claim row and messageId", async () => {
    const h = setup([ok("msg_abc-r0"), ok("msg_abc-r1")]);
    const a = await serveSend({ payload: { ...frames.sms, recipientIndex: 0 }, context: CTX }, h.deps);
    const b = await serveSend({ payload: { ...frames.sms, recipientIndex: 1, to: "+14155550101" }, context: CTX }, h.deps);
    expect(a).toEqual({ result: "accepted", providerMessageId: "msg_abc-r0" });
    expect(b).toEqual({ result: "accepted", providerMessageId: "msg_abc-r1" });
    expect(h.sent.length).toBe(2);
    expect(h.tables.rows("infobip_messages").map((r) => r["send_id"]).sort()).toEqual(["msg_abc-r0", "msg_abc-r1"]);
    expect(h.tables.rows("infobip_messages").map((r) => r["message_id"]).sort()).toEqual(["msg_abc-r0", "msg_abc-r1"]);
    expect(recipientKey("s", 3)).toBe("s-r3");
  });
  test("a repeat of one recipient's frame is answered from its row and sends nothing more", async () => {
    const h = setup([ok("msg_abc-r1")]);
    const f = { ...frames.sms, recipientIndex: 1 };
    await serveSend({ payload: f, context: CTX }, h.deps);
    const again = await serveSend({ payload: f, context: CTX }, h.deps);
    expect(again).toEqual({ result: "accepted", providerMessageId: "msg_abc-r1" });
    expect(h.sent.length).toBe(1);
  });
});

describe("retries", () => {
  test("429 then success: honours retry-after", async () => {
    const h = setup([{ status: 429, headers: { "retry-after": "2" } }, ok("msg_abc-r0")]);
    expect((await serveSend({ payload: frames.sms, context: CTX }, h.deps)).result).toBe("accepted");
    expect(h.sent.length).toBe(2);
    expect(h.sleeps).toEqual([2000]);
  });
  test("a 5xx on the first attempt makes exactly one credentials.send call, on every channel, and keeps the claim", async () => {
    for (const [channel, frame] of Object.entries({ sms: frames.sms, voice: frames.voice, email: frames.email })) {
      for (const status of [500, 503]) {
        const h = setup([{ status }, ok("msg_abc-r0")]);
        expect(await serveSend({ payload: frame, context: CTX }, h.deps)).toMatchObject({ result: "failed", code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", reason: "provider_server_error" });
        expect(h.sent.length).toBe(1);
        expect(h.sleeps).toEqual([]);
        expect(h.tables.rows(channel === "voice" ? "infobip_calls" : "infobip_messages").length).toBe(1);
      }
    }
    // WhatsApp is refused before any call, so a 5xx cannot reach it either.
    const w = setup([{ status: 503 }, ok("msg_abc-r0")]);
    expect((await serveSend({ payload: frames.whatsapp, context: CTX }, w.deps)).result).toBe("failed");
    expect(w.sent.length).toBe(0);
  });
  test("429 on every attempt releases the claim", async () => {
    const h = setup([{ status: 429 }]);
    expect(await serveSend({ payload: frames.sms, context: CTX }, h.deps)).toMatchObject({ result: "failed", code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", reason: "provider_rate_limited" });
    expect(h.sent.length).toBe(3);
    expect(h.tables.rows("infobip_messages").length).toBe(0);
  });
  test("a transport error with sent:false is retried; success follows", async () => {
    const h = setup([upstream(false), ok("msg_abc-r0")]);
    expect((await serveSend({ payload: frames.sms, context: CTX }, h.deps)).result).toBe("accepted");
    expect(h.sent.length).toBe(2);
  });
  test("a transport error with sent:false on every attempt releases the claim", async () => {
    const h = setup([upstream(false)]);
    expect((await serveSend({ payload: frames.sms, context: CTX }, h.deps)).result).toBe("failed");
    expect(h.sent.length).toBe(3);
    expect(h.tables.rows("infobip_messages").length).toBe(0);
  });
  test("a transport error that may have sent is never retried and keeps the claim", async () => {
    for (const e of [upstream(true), upstream(undefined), new Error("boom")]) {
      const h = setup([e, ok("msg_abc-r0")]);
      expect(await serveSend({ payload: frames.sms, context: CTX }, h.deps)).toMatchObject({ result: "failed", code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE" });
      expect(h.sent.length).toBe(1);
      expect(h.tables.rows("infobip_messages").length).toBe(1);
    }
  });
  test("a 4xx is not retried", async () => {
    const h = setup([{ status: 400, body: {} }]);
    expect((await serveSend({ payload: frames.sms, context: CTX }, h.deps)).result).toBe("failed");
    expect(h.sent.length).toBe(1);
  });
});

describe("answers", () => {
  test("every failure code matches the platform's grammar and the accepted id is printable ASCII", async () => {
    const answers = [{ status: 401 }, { status: 400, body: {} }, { status: 200, body: { messages: [{ messageId: "m", status: { groupName: "REJECTED", id: 6006 } }] } }, { status: 200, body: { messages: [{ messageId: "m", status: { groupName: "REJECTED", id: 603 } }] } }, { status: 200, body: { messages: [{ messageId: "m", status: { groupName: "REJECTED", id: 7034 } }] } }];
    for (const a of answers) {
      const h = setup([a]);
      const r = await serveSend({ payload: frames.sms, context: CTX }, h.deps);
      expect(r.result).toBe("failed");
      expect(CODE_RE.test((r as { code: string }).code)).toBe(true);
    }
    const h = setup([ok("an id with spaces and é")]);
    const r = await serveSend({ payload: frames.sms, context: CTX }, h.deps);
    expect(r).toEqual({ result: "accepted", providerMessageId: "msg_abc-r0" });
    expect(MESSAGE_ID_RE.test((r as { providerMessageId: string }).providerMessageId)).toBe(true);
  });
  test("a thrown dispatch answers a clean failure", async () => {
    const h = setup();
    h.deps.depsFor = () => ({ fetch: async () => { throw new Error("x"); }, tables: { query: async () => { throw new Error("tables down"); } } as never, settings: { read: async () => SETTINGS } });
    expect(await serveSend({ payload: frames.sms, context: CTX }, h.deps)).toEqual({ result: "failed", code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", reason: "send_error" });
  });
});

describe("the manifest", () => {
  test("declares the provider, the role, the grant and the install settings together", () => {
    const m = manifest as unknown as Record<string, any>;
    expect(m.messaging_provider).toEqual({ channels: ["sms", "voice", "email"], send_function: "host", limits: { templates: true } });
    expect(m.requires).toEqual([{ role: INFOBIP_ROLE, shape: "bearer", issuer: "infobip", destination_hosts: ["{account}.api.infobip.com"] }]);
    expect(manifest.permissions).toContainEqual({ domain: "egress", action: "authenticated_send", qualifier: [INFOBIP_ROLE] });
    expect(manifest.permissions.some((p) => p.action === "create")).toBe(false);
    expect(m.webhookIngress).toBeUndefined();
    expect(m.listing.tagline.length).toBeLessThanOrEqual(50);
  });
  test("every table has a personal-data declaration and the recipient columns are contact class", () => {
    const pd = (manifest as unknown as { personal_data: Array<Record<string, any>> }).personal_data;
    expect(pd.map((p) => p["table"]).sort()).toEqual([...(manifest.schema?.tables ?? [])].sort());
    for (const t of ["infobip_messages", "infobip_calls", "infobip_windows"]) {
      expect(pd.find((p) => p["table"] === t)).toMatchObject({ subject_kind: "contact", subject_column: "recipient", columns: [{ name: "recipient", class: "contact" }] });
    }
  });
  test("the install settings are strings with a max_length and an anchored pattern, and name no secret or destination", () => {
    for (const e of (manifest.install_config ?? []).filter((x) => x.key !== "email_sender" && x.key !== "email_templates")) {
      const d = e as unknown as { key: string; label: string; description: string; type: string; default: string; max_length: number; pattern: string };
      expect(d.type).toBe("string");
      expect(d.max_length).toBeGreaterThan(0);
      expect(d.pattern.startsWith("^") && d.pattern.endsWith("$")).toBe(true);
      expect(new RegExp(d.pattern).test(d.default)).toBe(true);
      expect(`${d.key} ${d.label} ${d.description}`).not.toMatch(/\b(secrets?|token|passwords?|keys?|credentials?|bearer|urls?|uris?|hosts?|hostnames?|domains?|endpoints?)\b/i);
      expect(d.key).not.toMatch(/(^|_)(key|secret|token|host|url|domain|endpoint|origin)(_|$)/);
    }
  });
});

describe("the function entry", () => {
  const main = readFileSync(new URL("../function/main.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  test("registers the send handler on the declared function with a per-dispatch client, keeps the BFF routes and starts the invoke server", () => {
    expect(main).toMatch(/registry\.functions\.handle\("host"/);
    expect(main).toContain("dispatchContextFromFrame(context)");
    expect(main).toContain("serveSend(");
    expect(main).toContain("registerBff(");
    expect(main).toContain("registerRoutes(");
    expect(main).toContain("startInvokeServer(");
    expect(main).not.toMatch(/baseUrl: "http:\/\/(?!127\.0\.0\.1|localhost|\[::1\])/);
  });
});

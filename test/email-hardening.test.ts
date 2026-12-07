import { describe, expect, test } from "bun:test";
import { FakeTables } from "./fake-tables.ts";
import { sendEmail, type InstallSettings, type SendDeps } from "../src/send.ts";
import { createTemplate, updateTemplate, type TemplateDeps } from "../src/templates.ts";
import { isAllowedHeaderName, MAX_HEADER_VALUE_BYTES, MAX_RECIPIENTS } from "../src/email.ts";
import { readdirSync, readFileSync } from "node:fs";

const NOW = Date.parse("2026-11-12T12:00:00.000Z");
const SETTINGS: InstallSettings = { accountHostLabel: "abc123", smsSenders: [], emailSenders: ["hello@acme.example"] };
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const accepted = (id = "k1") => json(200, { bulkId: "bulk-1", messages: [{ messageId: id, status: { groupName: "PENDING", id: 26 } }] });

function harness(answers: Array<Response | Error> = [accepted()]) {
  const tables = new FakeTables();
  const calls: Array<{ url: string; init: RequestInit; json: Record<string, any> }> = [];
  let i = 0;
  const deps: SendDeps = {
    tables: tables as unknown as SendDeps["tables"],
    settings: SETTINGS,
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
const BASE = { sendId: "k1", to: "ada@example.com", subject: "Your invoice", text: "It is ready." } as const;

async function refused(args: Record<string, unknown>) {
  const h = harness();
  const r = await sendEmail(h.deps, { ...BASE, ...args } as never);
  expect(h.calls.length).toBe(0);
  expect(h.tables.writes.length).toBe(0);
  return r;
}
const reasonOf = (r: unknown) => (r as { error?: { code?: string; context?: { reason?: string } } }).error?.context?.reason;

describe("term 1: no file name or subject in any row, log line or audit event", () => {
  const FILE = "Maria Okafor passport.pdf";
  const SUBJECT = "Passport copy for Maria Okafor";
  const markers = ["Maria", "Okafor", "passport", "Passport", FILE, SUBJECT];

  function spyConsole() {
    const out: string[] = [];
    const saved: Record<string, unknown> = {};
    for (const m of ["log", "info", "warn", "error", "debug", "trace"] as const) {
      saved[m] = console[m];
      console[m] = ((...a: unknown[]) => { out.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")); }) as never;
    }
    return { out, restore: () => { for (const m of Object.keys(saved)) (console as unknown as Record<string, unknown>)[m] = saved[m]; } };
  }

  test("a send with such an attachment and subject (accepted, refused, failed, repeated) leaves none of it in any row, write, log or result", async () => {
    const att = [{ file_name: FILE, content_type: "application/pdf", content: Buffer.from("%PDF-1.4").toString("base64") }];
    for (const [label, answers, extra] of [
      ["accepted", [accepted()], {}],
      ["rejected", [json(200, { messages: [{ messageId: "k1", status: { groupName: "REJECTED", id: 6006 } }] })], {}],
      ["500", [json(500, { text: `${SUBJECT} ${FILE}` })], {}],
      ["unreachable", [new Error(`failed for ${FILE} ${SUBJECT}`)], {}],
      ["blocked type", [accepted()], { attachments: [{ ...att[0], file_name: "Maria Okafor passport.exe" }] }],
    ] as Array<[string, Array<Response | Error>, Record<string, unknown>]>) {
      const h = harness(answers);
      const spy = spyConsole();
      const results: unknown[] = [];
      try {
        results.push(await sendEmail(h.deps, { ...BASE, subject: SUBJECT, html: "<p>x</p>", attachments: att, ...extra } as never));
        results.push(await sendEmail(h.deps, { ...BASE, subject: SUBJECT, html: "<p>x</p>", attachments: att, ...extra } as never));
      } finally {
        spy.restore();
      }
      const all = JSON.stringify({ writes: h.tables.writes, data: [...h.tables.data.entries()], results }) + spy.out.join("\n");
      for (const m of markers) expect({ label, leaked: all.includes(m) ? m : null }).toEqual({ label, leaked: null });
      // Every column any row holds is one of the declared id, state and time columns.
      for (const row of h.tables.rows("infobip_messages")) {
        expect(Object.keys(row).every((k) => ["send_id", "channel", "message_id", "bulk_id", "recipient", "status", "status_rank", "status_at", "failure_code", "created_at"].includes(k))).toBe(true);
      }
    }
  });

  test("no migration declares a subject, text, html, file name, content type or size column", () => {
    const dir = new URL("../migrations/", import.meta.url);
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".up.sql"))) {
      const sql = readFileSync(new URL(f, dir), "utf8").replace(/--.*$/gm, "");
      const cols = [...sql.matchAll(/^ {2}(\w+)\s+(?:TEXT|INT|BIGINT|TIMESTAMPTZ|BOOLEAN)/gm)].map((m) => m[1]);
      expect(cols.length).toBeGreaterThan(2);
      for (const banned of ["subject", "text", "html", "body", "file_name", "filename", "content_type", "mime", "size", "bytes", "file_size", "attachment", "attachments", "preheader"]) expect({ f, banned, has: cols.includes(banned) }).toEqual({ f, banned, has: false });
    }
  });

  test("template audit events carry the template id and the event type only", async () => {
    const audit: Array<Record<string, unknown>> = [];
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const deps: TemplateDeps = {
      settings: SETTINGS,
      sleep: async () => {},
      audit: (e) => audit.push(e),
      fetch: async (url, init) => { calls.push({ url, init }); return json(200, { id: 7, name: "Maria Okafor welcome", subject: SUBJECT }); },
    };
    const spy = spyConsole();
    try {
      await createTemplate(deps, { html: "<p>Maria</p>", name: "Maria Okafor welcome", subject: SUBJECT });
      await updateTemplate(deps, { id: 7, name: "Maria Okafor passport" });
    } finally {
      spy.restore();
    }
    expect(audit).toEqual([
      { type: "extension.infobip.email.template_created", template_id: 7 },
      { type: "extension.infobip.email.template_updated", template_id: 7 },
    ]);
    for (const e of audit) expect(Object.keys(e).sort()).toEqual(["template_id", "type"]);
    expect(JSON.stringify(audit) + spy.out.join("\n")).not.toContain("Maria");
  });
});

describe("term 2: byte-level header, subject, reply-to and address rules", () => {
  const BYTE_CLASSES: Array<[string, string]> = [
    ["CR", "\r"],
    ["LF", "\n"],
    ["NUL", "\u0000"],
    ["another C0 (SOH)", "\u0001"],
    ["another C0 (ESC)", "\u001b"],
    ["another C0 (tab)", "\t"],
    ["DEL", "\u007f"],
    ["C1 (NEL)", "\u0085"],
  ];

  test("a header name is List-Unsubscribe or X-Custom- plus token characters only, case-insensitive", () => {
    for (const ok of ["List-Unsubscribe", "list-unsubscribe", "LIST-UNSUBSCRIBE", "X-Custom-Id", "x-custom-id", "X-CUSTOM-Order_1.2", "X-Custom-a!#$%&'*+.^_`|~-b"]) expect([ok, isAllowedHeaderName(ok)]).toEqual([ok, true]);
    for (const bad of ["X-Custom-", "X-Custom", "X-Other", "Subject", "List-Unsubscribe-Post", "X-Custom-a b", "X-Custom-a:b", "X-Custom-a\r\n", "X-Custom-a\u0000", "X-Custom-a\u007f", "X-Custom-a(b)", "X-Custom-a\"b", "X-Custom-a/b", "X-Custom-" + "a".repeat(81), " X-Custom-a", "X-Custom-é"]) {
      expect([bad, isAllowedHeaderName(bad)]).toEqual([bad, false]);
    }
  });

  for (const [label, ch] of BYTE_CLASSES) {
    test(`${label} is refused in a header value, a header name, the subject, the reply-to and every address`, async () => {
      expect(reasonOf(await refused({ headers: { "X-Custom-Id": `a${ch}b` } }))).toBe("header_not_allowed");
      expect(reasonOf(await refused({ headers: { "X-Custom-Id": ch } }))).toBe("header_not_allowed");
      expect(reasonOf(await refused({ headers: { [`X-Custom-a${ch}b`]: "v" } }))).toBe("header_not_allowed");
      expect(reasonOf(await refused({ subject: `Your${ch}invoice` }))).toBe("subject_invalid");
      expect(reasonOf(await refused({ reply_to: `a${ch}@example.com` }))).toBe("reply_to_invalid");
      expect(reasonOf(await refused({ reply_to: `a@example.com${ch}` }))).toBe("reply_to_invalid");
      for (const field of ["to", "cc", "bcc"]) {
        const bad = `a${ch}b@example.com`;
        const r = await refused({ [field]: field === "to" ? [bad] : [bad], ...(field === "to" ? {} : {}) });
        expect({ field, code: (r as { error: { code: string } }).error.code }).toEqual({ field, code: "INFOBIP_INVALID_PARAMETER" });
      }
      // The control character at the edges of an address (not removed by trim) too.
      const edge = await refused({ to: [`ada@example.com${ch}`] });
      expect((edge as { ok: boolean }).ok).toBe(false);
    });
  }

  test("a header value is at most 998 BYTES: 998 passes, 999 is refused; multi-byte values count their bytes", async () => {
    expect(MAX_HEADER_VALUE_BYTES).toBe(998);
    for (const [value, ok] of [["a".repeat(998), true], ["a".repeat(999), false], ["é".repeat(499), true], ["é".repeat(500), false], ["é".repeat(498) + "a".repeat(2), true], ["é".repeat(498) + "a".repeat(3), false]] as Array<[string, boolean]>) {
      const h = harness();
      const r = await sendEmail(h.deps, { ...BASE, headers: { "X-Custom-Id": value } });
      expect([Buffer.byteLength(value), (r as { ok: boolean }).ok]).toEqual([Buffer.byteLength(value), ok]);
      if (!ok) {
        expect(reasonOf(r)).toBe("header_not_allowed");
        expect(h.calls.length).toBe(0);
      } else {
        expect(h.calls[0]?.json["messages"][0].content.headers["X-Custom-Id"]).toBe(value);
      }
    }
    // The same cap on List-Unsubscribe.
    expect(reasonOf(await refused({ headers: { "List-Unsubscribe": "a".repeat(999) } }))).toBe("header_not_allowed");
  });

  test("an empty header value and a duplicate header (any case) are refused", async () => {
    expect(reasonOf(await refused({ headers: { "X-Custom-Id": "" } }))).toBe("header_not_allowed");
    expect(reasonOf(await refused({ headers: { "X-Custom-Id": "a", "X-CUSTOM-ID": "b" } }))).toBe("header_not_allowed");
  });
});

describe("term 4: the 50-address cap is per call, across to, cc and bcc, after de-duplication (case-insensitive, trimmed)", () => {
  const uniq = (n: number, p = "u") => Array.from({ length: n }, (_, i) => `${p}${i}@example.com`);

  test("60 entries with 10 unique pass; the unique ones are what is sent", async () => {
    const padded = Array.from({ length: 60 }, (_, i) => (i % 3 === 0 ? ` U${i % 10}@EXAMPLE.com ` : `u${i % 10}@example.com`));
    expect(padded.length).toBe(60);
    const h = harness(Array.from({ length: 10 }, (_, i) => accepted(`k1-r${i}`)));
    const r = await sendEmail(h.deps, { ...BASE, to: padded });
    expect(r).toMatchObject({ ok: true });
    expect(h.calls.length).toBe(10); // one message per unique recipient
    const sent = h.calls.map((c) => c.json["messages"][0].destinations[0].to[0].destination.toLowerCase()).sort();
    expect(sent).toEqual(Array.from({ length: 10 }, (_, i) => `u${i}@example.com`).sort());
  });

  test("padding across to, cc and bcc: 60 entries, 10 unique; an address in several lists stays in the most visible one, so nothing is left in cc or bcc", async () => {
    const a = uniq(10);
    const h = harness(Array.from({ length: 10 }, (_, i) => accepted(`k1-r${i}`)));
    const r = await sendEmail(h.deps, { ...BASE, to: [...a.slice(0, 5), ...a.slice(0, 5), ...a], cc: [...a, ...a.map((x) => x.toUpperCase())], bcc: [...a, ...a] });
    expect(r).toMatchObject({ ok: true });
    expect(h.calls.length).toBe(10); // a to-only send: one message per recipient
    for (const c of h.calls) {
      const m = c.json["messages"][0];
      expect(m.destinations[0].cc).toBeUndefined();
      expect(m.destinations[0].bcc).toBeUndefined();
      expect(m.preserveRecipients).toBe(false);
    }
    // A cc address that is not in `to` stays in cc: one message.
    const h2 = harness();
    await sendEmail(h2.deps, { ...BASE, to: a.slice(0, 2), cc: [...a.slice(0, 3), ...a.slice(0, 3)] });
    expect(h2.calls.length).toBe(1);
    expect(h2.calls[0]?.json["messages"][0].destinations[0].cc).toEqual([{ destination: a[2] }]);
    expect(h2.calls[0]?.json["messages"][0].preserveRecipients).toBe(true);
  });

  test("exactly 50 unique pass, 51 unique fail, whatever the lists", async () => {
    expect(MAX_RECIPIENTS).toBe(50);
    const ok = harness();
    expect(await sendEmail(ok.deps, { ...BASE, to: uniq(20), cc: uniq(20, "c"), bcc: uniq(10, "b") })).toMatchObject({ ok: true });
    expect(ok.calls.length).toBe(1);
    expect(reasonOf(await refused({ to: uniq(20), cc: uniq(20, "c"), bcc: uniq(11, "b") }))).toBe("recipients_over_limit");
    expect(reasonOf(await refused({ to: uniq(51) }))).toBe("recipients_over_limit");
    // 51 unique among many repeats is still 51 unique.
    expect(reasonOf(await refused({ to: [...uniq(51), ...uniq(51), ...uniq(51).map((x) => x.toUpperCase())] }))).toBe("recipients_over_limit");
  });

  test("case variants and spaces count once: 30 addresses in four spellings (120 entries, 30 unique) pass, and 51 unique in two spellings fail", async () => {
    const base = uniq(30);
    const spellings = [...base, ...base.map((x) => x.toUpperCase()), ...base.map((x) => ` ${x} `), ...base.map((x) => x.replace("@", "@E").replace("@E", "@"))];
    const h = harness(Array.from({ length: 30 }, (_, i) => accepted(`k1-r${i}`)));
    expect(await sendEmail(h.deps, { ...BASE, to: spellings })).toMatchObject({ ok: true });
    expect(h.calls.length).toBe(30);
    expect(reasonOf(await refused({ to: [...uniq(51), ...uniq(51).map((x) => x.toUpperCase())] }))).toBe("recipients_over_limit");
  });

  test("case and surrounding spaces do not make an address different; a different local part does", async () => {
    const same = harness();
    await sendEmail(same.deps, { ...BASE, to: ["Ada@Example.com"], cc: [" ada@example.com "] });
    expect(same.calls.length).toBe(1);
    expect(same.calls[0]?.json["messages"][0].destinations[0].cc).toBeUndefined();
    expect(reasonOf(await refused({ to: [...uniq(50), "u0+x@example.com"] }))).toBe("recipients_over_limit");
  });
});

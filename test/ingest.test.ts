import { describe, expect, test } from "bun:test";
import { FakeTables } from "./fake-tables.ts";
import { ingestDelivery, mapCallOutcome, mapMessageStatus, type IngestDeps, type IngestEvent } from "../src/ingest.ts";
import { parseDelivery, type ReportItem } from "../src/webhook.ts";

const NOW = Date.parse("2026-11-10T12:00:00.000Z");

function setup(over: Partial<IngestDeps> = {}) {
  const tables = new FakeTables();
  const events: IngestEvent[] = [];
  const deps: IngestDeps = { tables: tables as unknown as IngestDeps["tables"], emit: async (e) => { events.push(e); }, nowMs: () => NOW, ...over };
  return { tables, events, deps };
}

const msg = (tables: FakeTables, o: Record<string, unknown>) =>
  tables.seed("infobip_messages", { send_id: "s1", channel: "sms", message_id: "s1", bulk_id: "", recipient: "14155550100", status: "accepted", status_rank: 0, status_at: "2026-11-10T11:00:00.000Z", failure_code: "", created_at: "2026-11-10T11:00:00.000Z", ...o });

const report = (messageId: string, groupName: string, name: string, id: number, doneAt = "2026-11-10T11:30:00.000+0000", extra: Record<string, unknown> = {}) =>
  JSON.stringify({ results: [{ bulkId: "b", messageId, to: "14155550100", sentAt: doneAt, doneAt, status: { groupId: 3, groupName, id, name }, error: { id: 0, name: "NO_ERROR", permanent: false }, ...extra }] });

const run = (deps: IngestDeps, body: string, id = "d1") => ingestDelivery({ deliveryId: id, body }, deps);

describe("SMS delivery reports", () => {
  test("delivered moves the row forward and emits a status event", async () => {
    const s = setup();
    msg(s.tables, {});
    const r = await run(s.deps, report("s1", "DELIVERED", "DELIVERED_TO_HANDSET", 5));
    expect(r.statusesApplied).toBe(1);
    expect(s.tables.rows("infobip_messages")[0]).toMatchObject({ status: "delivered", status_rank: 2 });
    expect(s.events).toEqual([{ type: "status", channel: "sms", sendId: "s1", status: "delivered", failureCode: "" }]);
  });

  test("a late pending report after delivered changes nothing", async () => {
    const s = setup();
    msg(s.tables, { status: "delivered", status_rank: 2 });
    const r = await run(s.deps, report("s1", "PENDING", "PENDING_ENROUTE", 7));
    expect(r.statusesApplied).toBe(0);
    expect(s.tables.rows("infobip_messages")[0]).toMatchObject({ status: "delivered", status_rank: 2 });
    expect(s.events).toEqual([]);
  });

  test("undeliverable becomes failed with the error id; a later delivered is not applied over failed at the same rank", async () => {
    const s = setup();
    msg(s.tables, {});
    await run(s.deps, report("s1", "UNDELIVERABLE", "UNDELIVERABLE_REJECTED_OPERATOR", 9, "2026-11-10T11:31:00.000+0000", { error: { id: 6006, name: "X", permanent: true } }), "d1");
    expect(s.tables.rows("infobip_messages")[0]).toMatchObject({ status: "failed", failure_code: "6006" });
    await run(s.deps, report("s1", "DELIVERED", "DELIVERED_TO_HANDSET", 5, "2026-11-10T11:32:00.000+0000"), "d2");
    expect(s.tables.rows("infobip_messages")[0]).toMatchObject({ status: "failed" });
  });

  test("the same delivery twice is applied once: the second is a duplicate and writes no status", async () => {
    const s = setup();
    msg(s.tables, {});
    const body = report("s1", "DELIVERED", "DELIVERED_TO_HANDSET", 5);
    await run(s.deps, body, "d1");
    const second = await run(s.deps, body, "d2");
    expect(second.duplicates).toBe(1);
    expect(second.statusesApplied).toBe(0);
    expect(s.events.length).toBe(1);
  });

  test("a report for a message id this install never sent is dropped, counted, and stores nothing", async () => {
    const s = setup();
    const r = await run(s.deps, report("someone-elses", "DELIVERED", "DELIVERED_TO_HANDSET", 5));
    expect(r.unmatched).toBe(1);
    expect(s.tables.rows("infobip_dedupe").length).toBe(0);
    expect(s.tables.rows("infobip_messages").length).toBe(0);
  });

  test("a throw while applying releases the dedupe claim so the gateway's retry is processed", async () => {
    const s = setup();
    msg(s.tables, {});
    s.tables.failNextWriteOn = "infobip_messages";
    await expect(run(s.deps, report("s1", "DELIVERED", "DELIVERED_TO_HANDSET", 5))).rejects.toThrow("simulated");
    expect(s.tables.rows("infobip_dedupe").length).toBe(0);
    const retry = await run(s.deps, report("s1", "DELIVERED", "DELIVERED_TO_HANDSET", 5), "d2");
    expect(retry.statusesApplied).toBe(1);
  });

  test("a body that is not JSON, or has no results, changes nothing", async () => {
    const s = setup();
    expect((await run(s.deps, "not json")).items).toBe(0);
    expect((await run(s.deps, "{}")).items).toBe(0);
    expect(s.tables.rows("infobip_dedupe").length).toBe(0);
  });
});

describe("email events", () => {
  const ev = (type: string, at = "2026-11-10T11:30:00.000+0000") => JSON.stringify({ results: [{ messageId: "e1", eventType: type, eventTime: at }] });
  const email = (t: FakeTables, o: Record<string, unknown> = {}) => msg(t, { send_id: "e1", message_id: "e1", channel: "email", recipient: "ada@example.com", ...o });

  test("DELIVERY marks delivered; a LATE_BOUNCE after it applies as failed", async () => {
    const s = setup();
    email(s.tables);
    await run(s.deps, ev("DELIVERY"), "d1");
    expect(s.tables.rows("infobip_messages")[0]).toMatchObject({ status: "delivered", status_rank: 2 });
    await run(s.deps, ev("LATE_BOUNCE", "2026-11-10T11:40:00.000+0000"), "d2");
    expect(s.tables.rows("infobip_messages")[0]).toMatchObject({ status: "failed", status_rank: 4 });
  });

  test("a late bounce rule is for email only: the same event on an SMS row changes nothing", async () => {
    const s = setup();
    msg(s.tables, { status: "delivered", status_rank: 2 });
    const body = JSON.stringify({ results: [{ messageId: "s1", eventType: "LATE_BOUNCE", eventTime: "2026-11-10T11:40:00.000+0000" }] });
    expect((await run(s.deps, body)).statusesApplied).toBe(0);
  });

  test("UNSUBSCRIBE and COMPLAINT (or COMPLAINED) are opt-outs for email and leave the message status alone", async () => {
    for (const type of ["UNSUBSCRIBE", "COMPLAINT", "COMPLAINED"]) {
      const s = setup();
      email(s.tables, { status: "delivered", status_rank: 2 });
      const r = await run(s.deps, ev(type));
      expect(r.optOuts).toBe(1);
      expect(s.events).toEqual([{ type: "opt_out", channel: "email", reason: type === "UNSUBSCRIBE" ? "unsubscribe" : "complaint", sendId: "e1" }]);
      expect(s.tables.rows("infobip_messages")[0]).toMatchObject({ status: "delivered" });
    }
  });

  test("open, click and the high-bounce-rate events are accepted and ignored: nothing stored, nothing emitted", async () => {
    const s = setup();
    email(s.tables);
    for (const type of ["OPEN", "CLICK", "ARTIFICIAL_CLICK", "HIGH_BOUNCE_RATE_WARNING"]) await run(s.deps, ev(type), type);
    expect(s.events).toEqual([]);
    expect(s.tables.rows("infobip_dedupe").length).toBe(0);
    expect(s.tables.rows("infobip_messages")[0]).toMatchObject({ status: "accepted" });
  });
});

describe("voice reports", () => {
  const call = (t: FakeTables) => t.seed("infobip_calls", { send_id: "c1", message_id: "c1", recipient: "14155550100", status: "accepted", outcome: "", status_at: "2026-11-10T11:00:00.000Z", failure_code: "", created_at: "2026-11-10T11:00:00.000Z" });

  test("the documented statuses map to the outcome the spec infers; no status is named answered", () => {
    const r = (statusName: string, statusId?: number): ReportItem => ({ kind: "report", messageId: "c1", bulkId: "", eventType: "", groupName: "", statusName, statusId, errorId: undefined, atMs: 0, atKey: "" });
    expect(mapCallOutcome(r("NORMAL_HANGUP", 10000))).toBe("answered");
    expect(mapCallOutcome(r("HUMAN_DETECTED"))).toBe("answered");
    expect(mapCallOutcome(r("MACHINE_DETECTED"))).toBe("answered");
    expect(mapCallOutcome(r("NO_ANSWER", 10200))).toBe("no_answer");
    expect(mapCallOutcome(r("BUSY", 10201))).toBe("busy");
    expect(mapCallOutcome(r("REJECTED", 10203))).toBe("failed");
    expect(mapCallOutcome(r("INVALID_DESTINATION", 10305))).toBe("failed");
    expect(mapCallOutcome(r("SOMETHING_NEW"))).toBe("failed");
  });

  test("a verified report records the outcome and emits call_outcome; the first outcome stands", async () => {
    const s = setup();
    call(s.tables);
    const body = (name: string, at: string) => JSON.stringify({ results: [{ messageId: "c1", status: { groupName: "DELIVERED", id: 10000, name }, doneAt: at }] });
    const r = await run(s.deps, body("NORMAL_HANGUP", "2026-11-10T11:30:00.000+0000"), "d1");
    expect(r.callOutcomes).toBe(1);
    expect(s.tables.rows("infobip_calls")[0]).toMatchObject({ status: "reported", outcome: "answered" });
    await run(s.deps, body("NO_ANSWER", "2026-11-10T11:31:00.000+0000"), "d2");
    expect(s.tables.rows("infobip_calls")[0]).toMatchObject({ outcome: "answered" });
    expect(s.events).toEqual([{ type: "call_outcome", sendId: "c1", outcome: "answered" }]);
  });

  test("before any report, no outcome is recorded", () => {
    const s = setup();
    call(s.tables);
    expect(s.tables.rows("infobip_calls")[0]).toMatchObject({ outcome: "" });
  });
});

describe("inbound SMS", () => {
  const inbound = (text: string, over: Record<string, unknown> = {}) =>
    JSON.stringify({ results: [{ messageId: "in1", from: "14155550100", to: "ACME", text, cleanText: text, keyword: text.split(" ")[0], receivedAt: "2026-11-10T11:45:00.000+0000", pairedMessageId: "s1", ...over }] });

  test("a reply is emitted with the send it answers; its text goes only to the emit hook, never to a table", async () => {
    const s = setup();
    msg(s.tables, {});
    const r = await run(s.deps, inbound("Yes please"));
    expect(r.repliesEmitted).toBe(1);
    expect(s.events[0]).toMatchObject({ type: "reply", channel: "sms", senderId: "14155550100", sendId: "s1", text: "Yes please", optOut: false });
    expect(JSON.stringify(s.tables.writes)).not.toContain("Yes please");
  });

  test("with no hook wired a reply is dropped, not stored", async () => {
    const s = setup();
    delete s.deps.emit;
    msg(s.tables, {});
    const r = await run(s.deps, inbound("Yes"));
    expect(r.repliesDropped).toBe(1);
    expect(JSON.stringify(s.tables.writes)).not.toContain("Yes");
  });

  test("opt-out keywords (default and installer-chosen) mark the reply; START is reported as an event only", async () => {
    const s = setup();
    for (const [i, w] of ["STOP", "stopall", "Unsubscribe"].entries()) {
      await run(s.deps, inbound(w, { messageId: `o${i}` }), `d${i}`);
    }
    expect(s.events.filter((e) => e.type === "reply" && e.optOut).length).toBe(3);
    await run(s.deps, inbound("START", { messageId: "st" }), "ds");
    expect(s.events.at(-1)).toMatchObject({ type: "reply", optOut: false, start: true });
    const custom = setup({ optOutKeywords: ["ARRET"] });
    await run(custom.deps, inbound("ARRET"));
    await run(custom.deps, inbound("STOP", { messageId: "in2" }), "d2");
    expect(custom.events.map((e) => (e.type === "reply" ? e.optOut : null))).toEqual([true, false]);
  });

  test("an inbound SMS does not open a WhatsApp window", async () => {
    const s = setup();
    await run(s.deps, inbound("hello"));
    expect(s.tables.rows("infobip_windows").length).toBe(0);
  });
});

describe("inbound WhatsApp", () => {
  const wa = (message: Record<string, unknown>, over: Record<string, unknown> = {}) =>
    JSON.stringify({ results: [{ messageId: "wi1", from: "14155550100", to: "447860099299", integrationType: "WHATSAPP", receivedAt: "2026-11-10T11:45:00.000+0000", message, contact: { name: "Ada" }, context: { id: "w1" }, ...over }] });
  const sent = (t: FakeTables, o: Record<string, unknown> = {}) => msg(t, { send_id: "w1", message_id: "w1", channel: "whatsapp", ...o });

  test("an inbound text opens the 24-hour window and only a later message moves it", async () => {
    const s = setup();
    await run(s.deps, wa({ type: "TEXT", text: "hi" }, { receivedAt: "2026-11-10T11:45:00.000+0000" }), "d1");
    expect(s.tables.rows("infobip_windows")[0]).toMatchObject({ recipient: "14155550100", last_inbound_at: "2026-11-10T11:45:00.000Z" });
    await run(s.deps, wa({ type: "TEXT", text: "older" }, { messageId: "wi0", receivedAt: "2026-11-10T11:00:00.000+0000" }), "d2");
    expect(s.tables.rows("infobip_windows")[0]).toMatchObject({ last_inbound_at: "2026-11-10T11:45:00.000Z" });
    await run(s.deps, wa({ type: "TEXT", text: "newer" }, { messageId: "wi2", receivedAt: "2026-11-10T11:50:00.000+0000" }), "d3");
    expect(s.tables.rows("infobip_windows")[0]).toMatchObject({ last_inbound_at: "2026-11-10T11:50:00.000Z" });
  });

  test("the window is keyed on the business-scoped user id when the delivery carries one", async () => {
    const s = setup();
    await run(s.deps, wa({ type: "TEXT", text: "hi" }, { contact: { userId: "US.123" } }));
    expect(s.tables.rows("infobip_windows")[0]).toMatchObject({ recipient: "US.123" });
  });

  const button = (extra: Record<string, unknown> = {}) => wa({ type: "INTERACTIVE_BUTTON_REPLY", id: "A".repeat(22), title: "Approve" }, extra);

  test("button approvals are not served until the context id rule is confirmed: the reply is dropped even when everything matches", async () => {
    const s = setup();
    sent(s.tables);
    const r = await run(s.deps, button());
    expect(r.repliesDropped).toBe(1);
    expect(s.events).toEqual([]);
  });

  test("when served, a button reply is accepted only from the person addressed, answering one of our WhatsApp sends", async () => {
    const ok = setup({ buttonApprovalsServed: true });
    sent(ok.tables);
    await run(ok.deps, button());
    expect(ok.events[0]).toMatchObject({ type: "reply", channel: "whatsapp", buttonId: "A".repeat(22), sendId: "w1", senderId: "14155550100" });
    expect(JSON.stringify(ok.tables.writes)).not.toContain("Approve");

    const other = setup({ buttonApprovalsServed: true });
    sent(other.tables, { recipient: "19998887777" });
    expect((await run(other.deps, button())).repliesDropped).toBe(1);

    const unknown = setup({ buttonApprovalsServed: true });
    expect((await run(unknown.deps, button())).repliesDropped).toBe(1);

    const noContext = setup({ buttonApprovalsServed: true });
    sent(noContext.tables);
    expect((await run(noContext.deps, wa({ type: "INTERACTIVE_BUTTON_REPLY", id: "A".repeat(22) }, { context: {} }))).repliesDropped).toBe(1);
    expect([ok, other, unknown, noContext].slice(1).flatMap((x) => x.events)).toEqual([]);
  });

  test("a text reply that answers a send to someone else is dropped; one that answers nothing is still emitted", async () => {
    const s = setup();
    sent(s.tables, { recipient: "19998887777" });
    expect((await run(s.deps, wa({ type: "TEXT", text: "x" }), "d1")).repliesDropped).toBe(1);
    expect((await run(s.deps, wa({ type: "TEXT", text: "y" }, { messageId: "wi9", context: {} }), "d2")).repliesEmitted).toBe(1);
  });

  test("a WhatsApp text matching an opt-out keyword is marked", async () => {
    const s = setup();
    await run(s.deps, wa({ type: "TEXT", text: "STOP" }, { context: {} }));
    expect(s.events[0]).toMatchObject({ type: "reply", channel: "whatsapp", optOut: true });
  });

  test("a SEEN event marks a WhatsApp send read; it does nothing for an SMS", () => {
    const r = (): ReportItem => ({ kind: "report", messageId: "m", bulkId: "", eventType: "SEEN", groupName: "", statusName: "", statusId: undefined, errorId: undefined, atMs: 0, atKey: "" });
    expect(mapMessageStatus(r(), "whatsapp")).toEqual({ status: "read", rank: 3 });
    expect(mapMessageStatus(r(), "sms")).toBeUndefined();
  });
});

describe("parsing", () => {
  test("an item that is neither a report nor an inbound message is unknown and counted, never guessed", async () => {
    const s = setup();
    const r = await run(s.deps, JSON.stringify({ results: [{ foo: "bar" }, { messageId: "x" }] }));
    expect(r.unmatched).toBe(2);
    expect(parseDelivery(JSON.stringify({ results: [{ foo: 1 }] }), NOW)).toEqual([{ kind: "unknown" }]);
  });

  test("the dedupe key names the channel, and no payload or text is ever in a key", async () => {
    const s = setup();
    msg(s.tables, {});
    await run(s.deps, report("s1", "DELIVERED", "DELIVERED_TO_HANDSET", 5));
    await run(s.deps, JSON.stringify({ results: [{ messageId: "in1", from: "14155550100", text: "secret words", receivedAt: "2026-11-10T11:45:00.000+0000" }] }), "d2");
    const keys = s.tables.rows("infobip_dedupe").map((r) => String(r["delivery_key"]));
    expect(keys.map((k) => k.split(":")[1])).toEqual(["sms", "sms"]);
    expect(keys.join()).not.toContain("secret words");
  });
});

/**
 * k9o-infobip: ingestDelivery, the webhook ingest the packaged function would run.
 *
 * Reached only for a delivery the platform verified (the `infobip-hmac` scheme). Infobip signs no timestamp, so
 * replay protection is deduplication: a delivery key already seen is dropped, and the window is at least 7 days. Deliveries arrive
 * duplicated and out of order, so a status is applied only if it moves the message forward. The one exception is an email
 * `LATE_BOUNCE`, which applies as `failed` even after `delivered`.
 *
 * Which channel a report belongs to is decided by looking its `messageId` up in `infobip_messages` / `infobip_calls`, never by the
 * payload shape; a report for an id we never sent is dropped and counted. An inbound message is told apart by its shape.
 *
 * Stored: ids, statuses, times, the recipient identifier. Never stored: message text, button titles or the payload. An inbound
 * reply's text goes to `deps.emit` (the platform's `message.reply`) and nowhere else; with no hook wired it is dropped.
 */
import { IGNORED_EVENT_TYPES, parseDelivery, type InboundItem, type ReportItem } from "./webhook.ts";
import type { SendTables } from "./send.ts";

export const DEFAULT_OPT_OUT_KEYWORDS: readonly string[] = ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"];

export type Channel = "sms" | "voice" | "email" | "whatsapp";
export type CallOutcome = "answered" | "no_answer" | "busy" | "failed";

/** Events handed to the platform. The platform hook is `k9o.messaging.send`. */
export type IngestEvent =
  | { type: "status"; channel: "sms" | "email" | "whatsapp"; sendId: string; status: string; failureCode: string }
  | { type: "call_outcome"; sendId: string; outcome: CallOutcome }
  | { type: "reply"; channel: "sms" | "whatsapp"; senderId: string; messageId: string; text: string; buttonId: string; contextMessageId: string; sendId: string; optOut: boolean; start: boolean }
  | { type: "opt_out"; channel: "sms" | "email" | "whatsapp"; reason: "keyword" | "unsubscribe" | "complaint"; sendId: string };

export type IngestDeps = {
  tables: SendTables;
  emit?: (event: IngestEvent) => Promise<void>;
  optOutKeywords?: readonly string[];
  /**
   * Whether a WhatsApp button reply may be accepted as an approval. OFF until the build confirms which id `context.id` carries
   * (the supplied `messageId` or WhatsApp's own; spec 7.7). While off, a button reply is dropped and approvals go by the Console.
   */
  buttonApprovalsServed?: boolean;
  nowMs?: () => number;
};

export type IngestDelivery = { deliveryId: string; body: string; receivedAt?: string };

export type IngestResult = {
  status: "applied";
  items: number;
  duplicates: number;
  statusesApplied: number;
  callOutcomes: number;
  repliesEmitted: number;
  repliesDropped: number;
  optOuts: number;
  /** Items dropped: an unrecognised shape, or a report for a message id this install never sent. Counted for the status page. */
  unmatched: number;
};

const RANK = { accepted: 0, sent: 1, delivered: 2, failed: 2, read: 3, late_bounce: 4 } as const;

/** True when the delivery key is new (this call stored it); false for a key seen before. */
async function claim(tables: SendTables, key: string, atMs: number): Promise<boolean> {
  const r = await tables.upsert("infobip_dedupe", { delivery_key: key, first_seen_at: new Date(atMs).toISOString() }, { conflictTarget: ["delivery_key"], update: [] });
  return r.rowCount > 0;
}

/**
 * Maps a report to a message status (spec 7.4 and 7.6; by Infobip's group and status names, a proposal the build confirms).
 * undefined means "changes nothing": an accepted-pending report, or one this table does not know.
 */
export function mapMessageStatus(r: ReportItem, channel: "sms" | "email" | "whatsapp"): { status: string; rank: number } | undefined {
  if (channel === "email" && r.eventType === "LATE_BOUNCE") return { status: "failed", rank: RANK.late_bounce };
  if (r.eventType === "SEEN" || r.statusName === "SEEN") return channel === "whatsapp" ? { status: "read", rank: RANK.read } : undefined;
  if (r.eventType === "DELIVERY" || r.groupName === "DELIVERED") return { status: "delivered", rank: RANK.delivered };
  if (["UNDELIVERABLE", "EXPIRED", "REJECTED", "DROPPED", "BOUNCED"].includes(r.groupName)) return { status: "failed", rank: RANK.failed };
  if (r.groupName === "PENDING") return r.statusName.endsWith("ACCEPTED") ? undefined : { status: "sent", rank: RANK.sent };
  return undefined;
}

/** Maps a voice report to a call outcome (inferred in spec 7.4; confirmed at build). There is no status named answered. */
export function mapCallOutcome(r: ReportItem): CallOutcome {
  const name = r.statusName;
  if (name === "NORMAL_HANGUP" || name === "HUMAN_DETECTED" || name === "MACHINE_DETECTED" || [10000, 10003, 10002].includes(r.statusId ?? -1)) return "answered";
  if (name === "NO_ANSWER" || r.statusId === 10200) return "no_answer";
  if (name === "BUSY" || r.statusId === 10201) return "busy";
  return "failed";
}

async function applyMessageReport(deps: IngestDeps, row: Record<string, unknown>, r: ReportItem, result: IngestResult): Promise<void> {
  const channel = row["channel"] as "sms" | "email" | "whatsapp";
  const sendId = typeof row["send_id"] === "string" ? row["send_id"] : "";

  if (channel === "email" && (r.eventType === "UNSUBSCRIBE" || r.eventType === "COMPLAINT" || r.eventType === "COMPLAINED")) {
    // An unsubscribe or a complaint is an opt-out for email, nothing more: the message status is left as it is.
    result.optOuts += 1;
    await deps.emit?.({ type: "opt_out", channel: "email", reason: r.eventType === "UNSUBSCRIBE" ? "unsubscribe" : "complaint", sendId });
    return;
  }
  const mapped = mapMessageStatus(r, channel);
  if (mapped === undefined) return;
  const failureCode = mapped.status === "failed" ? (r.errorId !== undefined ? String(r.errorId) : r.statusId !== undefined ? String(r.statusId) : "") : "";
  // One conditional update: it matches only a row whose rank is lower, so an older or repeated status changes nothing.
  const upd = await deps.tables.update(
    "infobip_messages",
    { status: mapped.status, status_rank: mapped.rank, status_at: new Date(r.atMs).toISOString(), failure_code: failureCode },
    [
      { field: "send_id", op: "eq", value: sendId },
      { field: "status_rank", op: "lt", value: mapped.rank },
    ],
  );
  if (upd.rowCount === 0) return;
  result.statusesApplied += 1;
  // The failure code goes with the event; the platform maps 603 or 573 (provisional, spec 7.5) to K9O_MESSAGING_DESTINATION_SUPPRESSED.
  await deps.emit?.({ type: "status", channel, sendId, status: mapped.status, failureCode });
}

async function applyCallReport(deps: IngestDeps, row: Record<string, unknown>, r: ReportItem, result: IngestResult): Promise<void> {
  const sendId = typeof row["send_id"] === "string" ? row["send_id"] : "";
  if (typeof row["outcome"] === "string" && row["outcome"] !== "") return; // the first verified outcome stands
  const outcome = mapCallOutcome(r);
  const upd = await deps.tables.update(
    "infobip_calls",
    { status: outcome === "failed" ? "failed" : "reported", outcome, status_at: new Date(r.atMs).toISOString(), failure_code: outcome === "failed" ? String(r.statusId ?? "") : "" },
    { send_id: sendId },
  );
  if (upd.rowCount === 0) return;
  result.callOutcomes += 1;
  await deps.emit?.({ type: "call_outcome", sendId, outcome });
}

async function touchWindow(tables: SendTables, senderId: string, atMs: number): Promise<void> {
  const iso = new Date(atMs).toISOString();
  const inserted = await tables.upsert("infobip_windows", { recipient: senderId, last_inbound_at: iso }, { conflictTarget: ["recipient"], update: [] });
  if (inserted.rowCount > 0) return;
  // Only a later message moves the window, so a late-arriving older one cannot shorten it.
  await tables.update("infobip_windows", { last_inbound_at: iso }, [
    { field: "recipient", op: "eq", value: senderId },
    { field: "last_inbound_at", op: "lt", value: iso },
  ]);
}

function normaliseSender(id: string): string {
  return /^\+?[0-9][0-9\s()-]*$/.test(id.trim()) ? id.replace(/[^0-9]/g, "") : id.trim();
}

async function applyInbound(deps: IngestDeps, e: InboundItem, optOut: ReadonlySet<string>, result: IngestResult): Promise<void> {
  const senderId = normaliseSender(e.senderId);
  if (e.channel === "whatsapp") await touchWindow(deps.tables, senderId, e.atMs);

  // What answered: the message of ours the reply points at. A button reply must answer a WhatsApp send to that same person.
  let sendId = "";
  if (e.contextMessageId !== "") {
    const sent = await deps.tables.query("infobip_messages", { message_id: e.contextMessageId }, { limit: 1 });
    const row = sent.rows[0];
    if (row !== undefined) {
      if (e.channel === "whatsapp" && row["recipient"] !== senderId) {
        result.repliesDropped += 1;
        return;
      }
      sendId = typeof row["send_id"] === "string" ? row["send_id"] : "";
    }
  }
  if (e.buttonId !== "") {
    const accepted = deps.buttonApprovalsServed === true && e.channel === "whatsapp" && sendId !== "";
    if (!accepted) {
      result.repliesDropped += 1;
      return;
    }
  }

  const word = (e.keyword || e.cleanText || e.text).trim().toUpperCase();
  const isOptOut = e.buttonId === "" && word !== "" && optOut.has(word);
  const isStart = e.buttonId === "" && word === "START";
  if (isOptOut) result.optOuts += 1;
  if (deps.emit === undefined) {
    result.repliesDropped += 1;
    return;
  }
  await deps.emit({
    type: "reply",
    channel: e.channel,
    senderId,
    messageId: e.messageId,
    text: e.text,
    buttonId: e.buttonId,
    contextMessageId: e.contextMessageId,
    sendId,
    optOut: isOptOut,
    start: isStart,
  });
  result.repliesEmitted += 1;
}

export async function ingestDelivery(delivery: IngestDelivery, deps: IngestDeps): Promise<IngestResult> {
  const nowMs = (deps.nowMs ?? Date.now)();
  const at = delivery.receivedAt !== undefined ? Date.parse(delivery.receivedAt) : Number.NaN;
  const items = parseDelivery(delivery.body, Number.isFinite(at) ? at : nowMs);
  const optOut = new Set((deps.optOutKeywords ?? DEFAULT_OPT_OUT_KEYWORDS).map((k) => k.trim().toUpperCase()));
  const result: IngestResult = { status: "applied", items: items.length, duplicates: 0, statusesApplied: 0, callOutcomes: 0, repliesEmitted: 0, repliesDropped: 0, optOuts: 0, unmatched: 0 };

  for (const item of items) {
    if (item.kind === "unknown") {
      result.unmatched += 1;
      continue;
    }
    if (item.kind === "report" && IGNORED_EVENT_TYPES.includes(item.eventType)) continue;

    // Decide the channel and the dedupe key before claiming: a report for an id we never sent is dropped, not stored.
    let key: string;
    let msgRow: Record<string, unknown> | undefined;
    let callRow: Record<string, unknown> | undefined;
    if (item.kind === "report") {
      msgRow = (await deps.tables.query("infobip_messages", { message_id: item.messageId }, { limit: 1 })).rows[0];
      if (msgRow === undefined) callRow = (await deps.tables.query("infobip_calls", { message_id: item.messageId }, { limit: 1 })).rows[0];
      if (msgRow === undefined && callRow === undefined) {
        result.unmatched += 1;
        continue;
      }
      const ch = msgRow !== undefined ? String(msgRow["channel"]) : "voice";
      key = `rep:${ch}:${item.messageId}:${item.eventType}:${item.statusId ?? item.statusName}:${item.atKey}`;
    } else {
      key = `in:${item.channel}:${item.messageId}`;
    }

    if (!(await claim(deps.tables, key, nowMs))) {
      result.duplicates += 1;
      continue;
    }
    try {
      if (item.kind === "inbound") await applyInbound(deps, item, optOut, result);
      else if (msgRow !== undefined) await applyMessageReport(deps, msgRow, item, result);
      else if (callRow !== undefined) await applyCallReport(deps, callRow, item, result);
    } catch (err) {
      // The gateway retries a throw. Release the claim so the retry is not mistaken for a duplicate and dropped.
      await deps.tables.delete("infobip_dedupe", { delivery_key: key });
      throw err;
    }
  }
  return result;
}

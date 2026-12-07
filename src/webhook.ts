/**
 * k9o-infobip: parsing an Infobip delivery body.
 *
 * The gateway has already verified the delivery (`infobip-hmac`, HMAC-SHA-256 over the raw bytes) before anything here runs. This
 * file only reads a body that is known to be authentic, and never guesses: an item whose shape is not recognised is returned as
 * `unknown` so the status page can count it. Field names are from the our reading of Infobip's samples (SMS delivery report and
 * `MO_JSON_2` inbound, WhatsApp inbound text and button reply). The email event payload and the voice report payload are NOT stated
 * anywhere, so those are read defensively and must be confirmed against a real delivery.
 */

export const EMAIL_EVENT_TYPES: readonly string[] = ["DELIVERY", "LATE_BOUNCE", "COMPLAINT", "COMPLAINED", "UNSUBSCRIBE"];
/** Accepted for the status page only; not handled (spec 7.6, 13). */
export const IGNORED_EVENT_TYPES: readonly string[] = [
  "OPEN", "CLICK", "ARTIFICIAL_CLICK", "ARTIFICIAL_CLICKED", "HIGH_BOUNCE_RATE_WARNING", "HIGH_BOUNCE_RATE_BLOCKED", "TEMPLATE_UPDATE",
  "MARKETING_SUBSCRIPTION_UPDATE", "ACCOUNT_UPDATE_NOTIFICATION", "IDENTITY_CHANGE",
];

/** A delivery report or an event about a message we sent. The channel is decided later, by looking the `messageId` up. */
export type ReportItem = {
  kind: "report";
  messageId: string;
  bulkId: string;
  /** `eventType` or `type` when the item carries one (email and WhatsApp events); "" for a plain SMS or voice report. */
  eventType: string;
  groupName: string;
  statusName: string;
  statusId: number | undefined;
  errorId: number | undefined;
  /** Epoch ms of `doneAt`, else `sentAt`, else the time the delivery arrived. */
  atMs: number;
  /** The raw time text (or the arrival time) used in the dedupe key. */
  atKey: string;
};

export type InboundItem = {
  kind: "inbound";
  channel: "sms" | "whatsapp";
  messageId: string;
  /** The identifier replies are matched on: `contact.userId` when present (Infobip says to read it on every inbound), else `from`. */
  senderId: string;
  text: string;
  cleanText: string;
  keyword: string;
  /** For a WhatsApp reply: `context.id`; for SMS: `pairedMessageId`. */
  contextMessageId: string;
  /** The button id of a WhatsApp button reply; "" otherwise. */
  buttonId: string;
  atMs: number;
};

export type UnknownItem = { kind: "unknown" };
export type ParsedItem = ReportItem | InboundItem | UnknownItem;

function rec(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string {
  return typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : "";
}

function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\d+$/.test(v)) return Number(v);
  return undefined;
}

function ms(v: unknown): number | undefined {
  const t = typeof v === "string" ? Date.parse(v) : Number.NaN;
  return Number.isFinite(t) ? t : undefined;
}

function readInbound(item: Record<string, unknown>, fallbackMs: number): InboundItem | undefined {
  const message = rec(item["message"]);
  const contact = rec(item["contact"]);
  const isWhatsapp = str(item["integrationType"]).toUpperCase() === "WHATSAPP" || Object.keys(message).length > 0 || Object.keys(contact).length > 0;
  const from = str(item["from"]);
  const senderId = str(contact["userId"]) || from;
  const messageId = str(item["messageId"]);
  if (senderId === "" || messageId === "") return undefined;
  const atMs = ms(item["receivedAt"]) ?? fallbackMs;
  if (isWhatsapp) {
    const type = str(message["type"]).toUpperCase();
    const isButton = type === "INTERACTIVE_BUTTON_REPLY";
    return {
      kind: "inbound",
      channel: "whatsapp",
      messageId,
      senderId,
      text: isButton ? "" : str(message["text"]),
      cleanText: "",
      keyword: "",
      contextMessageId: str(rec(item["context"])["id"]) || str(item["pairedMessageId"]),
      buttonId: isButton ? str(message["id"]) : "",
      atMs,
    };
  }
  return {
    kind: "inbound",
    channel: "sms",
    messageId,
    senderId,
    text: str(item["text"]),
    cleanText: str(item["cleanText"]),
    keyword: str(item["keyword"]),
    contextMessageId: str(item["pairedMessageId"]),
    buttonId: "",
    atMs,
  };
}

function readReport(item: Record<string, unknown>, fallbackMs: number): ReportItem | undefined {
  const messageId = str(item["messageId"]);
  const status = rec(item["status"]);
  const eventType = (str(item["eventType"]) || str(item["type"]) || str(item["event"])).toUpperCase();
  if (messageId === "" || (Object.keys(status).length === 0 && eventType === "")) return undefined;
  const time = str(item["doneAt"]) || str(item["sentAt"]) || str(item["eventTime"]) || str(item["timestamp"]);
  return {
    kind: "report",
    messageId,
    bulkId: str(item["bulkId"]),
    eventType,
    groupName: str(status["groupName"]).toUpperCase(),
    statusName: str(status["name"]).toUpperCase(),
    statusId: num(status["id"]),
    errorId: num(rec(item["error"])["id"]),
    atMs: ms(time) ?? fallbackMs,
    atKey: time !== "" ? time : String(fallbackMs),
  };
}

/** Reads a delivery body. A body that is not JSON, or has no `results` array, yields nothing. */
export function parseDelivery(body: string, receivedAtMs: number): ParsedItem[] {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return [];
  }
  const results = rec(json)["results"];
  if (!Array.isArray(results)) return [];
  return results.map((raw): ParsedItem => {
    const item = rec(raw);
    // An item with a status or an event type is about one of our sends; an item without is an inbound message.
    const hasStatus = Object.keys(rec(item["status"])).length > 0 || str(item["eventType"]) !== "" || str(item["type"]) !== "" || str(item["event"]) !== "";
    if (hasStatus) return readReport(item, receivedAtMs) ?? { kind: "unknown" };
    return readInbound(item, receivedAtMs) ?? { kind: "unknown" };
  });
}

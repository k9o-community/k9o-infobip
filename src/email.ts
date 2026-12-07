/**
 * k9o-infobip: the direct email API's validation and request body.
 *
 * Pure functions, no I/O. Everything here refuses BEFORE Infobip is called, and no refusal message ever carries a recipient, a
 * subject, an HTML byte, a file name or an attachment byte: messages name a position (the third attachment), never content.
 *
 * The rules for this file:
 *   - attachments come only from the call, as base64 bytes of type `binary`. A URL, a path or an `uploadedReference` is refused and
 *     nothing is ever fetched;
 *   - the header set is closed (`List-Unsubscribe` and `X-Custom-*`), and no header, subject or reply-to may hold a line break;
 *   - tracking is off unless the caller sets it, and refused on an identity message and on a send with no HTML.
 * The HTML body and the attachments are never stored, hashed or logged: `buildDirectBody` is the only place they are read, and
 * its result goes to Infobip and nowhere else.
 */
import { makeError, EmailInvalidReason, type InfobipError } from "./errors.ts";

/** The platform's own bound across to, cc and bcc (the PO's figure). Infobip's limit is higher; this one stays. */
export const MAX_RECIPIENTS = 50;
export const MAX_ATTACHMENTS = 20;
/**
 * A credentialed send (the platform egress call to Infobip) carries at most 512 KiB decoded, request AND response. The whole serialised request body (html, attachments as base64, and the JSON envelope) must fit.
 * Infobip's own limits (25 MB per file and in all, 10 MB html) are higher and need a by-reference send, which the platform does not provide.
 */
export const CREDENTIALED_SEND_MAX_BYTES = 512 * 1024;
/** An operator's POST to a BFF route: at most 1 MiB in and 1 MiB out. Template writes and the send route are held to it. */
export const OPERATOR_BFF_MAX_BYTES = 1024 * 1024;
// Each part of a send can be no larger than the whole: these are the early, cheap bounds; the exact one is the serialised body (`sendBodyTooLarge`).
export const MAX_ATTACHMENT_BYTES = CREDENTIALED_SEND_MAX_BYTES;
export const MAX_ATTACHMENTS_TOTAL_BYTES = CREDENTIALED_SEND_MAX_BYTES;
export const MAX_HTML_BYTES = CREDENTIALED_SEND_MAX_BYTES;
export const MAX_TEXT_BYTES = CREDENTIALED_SEND_MAX_BYTES;
const LIMIT_TEXT = "512 KiB";
export const MAX_SUBJECT_CHARS = 200;
export const MAX_ADDRESS_CHARS = 256;
export const MAX_HEADERS = 20;
/** A header value is at most 998 BYTES (UTF-8), the RFC 5322 line limit. */
export const MAX_HEADER_VALUE_BYTES = 998;
export const MAX_PLACEHOLDER_KEYS = 100;
export const MAX_PLACEHOLDER_VALUE_CHARS = 10_000;

export const EMAIL_ADDRESS = /^[^\s@<>]{1,64}@[^\s@<>]{1,255}\.[^\s@<>]{2,63}$/;

/**
 * File extensions Infobip does not support as attachments, from its email specifications page
 * (https://www.infobip.com/docs/email/get-started-with-email, read 2026-11-11). The page says 43 and lists 47 names; all 47 are here.
 */
export const BLOCKED_ATTACHMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  "ade", "adp", "apk", "appx", "appxbundle", "bat", "cab", "chm", "cmd", "com", "cpl", "dll", "dmg", "ex", "ex_", "exe", "hta", "ins",
  "isp", "iso", "jar", "js", "jse", "lib", "lnk", "mde", "msc", "msi", "msix", "msixbundle", "msp", "mst", "nsh", "pif", "ps1", "scr",
  "sct", "shb", "sys", "vb", "vbe", "vbs", "vxd", "wsc", "wsf", "wsh",
]);

const HEADER_NAME_LIST_UNSUBSCRIBE = "list-unsubscribe";
// `X-Custom-` then RFC 7230 token characters only (letters, digits and !#$%&'*+-.^_`|~), case-insensitive.
const HEADER_NAME_CUSTOM = /^x-custom-[0-9a-z!#$%&'*+.^_`|~-]{1,80}$/i;
/** CR, LF, NEL, LS and PS: anything a mail stack may read as the end of a line. */
const LINE_BREAK = new RegExp("[\\r\\n\\u0085\\u2028\\u2029]");

/** Every control character: NUL and the rest of C0 (CR, LF and tab included), DEL, and C1. Refused in every header value, subject, reply-to, address and file name. */
const CONTROL = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f]");
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const CONTENT_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;
const ATTACHMENT_KEYS: ReadonlySet<string> = new Set(["file_name", "content_type", "content"]);

export type EmailAttachment = { fileName: string; contentType: string; content: string };
/** An attachment as the caller sends it: the JSON keys are snake_case. */
export type EmailAttachmentInput = { file_name: string; content_type: string; content: string };

/** What a caller of `infobip.email.send` may set. There is no sender, no URL, no `ipPoolId`, no webhook field. */
export type DirectEmail = {
  to: string | readonly string[];
  cc?: readonly string[];
  bcc?: readonly string[];
  subject?: string;
  text?: string;
  html?: string;
  template_id?: number;
  placeholders?: Record<string, Record<string, string>>;
  default_placeholders?: Record<string, string>;
  attachments?: readonly EmailAttachmentInput[];
  reply_to?: string;
  headers?: Record<string, string>;
  track_opens?: boolean;
  track_clicks?: boolean;
  /** True when the send is an identity message (a sign-in or verification mail). Tracking is refused on it. */
  identity?: boolean;
};

export type ValidEmail = {
  to: string[];
  cc: string[];
  bcc: string[];
  subject?: string;
  text?: string;
  html?: string;
  templateId?: number;
  placeholders?: Record<string, Record<string, string>>;
  defaultPlaceholders?: Record<string, string>;
  attachments: EmailAttachment[];
  replyTo?: string;
  headers: Array<[string, string]>;
  trackOpens: boolean;
  trackClicks: boolean;
};

export type Checked<T> = { ok: true; value: T } | { ok: false; error: InfobipError };

function emailInvalid(reason: EmailInvalidReason, message: string): { ok: false; error: InfobipError } {
  return { ok: false, error: makeError("INFOBIP_EMAIL_INVALID", message, { emailReason: reason }) };
}

/** A refusal the spec's closed `context.reason` list has no name for (a missing body, a malformed address, an attachment by reference). */
function invalidParameter(message: string): { ok: false; error: InfobipError } {
  return { ok: false, error: makeError("INFOBIP_INVALID_PARAMETER", message) };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Decoded size of a base64 string, exact, without decoding it. Undefined when the string is not strict base64. */
export function base64DecodedBytes(b64: string): number | undefined {
  if (b64.length % 4 !== 0 || !BASE64.test(b64)) return undefined;
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return (b64.length / 4) * 3 - pad;
}

/** The lower-case extension of a file name after trailing dots and spaces are dropped, or "" when there is none. */
export function fileExtension(fileName: string): string {
  const trimmed = fileName.replace(/[.\s]+$/g, "");
  const i = trimmed.lastIndexOf(".");
  return i < 0 ? "" : trimmed.slice(i + 1).toLowerCase();
}

export function isBlockedFileName(fileName: string): boolean {
  return BLOCKED_ATTACHMENT_EXTENSIONS.has(fileExtension(fileName));
}

/** Header names this extension sends: `List-Unsubscribe` and `X-Custom-*` only. */
export function isAllowedHeaderName(name: string): boolean {
  return name.toLowerCase() === HEADER_NAME_LIST_UNSUBSCRIBE || HEADER_NAME_CUSTOM.test(name);
}

function addressList(v: unknown, label: string): Checked<string[]> {
  if (v === undefined) return { ok: true, value: [] };
  if (!Array.isArray(v)) return invalidParameter(`${label} must be a list of email addresses.`);
  const out: string[] = [];
  for (const a of v) {
    if (typeof a !== "string") return invalidParameter(`${label} must hold email addresses only.`);
    const t = a.trim();
    // The control-character check is on the raw value: a tab or line break at the edge is refused, not trimmed away.
    if (t.length > MAX_ADDRESS_CHARS || CONTROL.test(a) || LINE_BREAK.test(a) || !EMAIL_ADDRESS.test(t)) return invalidParameter(`${label} holds an address that is not a plain email address.`);
    out.push(t);
  }
  return { ok: true, value: out };
}

function stringMap(v: unknown, label: string): Checked<Record<string, string>> {
  if (!isRecord(v)) return invalidParameter(`${label} must be an object of string values.`);
  const keys = Object.keys(v);
  if (keys.length > MAX_PLACEHOLDER_KEYS) return invalidParameter(`${label} holds more than ${MAX_PLACEHOLDER_KEYS} values.`);
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const k of keys) {
    const val = v[k];
    if (k === "" || k.length > 100 || typeof val !== "string" || val.length > MAX_PLACEHOLDER_VALUE_CHARS) {
      return invalidParameter(`${label} must hold short string values under short keys.`);
    }
    out[k] = val;
  }
  return { ok: true, value: out };
}

/** Every rule of spec 7.6 that needs no clock and no install setting. */
export function validateDirectEmail(input: unknown): Checked<ValidEmail> {
  if (!isRecord(input)) return invalidParameter("The email request must be an object.");

  const toRaw = typeof input["to"] === "string" ? [input["to"]] : input["to"];
  // The bound: at most 50 DISTINCT addresses across to, cc and bcc (case-insensitive, trimmed), counted before anything else, so an
  // oversized call is refused for its size whatever else it holds and a list padded with repeats is not.
  const distinct = new Set<string>();
  for (const l of [toRaw, input["cc"], input["bcc"]]) if (Array.isArray(l)) for (const a of l) if (typeof a === "string") distinct.add(a.trim().toLowerCase());
  if (distinct.size > MAX_RECIPIENTS) {
    return emailInvalid(EmailInvalidReason.recipientsOverLimit, `At most ${MAX_RECIPIENTS} different addresses across to, cc and bcc are allowed in one call.`);
  }
  const to = addressList(toRaw, "to");
  const cc = addressList(input["cc"], "cc");
  const bcc = addressList(input["bcc"], "bcc");
  if (!to.ok) return to;
  if (!cc.ok) return cc;
  if (!bcc.ok) return bcc;
  // De-duplicate: within a list, and across lists (an address stays in the most visible one: to, then cc, then bcc).
  const seenAddr = new Set<string>();
  const uniq = (l: string[]): string[] => l.filter((a) => (seenAddr.has(a.toLowerCase()) ? false : (seenAddr.add(a.toLowerCase()), true)));
  to.value = uniq(to.value);
  cc.value = uniq(cc.value);
  bcc.value = uniq(bcc.value);
  if (to.value.length === 0) return invalidParameter("to needs at least one address.");

  // Content: a template, or a subject and a body.
  const templateId = input["template_id"];
  const hasTemplate = templateId !== undefined;
  if (hasTemplate && (typeof templateId !== "number" || !Number.isSafeInteger(templateId) || templateId <= 0)) {
    return invalidParameter("template_id must be a positive integer.");
  }
  const html = input["html"];
  const text = input["text"];
  if (html !== undefined && typeof html !== "string") return invalidParameter("html must be a string.");
  if (text !== undefined && typeof text !== "string") return invalidParameter("text must be a string.");
  if (hasTemplate && (html !== undefined || text !== undefined)) {
    return emailInvalid(EmailInvalidReason.templateWithContent, "A template send cannot also carry html or text.");
  }
  if (typeof html === "string" && Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES) {
    return emailInvalid(EmailInvalidReason.htmlTooLarge, `The html body is over the ${LIMIT_TEXT} limit for a send.`);
  }
  if (typeof text === "string" && Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) return emailInvalid(EmailInvalidReason.requestTooLarge, `The text body is over the ${LIMIT_TEXT} limit for a send.`);

  const subject = input["subject"];
  if (subject !== undefined && typeof subject !== "string") return emailInvalid(EmailInvalidReason.subjectInvalid, "The subject must be text.");
  if (typeof subject === "string" && (subject.trim() === "" || subject.length > MAX_SUBJECT_CHARS || LINE_BREAK.test(subject) || CONTROL.test(subject))) {
    return emailInvalid(EmailInvalidReason.subjectInvalid, "The subject must be 1 to 200 characters with no line break.");
  }
  if (!hasTemplate) {
    if (subject === undefined) return emailInvalid(EmailInvalidReason.subjectInvalid, "An email without a template needs a subject.");
    const hasBody = (typeof html === "string" && html.trim() !== "") || (typeof text === "string" && text.trim() !== "");
    if (!hasBody) return invalidParameter("An email without a template needs an html or text body.");
  }

  // Placeholders belong to a template and to its recipients.
  let placeholders: Record<string, Record<string, string>> | undefined;
  if (input["placeholders"] !== undefined) {
    if (!hasTemplate) return invalidParameter("placeholders need a template_id.");
    const p = input["placeholders"];
    if (!isRecord(p)) return invalidParameter("placeholders must be an object keyed by recipient address.");
    const keys = Object.keys(p);
    if (keys.length > MAX_RECIPIENTS) return invalidParameter("placeholders name too many recipients.");
    placeholders = Object.create(null) as Record<string, Record<string, string>>;
    for (const k of keys) {
      const target = to.value.find((a) => a.toLowerCase() === k.trim().toLowerCase());
      if (target === undefined) return invalidParameter("placeholders can only be given for an address in to.");
      const m = stringMap(p[k], "a recipient's placeholders");
      if (!m.ok) return m;
      placeholders[target] = m.value;
    }
  }
  let defaultPlaceholders: Record<string, string> | undefined;
  if (input["default_placeholders"] !== undefined) {
    if (!hasTemplate) return invalidParameter("default_placeholders need a template_id.");
    const m = stringMap(input["default_placeholders"], "default_placeholders");
    if (!m.ok) return m;
    defaultPlaceholders = m.value;
  }

  // Attachments: bytes from the call only.
  const attachments: EmailAttachment[] = [];
  if (input["attachments"] !== undefined) {
    const list = input["attachments"];
    if (!Array.isArray(list)) return invalidParameter("attachments must be a list.");
    if (list.length > MAX_ATTACHMENTS) return emailInvalid(EmailInvalidReason.attachmentCount, `At most ${MAX_ATTACHMENTS} attachments are allowed.`);
    let total = 0;
    for (let i = 0; i < list.length; i++) {
      const a: unknown = list[i];
      const n = i + 1;
      if (!isRecord(a)) return invalidParameter(`Attachment ${n} must be an object.`);
      // Closed key set: a url, uri, path, `uploadedReference` or any other source field is refused, and nothing is ever fetched.
      for (const k of Object.keys(a)) {
        if (!ATTACHMENT_KEYS.has(k)) {
          return invalidParameter(`Attachment ${n} may carry only file_name, content_type and content bytes. An attachment is never fetched from a URL or taken by reference.`);
        }
      }
      const { file_name: fileName, content_type: contentType, content } = a;
      if (typeof fileName !== "string" || fileName.trim() === "" || fileName.length > 255 || LINE_BREAK.test(fileName) || CONTROL.test(fileName) || /[\\/]/.test(fileName)) {
        return invalidParameter(`Attachment ${n} needs a plain file name of up to 255 characters.`);
      }
      if (typeof contentType !== "string" || !CONTENT_TYPE.test(contentType)) return invalidParameter(`Attachment ${n} needs a content type such as application/pdf.`);
      if (typeof content !== "string") return invalidParameter(`Attachment ${n} needs base64 content.`);
      if (isBlockedFileName(fileName)) return emailInvalid(EmailInvalidReason.attachmentTypeBlocked, `Attachment ${n} has a file type Infobip blocks.`);
      const bytes = base64DecodedBytes(content);
      if (bytes === undefined) return invalidParameter(`Attachment ${n} content is not valid base64.`);
      if (bytes > MAX_ATTACHMENT_BYTES) return emailInvalid(EmailInvalidReason.attachmentTooLarge, `Attachment ${n} is over the ${LIMIT_TEXT} limit for a send.`);
      total += bytes;
      if (total > MAX_ATTACHMENTS_TOTAL_BYTES) return emailInvalid(EmailInvalidReason.attachmentTooLarge, `The attachments together are over the ${LIMIT_TEXT} limit for a send.`);
      attachments.push({ fileName, contentType, content });
    }
  }

  // A cheap lower bound on the serialised body before anything is built: html, text and the base64 attachments alone.
  const rough = (typeof html === "string" ? Buffer.byteLength(html, "utf8") : 0) + (typeof text === "string" ? Buffer.byteLength(text, "utf8") : 0) + attachments.reduce((n, a) => n + a.content.length, 0);
  if (rough > CREDENTIALED_SEND_MAX_BYTES) {
    return emailInvalid(EmailInvalidReason.requestTooLarge, `The message is over the ${LIMIT_TEXT} limit for a send (html, text and attachments as base64, plus the request envelope).`);
  }

  // Reply-to: one address, no line break.
  const replyTo = input["reply_to"];
  if (replyTo !== undefined) {
    if (typeof replyTo !== "string" || LINE_BREAK.test(replyTo) || CONTROL.test(replyTo) || replyTo.trim().length > MAX_ADDRESS_CHARS || !EMAIL_ADDRESS.test(replyTo.trim())) {
      return emailInvalid(EmailInvalidReason.replyToInvalid, "reply_to must be one plain email address.");
    }
  }

  // Headers: the closed set, values without a line break.
  const headers: Array<[string, string]> = [];
  if (input["headers"] !== undefined) {
    const h = input["headers"];
    if (!isRecord(h)) return emailInvalid(EmailInvalidReason.headerNotAllowed, "headers must be an object of header names and values.");
    const names = Object.keys(h);
    if (names.length > MAX_HEADERS) return emailInvalid(EmailInvalidReason.headerNotAllowed, `At most ${MAX_HEADERS} headers are allowed.`);
    const seen = new Set<string>();
    for (const name of names) {
      const value = h[name];
      const lower = name.toLowerCase();
      if (!isAllowedHeaderName(name) || seen.has(lower)) {
        return emailInvalid(EmailInvalidReason.headerNotAllowed, "Only List-Unsubscribe and X-Custom-* headers are allowed, each once.");
      }
      seen.add(lower);
      if (typeof value !== "string" || value === "" || Buffer.byteLength(value, "utf8") > MAX_HEADER_VALUE_BYTES || LINE_BREAK.test(value) || CONTROL.test(value)) {
        return emailInvalid(EmailInvalidReason.headerNotAllowed, "A header value must be 1 to 998 bytes with no control character.");
      }
      headers.push([name, value]);
    }
  }

  // Tracking: off unless set; never on an identity message, never without html.
  const trackOpens = input["track_opens"];
  const trackClicks = input["track_clicks"];
  if ((trackOpens !== undefined && typeof trackOpens !== "boolean") || (trackClicks !== undefined && typeof trackClicks !== "boolean")) {
    return emailInvalid(EmailInvalidReason.trackingNotAllowed, "track_opens and track_clicks must be true or false.");
  }
  const wantsTracking = trackOpens === true || trackClicks === true;
  if (wantsTracking && input["identity"] === true) {
    return emailInvalid(EmailInvalidReason.trackingNotAllowed, "Tracking is refused on an identity message.");
  }
  if (wantsTracking && !(typeof html === "string" && html.trim() !== "")) {
    return emailInvalid(EmailInvalidReason.trackingNotAllowed, "Tracking needs an html body.");
  }

  return {
    ok: true,
    value: {
      to: to.value,
      cc: cc.value,
      bcc: bcc.value,
      ...(typeof subject === "string" ? { subject } : {}),
      ...(typeof text === "string" ? { text } : {}),
      ...(typeof html === "string" ? { html } : {}),
      ...(hasTemplate ? { templateId: templateId as number } : {}),
      ...(placeholders !== undefined ? { placeholders } : {}),
      ...(defaultPlaceholders !== undefined ? { defaultPlaceholders } : {}),
      attachments,
      ...(typeof replyTo === "string" ? { replyTo: replyTo.trim() } : {}),
      headers,
      trackOpens: trackOpens === true,
      trackClicks: trackClicks === true,
    },
  };
}

/**
 * The planned messages of a direct send. With cc or bcc: ONE message to everyone, `preserveRecipients: true`, so the visible
 * recipients are the caller's choice. With only `to`: one message per recipient, `preserveRecipients: false`, so no recipient sees
 * another's address. The first message carries the caller's send id; further ones carry `<sendId>-r<index>` (the spec names no
 * scheme: this one is distinct per recipient and stable for a repeat).
 */
export type PlannedMessage = { sendId: string; to: string[]; cc: string[]; bcc: string[]; preserveRecipients: boolean };

export function planMessages(v: ValidEmail, sendId: string): PlannedMessage[] {
  if (v.cc.length > 0 || v.bcc.length > 0) return [{ sendId, to: v.to, cc: v.cc, bcc: v.bcc, preserveRecipients: true }];
  if (v.to.length === 1) return [{ sendId, to: v.to, cc: [], bcc: [], preserveRecipients: false }];
  return v.to.map((addr, i) => ({ sendId: `${sendId}-r${i}`, to: [addr], cc: [], bcc: [], preserveRecipients: false }));
}

/**
 * The v4 body for one planned message. This is the only reader of the html and the attachment bytes, and the result goes to the
 * egress call only. Field placements marked "unverified" are our reading of Infobip's SDK examples; they could not be
 * confirmed from a public page on 2026-11-11.
 */
export function buildDirectBody(v: ValidEmail, m: PlannedMessage, sender: string): Record<string, unknown> {
  const destination: Record<string, unknown> = {
    to: m.to.map((d) => ({ destination: d, ...(v.placeholders?.[d] !== undefined ? { placeholders: v.placeholders[d] } : {}) })),
    ...(m.cc.length > 0 ? { cc: m.cc.map((destination) => ({ destination })) } : {}),
    ...(m.bcc.length > 0 ? { bcc: m.bcc.map((destination) => ({ destination })) } : {}),
    // unverified: placement of replyTo (our reading names `destinations.replyTo`)
    ...(v.replyTo !== undefined ? { replyTo: v.replyTo } : {}),
  };
  const content: Record<string, unknown> = {
    ...(v.subject !== undefined ? { subject: v.subject } : {}),
    // Both given: Infobip documents that it uses html and ignores text. Both are sent as given; whether it then builds a multipart
    // alternative is not stated.  Unverified.
    ...(v.html !== undefined ? { html: v.html } : {}),
    ...(v.text !== undefined ? { text: v.text } : {}),
    ...(v.templateId !== undefined ? { templateId: v.templateId } : {}),
    ...(v.defaultPlaceholders !== undefined ? { defaultPlaceholders: v.defaultPlaceholders } : {}),
    // unverified: the attachment field names (expected: type binary, fileName, contentType, base64 content)
    ...(v.attachments.length > 0 ? { attachments: v.attachments.map((a) => ({ type: "binary", fileName: a.fileName, contentType: a.contentType, content: a.content })) } : {}),
    // unverified: headers as an object of name to value
    ...(v.headers.length > 0 ? { headers: Object.fromEntries(v.headers) } : {}),
  };
  const options: Record<string, unknown> = {
    // Always explicit, so nothing depends on Infobip's default: off unless the caller set it.
    tracking: { trackOpens: v.trackOpens, trackClicks: v.trackClicks },
  };
  return {
    messages: [
      {
        sender,
        destinations: [destination],
        content,
        options,
        // unverified: placement of messageId and preserveRecipients inside the v4 message object
        messageId: m.sendId,
        preserveRecipients: m.preserveRecipients,
      },
    ],
  };
}

/**
 * The exact size check: the serialised request body, as it goes to the egress call, must fit the credentialed-send limit. Computed from
 * the body itself, not from a per-file number: base64 and the JSON envelope count. Undefined when it fits.
 */
export function sendBodyTooLarge(serialisedBody: string): InfobipError | undefined {
  return Buffer.byteLength(serialisedBody, "utf8") > CREDENTIALED_SEND_MAX_BYTES
    ? makeError("INFOBIP_EMAIL_INVALID", `The request is over the ${LIMIT_TEXT} limit for a send once attachments are base64 and the request envelope is counted. Send less, or fewer or smaller attachments.`, { emailReason: EmailInvalidReason.requestTooLarge })
    : undefined;
}

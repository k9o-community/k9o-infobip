/**
 * k9o-infobip: sending on four channels.
 *
 * `sendSms`, `placeCall`, `sendEmail` and `sendWhatsApp` refuse what Infobip would refuse before they call it (the 24-hour WhatsApp
 * window, a missing subject, markup in voice text, a channel with no sender configured), claim the platform's send id first so a
 * repeat cannot send twice, and record only ids and statuses: no message text, no subject, no template values, no call text.
 *
 * Infobip documents no idempotency, so after a timeout, a transport error or a 5xx the claim is KEPT and the send is not retried:
 * a later report ties back to the row because the send id is supplied as the Infobip `messageId`. Only an explicit HTTP 429 releases
 * the claim and is retried, a bounded number of times, because nothing was sent.
 *
 * The API key is never here. The platform's egress injects `Authorization: App <key>`; the extension builds no header for it.
 *
 * NOT SERVED YET. Nothing in `function/main.ts` registers a route that reaches this, because the things it stands on do not exist:
 * the `k9o.messaging.send` provider hook, the provider declaration, and the egress destination built from the account host label.
 * Request bodies marked "unverified" are from our reading of Infobip's guides, not from a live call.
 */
import { makeError, mapHttpFailure, mapInfobipErrorId, ProviderFailureReason, type InfobipError } from "./errors.ts";
import { buildDirectBody, planMessages, sendBodyTooLarge, validateDirectEmail, type DirectEmail } from "./email.ts";

export const WINDOW_MS = 24 * 60 * 60 * 1000;
/** Retries after the first attempt: three attempts in all. */
export const MAX_RATE_LIMIT_RETRIES = 2;
export const MAX_ATTEMPTS = MAX_RATE_LIMIT_RETRIES + 1;

/** One place builds the host, from the install's account host label (the platform's variable-label binding supplies the same host at egress). */
export const ACCOUNT_HOST_LABEL = /^[a-z0-9]{1,32}$/;
export function accountBaseUrl(label: string): string {
  return `https://${label}.api.infobip.com`;
}

export const PATHS = {
  sms: "/sms/3/messages",
  voice: "/tts/3/advanced",
  email: "/email/4/messages",
  whatsappTemplate: "/whatsapp/1/message/template",
  // Not stated on the pages read; expected by analogy with the template route, unverified.
  whatsappText: "/whatsapp/1/message/text",
  whatsappButtons: "/whatsapp/1/message/interactive/buttons",
} as const;

/** The closed voice language set (a proposal in spec 7.2, confirmed at build). No voice name is sent: the default voice is used. */
export const VOICE_LANGUAGES: readonly string[] = ["en-US", "en-GB", "es-ES", "fr-FR", "de-DE"];
export const CALL_TIMEOUT_SECONDS = 30;
export const SPEECH_RATE = 1;

export const BUTTON_LIMITS = { maxButtons: 3, body: 1024, title: 20, id: 256 } as const;
const BUTTON_ID = /^[A-Za-z0-9_-]{22,256}$/;
const EMAIL = /^[^\s@<>]{1,64}@[^\s@<>]{1,255}\.[^\s@<>]{2,63}$/;

export type SendRequest =
  | { kind: "sms"; sendId: string; to: string; text: string }
  | { kind: "voice"; sendId: string; to: string; text: string; language?: string }
  /** The platform's call instruction (`frame.voice`, format `infobip-tts`): text and language are sent exactly as core built them. */
  | { kind: "voice_instruction"; sendId: string; to: string; text: string; language: string }
  | { kind: "email"; sendId: string; to: string; subject?: string; text: string; from?: string; templateName?: string; templateId?: number; placeholders?: Record<string, string> }
  | { kind: "whatsapp_text"; sendId: string; to: string; text: string }
  | { kind: "whatsapp_template"; sendId: string; to: string; name: string; language: string; values?: string[] }
  | { kind: "whatsapp_buttons"; sendId: string; to: string; body: string; buttons: Array<{ id: string; title: string }> };

export type SendResult =
  | { ok: true; sendId: string; messageId: string; bulkId: string; status: "accepted" }
  | { ok: false; error: InfobipError };

/** The slice of the project tables client the send path uses (structural; the real client has more). */
export type SendTables = {
  query(table: string, filter?: Record<string, unknown>, opts?: { limit?: number }): Promise<{ rows: Array<Record<string, unknown>> }>;
  upsert(
    table: string,
    values: Record<string, unknown>,
    opts: { conflictTarget: string[]; update?: string[] },
  ): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number }>;
  update(
    table: string,
    set: Record<string, unknown>,
    filter: Record<string, unknown> | Array<{ field: string; op: string; value: unknown }>,
  ): Promise<{ rowCount: number }>;
  delete(table: string, filter: Record<string, unknown>): Promise<{ rowCount: number }>;
};

/** The install's non-secret settings (kind C), read through the gateway's one read route. A request body never supplies any of these. */
export type InstallSettings = {
  accountHostLabel: string;
  smsSenders: readonly string[];
  voiceSender?: string;
  emailSenders: readonly string[];
  /** Platform template name to the Infobip Broadcast template id, from the `email_templates` install setting. */
  emailTemplates?: Readonly<Record<string, number>>;
  whatsappSender?: string;
};

export type SendDeps = {
  tables: SendTables;
  /** Egress to the account host. The extension never builds its own HTTP client and never sets an authorization header. */
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  settings: InstallSettings;
  nowMs?: () => number;
  /** Waits between rate-limit retries. Injected so tests do not sleep. */
  sleep?: (ms: number) => Promise<void>;
};

/** Whether a thrown transport failure says core wrote no request bytes (`K9O_UPSTREAM_UNAVAILABLE`, `context.sent === false`). */
export function notSent(e: unknown): boolean {
  if (!(e instanceof Error) || (e as { code?: unknown }).code !== "K9O_UPSTREAM_UNAVAILABLE") return false;
  const ctx = (e as { context?: Record<string, unknown> }).context;
  return ctx !== undefined && ctx !== null && ctx["sent"] === false;
}

function bad(message: string): SendResult {
  return { ok: false, error: makeError("INFOBIP_INVALID_PARAMETER", message) };
}

/** Infobip wants a number as digits only (no `+`, no `00`); an email address or a business-scoped user id passes through. */
export function normaliseRecipient(to: string): string {
  const t = to.trim();
  if (/^\+?[0-9][0-9\s()-]*$/.test(t)) return t.replace(/[^0-9]/g, "").replace(/^00/, "");
  return t;
}

/** True when the recipient's last inbound message is under 24 hours old. */
export function insideWindow(lastInboundMs: number | undefined, nowMs: number): boolean {
  return lastInboundMs !== undefined && Number.isFinite(lastInboundMs) && nowMs - lastInboundMs < WINDOW_MS;
}

function toMs(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return undefined;
}

function channelOf(req: SendRequest): "sms" | "voice" | "email" | "whatsapp" {
  if (req.kind === "voice_instruction") return "voice";
  if (req.kind === "sms" || req.kind === "voice" || req.kind === "email") return req.kind;
  return "whatsapp";
}

/** Voice text is read aloud verbatim: markup, SSML and template braces are refused, never stripped. */
export function voiceTextProblem(text: string): string | undefined {
  if (text.trim() === "") return "text is required.";
  if (/[<>]/.test(text)) return "voice text cannot contain markup or SSML.";
  if (text.includes("{{") || text.includes("}}")) return "voice text cannot contain template braces.";
  return undefined;
}

const PLATFORM_EMAIL_REFUSED = ["html", "cc", "bcc", "attachments", "replyTo", "headers", "sendAt", "trackOpens", "trackClicks"] as const;

function validate(req: SendRequest): string | undefined {
  if (req.sendId.trim() === "") return "sendId is required.";
  if (normaliseRecipient(req.to) === "") return "to is required.";
  switch (req.kind) {
    case "sms":
    case "whatsapp_text":
      return req.text.trim() === "" ? "text is required." : undefined;
    case "voice": {
      if (req.language !== undefined && !VOICE_LANGUAGES.includes(req.language)) return `language must be one of ${VOICE_LANGUAGES.join(", ")}.`;
      return voiceTextProblem(req.text);
    }
    case "voice_instruction":
      // Core built this instruction and the extension passes it through unchanged: it checks the shape, not the words.
      if (typeof req.text !== "string" || req.text.trim() === "") return "text is required.";
      return typeof req.language === "string" && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(req.language) ? undefined : "the call language is not valid.";
    case "email": {
      // The platform's email is plain text and one subject. These fields belong to the direct API (`sendEmail`) and are refused here.
      for (const k of PLATFORM_EMAIL_REFUSED) if ((req as Record<string, unknown>)[k] !== undefined) return `the platform email send does not carry ${k}.`;
      if ((req.templateId !== undefined || req.placeholders !== undefined) && req.templateName === undefined) return "the platform email send does not carry templateId or placeholders without a template name.";
      if (req.templateName !== undefined) {
        // A stored template carries its own subject and body; the frame's values are the named placeholders.
        if (req.templateId === undefined) return "the template is not listed.";
        return EMAIL.test(req.to.trim()) ? undefined : "to must be a plain email address.";
      }
      if (req.subject === undefined || req.subject.trim() === "") return "an email needs a subject.";
      if (/[\r\n]/.test(req.subject)) return "the subject cannot contain a line break.";
      if (req.text.trim() === "") return "text is required.";
      return EMAIL.test(req.to.trim()) ? undefined : "to must be a plain email address.";
    }
    case "whatsapp_template":
      return req.name.trim() === "" || req.language.trim() === "" ? "template name and language are required." : undefined;
    case "whatsapp_buttons": {
      if (req.body.trim() === "" || req.body.length > BUTTON_LIMITS.body) return `body must be 1 to ${BUTTON_LIMITS.body} characters.`;
      if (req.buttons.length < 1 || req.buttons.length > BUTTON_LIMITS.maxButtons) return `1 to ${BUTTON_LIMITS.maxButtons} buttons are required.`;
      const titles = new Set<string>();
      const ids = new Set<string>();
      for (const b of req.buttons) {
        if (b.title.trim() === "" || b.title.length > BUTTON_LIMITS.title) return `a button title is 1 to ${BUTTON_LIMITS.title} characters.`;
        if (titles.has(b.title)) return "button titles must be unique within a message.";
        if (!BUTTON_ID.test(b.id)) return "a button id must be 22 to 256 characters of A-Z, a-z, 0-9, _ or - (the platform issues at least 128 random bits).";
        if (ids.has(b.id)) return "button ids must be unique within a message.";
        titles.add(b.title);
        ids.add(b.id);
      }
      return undefined;
    }
  }
}

/**
 * The request body for each send. No notify URL, callback URL, tracking option, DTMF option, transfer or timeout is ever included
 * beyond the two fixed voice bounds: a request body cannot set them and no method exposes them. Field names are from the spec's
 * reading of Infobip's guides; those it marks "unverified" are noted below.
 */
export function buildBody(req: SendRequest, settings: InstallSettings): Record<string, unknown> {
  const to = normaliseRecipient(req.to);
  switch (req.kind) {
    case "sms":
      return {
        messages: [
          {
            sender: settings.smsSenders[0],
            destinations: [{ to, messageId: req.sendId }],
            content: { text: req.text },
            // The send id is echoed in reports. Never the caller's business key.
            callbackData: req.sendId,
          },
        ],
      };
    case "voice":
      // Unverified: the messages[] wrapper, and whether `language` alone selects a standard voice.
      return {
        messages: [
          {
            from: settings.voiceSender,
            destinations: [{ to, messageId: req.sendId }],
            text: req.text,
            language: req.language ?? "en-US",
            speechRate: SPEECH_RATE,
            callTimeout: CALL_TIMEOUT_SECONDS,
          },
        ],
      };
    case "voice_instruction":
      return {
        messages: [
          {
            from: settings.voiceSender,
            destinations: [{ to, messageId: req.sendId }],
            text: req.text,
            language: req.language,
            speechRate: SPEECH_RATE,
            callTimeout: CALL_TIMEOUT_SECONDS,
          },
        ],
      };
    case "email":
      // Unverified: where `messageId` sits inside the v4 message object. Plain text only; one entry per recipient.
      return {
        messages: [
          {
            sender: req.from,
            destinations: [{ to: [{ destination: req.to.trim(), ...(req.templateId !== undefined && req.placeholders !== undefined ? { placeholders: req.placeholders } : {}) }] }],
            content: req.templateId !== undefined ? { templateId: req.templateId } : { subject: req.subject, text: req.text },
            messageId: req.sendId,
          },
        ],
      };
    case "whatsapp_text":
      // Unverified: the whole route and body for free-form text.
      return { from: settings.whatsappSender, to, messageId: req.sendId, content: { text: req.text } };
    case "whatsapp_template":
      return {
        messages: [
          {
            from: settings.whatsappSender,
            to,
            messageId: req.sendId,
            content: {
              templateName: req.name,
              language: req.language,
              templateData: { body: { placeholders: req.values ?? [] } },
            },
          },
        ],
      };
    case "whatsapp_buttons":
      // Unverified: the route, and the buttons shape (from an SDK example: type REPLY, id, title).
      return {
        from: settings.whatsappSender,
        to,
        messageId: req.sendId,
        content: {
          body: { text: req.body },
          action: { buttons: req.buttons.map((b) => ({ type: "REPLY", id: b.id, title: b.title })) },
        },
      };
  }
}

function pathFor(req: SendRequest): string {
  switch (req.kind) {
    case "sms": return PATHS.sms;
    case "voice":
    case "voice_instruction": return PATHS.voice;
    case "email": return PATHS.email;
    case "whatsapp_text": return PATHS.whatsappText;
    case "whatsapp_template": return PATHS.whatsappTemplate;
    case "whatsapp_buttons": return PATHS.whatsappButtons;
  }
}

function senderMissing(req: SendRequest, s: InstallSettings): string | undefined {
  switch (channelOf(req)) {
    case "sms": return s.smsSenders.length === 0 ? "No SMS sender is configured." : undefined;
    case "voice": return s.voiceSender === undefined || s.voiceSender === "" ? "No voice sender is configured." : undefined;
    case "email": { const f = (req as { from?: string }).from; return f === undefined || f === "" ? "No email sender is configured." : undefined; }
    case "whatsapp": return s.whatsappSender === undefined || s.whatsappSender === "" ? "No WhatsApp sender is configured." : undefined;
  }
}

/** Statuses a send response can carry that mean Infobip refused or dropped the message at once. Names only: the group-id table is not stated. */
const REFUSED_GROUPS: ReadonlySet<string> = new Set(["REJECTED", "UNDELIVERABLE", "EXPIRED", "DROPPED", "BOUNCED"]);

function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\d+$/.test(v)) return Number(v);
  return undefined;
}

function rec(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** The first per-message object of a response: `messages[0]` for SMS, voice and email, the body itself for the WhatsApp template route. */
function firstItem(json: Record<string, unknown>): Record<string, unknown> {
  const m = json["messages"];
  return Array.isArray(m) ? rec(m[0]) : json;
}

/** An Infobip error id in a failed HTTP body, from the places the spec's samples show one. Not confirmed for every channel. */
function errorIdOf(json: Record<string, unknown>): number | undefined {
  const item = firstItem(json);
  return num(rec(item["error"])["id"]) ?? num(rec(item["status"])["id"]) ?? num(rec(json["error"])["id"]);
}

/**
 * A repeated send id (the claim did not insert): answer from the stored row and make no Infobip call. A row past `pending` that
 * has not failed is the original acceptance, with the id Infobip answered with; `failed` is the original failure; a row still
 * `pending` is an original attempt that never got an answer.
 */
async function repeatedSend(deps: SendDeps, table: string, sendId: string): Promise<SendResult> {
  return (await answerFromStoredRow(deps, table, sendId)) ?? answerUnknown();
}

/** The answer a stored row for this send id gives, or undefined when no row exists yet. */
async function answerFromStoredRow(deps: SendDeps, table: string, sendId: string): Promise<SendResult | undefined> {
  const found = await deps.tables.query(table, { send_id: sendId }, { limit: 1 });
  const row = found.rows[0];
  if (row === undefined) return undefined;
  const status = row?.["status"];
  const messageId = row?.["message_id"];
  if (row !== undefined && typeof messageId === "string" && messageId !== "" && typeof status === "string" && status !== "failed" && status !== "pending") {
    const bulkId = typeof row["bulk_id"] === "string" ? row["bulk_id"] : "";
    return { ok: true, sendId, messageId, bulkId, status: "accepted" };
  }
  if (row !== undefined && status === "failed") {
    const stored = typeof row["failure_code"] === "string" ? row["failure_code"] : "";
    return {
      ok: false,
      error: makeError("K9O_MESSAGING_PROVIDER_UNAVAILABLE", `The original send was refused by Infobip${stored === "" ? "" : ` (code ${stored})`}.`, {
        reason: ProviderFailureReason.rejected,
        providerCode: stored,
      }),
    };
  }
  return answerUnknown();
}

function answerUnknown(): SendResult {
  return {
    ok: false,
    error: makeError("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "The original attempt with this send id has no recorded answer, so it is not sent again.", {
      reason: ProviderFailureReason.outcomeUnknown,
    }),
  };
}

export async function dispatch(deps: SendDeps, req: SendRequest): Promise<SendResult> {
  const nowMs = (deps.nowMs ?? Date.now)();
  const s = deps.settings;
  const invalid = validate(req);
  if (invalid !== undefined) return bad(invalid);

  // A repeated send id is answered from its stored row before any check that depends on time or state (the settings, the sender,
  // the 24-hour window): a check the original passed must never refuse the repeat. No Infobip call is made.
  const channel = channelOf(req);
  const table = channel === "voice" ? "infobip_calls" : "infobip_messages";
  const existing = await answerFromStoredRow(deps, table, req.sendId);
  if (existing !== undefined) return existing;

  if (!ACCOUNT_HOST_LABEL.test(s.accountHostLabel)) {
    return { ok: false, error: makeError("INFOBIP_ACCOUNT_HOST_INVALID", "The account host label is not set or is not valid.") };
  }
  const noSender = senderMissing(req, s);
  if (noSender !== undefined) return bad(noSender);

  const recipient = normaliseRecipient(req.to);
  const isWhatsapp = channel === "whatsapp";
  const isTemplate = req.kind === "whatsapp_template";

  // The 24-hour window: free-form text and buttons only inside it, refused here before Infobip is called.
  if (isWhatsapp && !isTemplate) {
    const win = await deps.tables.query("infobip_windows", { recipient }, { limit: 1 });
    if (!insideWindow(toMs(win.rows[0]?.["last_inbound_at"]), nowMs)) {
      return {
        ok: false,
        error: makeError("K9O_MESSAGING_TEMPLATE_REQUIRED", "The recipient has not written in the last 24 hours: only an approved template can be sent."),
      };
    }
  }

  const claimed = await execute(deps, {
    sendId: req.sendId,
    channel,
    table,
    recipient,
    path: pathFor(req),
    body: JSON.stringify(buildBody(req, s)),
    whatsappTemplate: isTemplate,
    nowMs,
  });
  return claimed;
}

/** What `execute` needs: where to write, what to post. The body is already built and is never stored. */
type Prepared = {
  sendId: string;
  channel: "sms" | "voice" | "email" | "whatsapp";
  table: string;
  recipient: string;
  path: string;
  body: string;
  whatsappTemplate: boolean;
  nowMs: number;
};

/**
 * The one place that claims a send id, calls Infobip and records the answer, for every channel and for the direct email path.
 * Claim first with the insert-only upsert; keep the claim after an unclear failure (a 5xx included); retry only an explicit 429, twice.
 */
async function execute(deps: SendDeps, p: Prepared): Promise<SendResult> {
  const { sendId, channel, table, recipient, nowMs } = p;
  const s = deps.settings;
  // Claim the send id before calling Infobip. A row that already exists is a repeat: answer from that row, never send twice.
  const claimRow =
    channel === "voice"
      ? { send_id: sendId, message_id: sendId, recipient, status: "pending", outcome: "", status_at: new Date(nowMs).toISOString(), failure_code: "" }
      : {
          send_id: sendId,
          channel,
          message_id: sendId,
          bulk_id: "",
          recipient,
          status: "pending",
          status_rank: -1,
          status_at: new Date(nowMs).toISOString(),
          failure_code: "",
        };
  const claim = await deps.tables.upsert(table, claimRow, { conflictTarget: ["send_id"], update: [] });
  if (claim.rowCount === 0) return repeatedSend(deps, table, sendId);

  const url = `${accountBaseUrl(s.accountHostLabel)}${p.path}`;
  const body = p.body;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const markFailed = async (error: InfobipError, code: string): Promise<SendResult> => {
    const at = new Date(nowMs).toISOString();
    await deps.tables.update(
      table,
      channel === "voice" ? { status: "failed", status_at: at, failure_code: code } : { status: "failed", status_rank: 2, status_at: at, failure_code: code },
      { send_id: sendId },
    );
    return { ok: false, error };
  };

  // Only a 429 is retried (a 5xx reached Infobip and the outcome is unknown, and Infobip documents no idempotency key), up to MAX_ATTEMPTS
  // attempts in all, honouring retry-after; a transport error is retried only when core says
  // it wrote no request bytes (`context.sent === false`). Infobip is handed the same messageId each time, so a report ties to one row.
  let res: Response | undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      res = await deps.fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body });
    } catch (e) {
      if (notSent(e)) {
        if (attempt < MAX_ATTEMPTS) {
          await sleep(500 * 2 ** (attempt - 1));
          continue;
        }
        // Core wrote nothing on any attempt: nothing was sent, so release the claim and let the platform's retry through.
        await deps.tables.delete(table, { send_id: sendId });
        return { ok: false, error: makeError("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "Infobip could not be reached. Nothing was sent.", { reason: ProviderFailureReason.unreachable, retryable: true }) };
      }
      // Unclear: Infobip may have the message. The claim stays and nothing is retried; a report can still tie back to the row.
      return { ok: false, error: makeError("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "Infobip could not be reached. The send was not retried.", { reason: ProviderFailureReason.unreachable }) };
    }
    const retriable = res.status === 429;
    if (!retriable || attempt === MAX_ATTEMPTS) break;
    const after = Number(res.headers.get("retry-after"));
    await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 5) * 1000 : 500 * 2 ** (attempt - 1));
  }
  if (res === undefined) return answerUnknown();
  if (res.status === 429) {
    // An explicit rate-limit answer means nothing was sent: release the claim so the platform's retry is not refused as a duplicate.
    await deps.tables.delete(table, { send_id: sendId });
    return { ok: false, error: mapHttpFailure(429, undefined, false) };
  }

  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = await res.json();
    if (typeof parsed === "object" && parsed !== null) json = parsed as Record<string, unknown>;
  } catch {
    // An unreadable body is handled by the status code.
  }

  if (!res.ok) {
    if (res.status >= 500) {
      return { ok: false, error: mapHttpFailure(res.status, undefined, false) }; // unclear: claim kept
    }
    const id = errorIdOf(json);
    return markFailed(mapHttpFailure(res.status, id, p.whatsappTemplate), id !== undefined ? String(id) : String(res.status));
  }

  const item = firstItem(json);
  const status = rec(item["status"]);
  const group = typeof status["groupName"] === "string" ? status["groupName"].toUpperCase() : "";
  if (REFUSED_GROUPS.has(group)) {
    const id = num(status["id"]);
    const mapped = mapInfobipErrorId(id) ?? makeError("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "Infobip refused the message.", {
        reason: ProviderFailureReason.rejected,
        ...(id !== undefined ? { infobipId: String(id) } : {}),
      });
    return markFailed(mapped, id !== undefined ? String(id) : "");
  }

  const returned = typeof item["messageId"] === "string" && item["messageId"] !== "" ? item["messageId"] : sendId;
  const bulkId = typeof json["bulkId"] === "string" ? json["bulkId"] : "";
  const at = new Date(nowMs).toISOString();
  await deps.tables.update(
    table,
    channel === "voice"
      ? { message_id: returned, status: "accepted", status_at: at }
      : { message_id: returned, bulk_id: bulkId, status: "accepted", status_rank: 0, status_at: at },
    { send_id: sendId },
  );
  return { ok: true, sendId: sendId, messageId: returned, bulkId, status: "accepted" };
}

export const sendSms = (deps: SendDeps, a: { sendId: string; to: string; text: string }) => dispatch(deps, { kind: "sms", ...a });
export const placeCall = (deps: SendDeps, a: { sendId: string; to: string; text: string; language?: string }) => dispatch(deps, { kind: "voice", ...a });
/**
 * The direct email API (`infobip.email.send`, spec 7.6): html, text, cc, bcc, attachments from the call, an Infobip template with
 * placeholders, reply-to, allowed headers and tracking options. The platform's `k9o.messaging.send` never reaches
 * this: it goes through `dispatch` with text and a subject only.
 *
 * With cc or bcc it is ONE message with `preserveRecipients: true`; with only `to` it is one message per recipient, each with its
 * own claimed send id (`<sendId>` for one recipient, `<sendId>-r<index>` for several). Each message is claimed, sent and recorded
 * by `execute` exactly as any other send. The html, the text and the attachment bytes are used only to build the request body: they
 * are never written to a table, never in the claim row, never in an error and never logged.
 */
export type EmailSendResult = SendResult & { results?: SendResult[] };

export async function sendEmail(deps: SendDeps, args: DirectEmail & { sendId: string }): Promise<EmailSendResult> {
  const sendId = typeof args?.sendId === "string" ? args.sendId : "";
  if (sendId.trim() === "") return bad("sendId is required.");
  const checked = validateDirectEmail(args);
  if (!checked.ok) return { ok: false, error: checked.error };
  const v = checked.value;
  const plan = planMessages(v, sendId);

  const results: SendResult[] = [];
  let precheck: SendResult | undefined;
  let prechecked = false;
  const nowMs = (deps.nowMs ?? Date.now)();
  const s = deps.settings;
  for (const m of plan) {
    // A repeated send id is answered from its stored row before the time, host and sender checks.
    const existing = await answerFromStoredRow(deps, "infobip_messages", m.sendId);
    if (existing !== undefined) {
      results.push(existing);
      continue;
    }
    if (!prechecked) {
      prechecked = true;
      if (!ACCOUNT_HOST_LABEL.test(s.accountHostLabel)) precheck = { ok: false, error: makeError("INFOBIP_ACCOUNT_HOST_INVALID", "The account host label is not set or is not valid.") };
      else if (s.emailSenders.length === 0) precheck = bad("No email sender is configured.");
    }
    if (precheck !== undefined) {
      results.push(precheck);
      continue;
    }
    // The whole serialised body must fit the credentialed-send limit: refused here, before any claim and before any egress call.
    const body = JSON.stringify(buildDirectBody(v, m, s.emailSenders[0] ?? ""));
    const tooLarge = sendBodyTooLarge(body);
    if (tooLarge !== undefined) {
      results.push({ ok: false, error: tooLarge });
      continue;
    }
    results.push(
      await execute(deps, {
        sendId: m.sendId,
        channel: "email",
        table: "infobip_messages",
        recipient: normaliseRecipient(m.to[0] ?? ""),
        path: PATHS.email,
        body,
        whatsappTemplate: false,
        nowMs,
      }),
    );
  }

  const first = results[0] as SendResult;
  if (results.length === 1) return first;
  const failed = results.find((r) => !r.ok);
  return { ...(failed ?? first), results };
}

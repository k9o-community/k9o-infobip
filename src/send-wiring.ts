/**
 * The platform wiring around `dispatch`: who may trigger a send, where the install settings come from, how the request reaches
 * Infobip, and how a frame becomes a send and an outcome becomes the provider answer.
 *
 * A send runs only for a frame whose DISPATCH CONTEXT says `messaging.send`. Core mints that context; a caller who invokes the
 * function directly (or through a tool token) cannot set it, so a forged `payload.kind` alone sends nothing and reads nothing.
 *
 * LOCAL TYPES: the SDK carries no `messaging.send` frame yet. Shapes follow core dev (services/gateway/src/messaging/providers.ts):
 * one recipient per frame, and never a credential. The answer is `{result:"accepted",providerMessageId}` or `{result:"failed",code}`.
 *
 * The send id is shared by every recipient of one send, so each frame's key is `<sendId>-r<recipientIndex>`: the claim row and the
 * Infobip `messageId` carry the index, and two recipients of one send never share either.
 */

import { dispatch, type InstallSettings, type SendDeps, type SendRequest, type SendResult as DispatchResult } from "./send.ts";

/** The credential role the manifest declares in `requires` and in its `authenticated_send` grant. */
export const INFOBIP_ROLE = "infobip-api";
export const MESSAGE_ID_RE = /^[\x21-\x7e]{1,256}$/;
const TEMPLATE_NAME = /^[a-z][a-z0-9_]{0,79}$/;
const PLACEHOLDER_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_PLACEHOLDERS = 50;
const MAX_PLACEHOLDER_CHARS = 1024;

/**
 * An email template frame: a listed name and NAMED values only. A digit key (positional) is refused as `template_unsupported_positional`
 * and nothing is sent; any other malformed name or value is refused as `template_params_invalid`.
 */
function templateRequest(tpl: unknown): { ok: true; name: string; values: Record<string, string> } | { ok: false; code: string } {
  if (!isObj(tpl) || typeof tpl["name"] !== "string" || !TEMPLATE_NAME.test(tpl["name"])) return { ok: false, code: "template_params_invalid" };
  const values = tpl["values"];
  if (!isObj(values)) return { ok: false, code: "template_params_invalid" };
  const keys = Object.keys(values);
  if (keys.some((k) => /^[0-9]+$/.test(k))) return { ok: false, code: "template_unsupported_positional" };
  if (keys.length > MAX_PLACEHOLDERS) return { ok: false, code: "template_params_invalid" };
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const k of keys) {
    const v = values[k];
    if (!PLACEHOLDER_NAME.test(k) || (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean")) return { ok: false, code: "template_params_invalid" };
    const s = String(v);
    if (s.length > MAX_PLACEHOLDER_CHARS) return { ok: false, code: "template_params_invalid" };
    out[k] = s;
  }
  return { ok: true, name: tpl["name"], values: out };
}

/** The `email_templates` setting as name to Infobip template id. A malformed entry, a repeated name or an id that is not a safe integer makes it unusable. */
const TEMPLATE_ENTRY = /^([a-z][a-z0-9_]{0,79}):([1-9][0-9]{0,17})$/;
export function parseEmailTemplates(list: unknown): Record<string, number> | undefined {
  if (list === undefined) return {};
  if (!Array.isArray(list)) return undefined;
  const out: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const item of list) {
    const m = typeof item === "string" ? TEMPLATE_ENTRY.exec(item) : null;
    if (m === null || Object.prototype.hasOwnProperty.call(out, m[1]!)) return undefined;
    const id = Number(m[2]);
    if (!Number.isSafeInteger(id)) return undefined;
    out[m[1]!] = id;
  }
  return out;
}

/** One plain address: no display name, no comma, semicolon, space or control character. Core checks it first; this is the second check. */
const ADDR_SPEC = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,4}$/;

export const CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SEND_ID = /^[A-Za-z0-9._:~/-]{1,128}$/;
const MAX_RECIPIENT_INDEX = 100_000;

export type VoiceInstruction = { format: "infobip-tts"; instruction: { text: string; language: string } };
export type SendFrame = {
  readonly kind: "messaging.send";
  readonly channel: "sms" | "voice" | "email" | "whatsapp";
  readonly sendId: string;
  readonly recipientIndex: number;
  readonly to: string;
  readonly text?: string;
  readonly subject?: string;
  readonly template?: { name: string; language?: string; values: Record<string, unknown> };
  readonly voice?: VoiceInstruction;
};

export type ProviderAnswer =
  | { readonly result: "accepted"; readonly providerMessageId: string }
  | { readonly result: "failed"; readonly code: string; readonly reason?: string };

/** The dispatch context's own `kind`, set by core when it dispatches a provider send. */
export function isPlatformSend(context: unknown): boolean {
  return context !== null && typeof context === "object" && (context as Record<string, unknown>)["kind"] === "messaging.send";
}

/** The per-recipient key: the claim row's `send_id` and the Infobip `messageId`. */
export function recipientKey(sendId: string, recipientIndex: number): string {
  return `${sendId}-r${recipientIndex}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Install settings: GET /@<project>/extensions/<slug>/config with the dispatch's own plugin token.

export type ConfigClient = { baseUrl: string; projectSlug: string; extensionSlug: string; pluginToken: string };
export type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; redirect: "error"; signal: AbortSignal }) => Promise<{ status: number; json(): Promise<unknown> }>;
export interface SettingsReader {
  read(): Promise<InstallSettings | undefined>;
}

const READ_TIMEOUT_MS = 5000;

/** Fails closed: any non-200, malformed answer, timeout or `needsReview` is `undefined`. */
export function configSettingsReader(client: ConfigClient, fetchFn: FetchFn = globalThis.fetch as unknown as FetchFn): SettingsReader {
  return {
    async read(): Promise<InstallSettings | undefined> {
      try {
        const url = `${client.baseUrl}/@${encodeURIComponent(client.projectSlug)}/extensions/${encodeURIComponent(client.extensionSlug)}/config`;
        const res = await fetchFn(url, { method: "GET", headers: { authorization: `Bearer ${client.pluginToken}`, accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
        if (res.status !== 200) return undefined;
        const data = ((await res.json()) as { data?: { values?: Record<string, unknown>; needsReview?: unknown } }).data;
        if (data === undefined || data === null || typeof data.values !== "object" || data.values === null || data.needsReview === true) return undefined;
        const v = data.values;
        const str = (k: string): string | undefined => (typeof v[k] === "string" ? (v[k] as string) : undefined);
        const label = str("account_label");
        const sms = str("sms_sender");
        const voice = str("voice_sender");
        const whatsapp = str("whatsapp_sender");
        const emailTemplates = parseEmailTemplates(v["email_templates"]);
        if (label === undefined || sms === undefined || voice === undefined || whatsapp === undefined || emailTemplates === undefined) return undefined;
        return {
          accountHostLabel: label,
          smsSenders: sms === "" ? [] : [sms],
          voiceSender: voice,
          emailSenders: [], // the sender comes from `frame.from`, never from the config read
          emailTemplates,
          whatsappSender: whatsapp,
        };
      } catch {
        return undefined;
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The request: `k9o.credentials.send` on the `infobip-api` role. Core adds `Authorization: App <key>`; nothing here sets it.

export type CredentialsClient = {
  send(
    role: string,
    request: { method: string; url: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>;
};

const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

/** The `fetch` the send path takes, over `credentials.send`. A thrown error is core's own (`K9O_UPSTREAM_UNAVAILABLE` and so on). */
export function credentialsFetch(credentials: CredentialsClient, role: string = INFOBIP_ROLE): (url: string, init: RequestInit) => Promise<Response> {
  return async (url, init) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) {
      // Core owns the credential: an authorization header is never passed on.
      if (k.toLowerCase() !== "authorization") headers[k] = v;
    }
    const res = await credentials.send(role, {
      method: init.method ?? "POST",
      url,
      headers,
      ...(typeof init.body === "string" ? { body: init.body } : {}),
    });
    const status = res.status >= 200 && res.status <= 599 ? res.status : 502;
    return new Response(NULL_BODY_STATUS.has(status) ? null : (res.body as unknown as BodyInit), { status, headers: res.headers });
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Frame -> send -> answer.

type Mapped = { ok: true; request: SendRequest } | { ok: false; code: string; reason: string };

const refuse = (code: string, reason: string): Mapped => ({ ok: false, code, reason });
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export function frameToRequest(raw: unknown): Mapped {
  if (!isObj(raw) || raw["kind"] !== "messaging.send") return refuse("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "frame_malformed");
  const { channel, sendId, recipientIndex, to } = raw;
  if (typeof sendId !== "string" || !SEND_ID.test(sendId)) return refuse("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "frame_malformed");
  if (typeof recipientIndex !== "number" || !Number.isInteger(recipientIndex) || recipientIndex < 0 || recipientIndex > MAX_RECIPIENT_INDEX) return refuse("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "frame_malformed");
  if (typeof to !== "string" || to.trim() === "" || to.length > 320) return refuse("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "frame_malformed");
  const tpl = raw["template"];
  if (tpl !== undefined && channel !== "email") return refuse("template_unsupported", "template_unsupported");
  if (raw["approval"] !== undefined) return refuse("approval_unsupported", "approval_unsupported");
  const key = recipientKey(sendId, recipientIndex);
  const text = raw["text"];
  switch (channel) {
    case "sms":
      return typeof text === "string" ? { ok: true, request: { kind: "sms", sendId: key, to, text } } : refuse("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "frame_malformed");
    case "whatsapp":
      // Free-form WhatsApp over Infobip is refused outright: its path is unconfirmed and the 24-hour window is never recorded (nothing ingests inbound).
      return refuse("whatsapp_unsupported", "whatsapp_unsupported");
    case "email": {
      if (tpl !== undefined) {
        const t = templateRequest(tpl);
        if (!t.ok) return refuse(t.code, t.code);
        const from = raw["from"];
        if (typeof from !== "string" || !ADDR_SPEC.test(from) || from.length > 254) return refuse("sender_not_set", "sender_not_set");
        return { ok: true, request: { kind: "email", sendId: key, to, text: "", from, templateName: t.name, placeholders: t.values } };
      }
      const subject = raw["subject"];
      if (typeof text !== "string" || typeof subject !== "string") return refuse("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "frame_malformed");
      const from = raw["from"];
      if (typeof from !== "string" || !ADDR_SPEC.test(from) || from.length > 254) return refuse("sender_not_set", "sender_not_set");
      return { ok: true, request: { kind: "email", sendId: key, to, subject, text, from } };
    }
    case "voice": {
      const v = raw["voice"];
      if (!isObj(v) || v["format"] !== "infobip-tts" || !isObj(v["instruction"])) return refuse("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "frame_malformed");
      const { text: t, language } = v["instruction"];
      if (typeof t !== "string" || typeof language !== "string") return refuse("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "frame_malformed");
      return { ok: true, request: { kind: "voice_instruction", sendId: key, to, text: t, language } };
    }
    default:
      return refuse("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "frame_malformed");
  }
}

const safeCode = (code: string): string => (CODE_RE.test(code) ? code : "K9O_MESSAGING_PROVIDER_UNAVAILABLE");

export function toAnswer(r: DispatchResult, fallbackId: string): ProviderAnswer {
  if (r.ok) return { result: "accepted", providerMessageId: MESSAGE_ID_RE.test(r.messageId) ? r.messageId : fallbackId };
  // An unverified sending domain is a refusal, never retried: the platform sees a plain code word for it.
  const code = r.error.code === "INFOBIP_SENDER_DOMAIN_UNVERIFIED" ? "sender_not_verified" : safeCode(r.error.code);
  return { result: "failed", code, reason: r.error.context?.reason ?? "provider_refused" };
}

export type ServeDeps = {
  /** Built per dispatch from the frame's context (the plugin token is minted per call). */
  depsFor: (context: unknown) => { fetch: SendDeps["fetch"]; tables: SendDeps["tables"]; settings: SettingsReader; nowMs?: () => number; sleep?: (ms: number) => Promise<void> };
};

/** The function handler: a send only for a platform dispatch; anything else sends nothing and reads nothing. */
export async function serveSend(req: { payload: unknown; context?: unknown }, deps: ServeDeps): Promise<ProviderAnswer> {
  if (!isPlatformSend(req.context)) {
    return { result: "failed", code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", reason: "not_a_platform_dispatch" };
  }
  const mapped = frameToRequest(req.payload);
  if (!mapped.ok) return { result: "failed", code: safeCode(mapped.code), reason: mapped.reason };
  const d = deps.depsFor(req.context);
  const settings = await d.settings.read().catch(() => undefined);
  if (settings === undefined) return { result: "failed", code: "settings_unavailable", reason: "the install settings could not be read" };
  if (mapped.request.kind === "email" && mapped.request.templateName !== undefined) {
    // An unlisted template is refused before any claim or call.
    const id = settings.emailTemplates !== undefined && Object.prototype.hasOwnProperty.call(settings.emailTemplates, mapped.request.templateName) ? settings.emailTemplates[mapped.request.templateName] : undefined;
    if (id === undefined) return { result: "failed", code: "template_not_listed", reason: "template_not_listed" };
    mapped.request = { ...mapped.request, templateId: id };
  }
  try {
    const result = await dispatch(
      { tables: d.tables, fetch: d.fetch, settings, ...(d.nowMs !== undefined ? { nowMs: d.nowMs } : {}), ...(d.sleep !== undefined ? { sleep: d.sleep } : {}) },
      mapped.request,
    );
    return toAnswer(result, mapped.request.sendId);
  } catch {
    // Never echo what was thrown: it could hold a body.
    return { result: "failed", code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", reason: "send_error" };
  }
}

/**
 * k9o-infobip: Infobip email template management: list, get, create, update, delete.
 *
 * Calls go through the same egress path as every other call: `deps.fetch` to the account host, no host of its own and no
 * authorization header built here (the platform injects `Authorization: App <key>`). Only Infobip Broadcast templates exist over
 * API. A template's html is the caller's content: bounded by the credentialed-send limit (512 KiB), never parsed, never stored, never logged, and never returned
 * by this module (the answer is cut down to ids, names, subjects and times).
 *
 * Paths: list and create are the spec's (`GET` and `POST /email/1/templates`). Get, update and delete were NOT read by the spec
 * (section 17 item 29) and could not be confirmed from Infobip's public pages on 2026-11-11; they are built by the REST pattern the
 * list and create paths follow and every one is marked `unverified`. Answers are parsed defensively.
 *
 * Audit: create, update and delete name an `extension.infobip.email.template_*` event with the template id only. The platform
 * mechanism for extension-authored events is not built, so the event goes to the optional `audit` callback.
 */
import { makeError, mapHttpFailure, ProviderFailureReason, type InfobipError } from "./errors.ts";
import { ACCOUNT_HOST_LABEL, accountBaseUrl, MAX_RATE_LIMIT_RETRIES, type InstallSettings } from "./send.ts";
import { EMAIL_ADDRESS, MAX_ADDRESS_CHARS, MAX_HTML_BYTES, MAX_SUBJECT_CHARS, sendBodyTooLarge } from "./email.ts";

export const TEMPLATES_PATH = "/email/1/templates";
// unverified: the get, update and delete paths and methods
export const templatePath = (id: number): string => `${TEMPLATES_PATH}/${id}`;

export type TemplateDeps = {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  settings: InstallSettings;
  sleep?: (ms: number) => Promise<void>;
  /** Receives the declared event type and the template id, nothing else. */
  audit?: (event: { type: "extension.infobip.email.template_created" | "extension.infobip.email.template_updated" | "extension.infobip.email.template_deleted"; template_id: number }) => void;
};

export type TemplateFields = {
  html: string;
  name?: string;
  from?: string;
  replyTo?: string;
  subject?: string;
  preheader?: string;
};

export type TemplateSummary = { id: number; name?: string; subject?: string; image_preview_url?: string; created_at?: string; updated_at?: string };

export type TemplateResult<T> = { ok: true; value: T } | { ok: false; error: InfobipError };

function bad(message: string): { ok: false; error: InfobipError } {
  return { ok: false, error: makeError("INFOBIP_INVALID_PARAMETER", message) };
}

function rec(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

const NO_BREAK = new RegExp("[\\r\\n\\u0085\\u2028\\u2029\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]");

function validId(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

/** Create and update: html is required and within the credentialed-send limit; the sender is one of the install's configured addresses, never a free address. */
function validateFields(f: unknown, settings: InstallSettings, requireHtml: boolean): TemplateResult<TemplateFields> {
  const o = rec(f);
  const html = o["html"];
  if (html === undefined ? requireHtml : typeof html !== "string" || html.trim() === "") return bad("a template needs an html body.");
  if (typeof html === "string" && Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES) return bad("the template html is over the 512 KiB limit.");
  const out: Record<string, string> = {};
  if (typeof html === "string") out["html"] = html;
  for (const k of ["name", "from", "reply_to", "subject", "preheader"] as const) {
    const v = o[k];
    if (v === undefined) continue;
    if (typeof v !== "string" || v.trim() === "" || NO_BREAK.test(v)) return bad(`${k} must be text with no line break.`);
    if (k === "subject" && v.length > MAX_SUBJECT_CHARS) return bad("subject is at most 200 characters.");
    if (k === "name" && v.length > 255) return bad("name is at most 255 characters.");
    if (k === "preheader" && v.length > 75) return bad("preheader is at most 75 characters.");
    if (k === "reply_to" && (v.length > MAX_ADDRESS_CHARS || !EMAIL_ADDRESS.test(v.trim()))) return bad("reply_to must be one plain email address.");
    if (k === "from" && !settings.emailSenders.includes(v.trim())) return bad("from must be one of the configured email senders.");
    out[k === "reply_to" ? "replyTo" : k] = v.trim() === v ? v : v.trim();
  }
  // Not supported in v1 (spec 7.6a): landing pages and attachment uploads on a template.
  for (const k of Object.keys(o)) if (!["html", "name", "from", "reply_to", "subject", "preheader"].includes(k)) return bad(`${k} is not supported on a template in this version.`);
  return { ok: true, value: out as unknown as TemplateFields };
}

/**
 * A multipart/form-data body as a string. The platform's egress carries string and byte bodies only (it refuses a FormData), so
 * the form is built here, with a boundary that no field value contains. The field names are the closed set above.
 */
export function multipartBody(fields: Record<string, string>): { body: string; contentType: string } {
  let boundary = `k9o-${crypto.randomUUID()}`;
  while (Object.values(fields).some((v) => v.includes(boundary))) boundary = `k9o-${crypto.randomUUID()}`;
  let body = "";
  for (const [name, value] of Object.entries(fields)) body += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  body += `--${boundary}--\r\n`;
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

function formOf(f: TemplateFields): { body: string; contentType: string } {
  return multipartBody(Object.fromEntries(Object.entries(f).filter((e): e is [string, string] => typeof e[1] === "string")));
}

/** The id and the cut-down fields of one template answer. Never html. */
export function summariseTemplate(v: unknown): TemplateSummary | undefined {
  const o = rec(v);
  const idRaw = o["id"] ?? o["templateId"];
  const id = typeof idRaw === "number" ? idRaw : typeof idRaw === "string" && /^\d+$/.test(idRaw) ? Number(idRaw) : undefined;
  if (id === undefined || !validId(id)) return undefined;
  const str = (k: string): string | undefined => (typeof o[k] === "string" ? (o[k] as string) : undefined);
  const name = str("name");
  const subject = str("subject");
  const imagePreviewUrl = str("imagePreviewUrl");
  const createdAt = str("createdAt");
  const updatedAt = str("updatedAt");
  return {
    id,
    ...(name !== undefined ? { name } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(imagePreviewUrl !== undefined ? { image_preview_url: imagePreviewUrl } : {}),
    ...(createdAt !== undefined ? { created_at: createdAt } : {}),
    ...(updatedAt !== undefined ? { updated_at: updatedAt } : {}),
  };
}

/** One call to the account host. An explicit 429 is retried twice (nothing was done); anything else is answered once. */
async function call(
  deps: TemplateDeps,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  form?: { body: string; contentType: string },
): Promise<TemplateResult<Record<string, unknown>>> {
  if (!ACCOUNT_HOST_LABEL.test(deps.settings.accountHostLabel)) {
    return { ok: false, error: makeError("INFOBIP_ACCOUNT_HOST_INVALID", "The account host label is not set or is not valid.") };
  }
  const url = `${accountBaseUrl(deps.settings.accountHostLabel)}${path}`;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      // No authorization header here: the platform's egress adds it.
      res = await deps.fetch(url, {
        method,
        headers: { accept: "application/json", ...(form !== undefined ? { "content-type": form.contentType } : {}) },
        ...(form !== undefined ? { body: form.body } : {}),
      });
    } catch {
      return { ok: false, error: makeError("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "Infobip could not be reached.", { reason: ProviderFailureReason.unreachable }) };
    }
    if (res.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
      const after = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 5) * 1000 : 500 * 2 ** attempt);
      continue;
    }
    let json: Record<string, unknown> = {};
    try {
      json = rec(await res.json());
    } catch {
      // An empty body (a delete) or an unreadable one is handled by the status.
    }
    if (!res.ok) return { ok: false, error: mapHttpFailure(res.status, undefined, false) };
    return { ok: true, value: json };
  }
}

export async function listTemplates(deps: TemplateDeps, a: { page?: number; size?: number } = {}): Promise<TemplateResult<{ templates: TemplateSummary[]; page?: number; size?: number; total_pages?: number; total_results?: number }>> {
  const page = a.page ?? 0;
  const size = a.size ?? 20;
  if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(size) || size < 1 || size > 100) return bad("page is 0 or more and size is 1 to 100.");
  const r = await call(deps, "GET", `${TEMPLATES_PATH}?page=${page}&size=${size}`);
  if (!r.ok) return r;
  // unverified: the list's container key (the fields are named, not the wrapper)
  const items = [r.value["templates"], r.value["results"], r.value["content"]].find((x) => Array.isArray(x)) as unknown[] | undefined;
  const paging = rec(r.value["paging"]);
  const n = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const totalPages = n(paging["totalPages"]);
  const totalResults = n(paging["totalResults"]);
  return {
    ok: true,
    value: {
      templates: (items ?? []).map(summariseTemplate).filter((t): t is TemplateSummary => t !== undefined),
      page,
      size,
      ...(totalPages !== undefined ? { total_pages: totalPages } : {}),
      ...(totalResults !== undefined ? { total_results: totalResults } : {}),
    },
  };
}

export async function getTemplate(deps: TemplateDeps, a: { id: number }): Promise<TemplateResult<TemplateSummary>> {
  if (!validId(a.id)) return bad("id must be a positive integer.");
  const r = await call(deps, "GET", templatePath(a.id)); // unverified
  if (!r.ok) return r;
  const t = summariseTemplate(r.value) ?? summariseTemplate({ ...r.value, id: a.id });
  return t === undefined ? bad("Infobip's answer carried no template.") : { ok: true, value: t };
}

export async function createTemplate(deps: TemplateDeps, a: TemplateFields): Promise<TemplateResult<TemplateSummary>> {
  const f = validateFields(a, deps.settings, true);
  if (!f.ok) return f;
  const form = formOf(f.value);
  const tooLarge = sendBodyTooLarge(form.body);
  if (tooLarge !== undefined) return { ok: false, error: tooLarge };
  const r = await call(deps, "POST", TEMPLATES_PATH, form);
  if (!r.ok) return r;
  const t = summariseTemplate(r.value);
  if (t === undefined) return { ok: false, error: makeError("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "Infobip's answer carried no template id.", { reason: ProviderFailureReason.rejected }) };
  deps.audit?.({ type: "extension.infobip.email.template_created", template_id: t.id });
  return { ok: true, value: t };
}

export async function updateTemplate(deps: TemplateDeps, a: { id: number } & Partial<TemplateFields>): Promise<TemplateResult<TemplateSummary>> {
  if (!validId(a.id)) return bad("id must be a positive integer.");
  const { id, ...fields } = a;
  const f = validateFields(fields, deps.settings, false);
  if (!f.ok) return f;
  if (Object.keys(f.value).length === 0) return bad("an update needs at least one field.");
  const form = formOf(f.value);
  const tooLarge = sendBodyTooLarge(form.body);
  if (tooLarge !== undefined) return { ok: false, error: tooLarge };
  const r = await call(deps, "PUT", templatePath(id), form); // unverified: PUT or PATCH, and multipart
  if (!r.ok) return r;
  deps.audit?.({ type: "extension.infobip.email.template_updated", template_id: id });
  return { ok: true, value: summariseTemplate({ ...r.value, id }) ?? { id } };
}

export async function deleteTemplate(deps: TemplateDeps, a: { id: number }): Promise<TemplateResult<{ id: number }>> {
  if (!validId(a.id)) return bad("id must be a positive integer.");
  const r = await call(deps, "DELETE", templatePath(a.id)); // unverified
  if (!r.ok) return r;
  deps.audit?.({ type: "extension.infobip.email.template_deleted", template_id: a.id });
  return { ok: true, value: { id: a.id } };
}

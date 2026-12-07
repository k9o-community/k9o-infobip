/**
 * k9o-infobip: the routes that serve the direct email API and template management.
 *
 * The spec names SDK calls (`infobip.email.send`, `infobip.email.templates.list / get / create / update / delete`) and no HTTP
 * routes, so these are the conventional ones, all `operator-jwt` and `PROJECT_ADMIN` like the other extensions' mutating routes
 * (the manifest declares them; test/routes.test.ts pins the declared list to this table):
 *
 *   POST   /email/send
 *   GET    /email/templates            POST /email/templates
 *   GET    /email/templates/:id        PUT  /email/templates/:id        DELETE /email/templates/:id
 *
 * The platform's `k9o.messaging.send` never comes here: it goes through `dispatch` with text and a subject only.
 *
 * What a body can and cannot do:
 *   - a body field outside the closed list below is ignored (a sender, a host, a webhook URL, an `ipPoolId`, `callbackData`): the
 *     sender, host label and every other setting come from the install's settings, never from the request;
 *   - `identity` is read only as `true`, and only to make a refusal STRICTER (tracking is refused). Any other value is dropped, so no
 *     body field can ever relax a refusal;
 *   - the answer carries ids, statuses and error codes only: never the html, an attachment, a file name, a subject or an address.
 */
import type { BffNamespace, BffRequest, BffResponse, DispatchContext } from "@k9o/extension-runtime";
import type { InfobipError } from "./errors.ts";
import { sendEmail, type EmailSendResult, type SendDeps, type SendResult } from "./send.ts";
import { createTemplate, deleteTemplate, getTemplate, listTemplates, updateTemplate, type TemplateDeps } from "./templates.ts";
import { OPERATOR_BFF_MAX_BYTES, type DirectEmail } from "./email.ts";

export type RouteDeps = { send: SendDeps; templates: TemplateDeps };
export type DepsFor = (ctx: DispatchContext) => RouteDeps | Promise<RouteDeps>;

export type Route = {
  method: "GET" | "POST" | "PUT" | "DELETE";
  /** The declared path template, exactly as in the manifest. */
  path: string;
  run: (req: BffRequest, deps: RouteDeps) => Promise<BffResponse>;
};

/** The verified roles that may use these routes. The manifest says PROJECT_ADMIN and the host enforces it; the handler checks again and fails closed. */
export const ADMIN_ROLES: ReadonlySet<string> = new Set(["PROJECT_ADMIN", "ORG_ADMIN", "ORG_OWNER"]);

/** The body fields `POST /email/send` reads. Everything else in a body is ignored, except `sendAt`, which is refused (see REFUSED_SEND_FIELDS). */
const SEND_FIELDS = ["to", "cc", "bcc", "subject", "text", "html", "template_id", "placeholders", "default_placeholders", "attachments", "reply_to", "headers", "track_opens", "track_clicks"] as const;
/** Fields that are not offered and are refused, not dropped: a caller who sets one must not believe it took effect. */
const REFUSED_SEND_FIELDS = ["sendAt"] as const;
const TEMPLATE_FIELDS = ["html", "name", "from", "reply_to", "subject", "preheader"] as const;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function errorBody(code: string, message: string, extra: Record<string, unknown> = {}): unknown {
  return { error: { code, message, ...extra } };
}

function fail(status: number, code: string, message: string): BffResponse {
  return { status, body: errorBody(code, message) };
}

/** An Infobip error as the closed response body: code, message, the provider code and the `context.reason`. No content. */
function infobipFailure(e: InfobipError, extra: Record<string, unknown> = {}): BffResponse {
  return {
    status: e.httpStatus,
    body: {
      error: { code: e.code, message: e.message, retryable: e.retryable, ...(e.infobipId !== undefined ? { infobip_id: e.infobipId } : {}), ...(e.context !== undefined ? { context: e.context } : {}) },
      ...extra,
    },
  };
}

function oneResult(r: SendResult): Record<string, unknown> {
  return r.ok ? { status: r.status, sendId: r.sendId, message_id: r.messageId, bulk_id: r.bulkId } : { error: { code: r.error.code, ...(r.error.context !== undefined ? { context: r.error.context } : {}) } };
}

function sendResponse(r: EmailSendResult): BffResponse {
  const results = r.results?.map(oneResult);
  if (r.ok) return { status: 200, body: { ...oneResult(r), ...(results !== undefined ? { results } : {}) } };
  return infobipFailure(r.error, results !== undefined ? { results } : {});
}

const BAD_BODY = (): BffResponse => fail(400, "INVALID_REQUEST_BODY", "a JSON object body is required");

function pick(b: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (b[k] !== undefined) out[k] = b[k];
  return out;
}

function templateId(req: BffRequest): number | undefined {
  const raw = req.params["id"];
  return typeof raw === "string" && /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : undefined;
}

function templateResponse<T>(r: { ok: true; value: T } | { ok: false; error: InfobipError }, status = 200): BffResponse {
  return r.ok ? { status, body: r.value } : infobipFailure(r.error);
}

export const ROUTES: readonly Route[] = [
  {
    method: "POST",
    path: "/email/send",
    run: async (req, deps) => {
      const b = req.body;
      if (!isObj(b)) return BAD_BODY();
      const key = b["idempotency_key"];
      if (typeof key !== "string" || key.trim() === "" || key.length > 200) return fail(400, "INVALID_REQUEST_BODY", "idempotency_key is required: a non-empty string of at most 200 characters");
      for (const k of REFUSED_SEND_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(b, k) && !(SEND_FIELDS as readonly string[]).includes(k)) return fail(400, "INVALID_REQUEST_BODY", `${k} is not a field of this call`);
      }
      const mail = {
        ...pick(b, SEND_FIELDS),
        sendId: key,
        // Only `true` is read, and it only adds a refusal. `false`, absent or anything else changes nothing.
        ...(b["identity"] === true ? { identity: true } : {}),
      } as unknown as DirectEmail & { sendId: string };
      return sendResponse(await sendEmail(deps.send, mail));
    },
  },
  { method: "GET", path: "/email/templates", run: async (req, deps) => {
      const n = (k: string): number | undefined => {
        const v = Array.isArray(req.query[k]) ? req.query[k]?.[0] : req.query[k];
        return typeof v === "string" && /^\d{1,6}$/.test(v) ? Number(v) : undefined;
      };
      for (const k of ["page", "size"]) if (req.query[k] !== undefined && n(k) === undefined) return fail(400, "INVALID_REQUEST", `${k} must be a whole number`);
      const page = n("page");
      const size = n("size");
      return templateResponse(await listTemplates(deps.templates, { ...(page !== undefined ? { page } : {}), ...(size !== undefined ? { size } : {}) }));
    } },
  {
    method: "POST",
    path: "/email/templates",
    run: async (req, deps) => {
      const b = req.body;
      if (!isObj(b)) return BAD_BODY();
      return templateResponse(await createTemplate(deps.templates, pick(b, TEMPLATE_FIELDS) as never), 201);
    },
  },
  {
    method: "GET",
    path: "/email/templates/:id",
    run: async (req, deps) => {
      const id = templateId(req);
      return id === undefined ? fail(400, "INVALID_REQUEST", "the template id must be a positive whole number") : templateResponse(await getTemplate(deps.templates, { id }));
    },
  },
  {
    method: "PUT",
    path: "/email/templates/:id",
    run: async (req, deps) => {
      const id = templateId(req);
      if (id === undefined) return fail(400, "INVALID_REQUEST", "the template id must be a positive whole number");
      const b = req.body;
      if (!isObj(b)) return BAD_BODY();
      return templateResponse(await updateTemplate(deps.templates, { id, ...pick(b, TEMPLATE_FIELDS) }));
    },
  },
  {
    method: "DELETE",
    path: "/email/templates/:id",
    run: async (req, deps) => {
      const id = templateId(req);
      return id === undefined ? fail(400, "INVALID_REQUEST", "the template id must be a positive whole number") : templateResponse(await deleteTemplate(deps.templates, { id }));
    },
  },
];

/**
 * One handler per path (`k9o.bff` keys by path only) that switches on the method. Every route first needs a verified operator
 * with an admin role: the host enforces the manifest's `min_role`, and this checks the verified roles again and fails closed.
 */
export function registerRoutes(bff: BffNamespace, routes: readonly Route[], depsFor: DepsFor): void {
  const byPath = new Map<string, Map<string, Route>>();
  for (const r of routes) {
    const m = byPath.get(r.path) ?? new Map<string, Route>();
    m.set(r.method, r);
    byPath.set(r.path, m);
  }
  for (const [path, methods] of byPath) {
    bff.handle(path, async (req, ctx): Promise<BffResponse> => {
      const route = methods.get(req.method.toUpperCase());
      if (route === undefined) return fail(405, "METHOD_NOT_ALLOWED", `${req.method} is not served on ${path}`);
      if (req.operator === undefined) return fail(401, "OPERATOR_REQUIRED", "this route needs a signed-in operator");
      if (!req.operator.roles.some((r) => ADMIN_ROLES.has(r))) return fail(403, "FORBIDDEN", "this route needs the project role PROJECT_ADMIN");
      // An operator's POST or PUT to the BFF carries at most 1 MiB. The host enforces it on the wire; this refuses the same
      // size here, before anything is read or sent, so a larger body is a clear 413 and never reaches Infobip.
      if ((route.method === "POST" || route.method === "PUT") && req.body !== null && req.body !== undefined && Buffer.byteLength(JSON.stringify(req.body), "utf8") > OPERATOR_BFF_MAX_BYTES) {
        return fail(413, "REQUEST_TOO_LARGE", "the request body is over the 1 MiB limit for a request to this route");
      }
      try {
        return await route.run(req, await depsFor(ctx));
      } catch {
        // Never echo what was thrown: it could hold a body. The send path already turns an egress failure into a clean error.
        return fail(500, "INTERNAL_ERROR", "the request could not be completed");
      }
    });
  }
}

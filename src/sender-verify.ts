/**
 * k9o-infobip: the check core runs when an operator sets the From address (the install setting `email_sender`, declared with
 * `verify: "POST:/email-sender/verify"`).
 *
 * Core POSTs `{ value, installId }`, where `value` is the full sender address, with the caller `{ kind: "platform", purpose:
 * "setting_verify" }`. The answer is exactly `{ "result": "verified" }` or `{ "result": "not_verified" }` on a 200; anything else
 * (another status, another field) reads as "could not tell". Nothing of Infobip's text is put in the answer.
 *
 * One read-only call: `GET /email/1/domains/{domain}` on the account host, through the platform's egress (which adds the key). The
 * domain is everything after the last `@`, lowercased, matched exactly as Infobip has it. No retry: a 429, a 5xx or a transport
 * error is answered as "could not tell" (502), never as not verified.
 *
 * A domain reads as verified only when Infobip answers 200 with `active: true`, `blocked` not true, and at least one DNS record,
 * every one of them `verified: true`. A 200 that is anything else, and a 404 (the account has no such domain), read as not_verified.
 */
import type { BffRequest, BffResponse } from "@k9o/extension-runtime";
import { ACCOUNT_HOST_LABEL, accountBaseUrl, type InstallSettings } from "./send.ts";

export const SENDER_VERIFY_PATH = "/email-sender/verify";
export const DOMAINS_PATH = "/email/1/domains";

const ADDR_SPEC = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,4}$/;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,5}[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const INSTALL_ID = /^[A-Za-z0-9_-]{1,100}$/;
const TIMEOUT_MS = 8000;
/** The most of Infobip's answer that is read; a domain record is a few KiB. A longer answer reads as could-not-check. */
export const MAX_ANSWER_BYTES = 65536;

export type VerifyDeps = {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  settings: InstallSettings;
};

const answer = (result: "verified" | "not_verified"): BffResponse => ({ status: 200, body: { result } });
const cannotTell = (): BffResponse => ({ status: 502, body: { error: "could_not_check" } });
const refuse = (status: number, error: string): BffResponse => ({ status, body: { error } });

/** The domain of an address, lowercased; undefined for anything that is not one plain address. */
export function senderDomain(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 254 || !ADDR_SPEC.test(value)) return undefined;
  const d = value.slice(value.lastIndexOf("@") + 1).toLowerCase();
  return DOMAIN.test(d) ? d : undefined;
}

function isVerifiedDomain(o: unknown): boolean {
  if (typeof o !== "object" || o === null || Array.isArray(o)) return false;
  const d = o as Record<string, unknown>;
  if (d["active"] !== true || d["blocked"] === true) return false;
  const records = d["dnsRecords"];
  if (!Array.isArray(records) || records.length === 0) return false;
  return records.every((r) => typeof r === "object" && r !== null && (r as Record<string, unknown>)["verified"] === true);
}

/** Reads at most `max` bytes of the body, within the same time limit as the call; undefined when the body is longer. */
async function readCapped(res: Response, max: number): Promise<string | undefined> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return undefined;
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const timer = setTimeout(() => void reader.cancel().catch(() => undefined), TIMEOUT_MS);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export async function verifySender(req: BffRequest, deps: VerifyDeps): Promise<BffResponse> {
  const caller = req.caller as { kind?: unknown; purpose?: unknown } | undefined;
  if (req.operator !== undefined || caller === undefined || caller.kind !== "platform" || caller.purpose !== "setting_verify") {
    return refuse(403, "platform_only");
  }
  const b = req.body;
  if (typeof b !== "object" || b === null || Array.isArray(b)) return refuse(400, "bad_body");
  const body = b as Record<string, unknown>;
  const domain = senderDomain(body["value"]);
  if (domain === undefined || typeof body["installId"] !== "string" || !INSTALL_ID.test(body["installId"])) return refuse(400, "bad_body");
  if (!ACCOUNT_HOST_LABEL.test(deps.settings.accountHostLabel)) return cannotTell();

  const url = `${accountBaseUrl(deps.settings.accountHostLabel)}${DOMAINS_PATH}/${domain}`;
  let res: Response;
  try {
    res = await Promise.race([
      deps.fetch(url, { method: "GET", headers: { accept: "application/json" } }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), TIMEOUT_MS)),
    ]);
  } catch {
    return cannotTell();
  }
  if (res.status === 404) return answer("not_verified");
  if (res.status !== 200) return cannotTell();
  let json: unknown;
  try {
    const text = await readCapped(res, MAX_ANSWER_BYTES);
    if (text === undefined) return cannotTell();
    json = JSON.parse(text);
  } catch {
    return cannotTell();
  }
  return answer(isVerifiedDomain(json) ? "verified" : "not_verified");
}

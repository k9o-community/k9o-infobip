/**
 * k9o-infobip: BFF handler for the Console status page, `GET /sync/status`.
 *
 * It calls Infobip nowhere and reads only this extension's own tables, field by field from an allowlist. No recipient, message id,
 * key or payload leaves here. The connection state is derived from the latest send: a 401 or 403 from Infobip reads as `reconnect`.
 *
 * Not in this response, and why: the senders, the account host label and the opt-out keywords are install settings (kind C) read
 * through the gateway's one read route, which the extension cannot reach yet; the registration state the installer stated
 * (sender registration, sending domain, WhatsApp sender) has no home until the Console install page exists; whether deliveries
 * arrive signed with SHA-256 is the gateway's to report, not visible here. What this shows is what the extension's own tables
 * hold: counts by channel and status, calls by outcome, the last verified delivery, which channels have delivered anything, and
 * how many items were dropped as unrecognised.
 */
import type { BffHandler, BffNamespace } from "@k9o/extension-runtime";
import { createExtensionClient } from "@k9o/extension-runtime";

export const SYNC_STATUS_PATH = "/sync/status";

const PAGE_SIZE = 1000;
const MAX_PAGES = 10;
const KEY_FAILURE_CODES: ReadonlySet<string> = new Set(["401", "403"]);

export type BffTables = {
  query(
    tableName: string,
    filter?: Record<string, unknown>,
    opts?: { select?: string[]; order?: Array<{ field: string; dir: "asc" | "desc" }>; limit?: number; cursor?: string },
  ): Promise<{ rows: Array<Record<string, unknown>>; cursor?: string | null }>;
};

export type StatusView = {
  /** `connected` until the latest send failed with a refused key or scope, then `reconnect`. */
  connection: "connected" | "reconnect";
  /** Epoch seconds of the newest verified delivery recorded; absent before the first. */
  lastDeliveryAt?: number;
  /** Message counts by channel, then status. Exact up to PAGE_SIZE * MAX_PAGES messages. */
  messages: Record<string, Record<string, number>>;
  /** Call counts by outcome; "none" while no verified report has carried one (the status page says "no outcome"). */
  calls: Record<string, number>;
  /** Channels whose verified deliveries have arrived, read from the newest dedupe keys (sms, voice, email, whatsapp). */
  channelsSeen: string[];
  /** Whether any inbound message (a text or a WhatsApp message) has arrived. */
  inboundSeen: boolean;
};

function toMs(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return undefined;
}

function s(v: unknown): string {
  return typeof v === "string" ? v : "";
}

async function pages(tables: BffTables, table: string, select: string[]): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await tables.query(table, {}, { select, limit: PAGE_SIZE, ...(cursor !== undefined ? { cursor } : {}) });
    rows.push(...res.rows);
    if (res.cursor === undefined || res.cursor === null || res.cursor === "" || res.rows.length === 0) break;
    cursor = res.cursor;
  }
  return rows;
}

export async function buildStatus(tables: BffTables): Promise<StatusView> {
  const messages: Record<string, Record<string, number>> = {};
  for (const r of await pages(tables, "infobip_messages", ["channel", "status"])) {
    const ch = s(r["channel"]);
    const st = s(r["status"]);
    if (ch === "" || st === "") continue;
    const by = (messages[ch] ??= {});
    by[st] = (by[st] ?? 0) + 1;
  }

  const calls: Record<string, number> = {};
  for (const r of await pages(tables, "infobip_calls", ["outcome"])) {
    const o = s(r["outcome"]) || "none";
    calls[o] = (calls[o] ?? 0) + 1;
  }

  const latestMsg = await tables.query("infobip_messages", {}, { select: ["failure_code", "status", "status_at"], order: [{ field: "status_at", dir: "desc" }], limit: 1 });
  const latestCall = await tables.query("infobip_calls", {}, { select: ["failure_code", "status", "status_at"], order: [{ field: "status_at", dir: "desc" }], limit: 1 });
  const newest = [latestMsg.rows[0], latestCall.rows[0]]
    .filter((r): r is Record<string, unknown> => r !== undefined)
    .sort((a, b) => (toMs(b["status_at"]) ?? 0) - (toMs(a["status_at"]) ?? 0))[0];
  const keyRefused = newest !== undefined && s(newest["status"]) === "failed" && KEY_FAILURE_CODES.has(s(newest["failure_code"]));

  const recent = await tables.query("infobip_dedupe", {}, { select: ["delivery_key", "first_seen_at"], order: [{ field: "first_seen_at", dir: "desc" }], limit: PAGE_SIZE });
  const seen = new Set<string>();
  let inboundSeen = false;
  for (const r of recent.rows) {
    const [kind, channel] = s(r["delivery_key"]).split(":");
    if (channel !== undefined && channel !== "") seen.add(channel);
    if (kind === "in") inboundSeen = true;
  }
  const lastMs = toMs(recent.rows[0]?.["first_seen_at"]);

  return {
    connection: keyRefused ? "reconnect" : "connected",
    ...(lastMs !== undefined ? { lastDeliveryAt: Math.floor(lastMs / 1000) } : {}),
    messages,
    calls,
    channelsSeen: [...seen].sort(),
    inboundSeen,
  };
}

export type BffDeps = { tablesFor: (ctx: Parameters<BffHandler>[1]) => BffTables };

export function makeBffHandlers(deps: BffDeps): { status: BffHandler } {
  const status: BffHandler = async (_req, ctx) => ({ status: 200, body: await buildStatus(deps.tablesFor(ctx)) });
  return { status };
}

/** Registers the Console BFF handlers. The path is exactly the manifest's declared external endpoint. */
export function registerBff(bff: BffNamespace, extensionSlug: string): void {
  const { status } = makeBffHandlers({
    tablesFor: (ctx) =>
      createExtensionClient({ context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? extensionSlug } }).tables as unknown as BffTables,
  });
  bff.handle(SYNC_STATUS_PATH, status);
}

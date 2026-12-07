import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";
import { buildStatus, type BffTables } from "../src/bff.ts";
import { FakeTables, SCHEMA_TABLES } from "./fake-tables.ts";

describe("status view", () => {
  const m = { recipient: "ada@example.com", message_id: "m", bulk_id: "", status_rank: 2, created_at: "2026-11-10T10:00:00.000Z" };
  function seeded() {
    const t = new FakeTables();
    t.seed("infobip_messages", { ...m, send_id: "a", channel: "sms", status: "delivered", status_at: "2026-11-10T10:01:00.000Z", failure_code: "" });
    t.seed("infobip_messages", { ...m, send_id: "b", channel: "sms", status: "failed", status_at: "2026-11-10T10:02:00.000Z", failure_code: "6006" });
    t.seed("infobip_messages", { ...m, send_id: "c", channel: "email", status: "delivered", status_at: "2026-11-10T10:03:00.000Z", failure_code: "" });
    t.seed("infobip_calls", { send_id: "k1", message_id: "k1", recipient: "14155550100", status: "reported", outcome: "answered", status_at: "2026-11-10T10:00:00.000Z", failure_code: "", created_at: "2026-11-10T10:00:00.000Z" });
    t.seed("infobip_dedupe", { delivery_key: "rep:sms:a:DELIVERY:5:t", first_seen_at: "2026-11-10T09:00:00.000Z" });
    t.seed("infobip_dedupe", { delivery_key: "in:whatsapp:wi1", first_seen_at: "2026-11-10T11:00:00.000Z" });
    return t;
  }

  test("counts by channel then status, calls by outcome, newest delivery, channels seen, inbound seen, connected", async () => {
    const v = await buildStatus(seeded() as unknown as BffTables);
    expect(v.messages).toEqual({ sms: { delivered: 1, failed: 1 }, email: { delivered: 1 } });
    expect(v.calls).toEqual({ answered: 1 });
    expect(v.lastDeliveryAt).toBe(Date.parse("2026-11-10T11:00:00.000Z") / 1000);
    expect(v.channelsSeen).toEqual(["sms", "whatsapp"]);
    expect(v.inboundSeen).toBe(true);
    expect(v.connection).toBe("connected");
  });

  test("calls with no verified outcome are counted as none", async () => {
    const t = seeded();
    t.seed("infobip_calls", { send_id: "k2", message_id: "k2", recipient: "x", status: "accepted", outcome: "", status_at: "2026-11-10T10:00:00.000Z", failure_code: "", created_at: "2026-11-10T10:00:00.000Z" });
    expect((await buildStatus(t as unknown as BffTables)).calls).toEqual({ answered: 1, none: 1 });
  });

  test("the latest send failing with 401 or 403 reads as reconnect; an older one does not", async () => {
    for (const code of ["401", "403"]) {
      const t = seeded();
      t.seed("infobip_messages", { ...m, send_id: "d", channel: "sms", status: "failed", status_at: "2026-11-10T12:00:00.000Z", failure_code: code });
      expect((await buildStatus(t as unknown as BffTables)).connection).toBe("reconnect");
    }
    const t = seeded();
    t.seed("infobip_messages", { ...m, send_id: "d", channel: "sms", status: "failed", status_at: "2026-11-10T08:00:00.000Z", failure_code: "401" });
    expect((await buildStatus(t as unknown as BffTables)).connection).toBe("connected");
  });

  test("an empty install returns an empty, connected view", async () => {
    const v = await buildStatus(new FakeTables() as unknown as BffTables);
    expect(v).toEqual({ connection: "connected", messages: {}, calls: {}, channelsSeen: [], inboundSeen: false });
  });

  test("no recipient, send id, message id or failure code leaves the view", async () => {
    const out = JSON.stringify(await buildStatus(seeded() as unknown as BffTables));
    for (const banned of ["ada@example.com", "14155550100", "send_id", "recipient", "message_id", "6006", "wi1"]) expect(out).not.toContain(banned);
  });
});

describe("manifest, openapi and the function", () => {
  const spec = Bun.YAML.parse(readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8")) as { paths: Record<string, unknown> };
  const fn = readFileSync(new URL("../function/main.ts", import.meta.url), "utf8");

  const openapiPath = (p: string) => p.replace(/:(\w+)/g, "{$1}");

  test("openapi.yaml lists exactly the declared endpoints and webhook paths, and each method", () => {
    const served = [
      ...new Set([
        ...(manifest.external_endpoints ?? []).filter((e) => (e as { auth: string }).auth !== "platform").map((e) => openapiPath(e.path)),
        ...((manifest as unknown as { webhookIngress?: Array<{ path: string }> }).webhookIngress ?? []).map((w) => w.path),
      ]),
    ].sort();
    expect(Object.keys(spec.paths).sort()).toEqual(served);
    // The platform-only check (core calls it, no caller can) is not part of the public API description.
    const declared = (manifest.external_endpoints ?? []).filter((e) => (e as { auth: string }).auth !== "platform").map((e) => `${e.method} ${openapiPath(e.path)}`).sort();
    const documented = Object.entries(spec.paths).flatMap(([p, ops]) => Object.keys(ops as object).filter((m) => ["get", "post", "put", "delete", "patch"].includes(m)).map((m) => `${m.toUpperCase()} ${p}`)).sort();
    expect(documented).toEqual(declared);
  });

  test("the endpoints are the read-only status route (PROJECT_VIEWER) and the direct email routes (PROJECT_ADMIN), all operator-jwt", () => {
    expect((manifest.external_endpoints ?? []).map((e) => `${e.method} ${e.path} ${e.auth} ${e.min_role}`).sort()).toEqual(
      [
        "GET /sync/status operator-jwt PROJECT_VIEWER",
        "POST /email/send operator-jwt PROJECT_ADMIN",
        "GET /email/templates operator-jwt PROJECT_ADMIN",
        "POST /email/templates operator-jwt PROJECT_ADMIN",
        "GET /email/templates/:id operator-jwt PROJECT_ADMIN",
        "PUT /email/templates/:id operator-jwt PROJECT_ADMIN",
        "DELETE /email/templates/:id operator-jwt PROJECT_ADMIN",
        "POST /email-sender/verify platform undefined",
      ].sort(),
    );
  });

  test("no declared webhook path starts with /webhooks/ (the gateway prepends it)", () => {
    for (const w of (manifest as unknown as { webhookIngress?: Array<{ path: string }> }).webhookIngress ?? []) {
      expect(w.path.startsWith("/webhooks/")).toBe(false);
    }
  });

  test("what the function registers is what the manifest declares: the status route and the email routes, and no webhook, hooks or flags", () => {
    expect((manifest as unknown as Record<string, unknown>)["webhookIngress"]).toBeUndefined();
    expect((manifest as unknown as Record<string, unknown>)["feature_flags"]).toBeUndefined();
    expect((manifest as unknown as Record<string, unknown>)["hooks"]).toBeUndefined();
    const code = fn.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(code).not.toMatch(/webhookIngress\.handle\(/);
    expect(code).toContain("registerBff(");
    expect(code).toContain("registerRoutes(");
  });

  test("permissions: tables on _self (no create) and the one authenticated_send grant on the declared role; no documents, collections, attributes or webhooks", () => {
    expect(manifest.permissions.map((p) => `${p.domain}:${p.action}:${String(p.qualifier)}`).sort()).toEqual([
      "egress:authenticated_send:infobip-api",
      "tables:read:_self",
      "tables:schema:_self",
      "tables:write:_self",
    ]);
  });

  test("the manifest's tables are exactly the migrations' tables, and the function names a declared function", () => {
    expect([...(manifest.schema?.tables ?? [])].sort()).toEqual([...SCHEMA_TABLES].sort());
    const rt = manifest.surfaces.runtime_api as unknown as { function?: string };
    const fns = (manifest.surfaces.background_logic as unknown as { functions?: Array<{ name: string; entry_point: string }> }).functions ?? [];
    expect(fns.find((f) => f.name === rt.function)?.entry_point).toBe("function/main.ts");
  });

  test("the migrations hold no message text, payload or token column", () => {
    const sql = readFileSync(new URL("../migrations/20261110000001_infobip_init.up.sql", import.meta.url), "utf8").replace(/--.*$/gm, "");
    const columns = [...sql.matchAll(/^ {2}(\w+)\s+(?:TEXT|INT|TIMESTAMPTZ)/gm)].map((m) => m[1]);
    expect(columns.length).toBeGreaterThan(10);
    for (const banned of ["body", "text", "message_text", "payload", "token", "template_params", "components", "title", "subject", "call_text", "content", "key"]) {
      expect(columns).not.toContain(banned);
    }
  });

  test("the version in manifest, package.json and openapi agree", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    const api = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
    expect(pkg.version).toBe(manifest.version);
    expect(api).toContain(`version: "${manifest.version}"`);
  });
});

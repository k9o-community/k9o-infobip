/**
 * `sendAt` is not offered by this version: offering it requires that a real call confirms Infobip's cancel
 * endpoint and an extension erasure step calls the cancel. Until then the manifest, the OpenAPI document and the migrations carry
 * no trace of it. The refusal of a call that carries it is in routes.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { manifest } from "../manifest.ts";

const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("sendAt is not offered", () => {
  test("the manifest (endpoints, descriptions, tables, listing text) and openapi.yaml contain no sendAt and no send_at", () => {
    const sources: Array<[string, string]> = [
      ["manifest.ts", read("../manifest.ts")],
      ["manifest (serialised)", JSON.stringify(manifest)],
      ["openapi.yaml", read("../openapi.yaml")],
    ];
    for (const [name, text] of sources) {
      expect({ name, sendAt: text.includes("sendAt") }).toEqual({ name, sendAt: false });
      expect({ name, send_at: text.includes("send_at") }).toEqual({ name, send_at: false });
    }
  });

  test("no migration creates a scheduled table or a send_at column", () => {
    const dir = new URL("../migrations/", import.meta.url);
    const files = readdirSync(dir);
    expect(files.some((f) => /sched/i.test(f))).toBe(false);
    for (const f of files) {
      const sql = readFileSync(new URL(f, dir), "utf8");
      expect({ f, scheduled: /sched/i.test(sql) }).toEqual({ f, scheduled: false });
      expect({ f, sendAt: /send_at/i.test(sql) }).toEqual({ f, sendAt: false });
    }
    expect((manifest.schema?.tables ?? []).some((t) => /sched/i.test(t))).toBe(false);
  });
});

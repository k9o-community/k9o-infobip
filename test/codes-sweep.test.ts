import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { makeError } from "../src/errors.ts";

function sources(dir: URL): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const u = new URL(e.name + (e.isDirectory() ? "/" : ""), dir);
    if (e.isDirectory()) out.push(...sources(u));
    else if (/\.tsx?$/.test(e.name)) out.push(u.pathname);
  }
  return out;
}

describe("platform messaging codes follow the platform spec", () => {
  const files = sources(new URL("../src/", import.meta.url));

  test("src names neither the coined provider-error nor the duplicate-send code", () => {
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      expect(text).not.toContain("MESSAGING_PROVIDER_ERROR");
      expect(text).not.toContain("MESSAGING_DUPLICATE_SEND");
    }
  });

  test("src has no bare MESSAGING_ code string without the K9O_ prefix", () => {
    for (const f of files) {
      const bare = [...readFileSync(f, "utf8").matchAll(/(?<![A-Za-z0-9_])MESSAGING_[A-Z_]+/g)].map((m) => m[0]);
      expect({ f, bare }).toEqual({ f, bare: [] });
    }
  });

  test("the platform codes map to their statuses", () => {
    expect(makeError("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "x").httpStatus).toBe(502);
    expect(makeError("K9O_MESSAGING_TEMPLATE_REQUIRED", "x").httpStatus).toBe(422);
    expect(makeError("K9O_MESSAGING_INVALID_RECIPIENT", "x").httpStatus).toBe(422);
    expect(makeError("K9O_MESSAGING_DESTINATION_SUPPRESSED", "x").httpStatus).toBe(403);
  });
});

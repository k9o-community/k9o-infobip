import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const HTTP = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const FORBIDDEN = new Set(["then", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty", "__proto__", "toJSON"]);
const NAME = /^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;

// Minimal line-based reader: the spec is plain block YAML with two-space indentation.
function readOperations(): Array<{ route: string; verb: string; method: string | null }> {
  const lines = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8").split("\n");
  const ops: Array<{ route: string; verb: string; method: string | null }> = [];
  let inPaths = false;
  let route = "";
  let current: { route: string; verb: string; method: string | null } | null = null;
  for (const line of lines) {
    if (/^\S/.test(line)) {
      inPaths = line.startsWith("paths:");
      continue;
    }
    if (!inPaths) continue;
    const r = /^ {2}(\/\S*):\s*$/.exec(line);
    if (r) { route = r[1]!; current = null; continue; }
    const v = /^ {4}([a-z]+):\s*$/.exec(line);
    if (v && HTTP.has(v[1]!)) { current = { route, verb: v[1]!, method: null }; ops.push(current); continue; }
    const x = /^ {6}x-k9o-method:\s*"([^"]*)"\s*$/.exec(line);
    if (x && current) current.method = x[1]!;
  }
  return ops;
}

describe("x-k9o-method", () => {
  const ops = readOperations();

  test("the spec has operations", () => {
    expect(ops.length).toBeGreaterThan(0);
  });

  test("every operation declares a method name of the form group.verb", () => {
    for (const o of ops) {
      expect(o.method, `${o.verb} ${o.route}`).not.toBeNull();
      expect(NAME.test(o.method!), `${o.verb} ${o.route}: ${o.method}`).toBe(true);
    }
  });

  test("no group or verb is a forbidden property name", () => {
    for (const o of ops) for (const part of (o.method ?? "").split(".")) expect(FORBIDDEN.has(part), `${o.method}`).toBe(false);
  });

  test("no two operations share a method name", () => {
    const names = ops.map((o) => o.method);
    expect(new Set(names).size).toBe(names.length);
  });
});

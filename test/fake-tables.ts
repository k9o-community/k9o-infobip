/**
 * An in-memory stand-in for the project tables client that knows the real schema: it parses the CREATE TABLE statements in
 * migrations/ and throws on a table or a column the migrations do not define, so a write the schema cannot take fails the test
 * (the same drift guard twilio's migration-columns helper gives). It implements what the extension uses: query with an equality
 * filter, select, order and limit; upsert with `update: []` (insert only, `rowCount` 0 on a conflict); update by equality object or
 * a list of eq/lt conditions; delete by equality.
 */
import { readFileSync, readdirSync } from "node:fs";

type Row = Record<string, unknown>;

function loadSchema(): Map<string, { columns: Set<string>; pk: string[] }> {
  const dir = new URL("../migrations/", import.meta.url);
  const out = new Map<string, { columns: Set<string>; pk: string[] }>();
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".up.sql")).sort()) {
    const sql = readFileSync(new URL(f, dir), "utf8").replace(/--.*$/gm, "");
    for (const m of sql.matchAll(/CREATE TABLE (\w+) \(([\s\S]*?)\n\);/g)) {
      const columns = new Set<string>();
      let pk: string[] = [];
      for (const raw of (m[2] ?? "").split("\n")) {
        const line = raw.trim().replace(/,$/, "");
        const composite = /^PRIMARY KEY \(([^)]+)\)/.exec(line);
        if (composite) { pk = (composite[1] ?? "").split(",").map((c) => c.trim()); continue; }
        const col = /^(\w+)\s+\w+/.exec(line);
        if (col) {
          columns.add(col[1] ?? "");
          if (/PRIMARY KEY/.test(line)) pk = [col[1] ?? ""];
        }
      }
      out.set(m[1] ?? "", { columns, pk });
    }
  }
  return out;
}

const SCHEMA = loadSchema();
export const SCHEMA_TABLES: ReadonlyArray<string> = [...SCHEMA.keys()];

export class FakeTables {
  readonly data = new Map<string, Row[]>();
  /** Every write, in order, for assertions about what was stored. */
  readonly writes: Array<{ op: string; table: string; values: Row }> = [];
  failNextWriteOn: string | undefined;

  constructor() {
    for (const t of SCHEMA.keys()) this.data.set(t, []);
  }

  private table(name: string): { rows: Row[]; columns: Set<string>; pk: string[] } {
    const s = SCHEMA.get(name);
    if (s === undefined) throw new Error(`no such table in migrations: ${name}`);
    return { rows: this.data.get(name) ?? [], columns: s.columns, pk: s.pk };
  }

  private checkColumns(name: string, cols: Iterable<string>): void {
    const { columns } = this.table(name);
    for (const c of cols) if (!columns.has(c)) throw new Error(`column ${name}.${c} is not defined by the migrations`);
  }

  private match(row: Row, filter: Row | Array<{ field: string; op: string; value: unknown }>): boolean {
    const conds = Array.isArray(filter) ? filter : Object.entries(filter).map(([field, value]) => ({ field, op: "eq", value }));
    return conds.every((c) => {
      const v = row[c.field];
      if (c.op === "eq") return v === c.value;
      if (c.op === "lt") return v !== undefined && v !== null && (v as string | number) < (c.value as string | number);
      throw new Error(`unsupported op ${c.op}`);
    });
  }

  async query(name: string, filter: Row = {}, opts: { select?: string[]; order?: Array<{ field: string; dir: "asc" | "desc" }>; limit?: number } = {}) {
    const t = this.table(name);
    this.checkColumns(name, Object.keys(filter));
    if (opts.select) this.checkColumns(name, opts.select);
    let rows = t.rows.filter((r) => this.match(r, filter));
    for (const o of [...(opts.order ?? [])].reverse()) {
      rows = [...rows].sort((a, b) => {
        const x = a[o.field] as string | number;
        const y = b[o.field] as string | number;
        return (x < y ? -1 : x > y ? 1 : 0) * (o.dir === "asc" ? 1 : -1);
      });
    }
    if (opts.limit !== undefined) rows = rows.slice(0, opts.limit);
    const sel = opts.select;
    return { rows: rows.map((r) => (sel ? Object.fromEntries(sel.map((c) => [c, r[c]])) : { ...r })), cursor: null };
  }

  private maybeFail(name: string): void {
    if (this.failNextWriteOn === name) {
      this.failNextWriteOn = undefined;
      throw new Error(`simulated write failure on ${name}`);
    }
  }

  async upsert(name: string, values: Row, opts: { conflictTarget: string[]; update?: string[] }) {
    const t = this.table(name);
    this.checkColumns(name, Object.keys(values));
    this.maybeFail(name);
    this.writes.push({ op: "upsert", table: name, values });
    const existing = t.rows.find((r) => opts.conflictTarget.every((c) => r[c] === values[c]));
    if (existing === undefined) {
      t.rows.push({ ...values });
      return { rows: [{ ...values }], rowCount: 1 };
    }
    for (const c of opts.update ?? []) existing[c] = values[c];
    return { rows: [], rowCount: 0 };
  }

  async update(name: string, set: Row, filter: Row | Array<{ field: string; op: string; value: unknown }>) {
    const t = this.table(name);
    this.checkColumns(name, Object.keys(set));
    this.maybeFail(name);
    this.writes.push({ op: "update", table: name, values: set });
    let n = 0;
    for (const r of t.rows) if (this.match(r, filter)) { Object.assign(r, set); n += 1; }
    return { rowCount: n };
  }

  async delete(name: string, filter: Row) {
    const t = this.table(name);
    this.checkColumns(name, Object.keys(filter));
    this.writes.push({ op: "delete", table: name, values: filter });
    const keep = t.rows.filter((r) => !this.match(r, filter));
    const n = t.rows.length - keep.length;
    this.data.set(name, keep);
    return { rowCount: n };
  }

  rows(name: string): Row[] {
    return this.data.get(name) ?? [];
  }

  seed(name: string, row: Row): void {
    this.checkColumns(name, Object.keys(row));
    this.table(name).rows.push({ ...row });
  }
}

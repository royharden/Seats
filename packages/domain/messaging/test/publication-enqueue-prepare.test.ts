import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const proposal = readFileSync(new URL("../../../db/migrations/0060_publication_enqueue_prepare.sql", import.meta.url), "utf8");
function sql(pattern: RegExp): string {
  const match = pattern.exec(proposal);
  assert.ok(match, "expected SQL fragment in reservation proposal");
  return match[0];
}

// Exercise the proposed keys and DML in memory. SQLite needs unqualified FK and
// RETURNING names. This does not exercise PL/pgSQL, RLS, role checks or row locks.
const table = sql(/CREATE TABLE public\.publication_enqueue_reservation \([\s\S]*?\n\);/)
  .replace("REFERENCES public.domain_outbox", "REFERENCES domain_outbox")
  .replace("public.seats_publication_enqueue_holder_valid", "seats_publication_enqueue_holder_valid");
const insert = sql(/INSERT INTO public\.publication_enqueue_reservation AS r[\s\S]*?INTO reserved_attempt;/)
  .replace("VALUES (source_tenant, p_source, p_attempt, p_holder, source_digest)", "VALUES (?, ?, ?, ?, ?)")
  .replace("RETURNING r.attempt_id INTO reserved_attempt", "RETURNING attempt_id");
const lookup = sql(/SELECT r\.attempt_id INTO reserved_attempt FROM public\.publication_enqueue_reservation r[\s\S]*?;/)
  .replace(" INTO reserved_attempt", "").replaceAll("source_tenant", "$tenant")
  .replaceAll("p_source", "$source").replaceAll("p_attempt", "$attempt");

function fixture() {
  const db = new DatabaseSync(":memory:");
  const chars = sql(/U&'\\0009[^']+'/).slice(3, -1).replace(/\\([0-9A-F]{4})/g,
    (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)));
  const edges = new Set(chars);
  db.function("seats_publication_enqueue_holder_valid", value => {
    const holder = String(value);
    return Number(holder.length > 0 && holder.length <= 200 && !edges.has(holder[0]!) && !edges.has(holder.at(-1)!));
  });
  db.exec("ATTACH ':memory:' AS public");
  db.exec("PRAGMA foreign_keys=ON");
  db.exec("CREATE TABLE public.domain_outbox(tenant_id TEXT, outbox_id TEXT, PRIMARY KEY(tenant_id,outbox_id))");
  db.exec("INSERT INTO public.domain_outbox VALUES ('A','one'),('A','two'),('B','three')");
  db.exec(table);
  const reserve = db.prepare(insert);
  const read = db.prepare(lookup);
  return { db, reserve: (tenant: string, source: string, attempt: string, holder = "worker") =>
    reserve.get(tenant, source, attempt, holder, "a".repeat(64))?.attempt_id,
    read: (tenant: string, source: string, attempt = "unused") => read.get({tenant, source, attempt})?.attempt_id };
}

test("one immutable reservation per source under a repeated event or changed holder", () => {
  const f = fixture();
  try {
    assert.equal(f.reserve("A", "one", "first"), "first");
    assert.equal(f.reserve("A", "one", "first"), undefined);
    assert.equal(f.reserve("A", "one", "second", "successor"), undefined);
    assert.equal(f.read("A", "one"), "first");
    assert.equal(f.db.prepare("SELECT count(*) n FROM public.publication_enqueue_reservation").get()?.n, 1);
  } finally { f.db.close(); }
});

test("a colliding attempt cannot be recovered through another source or tenant", () => {
  const f = fixture();
  try {
    assert.equal(f.reserve("A", "one", "first"), "first");
    assert.equal(f.reserve("A", "two", "first"), undefined);
    assert.equal(f.read("A", "two"), undefined);
    assert.equal(f.read("B", "one"), undefined);
    assert.equal(f.reserve("A", "two", "second"), "second");
    assert.equal(f.reserve("A", "two", "first"), undefined);
    assert.equal(f.read("A", "two", "first"), undefined);
    assert.equal(f.read("A", "two", "second"), "second");
    assert.throws(() => f.reserve("B", "one", "other"), /FOREIGN KEY/);
    assert.equal(f.reserve("B", "three", "first"), "first");
  } finally { f.db.close(); }
});

test("rollback leaves no reservation and committed replay preserves the original identity", () => {
  const f = fixture();
  try {
    f.db.exec("BEGIN");
    assert.equal(f.reserve("A", "one", "rolled-back"), "rolled-back");
    f.db.exec("ROLLBACK");
    assert.equal(f.read("A", "one"), undefined);
    f.db.exec("BEGIN");
    assert.equal(f.reserve("A", "one", "committed"), "committed");
    f.db.exec("COMMIT");
    assert.equal(f.reserve("A", "one", "new-attempt"), undefined);
    assert.equal(f.read("A", "one"), "committed");
  } finally { f.db.close(); }
});

test("proposal exposes only source preparation to the worker login", () => {
  const grants = proposal.match(/^GRANT .*;$/gm);
  assert.deepEqual(grants, [
    "GRANT SELECT, INSERT ON public.publication_enqueue_reservation TO seats_publication_worker;",
    "GRANT EXECUTE ON FUNCTION public.seats_prepare_publication_enqueue(uuid,uuid,text) TO seats_worker;",
  ]);
  assert.match(proposal, /FORCE ROW LEVEL SECURITY/);
  assert.match(proposal, /SECURITY DEFINER SET search_path = pg_catalog, pg_temp/);
  assert.match(proposal, /source_scope := public\.seats_publication_worker_source\(NULL, p_source\);[\s\S]+INSERT INTO public\.publication_enqueue_reservation/);
  assert.match(proposal, /IF FOUND THEN\s+RETURN QUERY SELECT source_tenant, reserved_attempt, 'prepared'/);
  assert.match(proposal, /occupied\.source_outbox_id <> p_source\s+\);\s+IF FOUND THEN\s+RETURN QUERY SELECT source_tenant, reserved_attempt, 'reconcile_required'/);
  assert.doesNotMatch(proposal, /(?:INSERT INTO|UPDATE|DELETE FROM) public\.(?:message_intent|delivery_attempt)\b/i);
});

test("RPC and table use the worker trim boundaries and UTF-16 length", () => {
  assert.match(proposal, /seats_publication_enqueue_holder_valid\(p_holder\) IS NOT TRUE/);
  assert.ok(proposal.includes("U&'[^\\+010000-\\+10FFFF]'"));
  const f = fixture();
  try {
    const spaceCodes = [9,10,11,12,13,32,160,5760, ...Array.from({length:11}, (_, i) => 8192+i),
      8232,8233,8239,8287,12288,65279];
    for (const code of spaceCodes) {
      const space = String.fromCodePoint(code);
      for (const holder of [space + "worker", "worker" + space]) {
        assert.notEqual(holder.trim(), holder);
        assert.throws(() => f.reserve("A", "one", "attempt", holder), /CHECK constraint/);
      }
    }
    assert.throws(() => f.reserve("A", "one", "attempt", "😀".repeat(100) + "x"), /CHECK constraint/);
    assert.equal(f.reserve("A", "one", "attempt", "😀".repeat(100)), "attempt");
    assert.equal(f.reserve("A", "two", "second", "a\tb"), "second");
  } finally { f.db.close(); }
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

test("receipt DDL enforces one signer per ward and approved digest in a local relational fixture", () => {
  const sql = readFileSync(new URL("./proposed-policy-acceptance.sql", import.meta.url), "utf8");
  const ddl = sql.match(/CREATE TABLE public\.privacy_policy_receipt \([\s\S]*?\n\);/)?.[0];
  assert.ok(ddl);
  const db = new DatabaseSync(":memory:");
  try {
    // SQLite exercises the actual primary/foreign keys. PostgreSQL role, clock and fences need its own target.
    db.exec("PRAGMA foreign_keys=ON");
    db.exec("CREATE TABLE dispatch_policy_acceptance(tenant_id text,policy_digest text,PRIMARY KEY(tenant_id,policy_digest))");
    db.exec(ddl.replaceAll("public.", "").replace("DEFAULT clock_timestamp()", "DEFAULT CURRENT_TIMESTAMP"));
    db.exec("INSERT INTO dispatch_policy_acceptance VALUES ('A','v2'),('A','v3'),('B','v2')");
    const insert = db.prepare("INSERT INTO privacy_policy_receipt(tenant_id,policy_digest,person_id,authority_id) " +
      "VALUES (?,?,?,?) ON CONFLICT(tenant_id,policy_digest) DO NOTHING");
    assert.equal(insert.run("A", "v2", "one", "seat1").changes, 1);
    assert.equal(insert.run("A", "v2", "two", "seat2").changes, 0);
    assert.equal(insert.run("A", "v3", "two", "seat2").changes, 1);
    assert.equal(insert.run("B", "v2", "three", "seat3").changes, 1);
    assert.throws(() => insert.run("B", "v3", "three", "seat3"), /FOREIGN KEY/);
    assert.deepEqual(db.prepare("SELECT person_id FROM privacy_policy_receipt ORDER BY tenant_id,policy_digest")
      .all().map(row => row.person_id), ["one", "two", "three"]);
  } finally { db.close(); }
});

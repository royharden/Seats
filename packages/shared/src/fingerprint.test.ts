import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { candidateFingerprint } from "./fingerprint.ts";

async function sampleTree(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "seats-fingerprint-"));
  await mkdir(path.join(root, "docs"), { recursive: true });
  await mkdir(path.join(root, "packages", "db", "fixtures"), { recursive: true });
  await mkdir(path.join(root, "packages", "db", "migrations"), { recursive: true });
  await writeFile(path.join(root, "docs", "note.md"), "status only\n");
  await writeFile(path.join(root, "packages", "db", "migrations", "0001.sql"), "CREATE TABLE marker();\n");
  await writeFile(
    path.join(root, "packages", "db", "fixtures", "riverside.json"),
    '{"name":"Riverside Ward"}\n',
  );
  return root;
}

test("fingerprint changes when a migration changes and ignores docs", async () => {
  const root = await sampleTree();
  const before = await candidateFingerprint(root, ["docs/"]);
  assert.ok(before.files >= 2);
  await writeFile(path.join(root, "docs", "note.md"), "rewritten status\n");
  const afterDocs = await candidateFingerprint(root, ["docs/"]);
  assert.equal(afterDocs.fingerprint, before.fingerprint);
  await writeFile(path.join(root, "packages", "db", "migrations", "0001.sql"), "CREATE TABLE marker(id int);\n");
  const afterSql = await candidateFingerprint(root, ["docs/"]);
  assert.notEqual(afterSql.fingerprint, before.fingerprint);
  const fixture = await readFile(path.join(root, "packages", "db", "fixtures", "riverside.json"), "utf8");
  assert.match(fixture, /Riverside Ward/);
});

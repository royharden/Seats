import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { candidateFingerprint, gitCandidateFingerprint } from "./fingerprint.ts";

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

function gitIn(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test("git fingerprint ignores an allowlisted doc commit and changes on a migration commit", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "seats-gitfp-"));
  gitIn(repo, "init", "-q");
  gitIn(repo, "config", "user.email", "fixture@seats.test");
  gitIn(repo, "config", "user.name", "Fingerprint fixture");
  gitIn(repo, "config", "core.autocrlf", "false");
  const root = path.join(repo, "Seats-Bts");
  await mkdir(path.join(root, "docs"), { recursive: true });
  await mkdir(path.join(root, "packages", "db", "migrations"), { recursive: true });
  await mkdir(path.join(repo, "outside"), { recursive: true });
  await writeFile(path.join(root, "docs", "note.md"), "status only\n");
  await writeFile(path.join(root, "packages", "db", "migrations", "0001.sql"), "CREATE TABLE marker();\n");
  await writeFile(path.join(repo, "outside", "other.txt"), "not part of Seats-Bts\n");
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-q", "-m", "base");
  const base = gitCandidateFingerprint(root, "HEAD", "Seats-Bts", ["docs/"]);
  assert.equal(base.files, 1);
  assert.equal(base.excluded, 1);
  assert.equal(base.dirty, false);
  await writeFile(path.join(root, "docs", "note.md"), "rewritten status\n");
  await writeFile(path.join(repo, "outside", "other.txt"), "changed outside\n");
  gitIn(repo, "commit", "-q", "-am", "docs");
  const docs = gitCandidateFingerprint(root, "HEAD", "Seats-Bts", ["docs/"]);
  assert.notEqual(docs.commit, base.commit);
  assert.equal(docs.fingerprint, base.fingerprint);
  await writeFile(path.join(root, "packages", "db", "migrations", "0001.sql"), "CREATE TABLE marker(id int);\n");
  assert.equal(gitCandidateFingerprint(root, "HEAD", "Seats-Bts", ["docs/"]).dirty, true);
  gitIn(repo, "commit", "-q", "-am", "migration");
  const sql = gitCandidateFingerprint(root, "HEAD", "Seats-Bts", ["docs/"]);
  assert.notEqual(sql.fingerprint, base.fingerprint);
  assert.equal(gitCandidateFingerprint(root, base.commit, "Seats-Bts", ["docs/"]).fingerprint, base.fingerprint);
});

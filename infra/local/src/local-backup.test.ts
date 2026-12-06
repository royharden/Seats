/** Argument and refusal logic of pnpm local:backup / local:restore only: no Docker, no database. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { assertRestoreTargetName, assertSafeBackupPath, parseRestoreArgs, rolesForTarget } from "./local-backup.ts";

test("restore refuses protected, recovery, working and malformed targets, and backups in protected folders", () => {
  for (const into of ["seats-laptop-qualify-20261205", "seats-laptop-ladder-20261205", "seats-c1130-qualify", "seats-recovery-copy", "seats-local", "seats-demo", "Seats_X", "other"]) {
    assert.throws(() => assertRestoreTargetName(into, "seats-demo"), /refusing|must look like/, into);
  }
  assert.doesNotThrow(() => assertRestoreTargetName("seats-restore-check", "seats-demo"));
  const repo = "C:\\Worktrees\\Seats\\laptop";
  for (const bad of [repo, `${repo}\\backups`, "c:\\worktrees\\seats\\LAPTOP\\x.dump", "C:\\Users\\Roy Harden\\AppData\\Local\\Seats-Recovery\\20261205-NUC",
    "C:\\Worktrees\\Seats\\recovery-20261205\\packet\\x.dump"]) assert.throws(() => assertSafeBackupPath(bad, repo), /refusing/, bad);
  assert.doesNotThrow(() => assertSafeBackupPath("C:\\Users\\Roy Harden\\AppData\\Local\\Seats-Backups\\seats-local", repo));
  assert.doesNotThrow(() => assertSafeBackupPath("C:\\Worktrees\\Seats\\laptop-backups", repo));
  assert.deepEqual(parseRestoreArgs(["a.dump", "--into", "seats-x", "--ports", "1201,1202", "1203,1204"]).ports, { web: 1201, api: 1202, sink: 1203, postgres: 1204 });
  assert.throws(() => parseRestoreArgs(["a.dump"]), /usage/);
  const roles = rolesForTarget("CREATE ROLE seats_demo;\nALTER ROLE seats_demo WITH SUPERUSER INHERIT;\nCREATE ROLE seats_app;\nALTER ROLE seats_app WITH NOSUPERUSER LOGIN;\n");
  assert.equal(roles.owner, "seats_demo"); assert.equal(roles.sql, "CREATE ROLE seats_app;\nALTER ROLE seats_app WITH NOSUPERUSER LOGIN;\n");
  assert.throws(() => rolesForTarget("CREATE ROLE seats_app;\n"), /exactly one owner/);
});

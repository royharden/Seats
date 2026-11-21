// Local synthetic owner login. Opens no database connection.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { localSyntheticOwnerLogin } from "../src/local-synthetic-runtime.ts";

const runtimePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "src",
  "local-synthetic-runtime.ts",
);

test("legacy-t6-owner-v1 returns seats_t6_owner", () => {
  assert.equal(localSyntheticOwnerLogin("legacy-t6-owner-v1"), "seats_t6_owner");
});

test("controls-t8-owner-v1 returns seats_t8_controls_owner", () => {
  assert.equal(localSyntheticOwnerLogin("controls-t8-owner-v1"), "seats_t8_controls_owner");
});

test("another profile throws Local synthetic source unavailable", () => {
  assert.throws(
    () => localSyntheticOwnerLogin("other-profile" as "legacy-t6-owner-v1"),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "Local synthetic source unavailable.");
      return true;
    },
  );
});

test("identity SQL text names the locked columns", async () => {
  const text = await readFile(runtimePath, "utf8");
  for (const name of [
    "current_database",
    "session_user",
    "current_user",
    "rolsuper",
    "rolbypassrls",
    "rolcanlogin",
  ]) {
    assert.equal(text.includes(name), true);
  }
  assert.equal(
    text.includes("(SELECT system_identifier::text FROM pg_control_system()) AS system_identifier"),
    true,
  );
});

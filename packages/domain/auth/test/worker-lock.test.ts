/**
 * Worker authority lock. No database.
 * what_bug_this_catches: a thrown query, a false lock, two rows, or a null
 * lock treated as a held mutex.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  lockWorkerCurrentAuthority,
  WorkerAuthoritySynchronizationUnavailableError,
  type WorkerSynchronizationTx,
} from "../src/worker-synchronization.ts";

const SQL = "SELECT public.seats_lock_worker_authority() AS locked";

function tx(rows: Array<{ locked: boolean | null }>, fail = false): WorkerSynchronizationTx & { sql: string } {
  const seen = { sql: "" };
  return {
    get sql() { return seen.sql; },
    async query<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
      seen.sql = sql;
      if (fail) throw new Error("down");
      return rows as unknown as T[];
    },
  };
}

test("a thrown query becomes WorkerAuthoritySynchronizationUnavailableError", async () => {
  await assert.rejects(
    () => lockWorkerCurrentAuthority(tx([], true)),
    (error: unknown) => error instanceof WorkerAuthoritySynchronizationUnavailableError,
  );
});

test("zero rows and a false lock throw the same error", async () => {
  await assert.rejects(
    () => lockWorkerCurrentAuthority(tx([])),
    (error: unknown) => error instanceof WorkerAuthoritySynchronizationUnavailableError,
  );
  await assert.rejects(
    () => lockWorkerCurrentAuthority(tx([{ locked: false }])),
    (error: unknown) => error instanceof WorkerAuthoritySynchronizationUnavailableError,
  );
});

test("one locked row resolves and uses the worker-authority SQL", async () => {
  const fake = tx([{ locked: true }]);
  await lockWorkerCurrentAuthority(fake);
  assert.equal(fake.sql, SQL);
});

test("two rows and a null lock throw the same error", async () => {
  await assert.rejects(
    () => lockWorkerCurrentAuthority(tx([{ locked: true }, { locked: true }])),
    (error: unknown) => error instanceof WorkerAuthoritySynchronizationUnavailableError,
  );
  await assert.rejects(
    () => lockWorkerCurrentAuthority(tx([{ locked: null }])),
    (error: unknown) => error instanceof WorkerAuthoritySynchronizationUnavailableError,
  );
});

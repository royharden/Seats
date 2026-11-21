// Queue name census. Opens no database connection.
import assert from "node:assert/strict";
import test from "node:test";
import { isOutboxQueue, OUTBOX_QUEUES, PGBOSS_SCHEMA } from "../src/queues.ts";

test("OUTBOX_QUEUES and PGBOSS_SCHEMA are the locked names", () => {
  assert.deepEqual([...OUTBOX_QUEUES], ["foundation.marker", "messaging.dispatch"]);
  assert.equal(PGBOSS_SCHEMA, "pgboss");
  assert.equal(isOutboxQueue("foundation.marker"), true);
  assert.equal(isOutboxQueue("messaging.dispatch"), true);
  assert.equal(isOutboxQueue("messaging.ingress"), false);
  assert.equal(isOutboxQueue(""), false);
  assert.equal(isOutboxQueue("foundation.marker "), false);
});

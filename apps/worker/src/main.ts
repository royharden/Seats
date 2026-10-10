// Always-on worker: relays committed domain_outbox intents into pg-boss and consumes them.
// Local stacks deliver to the isolated sink, labelled mock delivery; production has no sink.
import { OUTBOX_QUEUES, PGBOSS_SCHEMA, relayOutbox } from "@seats/db";
import { loadWorkerConfig } from "@seats/shared";
import pg from "pg";
import { PgBoss } from "pg-boss";

const config = loadWorkerConfig(process.env);
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 4 });
const boss = new PgBoss({
  connectionString: config.databaseUrl,
  schema: PGBOSS_SCHEMA,
  createSchema: false,
  migrate: false,
  max: 4,
});
boss.on("error", (error) => {
  process.stderr.write(`${JSON.stringify({ service: "worker", event: "pg-boss-error", error: String(error) })}\n`);
});
await boss.start();
const schemaVersion = await boss.schemaVersion();

interface OutboxJob {
  tenant_id: string;
  outbox_id: string;
  command_id: string;
  payload: unknown;
}

await boss.work<OutboxJob>("foundation.marker", async (jobs) => {
  for (const job of jobs) {
    if (!config.sinkUrl) {
      throw new Error("no delivery adapter for foundation.marker");
    }
    const response = await fetch(new URL("/messages", config.sinkUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        channel: "outbox",
        intent: "foundation.marker",
        job_id: job.id,
        tenant_id: job.data.tenant_id,
        outbox_id: job.data.outbox_id,
        delivery: "mock",
      }),
    });
    if (!response.ok) {
      throw new Error(`sink refused job ${job.id}: ${response.status}`);
    }
  }
});

let stopping = false;
async function relayLoop(): Promise<void> {
  while (!stopping) {
    try {
      const result = await relayOutbox(pool, boss);
      if (result.handed.length > 0 || result.unknownIntents.length > 0) {
        process.stdout.write(`${JSON.stringify({ service: "worker", event: "relay", ...result })}\n`);
      }
    } catch (error) {
      process.stderr.write(`${JSON.stringify({ service: "worker", event: "relay-error", error: String(error) })}\n`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

async function shutdown(): Promise<void> {
  stopping = true;
  await boss.stop({ graceful: true, timeout: 10_000 });
  await pool.end();
  process.exit(0);
}
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());

process.stdout.write(
  `${JSON.stringify({ service: "worker", event: "started", queues: OUTBOX_QUEUES, pgbossSchemaVersion: schemaVersion, environment: config.environment })}\n`,
);
void relayLoop();

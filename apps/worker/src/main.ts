// Always-on worker: relays committed domain_outbox intents into pg-boss and consumes them.
// Local stacks deliver to the isolated sink, labelled mock delivery; production has no sink.
import { OUTBOX_QUEUES, PGBOSS_SCHEMA, relayOutbox } from "@seats/db";
import { loadWorkerConfig } from "@seats/shared";
import pg from "pg";
import { PgBoss } from "pg-boss";

import { pathToFileURL } from "node:url";
import { createLocalPublicationConsumer, type LocalPublicationBinding } from "./jobs/local-publication.ts";
import { localPublicationBindingFromEnv } from "./bootstrap/local-publication-binding.ts";

export async function startWorker(publication?: LocalPublicationBinding): Promise<void> {
  const config = loadWorkerConfig(process.env);
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 4 });
  const consume = localConsumer();
  function localConsumer() {
    if (!publication) return undefined;
    if (config.environment === "production" || !config.sinkUrl) {
      throw new Error("Publication sink requires a configured local worker");
    }
    return createLocalPublicationConsumer(pool, config.environment, publication.sinkUrl ?? config.sinkUrl, publication);
  }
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

  if (consume) {
    await boss.work<OutboxJob>("messaging.dispatch", async jobs => {
      for (const job of jobs) await consume(job.data.outbox_id);
    });
  }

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
    `${JSON.stringify({ service: "worker", event: "started", queues: OUTBOX_QUEUES, subscriptions: consume ? ["foundation.marker", "messaging.dispatch"] : ["foundation.marker"], pgbossSchemaVersion: schemaVersion, environment: config.environment })}\n`,
  );
  void relayLoop();
}

// The normal entry subscribes to messaging.dispatch when the local/test publication env is
// present (LOCAL_PUBLICATION_WITNESS_KEY); production is refused by the binding and above.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await startWorker(await localPublicationBindingFromEnv(process.env));
}

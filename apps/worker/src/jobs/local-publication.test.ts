import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { Pool } from "pg";

// Exercise queue-to-root sequencing without a database or a network listener.
const dbModule = "data:text/javascript,export const withTransaction=async(pool,work)=>{const value=await work(pool);pool.commit();return value}";
const hook = registerHooks({resolve(specifier, context, next) {
  return specifier === "@seats/db" ? { url: dbModule, shortCircuit: true } : next(specifier, context);
}});
const { createLocalPublicationConsumer } = await import("./local-publication.ts");
hook.deregister();
const sourceId = "10000000-0000-4000-8000-000000000001";
const tenantId = "10000000-0000-4000-8000-000000000002";
const personId = "10000000-0000-4000-8000-000000000003";
const sink = "http://127.0.0.1:20234";
const transport = { timeoutMs: 500, witnessKeyId: "10000000-0000-4000-8000-000000000004", witnessKey: new Uint8Array(32) };

const plans = {
  committed: ["resolve", "prepare", "claim", "require", "finalize", "dispatch"],
  withheld: ["resolve", "prepare"],
  "unknown-commit": ["resolve", "prepare", "claim", "require", "finalize"],
  "missing-source": ["resolve"],
  "unknown-dispatch": ["resolve", "prepare", "claim", "require", "finalize", "dispatch"],
  "known-sent": ["resolve", "prepare"],
  "known-pending": ["resolve", "prepare", "dispatch"],
  "unknown-prior": ["resolve", "prepare"],
  "wrong-lease-recipient": ["resolve", "prepare", "claim"],
  "final-withhold": ["resolve", "prepare", "claim", "require", "finalize"],
} as const;

for (const [scenario, expected] of Object.entries(plans)) {
  test("publication queue handoff: " + scenario, async () => {
    const calls: string[] = [];
    const error = new Error("ambiguous transaction");
    let issued: Record<string, unknown> | undefined;
    let attempt: unknown;
    const pool = { commit() { if (scenario === "unknown-commit" && calls.at(-1) === "finalize") throw error; }, async query(sql: string, args: unknown[]) {
      if (sql.startsWith("SET TRANSACTION")) return [];
      if (sql.includes("seats_resolve_publication_worker_source")) {
        assert.deepEqual(args, [sourceId]);
        calls.push("resolve");
        return scenario === "missing-source" ? [] : [{ tenant_id: tenantId, source_outbox_id: sourceId, recipient_person_id: personId }];
      }
      if (sql.includes("seats_prepare_publication_enqueue")) {
        calls.push("prepare");
        attempt = args[1];
        const prior = ["known-sent", "known-pending", "unknown-prior"].includes(scenario);
        return [{tenant_id: tenantId, attempt_id: attempt, outcome: prior ? "observed_enqueued" : scenario === "withheld" ? "withheld" : "prepared",
          intent_id: prior ? sourceId : null, intent_state: prior ? (scenario === "known-sent" ? "provider_accepted" : scenario === "known-pending" ? "pending" : "submitting") : null}];
      }
      if (sql.includes("seats_claim_publication_worker_lease")) {
        calls.push("claim");
        const recipient = scenario === "wrong-lease-recipient" ? tenantId : personId;
        issued = {tenant_id: tenantId, job_id: sourceId, lease_id: args[3], occurrence_id: sourceId,
          purpose: "messaging.dispatch", holder_id: args[2], revision: "1", permitted_person_ids: [recipient],
          recipient_person_id: recipient, recipient_audience: "driver", about_person_ids: [recipient],
          valid_until: "2026-11-20T12:02:00.000Z", database_now: "2026-11-20T12:00:00.000Z", change_class: null};
        return [issued];
      }
      assert.match(sql, /seats_require_publication_worker_lease/);
      calls.push("require");
      return [issued];
    }} as unknown as Pool;
    const consume = createLocalPublicationConsumer(pool, "test", sink, {
      transport, holderId: "synthetic-worker",
      async finalizePrepared(_rpc, lease, id) {
        calls.push("finalize");
        assert.equal(id, attempt);
        assert.equal(lease.recipientPersonId, personId);

        return scenario === "final-withhold" ? {outcome:"withheld", intentId:null, intentState:null, created:false}
          : {outcome:"enqueued", intentId:sourceId, intentState:"pending", created:true};
      },
      async dispatchCommitted(source) {
        assert.equal(source.sourceOutboxId, sourceId);
        calls.push("dispatch");
        if (scenario === "unknown-dispatch") throw error;
      },
    });
    if (scenario === "unknown-commit" || scenario === "unknown-dispatch") {
      await assert.rejects(consume(sourceId), failure => failure === error);
    } else if (["missing-source", "unknown-prior", "wrong-lease-recipient"].includes(scenario)) {
      await assert.rejects(consume(sourceId), /unavailable|requires reconciliation/);
    } else {
      await consume(sourceId);
    }
    assert.deepEqual(calls, expected);
  });
}

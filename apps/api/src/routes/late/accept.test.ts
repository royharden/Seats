import assert from "node:assert/strict";
import { test } from "node:test";
import type { FastifyRequest } from "fastify";
import { postInsertionYes, acceptSessionLateOffer, type SessionLateAcceptanceDependencies } from "./accept.ts";
import { scriptedDb, ids, scope, input, before, cutoff } from "../../../../../packages/domain/late/src/postgres.fixture.ts";
import type { AcceptanceStore } from "../../../../../packages/domain/late/src/acceptance.ts";

const never: AcceptanceStore = { async transaction() { throw new Error("must not reach effects"); } };

test("late route requires server-resolved ingress regardless of body actor/session/tenant", async () => {
  const result = await postInsertionYes({}, { actorId: "driver", sessionId: "forged", tenantId: "ward" },
    { async resolve() { return null; } }, never);
  assert.equal(result.status, 403);
  assert.deepEqual(result.body, { family: "forbidden" });
  assert.equal(result.headers["Cache-Control"], "no-store");
});

test("late route rejects invalid bodies, empty prompts and invalid versions without a transaction", async () => {
  const valid = { commandId: "yes", offerId: "offer", expectedOfferVersion: 3,
    expectedInputVersion: 7, expectedProgressVersion: 2 };
  for (const body of [null, {}, { ...valid, promptId: "" }, { ...valid, expectedInputVersion: "7" },
    { ...valid, expectedProgressVersion: -1 }, { ...valid, expectedOfferVersion: 1.5 }]) {
    const result = await postInsertionYes({}, body,
      { async resolve() { return { kind: "session", key: "resolved" }; } }, never);
    assert.equal(result.status, 422); assert.deepEqual(result.body, { error: "invalid_request" });
  }
});

test("v1 session callable rechecks the original request and reads the current assigned leg", async () => {
  for (const mode of ["covered", "rotated", "csrf", "missing-clock"] as const) {
    const db = scriptedDb();
    db.state.covered = true;
    db.state.clockPresent = mode !== "missing-clock";
    const request = {} as FastifyRequest;
    const session = { userId: ids.actor, sessionId: ids.session };
    let qualified = 0;
    const deps: SessionLateAcceptanceDependencies = {
      pool: db.pool, publication: db.publication,
      auth: {
        async session(original) { assert.equal(original, request); return session; },
        csrfAllows(original) { assert.equal(original, request); return mode !== "csrf"; },
        async ward(_tx, original, tenantId) {
          assert.equal(original, request); assert.equal(tenantId, ids.tenant);
          return { ok: true, actor: { tenantId: ids.tenant, actorId: ids.actor, capabilities: ["member"] } };
        },
        async currentSession(_tx, original) {
          assert.equal(original, request); return mode === "rotated" ? null : session;
        },
      },
      source: {
        async read(_tx, selection, grant) {
          assert.equal(selection.occurrenceId, scope.occurrenceId);
          assert.equal(grant.principalId, ids.actor);
          qualified++;
          return { binding: selection.offer, observedAt: before, validUntil: cutoff, insertion: null };
        },
        async recheck() { return true; },
      },
    };
    const result = await acceptSessionLateOffer(deps, request, scope, input);
    assert.equal(result.code, mode === "covered" ? "already_covered" : "forbidden");
    assert.equal(qualified, mode === "covered" ? 1 : 0);
    assert.equal(db.state.publications, 0);
    assert.equal(Object.keys(db.data().receipts).length, mode === "covered" ? 1 : 0);
    if (mode === "csrf") assert.equal(db.calls.length, 0);
  }
});

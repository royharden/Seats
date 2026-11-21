import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { fixedClock } from "@seats/shared";
import { buildServer } from "../bootstrap/server.ts";
import type { SeatsAuth } from "../bootstrap/auth.ts";
import { INVALID } from "./http.ts";
import type { CanonicalSessionResolver } from "./canonical-session.ts";

async function boundary() {
  let calls = 0;
  const auth = { options: { secret: "synthetic-router-boundary" } } as unknown as SeatsAuth;
  // SYNTHETIC canonical resolver: router/response boundaries only, no SDK/PG proof.
  const sessionResolver: CanonicalSessionResolver = { resolve: async () => null, current: async () => { throw new Error("Router fixture must not request protected Tx identity"); } };
  const pool = { query: async () => { throw new Error("database must not run in this boundary"); } } as unknown as Pool;
  const app = await buildServer({ pool, auth, sessionResolver, clock: fixedClock("2026-10-18T15:00:00Z"), publicOrigin: "http://127.0.0.1:3200", requiredMigrations: [] });
  app.route({ method: ["GET", "POST"], url: "/v1/private/:id", handler: async () => { calls++; return { ok: true }; } });
  return { app, calls: () => calls };
}

for (const method of ["GET", "POST"] as const) {
  test(`malformed ${method} URL is neutral and no-store before any route effect`, async () => {
    // what_bug_this_catches: the router's onBadUrl bypasses onSend/setErrorHandler,
    // leaking raw URL/parser text and omitting no-store before Fastify hooks.
    const b = await boundary();
    try {
      for (const encoded of ["PRIVATE-SENTINEL%E0%A4%A", "PRIVATE-SENTINEL%ZZ", "PRIVATE-SENTINEL%"] ) {
        const response = await b.app.inject({ method, url: `/v1/private/${encoded}` });
        assert.equal(response.statusCode, 422);
        assert.equal(response.headers["cache-control"], "no-store");
        assert.deepEqual(response.json(), INVALID);
        assert.equal(response.body.includes("PRIVATE-SENTINEL"), false);
        assert.equal(response.body.includes("FST_ERR"), false);
        assert.equal(b.calls(), 0);
      }
    } finally { await b.app.close(); }
  });
}

test("valid encoded parameter still reaches its route and keeps response policy", async () => {
  const b = await boundary();
  try {
    const response = await b.app.inject({ url: "/v1/private/valid%20parameter" });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.deepEqual(response.json(), { ok: true });
    assert.equal(b.calls(), 1);
  } finally { await b.app.close(); }
});

test("ordinary missing route remains neutral and no-store", async () => {
  const b = await boundary();
  try {
    const response = await b.app.inject({ url: "/v1/not-registered" });
    assert.equal(response.statusCode, 404);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.deepEqual(response.json(), { error: "not_found" });
    assert.equal(b.calls(), 0);
  } finally { await b.app.close(); }
});

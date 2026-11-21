/** Actual private current-purpose capabilities over explicitly scripted SQL.
 * These checks do not establish PostgreSQL/RLS, external journal or HTTP acceptance. */
import assert from "node:assert/strict";
import test from "node:test";
import type { Tx } from "@seats/db";
import { authorizeCurrentPurpose, recheckCurrentPurpose, type LegacyMemberPurpose } from "../src/current-purpose.ts";

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const tenantId = id(1), principal = id(2);
const identity = { userId: id(3), sessionId: id(4) };
const ordinary = ["profile-own", "household-manage", "consent-own"] as const;
const leader = ["consent-record", "membership-manage"] as const;
const purposes = [...ordinary, ...leader] as const;

function fixture() {
  const state = { live: true, linked: true, actorCapabilities: ["member"], storedCapabilities: ["member"], revision: "1", version: 9 };
  const log: string[] = [];
  const tx: Tx = {
    async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      log.push(sql);
      let rows: Record<string, unknown>[];
      if (sql.includes("seats_lock_current_authority")) rows = [{ locked: true }];
      else if (sql.includes("FROM identity_session")) rows = state.live ? [{ id: params[0], user_id: params[1], expires_at: "2026-10-19T00:00:00.000000Z" }] : [];
      else if (sql.includes("seats_authorize")) rows = state.linked ? [{ tenant_id: params[1], person_id: principal, capabilities: [...state.actorCapabilities] }] : [];
      else if (sql.includes("seats_set_context")) rows = [];
      else if(sql.includes("member-session:source-start"))rows=[{observed_at:"2026-10-18T03:00:00Z"}];
      else if(sql.includes("seats_read_member_session_factor"))rows=[{session_id:params[0],user_id:params[1],tenant_id:params[2],principal_id:principal,session_kind:"individual",companionship_id:null,factor_generation:null,verification_id:null,acting_occupant_id:null,credential_version:null,authority_revision:"a".repeat(64),observed_at:"2026-10-18T03:00:00Z",valid_until:"2026-10-18T04:00:00Z",source_ref:"assisted24:member-session:individual:"+principal,checked_at:"2026-10-18T03:00:00Z",actor_role:"seats_app",login_role:"seats_app",isolation:"read committed"}];
      else if (sql.includes("membership_revision")) rows = [{ capabilities: [...state.storedCapabilities], membership_revision: state.revision, version: state.version }];
      else throw Error("Unexpected ordinary-purpose scripted SQL");
      return rows as T[];
    },
  };
  return { tx, state, log };
}

for (const purpose of purposes) test(`${purpose}: a session or copied actor cannot replace actual current ward membership`, async () => {
  // what_bug_this_catches: profile/consent routes treating signed-in identity as a ward permission.
  const f = fixture(); f.state.linked = false;
  assert.equal((await authorizeCurrentPurpose(f.tx, identity, { tenantId, purpose })).ok, false);
  f.state.linked = true; f.state.actorCapabilities = [];
  assert.equal((await authorizeCurrentPurpose(f.tx, identity, { tenantId, purpose })).ok, false);
  f.state.actorCapabilities = ["member", "super-leader"]; f.state.storedCapabilities = [];
  assert.equal((await authorizeCurrentPurpose(f.tx, identity, { tenantId, purpose })).ok, false);
  assert.equal(f.log.some(sql => sql.includes("seats_read_assisted_purpose_authority") || sql.includes("seats_read_standing_purpose_authority")), false);
});

for (const purpose of ordinary) test(`${purpose}: genuine ward prerequisite is current but confers no separate leader purpose`, async () => {
  // what_bug_this_catches: borrowing an own-profile/household grant for someone else's consent or membership.
  const f = fixture(), scope = { tenantId, purpose };
  const result = await authorizeCurrentPurpose(f.tx, identity, scope); assert.ok(result.ok);
  assert.equal(result.grant.principalId, principal);
  assert.equal(await recheckCurrentPurpose(f.tx, result.grant, scope), true);
  for (const other of leader) assert.equal(await recheckCurrentPurpose(f.tx, result.grant, { tenantId, purpose: other }), false);
  f.state.revision = "2";
  assert.equal(await recheckCurrentPurpose(f.tx, result.grant, scope), false);
  // A fresh ordinary proof after an own mutation is independently authorized;
  // the old proof is never waived or silently updated.
  const fresh = await authorizeCurrentPurpose(f.tx, identity, scope); assert.ok(fresh.ok);
  assert.notEqual(fresh.grant.authorityRevision, result.grant.authorityRevision);
  assert.equal(await recheckCurrentPurpose(f.tx, fresh.grant, scope), true);
});

for (const purpose of leader) test(`${purpose}: both live authority reads require super-leader and later loss revokes it`, async () => {
  // what_bug_this_catches: a plain member, stale seat DTO or one stale capability source records leader-only changes.
  const f = fixture(), scope = { tenantId, purpose };
  assert.equal((await authorizeCurrentPurpose(f.tx, identity, scope)).ok, false);
  f.state.actorCapabilities = ["member", "super-leader"];
  assert.equal((await authorizeCurrentPurpose(f.tx, identity, scope)).ok, false);
  f.state.storedCapabilities = ["member", "super-leader"];
  const result = await authorizeCurrentPurpose(f.tx, identity, scope); assert.ok(result.ok);
  assert.equal(await recheckCurrentPurpose(f.tx, result.grant, scope), true);
  f.state.storedCapabilities = ["member"];
  assert.equal(await recheckCurrentPurpose(f.tx, result.grant, scope), false);
  f.state.storedCapabilities = ["member", "super-leader"]; f.state.actorCapabilities = ["member"];
  assert.equal(await recheckCurrentPurpose(f.tx, result.grant, scope), false);
});

for (const purpose of purposes) test(`${purpose}: original transaction, query, exact scope and private object are mandatory`, async () => {
  // what_bug_this_catches: serialized capabilities, changed Tx.query or a rebound tenant bypass final authorization.
  const f = fixture(); f.state.actorCapabilities = f.state.storedCapabilities = ["member", "super-leader"];
  const scope = { tenantId, purpose };
  const result = await authorizeCurrentPurpose(f.tx, identity, scope); assert.ok(result.ok);
  assert.equal(await recheckCurrentPurpose(f.tx, { ...result.grant }, scope), false);
  assert.equal(await recheckCurrentPurpose({ query: f.tx.query }, result.grant, scope), false);
  assert.equal(await recheckCurrentPurpose(f.tx, result.grant, { ...scope, tenantId: id(99) }), false);
  assert.equal(await recheckCurrentPurpose(f.tx, result.grant, { ...scope, purpose: "block-own" }), false);
  const original = f.tx.query;
  f.tx.query = async <T extends Record<string, unknown>>(sql: string, values?: readonly unknown[]) => original<T>(sql, values);
  assert.equal(await recheckCurrentPurpose(f.tx, result.grant, scope), false);
  f.tx.query = original; f.state.live = false;
  assert.equal(await recheckCurrentPurpose(f.tx, result.grant, scope), false);
});

test("a changed query during the original ordinary authorization cannot mint a private grant", async () => {
  // what_bug_this_catches: only checking query identity at later recheck after issuing a grant on mixed transports.
  const f = fixture(), original = f.tx.query;
  f.tx.query = async <T extends Record<string, unknown>>(sql: string, values?: readonly unknown[]): Promise<T[]> => {
    const rows = await original<T>(sql, values);
    if (sql.includes("membership_revision")) f.tx.query = original;
    return rows;
  };
  assert.equal((await authorizeCurrentPurpose(f.tx, identity, { tenantId, purpose: "profile-own" })).ok, false);
});

test("unsupported invented profile purposes cannot reach protected SQL", async () => {
  // what_bug_this_catches: allowing arbitrary purpose strings as a catch-all for newly mounted data routes.
  const f = fixture();
  assert.equal((await authorizeCurrentPurpose(f.tx, identity, { tenantId, purpose: "all-member-data" as LegacyMemberPurpose })).ok, false);
  assert.equal(f.log.length, 0);
});

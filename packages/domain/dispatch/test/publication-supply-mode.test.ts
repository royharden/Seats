/** Scripted SQL/adapter protocol controls; no actual PG, RLS or lock contention. */
import assert from "node:assert/strict";
import test from "node:test";
import { createSqlPublicationRepository, type PublicationSqlDependencies, type PublicationTx } from "../src/publication-sql.ts";
import { PublicationUnavailable, PublicationVersionConflict } from "../src/sunday-publication.ts";
import type { HeldPublicationSupplyAccess } from "../src/producer-bindings.ts";

const key = { tenantId: "synthetic-ward", occurrenceId: "synthetic-sunday" };
const scope = { ...key, inputVersion: "4" };
function fixture() {
  let input = 4, progress = 2, isolation = "read committed", allowed = true;
  let failLock = "", waitHook: (() => void | Promise<void>) | undefined;
  let snapshotReads = 0, heldReads = 0, authorityLocks = 0;
  const calls: string[] = [];
  const bindings: { sql: string; params: unknown[] }[] = [];
  let access: HeldPublicationSupplyAccess<PublicationTx> | undefined;
  let txSeen: PublicationTx | undefined;
  let heldHook: ((tx: PublicationTx, s: typeof scope, a: HeldPublicationSupplyAccess<PublicationTx>) => Promise<void>) | undefined;
  const deps: PublicationSqlDependencies = {
    pool: { async connect() { return {
      async query(sql: string, params: unknown[] = []) {
        calls.push(sql); bindings.push({ sql, params: [...params] });
        if (failLock && sql.includes(failLock)) throw Error("synthetic lock acquisition failed");
        if (sql.includes("pg_advisory_xact_lock")) await waitHook?.();
        if (sql === "SHOW transaction_isolation") return { rows: [{ transaction_isolation: isolation }] };
        if (sql.includes("AS tenant_id")) return { rows: [{ tenant_id: key.tenantId, actor_id: "leader" }] };
        if (sql.includes("SELECT occurrence_id")) return { rows: [{ occurrence_id: key.occurrenceId }] };
        if (sql.includes("SELECT o.input_version")) return { rows: [{ input_version: input, progress_version: progress,
          revision: 3, publication_revision: 1, tenant_version: 8, status: "scheduled", kind: "sunday", occurrence_date: "2026-10-18" }] };
        return { rows: [] };
      }, release() {},
    }; } },
    candidateFingerprint: "synthetic-protocol",
    async assignmentTiming() { throw Error("timing must not be called by prepare/read-lock controls"); },
    async lockPublicationAuthority(_tx, k, actorId, mode) {
      calls.push("AUTHORITY_MUTEX"); authorityLocks++;
      return allowed ? { ...k, actorId, purpose: "publish", mode, authorityRevision: "authority-7" } : null;
    },
    async currentPurpose(_tx, k, actorId, purpose, mode) {
      calls.push("CURRENT_PURPOSE");
      return allowed ? { ...k, actorId, purpose, mode, authorityRevision: "authority-7" } : null;
    },
    async controls() { return { policyRevision: "policy-2", configRevision: "config-3", mode: "weekly_automatic",
      publishBefore: "2026-10-18T12:00:00Z", planningAllowed: true }; },
    readers: {
      demand: { async confirmedLegsForMatching(s) { return { ok: true, snapshot: { scope: s, confirmedLegs: [] } }; } },
      supply: { async yesOffersForMatching(s) { snapshotReads++; return { ok: true, snapshot: { scope: s, yesOffers: [] } }; } },
    },
    heldSupply: { async yesOffersForHeldPublication(s, tx, a) {
      heldReads++; access = a; txSeen = tx;
      await a.assertCurrent(tx, s);
      await heldHook?.(tx, s, a);
      return { ok: true, snapshot: { scope: s, yesOffers: [] } };
    } },
    async context() { throw Error("not used in these focused controls"); },
    async recipientEffects() { return null; }, async supersedeAssignmentNotices() {},
  };
  const repo = createSqlPublicationRepository(deps);
  async function locked(tx: PublicationTx) {
    assert.equal(await repo.authorized(tx, key, "leader", "publish"), true);
    await repo.lockOccurrence(tx, key); await repo.lockInputs(tx, key);
  }
  return { repo, deps, calls, bindings, locked, get snapshotReads() { return snapshotReads; }, get heldReads() { return heldReads; },
    get authorityLocks() { return authorityLocks; }, get access() { return access!; }, get txSeen() { return txSeen!; },
    set input(v: number) { input = v; }, set progress(v: number) { progress = v; },
    set isolation(v: string) { isolation = v; }, set allowed(v: boolean) { allowed = v; },
    set failLock(v: string) { failLock = v; }, set waitHook(v: (() => void | Promise<void>) | undefined) { waitHook = v; },
    set heldHook(v: typeof heldHook) { heldHook = v; } };
}

test("snapshot preparation keeps its original producer and needs no held port", async () => {
  // what_bug_this_catches: changing strict RR preparation to a caller-selectable publication mode.
  const f = fixture(); delete f.deps.heldSupply; delete f.deps.lockPublicationAuthority;
  await f.repo.transaction(async tx => {
    assert.equal(await f.repo.authorized(tx, key, "leader", "prepare"), true);
    assert.deepEqual(await f.repo.readSupply(tx, scope), { scope, yesOffers: [] });
  }, "snapshot");
  assert.equal(f.snapshotReads, 1); assert.equal(f.heldReads, 0); assert.equal(f.authorityLocks, 0);
  assert.equal(f.calls.includes("SHOW transaction_isolation"), false);
});

test("publication never falls back to strict snapshot reader when held port is absent", async () => {
  // what_bug_this_catches: RC publication silently calling the existing RR/SERIALIZABLE supply reader.
  const f = fixture(); delete f.deps.heldSupply;
  await assert.rejects(f.repo.transaction(async tx => { await f.locked(tx); await f.repo.readSupply(tx, scope); }), PublicationUnavailable);
  assert.equal(f.snapshotReads, 0);
});

test("held path acquires authority before row locks and supplies a live scoped capability", async () => {
  // what_bug_this_catches: a caller modeflag or grant DTO replacing private same-Tx lock state.
  const f = fixture();
  await f.repo.transaction(async tx => { await f.locked(tx); assert.deepEqual(await f.repo.readSupply(tx, scope), { scope, yesOffers: [] }); });
  assert.equal(f.snapshotReads, 0); assert.equal(f.heldReads, 1);
  assert.ok(f.calls.indexOf("AUTHORITY_MUTEX") < f.calls.findIndex(s => s.includes("FOR UPDATE")));
  assert.ok(f.calls.filter(s => s === "SHOW transaction_isolation").length >= 2);
});

for (const stage of ["before-occurrence", "before-inputs", "failed-inputs"] as const) test(`reject ${stage} access without entering held reader`, async () => {
  // what_bug_this_catches: pre-lock or partially failed lock acquisition being treated as held.
  const f = fixture();
  await f.repo.transaction(async tx => {
    await f.repo.authorized(tx, key, "leader", "publish");
    if (stage !== "before-occurrence") await f.repo.lockOccurrence(tx, key);
    if (stage === "failed-inputs") { f.failLock = "SELECT offer_id"; await assert.rejects(f.repo.lockInputs(tx, key)); f.failLock = ""; }
    await assert.rejects(f.repo.readSupply(tx, scope), PublicationUnavailable);
  });
  assert.equal(f.heldReads, 0); assert.equal(f.snapshotReads, 0);
});

for (const bad of ["repeatable read", "serializable", ""] as const) test(`reject publication DB isolation ${bad || "missing"}`, async () => {
  // what_bug_this_catches: assuming BEGIN text proves the actual current DB isolation.
  const f = fixture(); f.isolation = bad;
  await assert.rejects(f.repo.transaction(async tx => { await f.locked(tx); await f.repo.readSupply(tx, scope); }), PublicationUnavailable);
  assert.equal(f.heldReads, 0);
});

test("reject stale input observed after an input-lock wait", async () => {
  // what_bug_this_catches: carrying the pre-wait version into a held supply read.
  const f = fixture(); f.waitHook = () => { f.input = 5; };
  await assert.rejects(f.repo.transaction(async tx => { await f.locked(tx); await f.repo.readSupply(tx, scope); }), PublicationVersionConflict);
  assert.equal(f.heldReads, 0);
});

test("reject foreign scope and unregistered transaction", async () => {
  // what_bug_this_catches: borrowing held flags from another ward/occurrence/transaction.
  const f = fixture();
  await f.repo.transaction(async tx => {
    await f.locked(tx);
    await assert.rejects(f.repo.readSupply(tx, { ...scope, occurrenceId: "foreign" }), PublicationUnavailable);
    await assert.rejects(f.repo.readSupply({ query: tx.query }, scope), PublicationUnavailable);
  });
  assert.equal(f.heldReads, 0);
});

test("capability refuses foreign Tx/scope/version and expires when read finishes", async () => {
  // what_bug_this_catches: leaked capability reuse or structural cloning authorizing another read.
  const f = fixture();
  f.heldHook = async (tx, s, a) => {
    await assert.rejects(a.assertCurrent({ query: tx.query }, s), PublicationUnavailable);
    await assert.rejects(a.assertCurrent(tx, { ...s, tenantId: "foreign" }), PublicationUnavailable);
    await assert.rejects(a.assertCurrent(tx, { ...s, inputVersion: "5" }), PublicationUnavailable);
  };
  await f.repo.transaction(async tx => {
    await f.locked(tx); await f.repo.readSupply(tx, scope);
    await assert.rejects(f.access.assertCurrent(tx, scope), PublicationUnavailable);
  });
  assert.equal(f.heldReads, 1);
  await assert.rejects(f.access.assertCurrent(f.txSeen, scope), PublicationUnavailable);
});

test("re-read versions and authority after held adapter returns", async () => {
  // what_bug_this_catches: returning supply after post-wait progress changed during the adapter read.
  const f = fixture(); f.heldHook = async () => { f.progress = 3; };
  await assert.rejects(f.repo.transaction(async tx => { await f.locked(tx); await f.repo.readSupply(tx, scope); }), PublicationVersionConflict);
  assert.equal(f.heldReads, 1);
});

test("missing canonical authority adapter is unavailable before any row lock", async () => {
  // what_bug_this_catches: a currentPurpose DTO alone being promoted to lock evidence.
  const f = fixture(); delete f.deps.lockPublicationAuthority;
  await assert.rejects(f.repo.transaction(async tx => { await f.locked(tx); }), PublicationUnavailable);
  assert.equal(f.calls.some(s => s.includes("FOR UPDATE")), false);
});

test("revoked current authority after supply is refused", async () => {
  // what_bug_this_catches: an old currentPurpose result surviving revocation while a held read awaits.
  const f = fixture(); f.heldHook = async () => { f.allowed = false; };
  await assert.rejects(f.repo.transaction(async tx => { await f.locked(tx); await f.repo.readSupply(tx, scope); }), PublicationUnavailable);
});


test("rebound authority cannot borrow a prior occurrence's completed locks", async () => {
  // what_bug_this_catches: private lock flags outliving their original scope.
  const f = fixture();
  await f.repo.transaction(async tx => {
    await f.locked(tx);
    const other = { ...key, occurrenceId: "another-occurrence" };
    assert.equal(await f.repo.authorized(tx, other, "leader", "publish"), true);
    await assert.rejects(f.repo.readSupply(tx, { ...scope, ...other }), PublicationUnavailable);
  });
  assert.equal(f.heldReads, 0);
});

test("missing or mismatched canonical authority result cannot open a held path", async () => {
  // what_bug_this_catches: a mutex DTO for a different authority revision being accepted.
  const f = fixture();
  f.deps.lockPublicationAuthority = async (_tx, k, actorId, mode) =>
    ({ ...k, actorId, purpose: "publish", mode, authorityRevision: "stale-authority" });
  await assert.rejects(f.repo.transaction(async tx => { await f.locked(tx); }), PublicationUnavailable);
  assert.equal(f.calls.some(s => s.includes("FOR UPDATE")), false);
});

test("held adapter foreign snapshot is refused even after live capability verification", async () => {
  // what_bug_this_catches: a real held callback returning another occurrence's snapshot.
  const f = fixture();
  f.deps.heldSupply = { async yesOffersForHeldPublication(s, tx, a) {
    await a.assertCurrent(tx, s);
    return { ok: true, snapshot: { scope: { ...s, occurrenceId: "foreign" }, yesOffers: [] } };
  } };
  await assert.rejects(f.repo.transaction(async tx => { await f.locked(tx); await f.repo.readSupply(tx, scope); }), PublicationVersionConflict);
  assert.equal(f.snapshotReads, 0);
});

test("held adapter's explicit unavailable result remains unavailable without snapshot fallback", async () => {
  // what_bug_this_catches: a failed current-reader silently falling back to historical preparation.
  const f = fixture();
  f.deps.heldSupply = { async yesOffersForHeldPublication() { return { ok: false, reason: "current_facts_unavailable" }; } };
  await f.repo.transaction(async tx => { await f.locked(tx); assert.equal(await f.repo.readSupply(tx, scope), null); });
  assert.equal(f.snapshotReads, 0);
});

test("pending failed resource locks revoke an already-issued read capability", async () => {
  // what_bug_this_catches: capability success while another lock operation is pending/fails.
  const f = fixture();
  f.heldHook = async (tx, s, a) => {
    f.failLock = "seats:resource:";
    await assert.rejects(f.repo.lockResources(tx, [{ kind: "driver", id: "synthetic-driver" }]));
    await assert.rejects(a.assertCurrent(tx, s), PublicationUnavailable);
  };
  await assert.rejects(f.repo.transaction(async tx => { await f.locked(tx); await f.repo.readSupply(tx, scope); }), PublicationUnavailable);
});


test("an input lock completion cannot populate a rebound transaction's private flags", async () => {
  // what_bug_this_catches: a pending old-scope lock marking the new scope held after its await.
  const f = fixture();
  await f.repo.transaction(async tx => {
    await f.repo.authorized(tx, key, "leader", "publish"); await f.repo.lockOccurrence(tx, key);
    const other = { ...key, occurrenceId: "rebound-during-wait" };
    f.waitHook = async () => {
      f.waitHook = undefined;
      assert.equal(await f.repo.authorized(tx, other, "leader", "publish"), true);
      await f.repo.lockOccurrence(tx, other);
    };
    await assert.rejects(f.repo.lockInputs(tx, key), PublicationUnavailable);
    await assert.rejects(f.repo.readSupply(tx, { ...scope, ...other }), PublicationUnavailable);
  });
  assert.equal(f.heldReads, 0);
});


for (const phase of ["authority", "purpose"] as const) test(`F1: stale auth A at ${phase} await cannot borrow B locks or overwrite current B binding`, async () => {
  // what_bug_this_catches: the saved previous A grant preserving flags acquired by B during an await.
  const f = fixture();
  await f.repo.transaction(async tx => {
    await f.repo.authorized(tx, key, "leader", "publish");
    const original = f.deps.lockPublicationAuthority!;
    let resume!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    let first = true;
    const pauseOnce = async () => { if (first) { first = false; entered(); await gate; } };
    if (phase === "authority") f.deps.lockPublicationAuthority = async (...args) => { await pauseOnce(); return original(...args); };
    else {
      const purpose = f.deps.currentPurpose;
      f.deps.currentPurpose = async (...args) => { await pauseOnce(); return purpose(...args); };
    }
    const staleA = f.repo.authorized(tx, key, "leader", "publish");
    await waiting;
    const other = { ...key, occurrenceId: "B-with-actual-locks" };
    assert.equal(await f.repo.authorized(tx, other, "leader", "publish"), true);
    await f.repo.lockOccurrence(tx, other); await f.repo.lockInputs(tx, other);
    resume(); await assert.rejects(staleA, PublicationUnavailable);
    assert.deepEqual(f.bindings.filter(b => b.sql.includes("SELECT occurrence_id") || b.sql.includes("SELECT offer_id"))
      .map(b => b.params[1]), [other.occurrenceId, other.occurrenceId]);
    await assert.rejects(f.repo.readSupply(tx, scope), PublicationUnavailable);
    assert.ok(await f.repo.readSupply(tx, { ...scope, ...other }), "obsolete A must preserve the genuine B binding");
  });
  assert.equal(f.heldReads, 1);
});

test("F2: caller input key mutation cannot mix advisory A and request/offer B locks", async () => {
  // what_bug_this_catches: using the same mutable caller object again after the advisory await.
  const f = fixture();
  await f.repo.transaction(async tx => {
    await f.repo.authorized(tx, key, "leader", "publish"); await f.repo.lockOccurrence(tx, key);
    const mutable = { ...key };
    f.waitHook = () => { f.waitHook = undefined; mutable.occurrenceId = "B-row-locks-only"; };
    await f.repo.lockInputs(tx, mutable);
    assert.equal(mutable.occurrenceId, "B-row-locks-only", "the adversarial mutation actually ran");
    assert.deepEqual(f.bindings.filter(b => b.sql.includes("seats:occ-input:") || b.sql.includes("SELECT request_id")
      || b.sql.includes("SELECT offer_id")).map(b => b.params), [[key.tenantId, key.occurrenceId],
        [key.tenantId, key.occurrenceId], [key.tenantId, key.occurrenceId]]);
    assert.ok(await f.repo.readSupply(tx, scope), "captured A/advisory A/rows A permits only original A");
    await assert.rejects(f.repo.readSupply(tx, { ...scope, occurrenceId: mutable.occurrenceId }), PublicationUnavailable);
  });
});

test("F2 resource keys are copied before the first resource lock wait", async () => {
  // what_bug_this_catches: a later resource object mutation changing the sorted resource guard set mid-await.
  const f = fixture();
  await f.repo.transaction(async tx => {
    await f.locked(tx);
    const resources = [{ kind: "driver" as const, id: "original-driver" }, { kind: "vehicle" as const, id: "original-car" }];
    f.waitHook = () => { f.waitHook = undefined; resources[1]!.id = "mutated-car"; };
    await f.repo.lockResources(tx, resources);
    assert.equal(resources[1]!.id, "mutated-car");
    assert.deepEqual(f.bindings.filter(b => b.sql.includes("seats:resource:")).map(b => b.params),
      [["driver", "original-driver"], ["vehicle", "original-car"]]);
  });
});

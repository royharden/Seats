import assert from "node:assert/strict";
import { test } from "node:test";
import { createEventAudienceSelection, type AudienceSelectionTx, type CurrentPurposeAuthorizer } from "./event-audience-selection.ts";
const tenant = "00000000-0000-4000-8000-000000000001", person = "00000000-0000-4000-8000-000000000002";
const identity = { userId: "00000000-0000-4000-8000-000000000003", sessionId: "00000000-0000-4000-8000-000000000004" };
const grant = () => ({ ok: true as const, actor: { tenantId: tenant, actorId: person }, grant: { authorityRevision: "current-stored-authority" } });
const row = () => ({ tenant_id: tenant, person_id: person, given_name: "Synthetic teen", membership_revision: "12", profile_revision: 3 });
function fixture(rows = [row()]) {
  const calls: string[] = [];
  const tx: AudienceSelectionTx = { async query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
    calls.push("rows"); assert.match(sql, /m\.person_id=ANY\(\$2::uuid\[\]\)/); assert.match(sql, /p\.account_state='claimed'/);
    assert.match(sql, /'member'=ANY\(m\.capabilities\)/); assert.match(sql, /current_setting\('seats.tenant_id'/);
    assert.doesNotMatch(sql, /birth|adult|guardian|phone|address|FOR UPDATE/i); assert.deepEqual(params, [tenant, [person]]);
    return rows as unknown as T[];
  } };
  const authorize: CurrentPurposeAuthorizer = async (actualTx, actualIdentity, scope) => {
    assert.equal(actualTx, tx); assert.deepEqual(actualIdentity, identity); assert.deepEqual(scope, { tenantId: tenant, purpose: "create-event" });
    calls.push("canonical-authority-mutex"); return grant();
  };
  return { tx, authorize, calls };
}
test("current canonical authority precedes rows and is rechecked before minimal disclosure", async () => {
  const f = fixture(); const result = await createEventAudienceSelection(identity, f.authorize)(f.tx, tenant, [person]);
  assert.deepEqual(f.calls, ["canonical-authority-mutex", "rows", "canonical-authority-mutex"]);
  assert.equal(result.status, "ready"); if (result.status !== "ready") throw Error("ready expected");
  assert.deepEqual(result.value.people, [{ personId: person, label: "Synthetic teen" }]); assert.match(result.value.revision, /^[a-f0-9]{64}$/);
});
test("denied or foreign current authority produces no people query", async () => {
  for (const value of [{ ok: false as const }, { ...grant(), actor: { actorId: person, tenantId: identity.userId } }]) {
    const f = fixture(); const result = await createEventAudienceSelection(identity, async () => value)(f.tx, tenant, [person]);
    assert.deepEqual(result, { status: "denied" }); assert.deepEqual(f.calls, []);
  }
});
test("revocation or authority revision movement during read discloses no data", async () => {
  for (const final of [{ ok: false as const }, { ...grant(), grant: { authorityRevision: "changed" } }]) {
    const f = fixture(); let count = 0;
    assert.deepEqual(await createEventAudienceSelection(identity, async () => ++count === 1 ? grant() : final)(f.tx, tenant, [person]), { status: "denied" });
  }
});
test("missing/foreign/unclaimed-filtered/duplicate/unversioned rows fail closed", async () => {
  for (const rows of [[], [{ ...row(), tenant_id: identity.userId }], [row(), row()], [{ ...row(), membership_revision: "" }], [{ ...row(), profile_revision: 0 }]]) {
    const f = fixture(rows); assert.deepEqual(await createEventAudienceSelection(identity, f.authorize)(f.tx, tenant, [person]), { status: "stale" });
  }
});
test("empty explicit candidate set never falls back to directory or silently selects anybody", async () => {
  const f = fixture(); const result = await createEventAudienceSelection(identity, f.authorize)(f.tx, tenant, []);
  assert.equal(result.status, "ready"); if (result.status === "ready") assert.deepEqual(result.value.people, []);
  assert.deepEqual(f.calls, ["canonical-authority-mutex", "canonical-authority-mutex"]);
});
test("invalid/duplicate input and missing canonical dependency cannot request a roster", async () => {
  const f = fixture(); for (const ids of [[person, person], ["bad-id"]]) {
    assert.deepEqual(await createEventAudienceSelection(identity, f.authorize)(f.tx, tenant, ids), { status: "denied" });
  }
  assert.deepEqual(f.calls, []); assert.throws(() => createEventAudienceSelection({ ...identity, sessionId: "" }, f.authorize));
});
test("stable selection revision binds stored profile and membership revisions", async () => {
  const revisions = [];
  for (const value of [row(), row(), { ...row(), profile_revision: 4 }, { ...row(), membership_revision: "13" }]) {
    const f = fixture([value]); const result = await createEventAudienceSelection(identity, f.authorize)(f.tx, tenant, [person]);
    assert.equal(result.status, "ready"); if (result.status === "ready") revisions.push(result.value.revision);
  }
  assert.equal(revisions[0], revisions[1]); assert.notEqual(revisions[0], revisions[2]); assert.notEqual(revisions[0], revisions[3]);
});
test("query failure returns an unavailable state without retained personal fields", async () => {
  const tx: AudienceSelectionTx = { query: async () => { throw Error("private query text"); } };
  assert.deepEqual(await createEventAudienceSelection(identity, async () => grant())(tx, tenant, [person]), { status: "error" });
});
test("caller mutation during current-authority wait cannot widen explicit candidate IDs", async () => {
  const f = fixture(), ids = [person]; let unblock!: () => void, count = 0;
  const authorize: CurrentPurposeAuthorizer = async (...args) => {
    if (++count === 1) await new Promise<void>(resolve => { unblock = resolve; });
    return f.authorize(...args);
  };
  const promise = createEventAudienceSelection(identity, authorize)(f.tx, tenant, ids);
  ids[0] = identity.userId; unblock(); const result = await promise;
  assert.equal(result.status, "ready"); if (result.status === "ready") assert.equal(result.value.people[0]!.personId, person);
});

const batchIds = (count: number) => Array.from({ length: count }, (_, index) => `00000000-0000-4000-8000-${(index + 10).toString(16).padStart(12, "0")}`);
test("batch maximum200 is accepted with exact explicit IDs and current authorization", async () => {
  const ids = batchIds(200); let queries = 0, authorizations = 0;
  const tx: AudienceSelectionTx = { async query<T extends Record<string, unknown>>(_sql: string, params?: readonly unknown[]) {
    queries++; assert.deepEqual(params, [tenant, ids]);
    return ids.map(id => ({ ...row(), person_id: id })) as unknown as T[];
  } };
  const result = await createEventAudienceSelection(identity, async () => { authorizations++; return grant(); })(tx, tenant, ids);
  assert.equal(result.status, "ready"); if (result.status === "ready") assert.equal(result.value.people.length, 200);
  assert.equal(queries, 1); assert.equal(authorizations, 2);
});
test("batch maximum+1 rejects raw201 before validation iteration, authorization or query", async () => {
  let calls = 0;
  const tx: AudienceSelectionTx = { query: async () => { calls++; throw Error("must not query"); } };
  const load = createEventAudienceSelection(identity, async () => { calls++; return grant(); });
  for (const original of [batchIds(201), Array<string>(201).fill(person)]) {
    const ids = new Proxy(original, { get(target, key, receiver) {
      if (["some", "map", "sort", Symbol.iterator].includes(key)) throw Error("oversized list must not be traversed");
      return Reflect.get(target, key, receiver);
    } });
    assert.deepEqual(await load(tx, tenant, ids), { status: "denied" });
  }
  assert.equal(calls, 0);
});

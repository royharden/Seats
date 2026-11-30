/**
 * RD-2d: a join applicant who lost the page (and the status token) finds their own request again by
 * proving the same phone (migration 0041, `seats_people_own_join`). Real PostgreSQL as seats_app,
 * scratch database from the people harness. Requests are made, decided and accepted through the
 * domain functions; the owner connection only seeds identities and reads back.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { decideJoinRequest, must, setJoinCode, submitJoinCode } from "@seats/people";
import { OTHER_WARD, RIVERSIDE, anonymous, asActor, openHarness, ownerRows, seedMember, signedInIdentity, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { joinFromApprovedRequest, ownJoinRequest } from "../src/index.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
let h: Harness;
let riverside: AuthorizedContext;
let lakeside: AuthorizedContext;

before(async () => {
  h = await openHarness();
  riverside = await seedMember(h, { givenName: "Lena", birthDate: "1975-01-01", phone: "+15550900001", capabilities: ["member", "super-leader"] });
  lakeside = await seedMember(h, { givenName: "Lars", birthDate: "1975-01-01", phone: "+15550900002", capabilities: ["member", "super-leader"], tenantId: OTHER_WARD });
  must(await asActor(h, riverside, tx => setJoinCode(tx, riverside, clock, "RIVER-2026")));
  must(await asActor(h, lakeside, tx => setJoinCode(tx, lakeside, clock, "LAKES-2026")));
});
after(async () => { await h?.close(); });

let originCounter = 0;
async function ask(code: string, givenName: string, phone: string, at = clock) {
  // A distinct origin per request keeps the per-origin limit out of the way; it is not what is tested.
  return must(await anonymous(h, tx => submitJoinCode(tx, at, { code, givenName, birthDate: "1990-05-05", phone, origin: `test-${++originCounter}` })));
}
async function requestIdFor(phone: string, tenantId: string): Promise<string> {
  const rows = await ownerRows<{ id: string }>(h, "SELECT request_id::text AS id FROM join_request WHERE phone = $1 AND tenant_id = $2::uuid ORDER BY created_at DESC LIMIT 1", [phone, tenantId]);
  return rows[0]?.id ?? "";
}
const decide = (leader: AuthorizedContext, requestId: string, approve: boolean) =>
  asActor(h, leader, tx => decideJoinRequest(tx, leader, clock, requestId, approve));
const own = (authUserId: string) => anonymous(h, tx => ownJoinRequest(tx, { authUserId }));
const roles = { rider: true, driver: false };

test("a verified own number finds its waiting, then approved request; a token-free accept joins and closes it", async () => {
  const phone = "+15550900101";
  await ask("RIVER-2026", "Nora", phone);
  const nora = await signedInIdentity(h, phone);
  assert.equal((await own(nora.authUserId)).state, "waiting");
  // Waiting cannot be accepted without a token.
  assert.equal((await anonymous(h, tx => joinFromApprovedRequest(tx, nora, clock, { roles }))).ok, false);
  must(await decide(riverside, await requestIdFor(phone, RIVERSIDE), true));
  assert.equal((await own(nora.authUserId)).state, "approved");
  const joined = must(await anonymous(h, tx => joinFromApprovedRequest(tx, nora, clock, { roles })));
  assert.equal(joined.tenantId, RIVERSIDE);
  assert.deepEqual(await ownerRows(h, "SELECT state, person_id::text = $2 AS mine FROM join_request WHERE phone = $1", [phone, joined.personId]),
    [{ state: "accepted", mine: true }]);
  assert.deepEqual(await ownerRows(h, "SELECT capabilities FROM membership WHERE tenant_id = $1::uuid AND person_id = $2::uuid", [RIVERSIDE, joined.personId]),
    [{ capabilities: ["member"] }]);
  assert.deepEqual(await ownerRows(h, "SELECT rider, driver FROM role_choice WHERE tenant_id = $1::uuid AND person_id = $2::uuid", [RIVERSIDE, joined.personId]),
    [{ rider: true, driver: false }]);
  // Accepted: nothing open remains, and a second token-free accept does nothing.
  assert.equal((await own(nora.authUserId)).state, "none");
  assert.equal((await anonymous(h, tx => joinFromApprovedRequest(tx, nora, clock, { roles }))).ok, false);
  assert.deepEqual(await ownerRows(h, "SELECT count(*)::int AS n FROM membership WHERE person_id = $1::uuid", [joined.personId]), [{ n: 1 }]);
});

test("an unverified number, another identity's number and a declined request give no row", async () => {
  const phone = "+15550900102";
  await ask("RIVER-2026", "Omar", phone);
  // The same number on an identity that has not proven it.
  const unverified = (await ownerRows<{ id: string }>(h,
    `INSERT INTO identity_user (id, name, email, email_verified, created_at, updated_at, phone_number, phone_number_verified)
     VALUES (gen_random_uuid(), 'unverified', gen_random_uuid()::text || '@phone.seats.invalid', false, now(), now(), $1, false)
     RETURNING id::text`, [phone]))[0]!.id;
  assert.equal((await own(unverified)).state, "none");
  assert.equal((await anonymous(h, tx => joinFromApprovedRequest(tx, { authUserId: unverified }, clock, { roles }))).ok, false);
  // Someone else, signed in with their own verified number, learns nothing about Omar's request.
  const stranger = await signedInIdentity(h, "+15550900199");
  assert.equal((await own(stranger.authUserId)).state, "none");
  // Declined: no row for the rightful owner either.
  await ownerRows(h, "UPDATE identity_user SET phone_number_verified = true WHERE id = $1::uuid", [unverified]);
  assert.equal((await own(unverified)).state, "waiting");
  must(await decide(riverside, await requestIdFor(phone, RIVERSIDE), false));
  assert.equal((await own(unverified)).state, "none");
});

test("an approval in one ward is not hidden by a newer waiting request in another ward", async () => {
  const phone = "+15550900103";
  await ask("RIVER-2026", "Pia", phone, fixedClock("2026-10-08T15:00:00.000Z"));
  must(await decide(riverside, await requestIdFor(phone, RIVERSIDE), true));
  await ask("LAKES-2026", "Pia", phone, fixedClock("2026-10-08T16:00:00.000Z"));
  const pia = await signedInIdentity(h, phone);
  assert.equal((await own(pia.authUserId)).state, "approved");
  const joined = must(await anonymous(h, tx => joinFromApprovedRequest(tx, pia, clock, { roles })));
  assert.equal(joined.tenantId, RIVERSIDE, "the approved ward is the one joined");
  // The other ward's request is still waiting for its own leader.
  assert.equal((await own(pia.authUserId)).state, "waiting");
  assert.deepEqual(await ownerRows(h, "SELECT tenant_id::text AS t, state FROM join_request WHERE phone = $1 ORDER BY created_at", [phone]),
    [{ t: RIVERSIDE, state: "accepted" }, { t: OTHER_WARD, state: "waiting" }]);
});

test("only seats_app may execute the reader; it is a definer function with a fixed search path", async () => {
  const rows = await ownerRows<{ app: boolean; worker: boolean; pub: boolean; definer: boolean; config: string[] }>(h,
    `SELECT has_function_privilege('seats_app', 'seats_people_own_join(uuid)', 'EXECUTE') AS app,
            has_function_privilege('seats_worker', 'seats_people_own_join(uuid)', 'EXECUTE') AS worker,
            EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                    WHERE p.oid = 'seats_people_own_join(uuid)'::regprocedure AND a.grantee = 0) AS pub,
            p.prosecdef AS definer, p.proconfig AS config
     FROM pg_proc p WHERE p.oid = 'seats_people_own_join(uuid)'::regprocedure`);
  assert.deepEqual(rows, [{ app: true, worker: false, pub: false, definer: true, config: ["search_path=public, pg_temp"] }]);
});

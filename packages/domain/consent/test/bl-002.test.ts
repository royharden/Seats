/**
 * BL-002 v1 domain contract checks (A2–A5, G1, G2; A1 is in @seats/auth) on real PostgreSQL as
 * seats_app under RLS. Fixture: Rafael Souza and Carla Mendes; Lia (11), Rafael's daughter; Carla
 * Mendes-Lima, a similarly named member; leader Sam Park. A1–A3 on Thursday 2026-10-08, A4–A5 on
 * Saturday 2026-10-10. Fictional data only.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  acceptHouseholdLink,
  addHouseholdPerson,
  answerGuardianProposal,
  answerIdentityLink,
  confirmIdentityLink,
  detectDuplicates,
  leaveHousehold,
  mayManage,
  mayRequestFor,
  must,
  offerHouseholdLink,
  parentRecord,
  proposeGuardian,
  proposeIdentityLink,
  saveLanguages,
  shareHousehold,
  loadProfile,
  undoIdentityLink,
  updateFacts,
} from "@seats/people";
import { asActor, openHarness, ownerRows, seedConsent, seedMember, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { correctRecordNumber, planNotices, recordVerbalOk } from "../src/index.ts";

const thursday = fixedClock("2026-10-08T15:00:00.000Z");
const saturday = fixedClock("2026-10-10T14:00:00.000Z");
const THURSDAY = "2026-10-08";
const SATURDAY = "2026-10-10";
const SUNDAY = "2026-10-11";

let h: Harness;
let rafael: AuthorizedContext;
let carla: AuthorizedContext;
let lookalike: AuthorizedContext;
let sam: AuthorizedContext;
let lia = "";

async function rowsAbout(personId: string): Promise<Record<string, number>> {
  const tables = ["contact_point", "text_consent", "consent_event", "account_notice", "guardian_link", "spoken_language", "role_choice"];
  const out: Record<string, number> = {};
  for (const table of tables) {
    const column = table === "guardian_link" ? "adult_id" : "person_id";
    out[table] = (await ownerRows<{ n: number }>(h, `SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1::uuid`, [personId]))[0]?.n ?? -1;
  }
  out.outbox = (await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM domain_outbox WHERE payload::text LIKE $1", [`%${personId}%`]))[0]?.n ?? -1;
  return out;
}

before(async () => {
  h = await openHarness();
  rafael = await seedMember(h, { givenName: "Rafael", birthDate: "1984-01-20", sex: "male", phone: "+15550102001", messageLanguage: "pt-BR" });
  sam = await seedMember(h, { givenName: "Sam", birthDate: "1970-07-07", sex: "male", capabilities: ["member", "super-leader"] });
  lookalike = await seedMember(h, { givenName: "Carla", birthDate: "1991-11-11", sex: "female", phone: "+15550102099" });
  lia = must(
    await asActor(h, rafael, (tx) =>
      addHouseholdPerson(tx, rafael, thursday, { givenName: "Lia", birthDate: "2015-05-05", sex: "female", carSeatNeed: "none", iAmParentOrGuardian: true }, THURSDAY),
    ),
  ).personId;
});

after(async () => {
  await h.close();
});

test("BL-002.A2 a duplicate is merged only after Carla accepts and Rafael confirms; sign-in and consent are not replaced; it can be undone", async () => {
  const record = must(
    await asActor(h, rafael, (tx) =>
      addHouseholdPerson(tx, rafael, thursday, { givenName: "Carla", birthDate: "1986-03-03", sex: "female", carSeatNeed: "none" }, THURSDAY),
    ),
  ).personId;
  await ownerRows(
    h,
    `INSERT INTO text_consent (tenant_id, person_id, phone, state, route, recorded_by, recorded_at)
     VALUES ($1::uuid, $2::uuid, '+15550102777', 'given', 'verbal', $3::uuid, '2026-10-02T12:00:00Z')`,
    [rafael.tenantId, record, sam.actorId],
  );
  carla = await seedMember(h, { givenName: "Carla", birthDate: "1986-03-03", sex: "female", phone: "+15550102002", messageLanguage: "pt-BR" });
  await seedConsent(h, carla.actorId, "+15550102002");
  const links = await asActor(h, carla, (tx) => detectDuplicates(tx, carla.tenantId, thursday, carla.actorId, THURSDAY));
  assert.equal(links.length, 1, "Carla Mendes-Lima (another birth date) is not a candidate");
  const linkId = links[0] ?? "";
  const asked = await ownerRows<{ person_id: string }>(h, "SELECT person_id::text FROM account_notice WHERE kind = 'link-candidate' ORDER BY person_id", []);
  assert.deepEqual(asked.map((row) => row.person_id).sort(), [carla.actorId, rafael.actorId].sort(), "both are asked; nobody else");
  const early = await asActor(h, rafael, (tx) => confirmIdentityLink(tx, rafael, thursday, linkId, THURSDAY));
  assert.equal(early.ok, false, "no merge before Carla accepts");
  const notHers = await asActor(h, rafael, (tx) => answerIdentityLink(tx, rafael, thursday, linkId, true));
  assert.equal(notHers.ok, false, "Rafael cannot accept for her");
  must(await asActor(h, carla, (tx) => answerIdentityLink(tx, carla, thursday, linkId, true)));
  const selfConfirm = await asActor(h, carla, (tx) => confirmIdentityLink(tx, carla, thursday, linkId, THURSDAY));
  assert.equal(selfConfirm.ok, false, "someone else confirms");
  const signInBefore = await ownerRows(h, "SELECT value, state, sign_in FROM contact_point WHERE person_id = $1::uuid ORDER BY value", [carla.actorId]);
  const consentBefore = await ownerRows(h, "SELECT phone, state, route FROM text_consent WHERE person_id = $1::uuid ORDER BY phone", [carla.actorId]);
  assert.equal(must(await asActor(h, rafael, (tx) => confirmIdentityLink(tx, rafael, thursday, linkId, THURSDAY))), "merged");
  assert.deepEqual(await ownerRows(h, "SELECT value, state, sign_in FROM contact_point WHERE person_id = $1::uuid ORDER BY value", [carla.actorId]), signInBefore);
  assert.deepEqual(await ownerRows(h, "SELECT phone, state, route FROM text_consent WHERE person_id = $1::uuid ORDER BY phone", [carla.actorId]), consentBefore, "the record's verbal consent is not copied");
  assert.equal((await ownerRows<{ account_state: string }>(h, "SELECT account_state FROM people_profile WHERE person_id = $1::uuid", [record]))[0]?.account_state, "merged");
  assert.equal(await asActor(h, rafael, (tx) => shareHousehold(tx, rafael.actorId, carla.actorId)), true);
  assert.equal(must(await asActor(h, rafael, (tx) => undoIdentityLink(tx, rafael, thursday, linkId, THURSDAY))), "undone");
  assert.equal((await ownerRows<{ account_state: string }>(h, "SELECT account_state FROM people_profile WHERE person_id = $1::uuid", [record]))[0]?.account_state, "record");
  assert.equal(await asActor(h, rafael, (tx) => shareHousehold(tx, rafael.actorId, carla.actorId)), false, "the mistaken link is undone");
  assert.equal(await asActor(h, rafael, (tx) => shareHousehold(tx, rafael.actorId, record)), true);
});

test("BL-002.A4 established adults form one household from the chosen Saturday; logins and consent untouched; the lookalike is never told; Lia is not assumed Carla's", async () => {
  const before = await rowsAbout(carla.actorId);
  const lookalikeBefore = await rowsAbout(lookalike.actorId);
  const offer = must(await asActor(h, rafael, (tx) => offerHouseholdLink(tx, rafael, saturday, { startsOn: SATURDAY })));
  const byLookalike = await asActor(h, lookalike, (tx) => acceptHouseholdLink(tx, lookalike, saturday, { token: "not-the-token" }));
  assert.equal(byLookalike.ok, false);
  const joined = must(await asActor(h, carla, (tx) => acceptHouseholdLink(tx, carla, saturday, { token: offer.token })));
  assert.equal(joined.startsOn, SATURDAY);
  const membership = await ownerRows<{ joined_on: string }>(
    h,
    "SELECT joined_on::text FROM household_member WHERE person_id = $1::uuid AND left_on IS NULL",
    [carla.actorId],
  );
  assert.deepEqual(membership, [{ joined_on: SATURDAY }]);
  assert.deepEqual(await rowsAbout(carla.actorId), before, "her contacts, consent, notices and outbox are unchanged");
  assert.deepEqual(await rowsAbout(lookalike.actorId), lookalikeBefore, "Carla Mendes-Lima is never shown or told");
  const reused = await asActor(h, lookalike, (tx) => acceptHouseholdLink(tx, lookalike, saturday, { token: offer.token }));
  assert.equal(reused.ok, false, "one-time link");
  assert.equal(await asActor(h, carla, (tx) => parentRecord(tx, carla.actorId, lia, SUNDAY)), "missing fact");
  const proposal = must(await asActor(h, rafael, (tx) => proposeGuardian(tx, rafael, saturday, { minorId: lia, adultId: carla.actorId, on: SATURDAY })));
  must(await asActor(h, carla, (tx) => answerGuardianProposal(tx, carla, saturday, proposal, true)));
  assert.equal(await asActor(h, carla, (tx) => parentRecord(tx, carla.actorId, lia, SUNDAY)), "recorded");
});

test("BL-002.A3 Rafael cannot change Carla's phone, consent or preferences, and can still request rides for the household", async () => {
  const phone = await asActor(h, rafael, (tx) => correctRecordNumber(tx, rafael, thursday, { personId: carla.actorId, phone: "+15550102003", misdelivered: false }));
  assert.equal(phone.ok, false);
  const consent = await asActor(h, rafael, (tx) => recordVerbalOk(tx, rafael, thursday, { personId: carla.actorId, phone: "+15550102002" }));
  assert.equal(consent.ok ? "" : consent.family, "forbidden");
  const language = await asActor(h, rafael, (tx) => saveLanguages(tx, rafael, thursday, carla.actorId, { messageLanguage: "en", spoken: [] }));
  assert.equal(language.ok ? "" : language.message, "That person is not available.");
  const revision = (await asActor(h, rafael, (tx) => loadProfile(tx, carla.actorId)))?.revision ?? 0;
  const facts = await asActor(h, rafael, (tx) => updateFacts(tx, rafael, thursday, carla.actorId, revision, { sex: null }));
  assert.equal(facts.ok, false);
  const profile = await asActor(h, rafael, (tx) => loadProfile(tx, carla.actorId));
  assert.equal(profile?.messageLanguage, "pt-BR");
  assert.equal(await asActor(h, rafael, (tx) => mayRequestFor(tx, rafael, carla.actorId, SATURDAY)), true);
  assert.equal(await asActor(h, rafael, (tx) => mayRequestFor(tx, rafael, lia, SATURDAY)), true);
});

test("BL-002.A5 (WP-02 part) forming a household copies nothing about a person; the self-block itself is WP-10's", async () => {
  const solo = await seedMember(h, { givenName: "Ines", birthDate: "1988-08-08", sex: "female", phone: "+15550102050" });
  const partner = await seedMember(h, { givenName: "Joao", birthDate: "1987-07-07", sex: "male", phone: "+15550102051" });
  const fixtureUrl = new URL(h.ownerUrl);
  fixtureUrl.searchParams.set("options", `-c seats.tenant_id=${solo.tenantId}`);
  await ownerRows({ ...h, ownerUrl: fixtureUrl.href }, `WITH fixture AS (
    INSERT INTO person_block (tenant_id,block_id,source_ref,revoked_at)
    VALUES ($1,gen_random_uuid(),'historical consent fixture',$4) RETURNING tenant_id,block_id
  ) INSERT INTO person_block_endpoint (tenant_id,block_id,side,person_id)
    SELECT tenant_id,block_id,side,person_id FROM fixture CROSS JOIN
    (VALUES ('left',$2::uuid),('right',$3::uuid)) AS endpoints(side,person_id)`,
    [solo.tenantId, solo.actorId, partner.actorId, saturday.now().toISOString()]);
  const blocks = async () => ({
    records: await ownerRows(h, "SELECT * FROM person_block WHERE tenant_id=$1 ORDER BY block_id", [solo.tenantId]),
    endpoints: await ownerRows(h, "SELECT * FROM person_block_endpoint WHERE tenant_id=$1 ORDER BY block_id,person_id", [solo.tenantId]),
  });
  const originalBlocks = await blocks();
  const before = [await rowsAbout(solo.actorId), await rowsAbout(partner.actorId)];
  const offer = must(await asActor(h, solo, (tx) => offerHouseholdLink(tx, solo, saturday, { startsOn: SATURDAY })));
  must(await asActor(h, partner, (tx) => acceptHouseholdLink(tx, partner, saturday, { token: offer.token })));
  assert.deepEqual([await rowsAbout(solo.actorId), await rowsAbout(partner.actorId)], before);
  assert.deepEqual(await blocks(), originalBlocks);
});

test("BL-002.G1 leaving keeps both accounts and memberships, hands shared requests back for reconfirmation, removes access and tells a leader without a reason", async () => {
  const left = must(await asActor(h, carla, (tx) => leaveHousehold(tx, carla, saturday, SATURDAY)));
  assert.equal(left.reconfirm[0], carla.actorId);
  assert.ok(left.reconfirm.includes(rafael.actorId), "each adult reconfirms; the A2 record adult still in the household is included too");
  assert.ok(!left.reconfirm.includes(lookalike.actorId));
  const memberships = await ownerRows(h, "SELECT person_id FROM membership WHERE person_id = ANY($1::uuid[])", [[carla.actorId, rafael.actorId]]);
  assert.equal(memberships.length, 2);
  const intents = await ownerRows<{ payload: { reconfirm: string[] } }>(h, "SELECT payload FROM domain_outbox WHERE intent = 'people.household-left'");
  assert.equal(intents.length, 1);
  const items = await ownerRows<{ kind: string; detail: Record<string, unknown>; subject_person_id: string | null }>(
    h,
    "SELECT kind, detail, subject_person_id::text FROM people_leader_item WHERE kind = 'household-separation'",
  );
  assert.equal(items.length, 1);
  assert.deepEqual(Object.keys(items[0]?.detail ?? {}), ["household_id"], "no reason and no person is recorded");
  assert.equal(await asActor(h, rafael, (tx) => shareHousehold(tx, rafael.actorId, carla.actorId)), false);
  assert.equal(await asActor(h, rafael, (tx) => mayRequestFor(tx, rafael, carla.actorId, SATURDAY)), false);
  const target = await asActor(h, rafael, (tx) => loadProfile(tx, carla.actorId));
  assert.equal(await asActor(h, rafael, (tx) => mayManage(tx, rafael, target ?? (undefined as never), SATURDAY)), false);
  const plan = await asActor(h, carla, (tx) => planNotices(tx, [carla.actorId], SUNDAY));
  assert.ok(!plan.some((entry) => entry.personId === rafael.actorId), "Rafael gets nothing about Carla's rides");
});

test("BL-002.G2 a leader and the parties separate a mistaken merge; consent is never copied; a non-party cannot ask", async () => {
  const marta = await seedMember(h, { givenName: "Marta", birthDate: "1979-09-09", sex: "female", phone: "+15550102060" });
  const record = must(
    await asActor(h, rafael, (tx) =>
      addHouseholdPerson(tx, rafael, thursday, { givenName: "Marta", birthDate: "1979-09-09", sex: "female", carSeatNeed: "none", phone: "+15550102061" }, THURSDAY),
    ),
  ).personId;
  await seedConsent(h, record, "+15550102061");
  const linkId = must(await asActor(h, sam, (tx) => proposeIdentityLink(tx, sam, thursday, { recordId: record, accountId: marta.actorId, on: THURSDAY })));
  must(await asActor(h, marta, (tx) => answerIdentityLink(tx, marta, thursday, linkId, true)));
  must(await asActor(h, rafael, (tx) => confirmIdentityLink(tx, rafael, thursday, linkId, THURSDAY)));
  const consentDuring = await ownerRows(h, "SELECT phone FROM text_consent WHERE person_id = $1::uuid", [marta.actorId]);
  assert.equal(consentDuring.length, 0, "the merge copied no consent to Marta");
  const stranger = await seedMember(h, { givenName: "Otto", birthDate: "1960-06-06", sex: "male" });
  const refused = await asActor(h, stranger, (tx) => undoIdentityLink(tx, stranger, thursday, linkId, THURSDAY));
  assert.equal(refused.ok ? "" : refused.family, "forbidden");
  assert.equal(must(await asActor(h, sam, (tx) => undoIdentityLink(tx, sam, thursday, linkId, THURSDAY))), "undone");
  const consentAfter = await ownerRows<{ person_id: string; phone: string }>(
    h,
    "SELECT person_id::text, phone FROM text_consent WHERE person_id = ANY($1::uuid[]) ORDER BY phone",
    [[marta.actorId, record]],
  );
  assert.deepEqual(consentAfter, [{ person_id: record, phone: "+15550102061" }], "nothing crossed in either direction");
  const history = await ownerRows<{ person_id: string }>(
    h,
    "SELECT person_id::text FROM household_member WHERE household_id = (SELECT household_id FROM household_member WHERE person_id = $1::uuid AND left_on IS NULL) ORDER BY person_id",
    [record],
  );
  assert.ok(history.some((row) => row.person_id === marta.actorId), "Marta's own period in the household stays attributed to her");
  assert.equal((await ownerRows(h, "SELECT 1 FROM household_member WHERE person_id = $1::uuid AND left_on IS NULL", [marta.actorId])).length, 0);
});

test("BL-002.A2/G2 undo window: allowed on day 29, refused on day 31; an undo restores the numbers the merge set aside", async () => {
  const setUp = async (name: string, phone: string, born: string) => {
    const record = must(
      await asActor(h, rafael, (tx) =>
        addHouseholdPerson(tx, rafael, thursday, { givenName: name, birthDate: born, sex: "female", carSeatNeed: "none", phone }, THURSDAY),
      ),
    ).personId;
    const account = await seedMember(h, { givenName: name, birthDate: born, sex: "female", phone: `${phone}9` });
    const linkId = must(await asActor(h, sam, (tx) => proposeIdentityLink(tx, sam, thursday, { recordId: record, accountId: account.actorId, on: THURSDAY })));
    must(await asActor(h, account, (tx) => answerIdentityLink(tx, account, thursday, linkId, true)));
    must(await asActor(h, rafael, (tx) => confirmIdentityLink(tx, rafael, thursday, linkId, THURSDAY)));
    return { record, linkId };
  };
  const early = await setUp("Nadia", "+1555010207", "1977-07-07");
  assert.deepEqual(await ownerRows(h, "SELECT state FROM contact_point WHERE person_id = $1::uuid", [early.record]), [{ state: "abandoned" }], "the merge set the number aside");
  const day29 = fixedClock("2026-11-06T15:00:00.000Z");
  assert.equal(must(await asActor(h, rafael, (tx) => undoIdentityLink(tx, rafael, day29, early.linkId, "2026-11-06"))), "undone");
  assert.deepEqual(await ownerRows(h, "SELECT state FROM contact_point WHERE person_id = $1::uuid", [early.record]), [{ state: "unverified" }], "review N1: restored exactly");
  const late = await setUp("Olivia", "+1555010208", "1976-06-06");
  const day31 = fixedClock("2026-11-08T15:00:00.000Z");
  const refused = await asActor(h, rafael, (tx) => undoIdentityLink(tx, rafael, day31, late.linkId, "2026-11-08"));
  assert.equal(refused.ok ? "" : refused.reason, "window");
  assert.deepEqual(await ownerRows(h, "SELECT account_state FROM people_profile WHERE person_id = $1::uuid", [late.record]), [{ account_state: "merged" }]);
});
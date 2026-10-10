/**
 * BL-005 v1 domain contract checks on real PostgreSQL as seats_app under RLS. Fixture: Thursday
 * 2026-10-08; assignments for Sunday 2026-10-11 publish Saturday 2026-10-10. Rafael Souza and Carla
 * Mendes; leader Sam Park; Beatriz Reyes and Nico (15). Outbox intents stand for the text sink:
 * no intent means no text. Delivery and the rendered sink conversation are WP-06's.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { addHouseholdPerson, attestParent, must, setGuardianNotices } from "@seats/people";
import { asActor, openHarness, ownerRows, seedConsent, seedHousehold, seedMember, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import {
  consentRecordFor,
  consentRoster,
  correctRecordNumber,
  disputeVerbalOk,
  enqueueAssignmentNotices,
  giveWebConsent,
  guardianNoticeLine,
  householdLine,
  planNotices,
  recordReplyYes,
  recordStop,
  recordVerbalOk,
  requestConsentPrompt,
  setHouseholdNotices,
  type PlannedRecipient,
} from "../src/index.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
const SATURDAY = fixedClock("2026-10-10T22:00:00.000Z");
const SUNDAY = "2026-10-11";

let h: Harness;
let rafael: AuthorizedContext;
let carla: AuthorizedContext;
let sam: AuthorizedContext;
let editor: AuthorizedContext;
let lia = "";

function entry(plan: PlannedRecipient[], personId: string, about: string): PlannedRecipient | undefined {
  return plan.find((item) => item.personId === personId && item.about === about);
}

async function intentsTo(phone: string): Promise<Array<{ intent: string; payload: Record<string, unknown> }>> {
  return ownerRows(h, "SELECT intent, payload FROM domain_outbox WHERE payload->>'phone' = $1 ORDER BY created_at", [phone]);
}

before(async () => {
  h = await openHarness();
  rafael = await seedMember(h, { givenName: "Rafael", birthDate: "1984-01-20", sex: "male", phone: "+15550105001", messageLanguage: "pt-BR" });
  carla = await seedMember(h, { givenName: "Carla", birthDate: "1986-03-03", sex: "female", phone: "+15550105002", messageLanguage: "pt-BR" });
  sam = await seedMember(h, { givenName: "Sam", birthDate: "1970-07-07", sex: "male", phone: "+15550105009", capabilities: ["member", "super-leader"] });
  editor = await seedMember(h, { givenName: "Ivo", birthDate: "1972-02-02", sex: "male", capabilities: ["member", "assignment-editor"] });
  await seedHousehold(h, [rafael.actorId, carla.actorId]);
  lia = must(
    await asActor(h, rafael, (tx) =>
      addHouseholdPerson(tx, rafael, clock, { givenName: "Lia", birthDate: "2015-05-05", sex: "female", carSeatNeed: "none", iAmParentOrGuardian: true }, "2026-10-08"),
    ),
  ).personId;
});

after(async () => {
  await h.close();
});

test("BL-005.A2 an unconsented spouse gets no text; Rafael reads why, leaders read 'consent absent'; her own sign-up consent lets later notices reach her", async () => {
  await seedConsent(h, rafael.actorId, "+15550105001");
  const plan = await asActor(h, rafael, (tx) => planNotices(tx, [lia], SUNDAY));
  const carlaEntry = entry(plan, carla.actorId, lia);
  assert.equal(carlaEntry?.status, "consent absent");
  assert.equal(householdLine(carlaEntry as PlannedRecipient), "Carla will not get texts until they agree.");
  assert.equal(entry(plan, rafael.actorId, lia)?.status, "receiving");
  const roster = must(await asActor(h, sam, (tx) => consentRoster(tx, sam, [carla.actorId])));
  assert.deepEqual(roster.map((row) => row.status), ["consent absent"]);
  assert.ok(!JSON.stringify(roster).includes("delivered"));
  const ids = await asActor(h, rafael, (tx) => enqueueAssignmentNotices(tx, rafael.tenantId, SATURDAY, "60000000-0000-4000-8000-000000000501", plan));
  assert.equal(ids.length, 1);
  assert.equal((await intentsTo("+15550105002")).length, 0, "sink empty for Carla");
  must(await asActor(h, carla, (tx) => giveWebConsent(tx, carla, clock)));
  const later = await asActor(h, rafael, (tx) => planNotices(tx, [lia], SUNDAY));
  assert.equal(entry(later, carla.actorId, lia)?.status, "receiving");
});

test("BL-005.A1 both consented adults get the notice; either may mute household notices without muting their own", async () => {
  const plan = await asActor(h, rafael, (tx) => planNotices(tx, [lia], SUNDAY));
  assert.deepEqual(
    plan.map((item) => [item.name, item.channel, item.status]).sort(),
    [
      ["Carla", "household", "receiving"],
      ["Rafael", "guardian", "receiving"],
    ],
  );
  must(await asActor(h, carla, (tx) => setHouseholdNotices(tx, carla, clock, false)));
  const muted = await asActor(h, rafael, (tx) => planNotices(tx, [lia, carla.actorId], SUNDAY));
  assert.equal(entry(muted, carla.actorId, lia)?.status, "household notices muted");
  assert.equal(entry(muted, carla.actorId, carla.actorId)?.status, "receiving", "her own notices continue");
  const ids = await asActor(h, rafael, (tx) => enqueueAssignmentNotices(tx, rafael.tenantId, SATURDAY, "60000000-0000-4000-8000-000000000502", muted));
  assert.equal(ids.length, 2);
  const toCarla = await ownerRows<{ payload: { about: string[]; recipient_name: string } }>(
    h,
    "SELECT payload FROM domain_outbox WHERE payload->>'commitment_id' = '60000000-0000-4000-8000-000000000502' AND payload->>'recipient_person_id' = $1",
    [carla.actorId],
  );
  assert.deepEqual(toCarla[0]?.payload.about, [carla.actorId], "Carla's copy mentions only her own ride");
  must(await asActor(h, carla, (tx) => setHouseholdNotices(tx, carla, clock, true)));
});

test("BL-005.A3 no cold consent text; YES to her own prompt records consent", async () => {
  const dora = await seedMember(h, { givenName: "Dora", birthDate: "1981-01-01", sex: "female", phone: "+15550105003", messageLanguage: "es" });
  await seedHousehold(h, [dora.actorId]);
  for (const trigger of ["weekly-send", "leader-request"] as const) {
    const cold = await asActor(h, sam, (tx) => requestConsentPrompt(tx, sam.tenantId, clock, { personId: dora.actorId, phone: "+15550105003", trigger }));
    assert.equal(cold.ok, false);
  }
  const noPrompt = await asActor(h, sam, (tx) => recordReplyYes(tx, sam.tenantId, clock, { personId: dora.actorId, phone: "+15550105003" }));
  assert.equal(noPrompt.ok, false, "a YES with no prompt of hers records nothing");
  assert.equal((await intentsTo("+15550105003")).length, 0, "no consent text before she texts the ward number");
  must(await asActor(h, sam, (tx) => requestConsentPrompt(tx, sam.tenantId, clock, { personId: dora.actorId, phone: "+15550105003", trigger: "inbound-text" })));
  assert.deepEqual((await intentsTo("+15550105003")).map((row) => row.intent), ["consent.prompt"]);
  must(await asActor(h, sam, (tx) => recordReplyYes(tx, sam.tenantId, clock, { personId: dora.actorId, phone: "+15550105003" })));
  const plan = await asActor(h, dora, (tx) => planNotices(tx, [dora.actorId], SUNDAY));
  assert.equal(plan[0]?.status, "receiving");
});

test("BL-005.A4 STOP silences Carla alone: Rafael continues with a note and leaders see the gap", async () => {
  must(await asActor(h, sam, (tx) => recordStop(tx, sam.tenantId, clock, { personId: carla.actorId, phone: "+15550105002" })));
  const plan = await asActor(h, rafael, (tx) => planNotices(tx, [lia], SUNDAY));
  assert.equal(entry(plan, carla.actorId, lia)?.status, "opted out");
  assert.equal(householdLine(entry(plan, carla.actorId, lia) as PlannedRecipient), "Carla opted out of texts.");
  assert.equal(entry(plan, rafael.actorId, lia)?.status, "receiving");
  const roster = must(await asActor(h, sam, (tx) => consentRoster(tx, sam, [carla.actorId, rafael.actorId])));
  assert.deepEqual(roster.map((row) => row.status), ["opted out", "receiving"]);
  const before = (await intentsTo("+15550105002")).length;
  await asActor(h, rafael, (tx) => enqueueAssignmentNotices(tx, rafael.tenantId, SATURDAY, "60000000-0000-4000-8000-000000000504", plan));
  assert.equal((await intentsTo("+15550105002")).length, before, "nothing new for Carla");
  const person = await ownerRows(h, "SELECT 1 FROM people_profile WHERE person_id = $1::uuid", [carla.actorId]);
  assert.equal(person.length, 1, "her record and household place persist");
});

test("BL-005.A5 a corrected number waits for consent confirmed for it; the misdelivery is logged and never re-sent", async () => {
  const rosa = must(
    await asActor(h, rafael, (tx) =>
      addHouseholdPerson(tx, rafael, clock, { givenName: "Rosa", birthDate: "1950-12-12", sex: "female", carSeatNeed: "none", phone: "+15550105077" }, "2026-10-08"),
    ),
  ).personId;
  await ownerRows(h, "UPDATE people_profile SET message_language = 'pt-BR' WHERE person_id = $1::uuid", [rosa]);
  must(await asActor(h, sam, (tx) => recordVerbalOk(tx, sam, clock, { personId: rosa, phone: "+15550105077" })));
  assert.equal((await intentsTo("+15550105077")).length, 1, "the notice reached the wrongly entered number");
  must(await asActor(h, rafael, (tx) => correctRecordNumber(tx, rafael, clock, { personId: rosa, phone: "+15550105007", misdelivered: true })));
  const plan = await asActor(h, rafael, (tx) => planNotices(tx, [rosa], SUNDAY));
  assert.equal(entry(plan, rosa, rosa), undefined, "an unclaimed record gets no own channel");
  const roster = must(await asActor(h, sam, (tx) => consentRoster(tx, sam, [rosa])));
  assert.deepEqual(roster.map((row) => row.status), ["consent absent"], "app-only until consent for the corrected number");
  const logged = await ownerRows<{ phone: string; detail: { resend: boolean } }>(
    h,
    "SELECT phone, detail FROM consent_event WHERE person_id = $1::uuid AND kind = 'misdelivery-logged'",
    [rosa],
  );
  assert.deepEqual(logged, [{ phone: "+15550105077", detail: { resend: false } }]);
  assert.equal((await intentsTo("+15550105007")).length, 0);
  assert.equal((await intentsTo("+15550105077")).length, 1, "nothing re-sent to the wrong number");
});

test("BL-005.A6 a guardian's switch-off, STOP and YES leave the teen's own texts alone", async () => {
  const beatriz = await seedMember(h, { givenName: "Beatriz", birthDate: "1982-04-04", sex: "female", phone: "+15550105011", messageLanguage: "es" });
  const nico = await seedMember(h, { givenName: "Nico", birthDate: "2011-02-02", sex: "male", phone: "+15550105012", messageLanguage: "es" });
  await seedHousehold(h, [beatriz.actorId, nico.actorId]);
  must(await asActor(h, beatriz, (tx) => attestParent(tx, beatriz, clock, nico.actorId, "2026-10-08")));
  await seedConsent(h, beatriz.actorId, "+15550105011");
  await seedConsent(h, nico.actorId, "+15550105012");
  must(await asActor(h, beatriz, (tx) => setGuardianNotices(tx, beatriz, clock, nico.actorId, false)));
  const plan = await asActor(h, beatriz, (tx) => planNotices(tx, [nico.actorId], SUNDAY));
  assert.equal(entry(plan, nico.actorId, nico.actorId)?.status, "receiving");
  assert.equal(entry(plan, beatriz.actorId, nico.actorId)?.status, "guardian notice off");
  assert.equal(await asActor(h, sam, (tx) => guardianNoticeLine(tx, beatriz.actorId, nico.actorId)), "guardian notice off");
  await asActor(h, beatriz, (tx) => enqueueAssignmentNotices(tx, beatriz.tenantId, SATURDAY, "60000000-0000-4000-8000-000000000506", plan));
  assert.equal((await intentsTo("+15550105011")).length, 0, "she gets none about him");
  assert.equal((await intentsTo("+15550105012")).length, 1);
  must(await asActor(h, sam, (tx) => requestConsentPrompt(tx, sam.tenantId, clock, { personId: nico.actorId, phone: "+15550105012", trigger: "inbound-text" })));
  const herYes = await asActor(h, sam, (tx) => recordReplyYes(tx, sam.tenantId, clock, { personId: beatriz.actorId, phone: "+15550105011" }));
  assert.equal(herYes.ok, false, "her YES binds to none of his prompts");
  must(await asActor(h, sam, (tx) => recordStop(tx, sam.tenantId, clock, { personId: beatriz.actorId, phone: "+15550105011" })));
  const after = await asActor(h, beatriz, (tx) => planNotices(tx, [nico.actorId], SUNDAY));
  assert.equal(entry(after, nico.actorId, nico.actorId)?.status, "receiving");
  const nicoConsent = await ownerRows<{ state: string; route: string }>(h, "SELECT state, route FROM text_consent WHERE person_id = $1::uuid", [nico.actorId]);
  assert.deepEqual(nicoConsent, [{ state: "given", route: "web" }]);
});

test("BL-005.G1 a leader's verbal OK sends only the opt-out notice first, shows its recorder, can be disputed, and is refused after STOP", async () => {
  const ana = must(
    await asActor(h, rafael, (tx) =>
      addHouseholdPerson(tx, rafael, clock, { givenName: "Ana", birthDate: "1990-09-09", sex: "female", carSeatNeed: "none", phone: "+15550105021" }, "2026-10-08"),
    ),
  ).personId;
  const byEditor = await asActor(h, editor, (tx) => recordVerbalOk(tx, editor, clock, { personId: ana, phone: "+15550105021" }));
  assert.equal(byEditor.ok, false, "an assignment-edit seat cannot record consent");
  must(await asActor(h, sam, (tx) => recordVerbalOk(tx, sam, clock, { personId: ana, phone: "+15550105021" })));
  const first = await intentsTo("+15550105021");
  assert.deepEqual(first.map((row) => row.intent), ["consent.opt-out-notice"]);
  assert.equal(first[0]?.payload.recorded_by, sam.actorId);
  // Ana claims her record (fixture: ordinary code sign-in is covered by BL-002.A1) and reads who recorded it.
  await ownerRows(h, "UPDATE people_profile SET account_state = 'claimed' WHERE person_id = $1::uuid", [ana]);
  await ownerRows(h, "INSERT INTO membership (tenant_id, person_id, capabilities) VALUES ($1::uuid, $2::uuid, ARRAY['member'])", [sam.tenantId, ana]);
  const anaActor = { tenantId: sam.tenantId, actorId: ana, capabilities: ["member"] };
  const record = await asActor(h, anaActor, (tx) => consentRecordFor(tx, anaActor));
  assert.deepEqual(record, [{ phone: "+15550105021", state: "given", route: "verbal", recordedBy: sam.actorId }]);
  assert.equal(must(await asActor(h, anaActor, (tx) => disputeVerbalOk(tx, anaActor, clock))), 1);
  const roster = must(await asActor(h, sam, (tx) => consentRoster(tx, sam, [ana])));
  assert.deepEqual(roster.map((row) => row.status), ["consent disputed"], "disputing stops her texts");
  const again = await asActor(h, sam, (tx) => recordVerbalOk(tx, sam, clock, { personId: ana, phone: "+15550105021" }));
  assert.equal(again.ok, false);
  const afterStop = await asActor(h, sam, (tx) => recordVerbalOk(tx, sam, clock, { personId: carla.actorId, phone: "+15550105002" }));
  assert.equal(afterStop.ok, false, "refused for anyone who has texted STOP");
  assert.equal(afterStop.ok ? "" : afterStop.reason, "stopped");
});

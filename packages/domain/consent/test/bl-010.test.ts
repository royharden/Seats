/**
 * BL-010 v1 domain contract checks (and BL-004 A4's recipient naming) on real PostgreSQL as seats_app
 * under RLS. Fixture: Ana Lopez, Rosa and Mark Castillo (555-0107, 555-0108); Ana changes language
 * Saturday 2026-10-10 at 22:00 with the Sunday 07:30 recap for 2026-10-11 at 11:00 already queued.
 * Rendering and sending belong to WP-06; these checks stop at the stored profile and outbox intent.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { PICK_MESSAGE_LANGUAGE, SPOKEN_LANGUAGE_NOTE, must, readLanguages, saveLanguages, travelerFacts } from "@seats/people";
import { asActor, openHarness, ownerRows, seedConsent, seedHousehold, seedMember, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { enqueueAssignmentNotices, planNotices, renderLanguage } from "../src/index.ts";

const saturdayNight = fixedClock("2026-10-11T02:00:00.000Z");
const SUNDAY = "2026-10-11";

let h: Harness;
let ana: AuthorizedContext;

async function intents(commitmentId: string): Promise<Array<{ payload: Record<string, unknown> }>> {
  return ownerRows(h, "SELECT payload FROM domain_outbox WHERE payload->>'commitment_id' = $1 ORDER BY payload->>'recipient_name'", [commitmentId]);
}

before(async () => {
  h = await openHarness();
  ana = await seedMember(h, { givenName: "Ana", birthDate: "1993-06-06", sex: "female", phone: "+15550100106", messageLanguage: "en" });
  await seedHousehold(h, [ana.actorId]);
  await seedConsent(h, ana.actorId, "+15550100106");
});

after(async () => {
  await h.close();
});

test("BL-010.A1 the message language and both spoken languages with levels are stored, and her texts use Spanish", async () => {
  const saved = must(
    await asActor(h, ana, (tx) =>
      saveLanguages(tx, ana, saturdayNight, ana.actorId, {
        messageLanguage: "es",
        spoken: [
          { language: "English", level: "fluent" },
          { language: "Portuguese", level: "little" },
        ],
      }),
    ),
  );
  assert.equal(saved.messageLanguage, "es");
  const stored = await asActor(h, ana, (tx) => readLanguages(tx, ana.actorId));
  assert.deepEqual(stored, {
    messageLanguage: "es",
    spoken: [
      { language: "English", level: "fluent" },
      { language: "Portuguese", level: "little" },
    ],
  });
  assert.equal(await asActor(h, ana, (tx) => renderLanguage(tx, ana.actorId)), "es");
});

test("BL-010.A2 two drivers differing only in a spoken language present identical matching facts", async () => {
  const one = await seedMember(h, { givenName: "Driver One", birthDate: "1980-01-01", sex: "male" });
  const two = await seedMember(h, { givenName: "Driver Two", birthDate: "1980-01-01", sex: "male" });
  must(await asActor(h, one, (tx) => saveLanguages(tx, one, saturdayNight, one.actorId, { messageLanguage: "en", spoken: [{ language: "Portuguese", level: "fluent" }] })));
  must(await asActor(h, two, (tx) => saveLanguages(tx, two, saturdayNight, two.actorId, { messageLanguage: "en", spoken: [] })));
  const facts = await asActor(h, one, (tx) => travelerFacts(tx, [one.actorId, two.actorId], SUNDAY));
  const strip = (fact: (typeof facts)[number] | undefined) => ({ ...fact, personId: undefined });
  assert.deepEqual(strip(facts[0]), strip(facts[1]));
  assert.ok(!JSON.stringify(facts).includes("Portuguese"), "spoken languages are absent from matching inputs");
  assert.match(SPOKEN_LANGUAGE_NOTE, /not used for matching/);
  assert.match(SPOKEN_LANGUAGE_NOTE, /no driver who speaks a language is promised/);
});

test("BL-010.A3 an empty spoken list is valid, but with no message language her texts stay off", async () => {
  const bea = await seedMember(h, { givenName: "Bea", birthDate: "1991-03-03", sex: "female", phone: "+15550100110" });
  await seedHousehold(h, [bea.actorId]);
  await seedConsent(h, bea.actorId, "+15550100110");
  const saved = must(await asActor(h, bea, (tx) => saveLanguages(tx, bea, saturdayNight, bea.actorId, { messageLanguage: null, spoken: [] })));
  assert.deepEqual(saved, { messageLanguage: null, spoken: [] });
  const plan = await asActor(h, bea, (tx) => planNotices(tx, [bea.actorId], SUNDAY));
  assert.equal(plan[0]?.status, "language needed");
  await asActor(h, bea, (tx) => enqueueAssignmentNotices(tx, bea.tenantId, saturdayNight, "70000000-0000-4000-8000-000000000103", plan));
  assert.equal((await intents("70000000-0000-4000-8000-000000000103")).length, 0);
  must(await asActor(h, bea, (tx) => saveLanguages(tx, bea, saturdayNight, bea.actorId, { messageLanguage: "en", spoken: [] })));
  const control = await asActor(h, bea, (tx) => planNotices(tx, [bea.actorId], SUNDAY));
  assert.equal(control[0]?.status, "receiving", "control: picking a language turns her texts on");
});

test("BL-010.A4 an unsupported language gets the three-language choice; Brazilian Portuguese never falls back", async () => {
  const before = await asActor(h, ana, (tx) => readLanguages(tx, ana.actorId));
  for (const choice of ["fr", "pt", "pt-PT", "Tagalog"]) {
    const refused = await asActor(h, ana, (tx) => saveLanguages(tx, ana, saturdayNight, ana.actorId, { messageLanguage: choice, spoken: [] }));
    assert.equal(refused.ok, false, choice);
    assert.equal(refused.ok ? "" : refused.message, PICK_MESSAGE_LANGUAGE);
  }
  assert.equal(PICK_MESSAGE_LANGUAGE, "Texts can be sent in English, Spanish or Brazilian Portuguese. Pick one.");
  assert.deepEqual(await asActor(h, ana, (tx) => readLanguages(tx, ana.actorId)), before, "nothing stored");
  must(await asActor(h, ana, (tx) => saveLanguages(tx, ana, saturdayNight, ana.actorId, { messageLanguage: "pt-BR", spoken: [] })));
  assert.equal(await asActor(h, ana, (tx) => renderLanguage(tx, ana.actorId)), "pt-BR");
  must(await asActor(h, ana, (tx) => saveLanguages(tx, ana, saturdayNight, ana.actorId, { messageLanguage: "es", spoken: [] })));
});

test("BL-010.G1 (domain part) a language change before sending keeps one commitment and renders in the new language", async () => {
  must(await asActor(h, ana, (tx) => saveLanguages(tx, ana, saturdayNight, ana.actorId, { messageLanguage: "en", spoken: [] })));
  const plan = await asActor(h, ana, (tx) => planNotices(tx, [ana.actorId], SUNDAY));
  await asActor(h, ana, (tx) => enqueueAssignmentNotices(tx, ana.tenantId, saturdayNight, "70000000-0000-4000-8000-000000000201", plan));
  const queued = await intents("70000000-0000-4000-8000-000000000201");
  assert.equal(queued.length, 1);
  assert.equal("language" in (queued[0]?.payload ?? {}), false, "the queued intent does not freeze a language");
  must(await asActor(h, ana, (tx) => saveLanguages(tx, ana, saturdayNight, ana.actorId, { messageLanguage: "es", spoken: [] })));
  assert.equal((await intents("70000000-0000-4000-8000-000000000201")).length, 1, "no second commitment");
  assert.deepEqual((await intents("70000000-0000-4000-8000-000000000201"))[0]?.payload, queued[0]?.payload, "the intent itself is unchanged");
  assert.equal(await asActor(h, ana, (tx) => renderLanguage(tx, ana.actorId)), "es");
});

test("BL-010.G2 (domain part) one update is one copy per consenting adult, each in their own language; an unconsented adult gets none", async () => {
  const rosa = await seedMember(h, { givenName: "Rosa", birthDate: "1975-05-05", sex: "female", phone: "+15550100107", messageLanguage: "es" });
  const mark = await seedMember(h, { givenName: "Mark", birthDate: "1974-04-04", sex: "male", phone: "+15550100108", messageLanguage: "en" });
  const uncle = await seedMember(h, { givenName: "Tomas", birthDate: "1960-01-01", sex: "male", phone: "+15550100109", messageLanguage: "es" });
  await seedHousehold(h, [rosa.actorId, mark.actorId, uncle.actorId]);
  await seedConsent(h, rosa.actorId, "+15550100107");
  await seedConsent(h, mark.actorId, "+15550100108");
  const plan = await asActor(h, rosa, (tx) => planNotices(tx, [rosa.actorId], SUNDAY));
  await asActor(h, rosa, (tx) => enqueueAssignmentNotices(tx, rosa.tenantId, saturdayNight, "70000000-0000-4000-8000-000000000202", plan));
  const sent = await intents("70000000-0000-4000-8000-000000000202");
  assert.deepEqual(
    sent.map((row) => [row.payload.recipient_name, row.payload.about]),
    [
      ["Mark", [rosa.actorId]],
      ["Rosa", [rosa.actorId]],
    ],
  );
  const languages = await asActor(h, rosa, async (tx) => [await renderLanguage(tx, mark.actorId), await renderLanguage(tx, rosa.actorId)]);
  assert.deepEqual(languages, ["en", "es"]);
  assert.ok(!sent.some((row) => row.payload.recipient_person_id === uncle.actorId), "no copy for the adult who never consented");
});

test("BL-004.A4 (domain part) texts to a shared phone each name their recipient", async () => {
  const helena = await seedMember(h, { givenName: "Helena", birthDate: "1979-02-11", sex: "female", phone: "+15550104010", messageLanguage: "pt-BR" });
  const caio = await seedMember(h, { givenName: "Caio", birthDate: "1977-08-30", sex: "male", email: "caio.shared@example.test", messageLanguage: "pt-BR" });
  await ownerRows(
    h,
    `INSERT INTO contact_point (tenant_id, contact_id, person_id, kind, value, state, sign_in, added_by, created_at, verified_at)
     VALUES ($1::uuid, gen_random_uuid(), $2::uuid, 'phone', '+15550104010', 'verified', false, $2::uuid, '2026-10-01T12:00:00Z', '2026-10-01T12:00:00Z')`,
    [caio.tenantId, caio.actorId],
  );
  await seedHousehold(h, [helena.actorId, caio.actorId]);
  await seedConsent(h, helena.actorId, "+15550104010");
  await seedConsent(h, caio.actorId, "+15550104010");
  const plan = await asActor(h, helena, (tx) => planNotices(tx, [helena.actorId, caio.actorId], SUNDAY));
  await asActor(h, helena, (tx) => enqueueAssignmentNotices(tx, helena.tenantId, saturdayNight, "70000000-0000-4000-8000-000000000404", plan));
  const sent = await intents("70000000-0000-4000-8000-000000000404");
  assert.deepEqual(
    sent.map((row) => [row.payload.recipient_name, row.payload.phone]),
    [
      ["Caio", "+15550104010"],
      ["Helena", "+15550104010"],
    ],
  );
});

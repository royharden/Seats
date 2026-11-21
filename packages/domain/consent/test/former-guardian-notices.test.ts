/**
 * Draft PostgreSQL regressions for BL-003.G1 notice planning. No test was run for this draft.
 * what_bug_this_catches: a formerly accepted guardian falls back into adult household notices.
 * Guardian history is created by domain transitions, not fabricated accepted_at rows.
 * This covers notice.assignment intents, not worker/provider delivery or a birthday sign-in journey.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { answerGuardianProposal, attestParent, endGuardianLink, mayRequestFor, must, proposeGuardian, wardToday } from "@seats/people";
import { asActor, openHarness, ownerRows, seedConsent, seedHousehold, seedMember, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { enqueueAssignmentNotices, planNotices, recipientStatus } from "../src/index.ts";

const setupClock = fixedClock("2026-10-19T15:00:00.000Z");
const boundaries = [
  { instant: "2026-10-20T03:59:59.000Z", on: "2026-10-19", adult: false },
  { instant: "2026-10-20T04:00:00.000Z", on: "2026-10-20", adult: true },
  { instant: "2026-10-21T04:00:00.000Z", on: "2026-10-21", adult: true },
] as const;

const scenarios = [
  { name: "accepted", accept: true, finish: null, state: "accepted", hadAcceptance: true, language: "es" },
  { name: "accepted then removed", accept: true, finish: "removed", state: "removed", hadAcceptance: true, language: "pt-BR" },
  { name: "accepted then disputed", accept: true, finish: "disputed", state: "disputed", hadAcceptance: true, language: "en" },
  { name: "proposed only", accept: null, finish: null, state: "proposed", hadAcceptance: false, language: "en" },
  { name: "declined only", accept: false, finish: null, state: "declined", hadAcceptance: false, language: "es" },
  { name: "proposed then removed", accept: null, finish: "removed", state: "removed", hadAcceptance: false, language: "pt-BR" },
  { name: "proposed then disputed", accept: null, finish: "disputed", state: "disputed", hadAcceptance: false, language: "en" },
] as const;
type Scenario = (typeof scenarios)[number];
interface Fixture { holder: AuthorizedContext; guardian: AuthorizedContext; rider: AuthorizedContext; ids: string[] }

let h: Harness;
let phoneSerial = 0;
const fictionalPhone = () => "+155501290" + String(++phoneSerial).padStart(2, "0");
before(async () => { h = await openHarness(); });
after(async () => { await h.close(); });

async function arrange(scenario: Scenario): Promise<Fixture> {
  const holderPhone = fictionalPhone();
  const guardianPhone = fictionalPhone();
  const riderPhone = fictionalPhone();
  const holder = await seedMember(h, { givenName: "Holder", birthDate: "1975-01-01", phone: holderPhone, messageLanguage: "en" });
  const guardian = await seedMember(h, { givenName: "Household adult", birthDate: "1980-02-02", phone: guardianPhone, messageLanguage: scenario.language });
  const rider = await seedMember(h, { givenName: "Sofia", birthDate: "2008-10-20", phone: riderPhone, messageLanguage: "es" });
  const ids = [holder.actorId, guardian.actorId, rider.actorId];
  await seedHousehold(h, ids);
  await seedConsent(h, holder.actorId, holderPhone);
  await seedConsent(h, guardian.actorId, guardianPhone);
  await seedConsent(h, rider.actorId, riderPhone);
  const on = await asActor(h, holder, (tx) => wardToday(tx, holder.tenantId, setupClock.now()));
  assert.equal(on, "2026-10-19");
  must(await asActor(h, holder, (tx) => attestParent(tx, holder, setupClock, rider.actorId, on)));
  const linkId = must(await asActor(h, holder, (tx) => proposeGuardian(tx, holder, setupClock, { minorId: rider.actorId, adultId: guardian.actorId, on })));
  const accept = scenario.accept;
  if (accept !== null) {
    must(await asActor(h, guardian, (tx) => answerGuardianProposal(tx, guardian, setupClock, linkId, accept)));
  }
  const acceptedBeforeEnd = await ownerRows<{ accepted_at: string | null }>(h, "SELECT accepted_at::text AS accepted_at FROM guardian_link WHERE link_id = $1::uuid", [linkId]);
  assert.equal(acceptedBeforeEnd.length, 1);
  assert.equal(acceptedBeforeEnd[0]?.accepted_at !== null, scenario.hadAcceptance);
  if (scenario.finish === "removed") {
    assert.equal(must(await asActor(h, guardian, (tx) => endGuardianLink(tx, guardian, setupClock, linkId, on))), "removed");
  } else if (scenario.finish === "disputed") {
    assert.equal(must(await asActor(h, holder, (tx) => endGuardianLink(tx, holder, setupClock, linkId, on))), "disputed");
  }
  const stored = await ownerRows<{ state: string; accepted_at: string | null }>(h, "SELECT state, accepted_at::text AS accepted_at FROM guardian_link WHERE link_id = $1::uuid", [linkId]);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.state, scenario.state);
  assert.equal(stored[0]?.accepted_at, acceptedBeforeEnd[0]?.accepted_at, "ending a link preserves the actual acceptance timestamp or null");
  const preferences = await ownerRows<{ household_notices: boolean; message_language: string }>(h, "SELECT household_notices, message_language FROM people_profile WHERE person_id = $1::uuid", [guardian.actorId]);
  assert.deepEqual(preferences, [{ household_notices: true, message_language: scenario.language }]);
  assert.equal((await asActor(h, guardian, (tx) => recipientStatus(tx, guardian.actorId))).status, "receiving", "consent/contact/language are genuinely enabled controls");
  return { holder, guardian, rider, ids };
}

async function rightsSnapshot(ids: string[]) {
  const consents = await ownerRows(h, "SELECT tenant_id::text, person_id::text, phone, state, route, recorded_by::text, recorded_at::text FROM text_consent WHERE person_id = ANY($1::uuid[]) ORDER BY person_id, phone", [ids]);
  const memberships = await ownerRows(h, "SELECT tenant_id::text, person_id::text, capabilities FROM membership WHERE person_id = ANY($1::uuid[]) ORDER BY tenant_id, person_id", [ids]);
  return { consents, memberships };
}

for (const scenario of scenarios) {
  test("control18 formerly accepted provenance: " + scenario.name, async () => {
    // what_bug_this_catches: terminal state alone must not turn an unaccepted proposal into history.
    const f = await arrange(scenario);
    const beforeRights = await rightsSnapshot(f.ids);
    for (const boundary of boundaries) {
      const clock = fixedClock(boundary.instant);
      const on = await asActor(h, f.guardian, (tx) => wardToday(tx, f.guardian.tenantId, clock.now()));
      assert.equal(on, boundary.on, "age boundary follows the ward calendar, not the UTC date");
      const plan = await asActor(h, f.guardian, (tx) => planNotices(tx, [f.rider.actorId, f.guardian.actorId], on));
      const aboutRider = plan.filter((p) => p.personId === f.guardian.actorId && p.about === f.rider.actorId);
      const shouldReceive = !(boundary.adult && scenario.hadAcceptance);
      assert.equal(aboutRider.length, shouldReceive ? 1 : 0, scenario.name + " on " + on);
      if (shouldReceive) {
        assert.equal(aboutRider[0]?.status, "receiving");
        assert.equal(aboutRider[0]?.channel, scenario.state === "accepted" ? "guardian" : "household");
      }
      assert.ok(plan.some((p) => p.personId === f.rider.actorId && p.about === f.rider.actorId && p.channel === "own" && p.status === "receiving"));
      assert.ok(plan.some((p) => p.personId === f.guardian.actorId && p.about === f.guardian.actorId && p.channel === "own" && p.status === "receiving"), "own notices are not suppressed by the about-adult household rule");
      assert.equal(await asActor(h, f.guardian, (tx) => mayRequestFor(tx, f.guardian, f.rider.actorId, on)), true, "ordinary same-household ride asking remains unchanged");
      const commitmentId = randomUUID();
      await asActor(h, f.guardian, (tx) => enqueueAssignmentNotices(tx, f.guardian.tenantId, clock, commitmentId, plan));
      const intents = await ownerRows<{ about: string[] }>(h, "SELECT payload->'about' AS about FROM domain_outbox WHERE tenant_id = $1::uuid AND intent = $2 AND payload->>'commitment_id' = $3 AND payload->>'recipient_person_id' = $4", [f.guardian.tenantId, "notice.assignment", commitmentId, f.guardian.actorId]);
      assert.equal(intents.length, 1, "the independent own notice remains queued");
      assert.equal(intents.some((row) => row.about.includes(f.rider.actorId)), shouldReceive, "no about-adult household content survives into the outbox intent");
      assert.ok(intents[0]?.about.includes(f.guardian.actorId));
    }
    assert.deepEqual(await rightsSnapshot(f.ids), beforeRights, "notice planning copies no consent and upgrades no membership");
  });
}

for (const scenario of [scenarios[0], scenarios[1]] as const) {
  test("unknown birth date preserves the prior notice behavior: " + scenario.name, async () => {
    // what_bug_this_catches: the new past-acceptance exclusion must not invent an adult age for missing facts.
    const f = await arrange(scenario);
    await ownerRows(h, "UPDATE people_profile SET birth_date = NULL WHERE person_id = $1::uuid", [f.rider.actorId]);
    const plan = await asActor(h, f.guardian, (tx) => planNotices(tx, [f.rider.actorId], "2026-10-20"));
    const aboutRider = plan.filter((p) => p.personId === f.guardian.actorId && p.about === f.rider.actorId);
    assert.equal(aboutRider.length, scenario.state === "accepted" ? 0 : 1);
    if (aboutRider.length) assert.equal(aboutRider[0]?.status, "receiving");
  });
}

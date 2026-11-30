/**
 * WP-02 API authorization-negative checks (variant api / authorization-negative), on real PostgreSQL
 * through Fastify inject on the foundation's server with the WP-02 plugins mounted (./test-app.ts). Sessions are the
 * foundation's cookies from its real phone-code flow (design decisions T2-008, T2-009); each member
 * request names its ward in x-seats-ward. For each clause: the forbidden role or a session that lost its
 * authority is refused, the body carries only a neutral message, and a control with the right authority
 * succeeds.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { addHouseholdPerson, attestParent, createInvitation, inviteTeen, must, requestNoPhoneEntry } from "@seats/people";
import { anonymous, asActor, openHarness, ownerRows, seedConsent, seedHousehold, seedMember, type Harness } from "@seats/people/test-harness";
import { openTestApp, type Session, type TestApp } from "./test-app.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");

let h: Harness;
let t: TestApp;

async function member(name: string, phone: string, extra: Partial<Parameters<typeof seedMember>[1]> = {}): Promise<{ ctx: AuthorizedContext; session: Session }> {
  const ctx = await seedMember(h, { givenName: name, birthDate: "1980-01-01", sex: "unspecified", phone, ...extra });
  return { ctx, session: await t.signIn(phone, ctx.tenantId) };
}

function neutral(body: Record<string, unknown>): void {
  assert.deepEqual(Object.keys(body).sort(), ["family", "message"], "a refusal carries only its family and neutral message");
}

before(async () => {
  h = await openHarness();
  t = await openTestApp(h, clock);
});

after(async () => {
  await t.close();
  await h.close();
});

test("signed-out requests get one neutral 401 everywhere; a forged cookie or a bearer header is no session", async () => {
  const real = await member("Sig", "+15550112090");
  // The complete signed cookie value: exactly what a cookie would carry, offered as a bearer instead.
  const token = decodeURIComponent(real.session.cookie.slice(real.session.cookie.indexOf("=") + 1));
  for (const [method, url] of [
    ["GET", "/v1/people/10000000-0000-4000-8000-000000000099"],
    ["POST", "/v1/consent/verbal"],
    ["POST", "/v1/entries"],
    ["GET", "/v1/consent/roster?ids="],
    ["GET", "/v1/claims"],
    ["POST", "/v1/join"],
  ] as const) {
    const payload = method === "GET" ? undefined : {};
    const response = await t.call(method, url, null, payload);
    assert.equal(response.status, 401, url);
    assert.deepEqual(response.body, { error: "sign-in-required", message: "Sign in to continue." });
    const forged = await t.call(method, url, { cookie: "seats.session_token=not-a-session", ward: real.ctx.tenantId }, payload);
    assert.equal(forged.status, 401, `${url} forged cookie`);
    const bearer = await t.call(method, url, { cookie: "", ward: real.ctx.tenantId }, payload, { authorization: `Bearer ${token}` });
    assert.equal(bearer.status, 401, `${url} bearer header (ruling 008)`);
  }
  assert.equal((await t.call("GET", "/v1/me", real.session)).status, 200, "control: the same session as a cookie");
});

test("ruling T2-009 item 4: a missing, malformed, unknown or not-yours ward header gets the same neutral 403", async () => {
  const lia = await member("Lia", "+15550112091");
  const bodies: Array<Record<string, unknown>> = [];
  for (const ward of [null, "not-a-uuid", "10000000-0000-4000-8000-0000000000ff", "10000000-0000-4000-8000-000000000002"]) {
    const response = await t.call("GET", "/v1/me", { cookie: lia.session.cookie, ward });
    assert.equal(response.status, 403, String(ward));
    bodies.push(response.body);
  }
  assert.ok(bodies.every((body) => JSON.stringify(body) === JSON.stringify(bodies[0])), "one body for all four");
  neutral(bodies[0] ?? {});
  assert.equal((await t.call("GET", "/v1/me", lia.session)).status, 200, "control: her own ward");
});

test("PLACEHOLDER(ruling-008 csrf): a state change without Origin, or from another site, is refused; reads and same-site changes pass", async () => {
  const ana = await member("Ani", "+15550112092");
  const put = (headers: Record<string, string | undefined>) =>
    t.call("PUT", `/v1/people/${ana.ctx.actorId}/languages`, ana.session, { messageLanguage: "es", spoken: [] }, headers);
  for (const headers of [{ origin: undefined }, { origin: "https://evil.example" }, { origin: "http://127.0.0.1:9999" }, { origin: "null" }]) {
    const refused = await put(headers);
    assert.equal(refused.status, 403, JSON.stringify(headers));
    // The server's own check runs before the route for a signed-in write: one neutral body.
    assert.deepEqual(refused.body, { family: "forbidden" }, JSON.stringify(headers));
  }
  assert.deepEqual(await ownerRows(h, "SELECT message_language FROM people_profile WHERE person_id = $1::uuid", [ana.ctx.actorId]), [{ message_language: null }]);
  assert.equal((await t.call("GET", "/v1/me", ana.session, undefined, { origin: undefined })).status, 200, "a read needs no Origin");
  assert.equal((await put({})).status, 200, "control: same-site");
});

test("BL-002.A3 api: another adult cannot change a claimed adult's languages, facts or consent; she can", async () => {
  const rafael = await member("Rafael", "+15550112001");
  const carla = await member("Carla", "+15550112002");
  await seedHousehold(h, [rafael.ctx.actorId, carla.ctx.actorId]);
  const languages = await t.call("PUT", `/v1/people/${carla.ctx.actorId}/languages`, rafael.session, { messageLanguage: "en", spoken: [] });
  assert.equal(languages.status, 404);
  neutral(languages.body);
  const facts = await t.call("PATCH", `/v1/people/${carla.ctx.actorId}/facts`, rafael.session, { expectedRevision: 1, patch: { sex: null } });
  assert.equal(facts.status, 404);
  const consent = await t.call("POST", "/v1/consent/verbal", rafael.session, { personId: carla.ctx.actorId, phone: "+15550112002" });
  assert.equal(consent.status, 403);
  const own = await t.call("PUT", `/v1/people/${carla.ctx.actorId}/languages`, carla.session, { messageLanguage: "pt-BR", spoken: [] });
  assert.equal(own.status, 200, "control: Carla changes her own");
  assert.equal((await ownerRows<{ message_language: string }>(h, "SELECT message_language FROM people_profile WHERE person_id = $1::uuid", [carla.ctx.actorId]))[0]?.message_language, "pt-BR");
});

test("BL-002.G1 api: after Carla leaves, Rafael's same session can no longer read her", async () => {
  const rafael = await member("Rafa", "+15550112011");
  const carla = await member("Carol", "+15550112012");
  await seedHousehold(h, [rafael.ctx.actorId, carla.ctx.actorId]);
  assert.equal((await t.call("GET", `/v1/people/${carla.ctx.actorId}`, rafael.session)).status, 200, "control: same household");
  assert.equal((await t.call("POST", "/v1/household/leave", carla.session, {})).status, 200);
  const after = await t.call("GET", `/v1/people/${carla.ctx.actorId}`, rafael.session);
  assert.equal(after.status, 403);
  neutral(after.body);
  assert.doesNotMatch(after.raw, /Carol|reason|address/i);
});

test("BL-002.A1 api: the spouse signs in with her number, sees the record as claimable, claims it, and gets no ward access without a membership", async () => {
  const rafael = await member("Rafo", "+15550112021");
  const added = must(
    await asActor(h, rafael.ctx, (tx) =>
      addHouseholdPerson(tx, rafael.ctx, clock, { givenName: "Cora", birthDate: "1986-03-03", sex: "female", carSeatNeed: "none", phone: "+15550112022" }, "2026-10-08"),
    ),
  ).personId;
  const cora = await t.signIn("+15550112022", rafael.ctx.tenantId);
  const offered = await t.call("GET", "/v1/claims", cora);
  assert.deepEqual(offered.body, { value: [{ tenantId: rafael.ctx.tenantId, personId: added }] });
  const stranger = await t.signIn("+15550112029", rafael.ctx.tenantId);
  const notHers = await t.call("POST", "/v1/claims", stranger, { personId: added });
  assert.equal(notHers.status, 404);
  neutral(notHers.body);
  const malformed = await t.call("POST", "/v1/claims", cora, { personId: "not-a-uuid" });
  assert.equal(malformed.status, 422, "a malformed body id is a typed 422");
  const claimed = await t.call("POST", "/v1/claims", cora, { personId: added });
  assert.deepEqual(claimed.body, { value: { tenantId: rafael.ctx.tenantId, personId: added, member: false } });
  assert.equal((await t.call("GET", "/v1/me", cora)).status, 403, "claiming never creates a membership");
});

test("BL-003.A1 api: once the teen activates, the guardian no longer reads or sets his private settings; the used link is refused", async () => {
  const elena = await member("Elena", "+15550113001");
  const mateo = must(
    await asActor(h, elena.ctx, (tx) =>
      addHouseholdPerson(tx, elena.ctx, clock, { givenName: "Mateo", birthDate: "2012-10-07", sex: "male", carSeatNeed: "none", iAmParentOrGuardian: true }, "2026-10-08"),
    ),
  ).personId;
  assert.equal((await t.call("GET", `/v1/people/${mateo}/languages`, elena.session)).status, 200, "control: the record is hers to manage");
  const invite = must(await asActor(h, elena.ctx, (tx) => inviteTeen(tx, elena.ctx, clock, mateo)));
  const teen = await t.signIn("+15550113002", elena.ctx.tenantId);
  const done = await t.call("POST", "/v1/activation", teen, { token: invite.token });
  assert.equal(done.status, 200, done.raw);
  assert.equal(((await t.call("GET", "/v1/me", teen)).body.value as { givenName: string }).givenName, "Mateo", "his sign-in now acts as Mateo");
  assert.equal((await t.call("GET", `/v1/people/${mateo}/languages`, elena.session)).status, 404);
  assert.equal((await t.call("PUT", `/v1/people/${mateo}/languages`, elena.session, { messageLanguage: "en", spoken: [] })).status, 404);
  const other = await t.signIn("+15550113003");
  const reused = await t.call("POST", "/v1/activation", other, { token: invite.token });
  assert.equal(reused.status, 404);
  assert.deepEqual(reused.body, { family: "not_found", message: "This link is no longer usable." });
});

test("BL-003.A4 api: a teen's driver offer is refused for age only; nobody else can offer for him", async () => {
  const mateo = await member("Teo", "+15550113011", { birthDate: "2011-01-01" });
  const elena = await member("Elle", "+15550113012");
  const own = await t.call("GET", `/v1/people/${mateo.ctx.actorId}/driver-eligibility`, mateo.session);
  assert.equal(own.status, 422);
  assert.deepEqual(own.body, { family: "known_policy_denial", message: "Drivers must be 18 or older." });
  const forOther = await t.call("GET", `/v1/people/${mateo.ctx.actorId}/driver-eligibility`, elena.session);
  assert.equal(forOther.status, 404);
  assert.equal((await t.call("GET", `/v1/people/${elena.ctx.actorId}/driver-eligibility`, elena.session)).status, 200, "control: an adult passes");
});

test("BL-004.A1 api: the member proves a new number on her own session with the foundation, then makes it her sign-in number", async () => {
  const helena = await member("Hela", "+15550114021");
  const change = await t.call("POST", "/v1/me/number", helena.session, {});
  assert.equal(change.status, 422, "nothing to change before the foundation verified a new number");
  // The raw library endpoint that used to prove a new number is refused, and no account-entry
  // route proves one for a signed-in member yet. Fixture setup (owner connection) stands for
  // "her identity now holds a newly verified number"; the confirmation route below is the real one.
  const raw = await t.app.inject({
    method: "POST",
    url: "/v1/auth/phone-number/send-otp",
    headers: { host: "127.0.0.1:3211", origin: "http://127.0.0.1:3211", cookie: helena.session.cookie },
    payload: { phoneNumber: "+15550114022" },
  });
  assert.equal(raw.statusCode, 403);
  await ownerRows(
    h,
    `UPDATE identity_user SET phone_number = '+15550114022', phone_number_verified = true
      WHERE id = (SELECT auth_user_id FROM person_auth_link WHERE person_id = $1::uuid)`,
    [helena.ctx.actorId],
  );
  const done = await t.call("POST", "/v1/me/number", helena.session, {});
  assert.deepEqual(done.body, { value: { phone: "+15550114022" } });
  assert.deepEqual(
    await ownerRows(h, "SELECT value, state FROM contact_point WHERE person_id = $1::uuid AND kind = 'phone' ORDER BY value", [helena.ctx.actorId]),
    [
      { value: "+15550114021", state: "retired" },
      { value: "+15550114022", state: "verified" },
    ],
  );
});

test("BL-005.G1 api: only a seated leader records a verbal OK; a removed seat loses it on its next request; refused after STOP", async () => {
  const sam = await member("Sam", "+15550115001", { capabilities: ["member", "super-leader"] });
  const ordinary = await member("Olive", "+15550115002");
  const rafael = await member("Rafe", "+15550115003");
  const ana = must(
    await asActor(h, rafael.ctx, (tx) =>
      addHouseholdPerson(tx, rafael.ctx, clock, { givenName: "Ana", birthDate: "1990-09-09", sex: "female", carSeatNeed: "none", phone: "+15550115004" }, "2026-10-08"),
    ),
  ).personId;
  const denied = await t.call("POST", "/v1/consent/verbal", ordinary.session, { personId: ana, phone: "+15550115004" });
  assert.equal(denied.status, 403);
  neutral(denied.body);
  assert.equal((await t.call("POST", "/v1/consent/verbal", sam.session, { personId: ana, phone: "+15550115004" })).status, 200, "control: the seated leader");
  await ownerRows(h, "UPDATE membership SET capabilities = ARRAY['member'] WHERE person_id = $1::uuid", [sam.ctx.actorId]);
  const stale = await t.call("POST", "/v1/consent/verbal", sam.session, { personId: ana, phone: "+15550115004" });
  assert.equal(stale.status, 403, "the same session lost the seat's authority at once");
  await ownerRows(h, "UPDATE membership SET capabilities = ARRAY['member','super-leader'] WHERE person_id = $1::uuid", [sam.ctx.actorId]);
  await ownerRows(
    h,
    `INSERT INTO consent_event (tenant_id, event_id, person_id, phone, kind, recorded_by, recorded_at) VALUES ($1::uuid, gen_random_uuid(), $2::uuid, '+15550115004', 'stop', $2::uuid, now())`,
    [sam.ctx.tenantId, ana],
  );
  const afterStop = await t.call("POST", "/v1/consent/verbal", sam.session, { personId: ana, phone: "+15550115004" });
  assert.equal(afterStop.status, 422);
});

test("BL-006.A4 api: a revoked link refuses neutrally; only its inviter (or a super-leader) can revoke, and others learn nothing", async () => {
  const irene = await member("Irene", "+15550116001");
  const other = await member("Otto", "+15550116002");
  const link = must(await asActor(h, irene.ctx, (tx) => createInvitation(tx, irene.ctx, clock, "membership", null)));
  const byOther = await t.call("DELETE", `/v1/invitations/${link.invitationId}`, other.session);
  assert.equal(byOther.status, 404, "not 403: the link's existence is not confirmed");
  neutral(byOther.body);
  assert.equal((await t.call("DELETE", `/v1/invitations/${link.invitationId}`, irene.session)).status, 200, "control: the inviter");
  const wendy = await t.signIn("+15550116003");
  const join = await t.call("POST", "/v1/join", wendy, { token: link.token, givenName: "Wendy", birthDate: "1985-05-05", roles: { rider: true } });
  assert.equal(join.status, 404);
  assert.deepEqual(join.body, { family: "not_found", message: "This link is no longer usable." });
  const fresh = must(await asActor(h, irene.ctx, (tx) => createInvitation(tx, irene.ctx, clock, "membership", null)));
  const joined = await t.call("POST", "/v1/join", wendy, { token: fresh.token, givenName: "Wendy", birthDate: "1985-05-05", roles: { rider: true } });
  assert.equal(joined.status, 200, joined.raw);
  assert.equal((await t.call("GET", "/v1/me", { ...wendy, ward: irene.ctx.tenantId })).status, 200, "control: a fresh link, and she is a member");
});

test("BL-007.A2 api: the preparer reads only name and state; another clerk reads nothing of it", async () => {
  const alvarez = await member("Alvarez", "+15550117001", { capabilities: ["member", "clerk"] });
  const otherClerk = await member("Beto", "+15550117002", { capabilities: ["member", "clerk"] });
  const prepared = await t.call("POST", "/v1/entries", alvarez.session, { givenName: "Priya", birthDate: "1984-04-04", sex: "female" });
  const entryId = (prepared.body.value as { entryId: string }).entryId;
  const own = await t.call("GET", `/v1/entries/${entryId}`, alvarez.session);
  assert.equal(own.status, 200);
  assert.deepEqual(Object.keys(own.body.value as object).sort(), ["givenName", "possibleDuplicate", "status"]);
  assert.doesNotMatch(own.raw, /address|phone|ride/i);
  const other = await t.call("GET", `/v1/entries/${entryId}`, otherClerk.session);
  assert.equal(other.status, 404);
  neutral(other.body);
});

test("BL-007.A3 api: an assignment-edit seat cannot create an entry or mark consent; nothing is created", async () => {
  const ivo = await member("Ivo", "+15550117011", { capabilities: ["member", "assignment-editor"] });
  const before = (await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM enrollment_entry"))[0]?.n;
  const entry = await t.call("POST", "/v1/entries", ivo.session, { givenName: "Raj", birthDate: "1980-01-01", sex: "male" });
  assert.equal(entry.status, 403);
  assert.deepEqual(entry.body, { family: "forbidden", message: "Ask an enrollment coordinator. Your seat cannot create a membership or record consent." });
  const consent = await t.call("POST", "/v1/consent/verbal", ivo.session, { personId: ivo.ctx.actorId, phone: "+15550117011" });
  assert.equal(consent.status, 403);
  assert.equal((await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM enrollment_entry"))[0]?.n, before);
});

test("BL-009.A3 api: a neighbor gets general guidance and cannot record or read for her; the coordinator can", async () => {
  const nolan = await member("Nolan", "+15550119001", { capabilities: ["member", "enrollment-coordinator"] });
  const ned = await member("Ned", "+15550119002");
  // Mrs. Hale asks for entry without a phone from the link she was handed (BL-009 A1).
  const link = must(await asActor(h, nolan.ctx, (tx) => createInvitation(tx, nolan.ctx, clock, "membership", null)));
  must(await anonymous(h, (tx) => requestNoPhoneEntry(tx, clock, { token: link.token, givenName: "Dorothy" })));
  const hale = (await ownerRows<{ id: string }>(h, "SELECT person_id::text AS id FROM people_profile WHERE given_name = 'Dorothy'"))[0]?.id ?? "";
  const record = await t.call("POST", "/v1/no-phone/arrangements", ned.session, { personId: hale, legs: "both", namedContact: "Ned", contactMethod: "I tell her", startsOn: "2026-10-11" });
  assert.equal(record.status, 403);
  const read = await t.call("GET", `/v1/people/${hale}`, ned.session);
  assert.equal(read.status, 403);
  assert.equal(read.body.message, "For help with someone else's rides, ask an enrollment coordinator.");
  const ok = await t.call("POST", "/v1/no-phone/arrangements", nolan.session, { personId: hale, legs: "both", namedContact: "Tom", contactMethod: "Tom phones her", startsOn: "2026-10-11" });
  assert.equal(ok.status, 200, "control: the seated coordinator");
});

test("BL-010.A2 api: nobody reads another person's spoken languages, and no route filters people by language", async () => {
  const ana = await member("Ana", "+15550110001");
  const leader = await member("Lia", "+15550110002", { capabilities: ["member", "super-leader"] });
  assert.equal((await t.call("PUT", `/v1/people/${ana.ctx.actorId}/languages`, ana.session, { messageLanguage: "es", spoken: [{ language: "Portuguese", level: "fluent" }] })).status, 200);
  const byLeader = await t.call("GET", `/v1/people/${ana.ctx.actorId}/languages`, leader.session);
  assert.equal(byLeader.status, 404);
  assert.doesNotMatch(byLeader.raw, /Portuguese/);
  const filter = await t.call("GET", "/v1/people?spokenLanguage=Portuguese", leader.session);
  assert.equal(filter.status, 404, "no such route exists");
  assert.doesNotMatch(filter.raw, /Ana|fluent|"value"/, "nothing about any person comes back");
  assert.equal((await t.call("GET", `/v1/people/${ana.ctx.actorId}/languages`, ana.session)).status, 200, "control: her own");
});

test("BL-011.G2 api: ending a guardian record ends that guardian's access on the next request of the same session", async () => {
  const dana = await member("Dana", "+15550111001");
  const grace = await member("Grace", "+15550111002");
  const ella = must(
    await asActor(h, dana.ctx, (tx) =>
      addHouseholdPerson(tx, dana.ctx, clock, { givenName: "Ella", birthDate: "2019-03-14", sex: "female", carSeatNeed: "needed", iAmParentOrGuardian: true }, "2026-10-08"),
    ),
  ).personId;
  const linkId = must(await asActor(h, grace.ctx, (tx) => attestParent(tx, grace.ctx, clock, ella, "2026-10-08")));
  assert.equal((await t.call("GET", `/v1/people/${ella}`, grace.session)).status, 200, "control: a live guardian outside the household");
  assert.equal((await t.call("GET", `/v1/people/${ella}/parent-record`, grace.session)).body.value as string, "recorded");
  assert.equal((await t.call("DELETE", `/v1/guardian-links/${linkId}`, grace.session)).status, 200);
  const read = await t.call("GET", `/v1/people/${ella}`, grace.session);
  assert.equal(read.status, 403);
  neutral(read.body);
  assert.equal((await t.call("GET", `/v1/people/${ella}/languages`, grace.session)).status, 404);
  assert.equal((await t.call("GET", `/v1/people/${ella}/parent-record`, grace.session)).body.value as string, "missing fact");
  await seedConsent(h, dana.ctx.actorId, "+15550111001");
});

test("BL-004.G2 api: after adult A signs out on a shared device, B's session shows only B and A's late action is discarded", async () => {
  const a = await member("Helena", "+15550114001");
  const b = await member("Caio", "+15550114002");
  assert.equal(((await t.call("GET", "/v1/me", a.session)).body.value as { givenName: string }).givenName, "Helena");
  assert.equal((await t.call("POST", "/v1/auth/sign-out", a.session, {})).status, 200, "the foundation's sign-out");
  const bView = await t.call("GET", "/v1/me", b.session);
  assert.equal((bView.body.value as { givenName: string }).givenName, "Caio");
  assert.doesNotMatch(bView.raw, /Helena/);
  const late = await t.call("PUT", `/v1/people/${a.ctx.actorId}/languages`, a.session, { messageLanguage: "es", spoken: [] });
  assert.equal(late.status, 401, "a late request with A's ended session is not applied");
  assert.deepEqual(late.body, { error: "sign-in-required", message: "Sign in to continue." });
  assert.equal((await ownerRows<{ message_language: string | null }>(h, "SELECT message_language FROM people_profile WHERE person_id = $1::uuid", [a.ctx.actorId]))[0]?.message_language, null);
  assert.equal((await t.call("GET", "/v1/me", a.session)).status, 401);
});

test("N4 api: join and activation refusals carry no inviter, subject or ward ids; a join answer names only the joiner", async () => {
  const irene = await member("Ines", "+15550116101");
  const link = must(await asActor(h, irene.ctx, (tx) => createInvitation(tx, irene.ctx, clock, "membership", null)));
  const nora = await t.signIn("+15550116102");
  const refused = await t.call("POST", "/v1/join", nora, { token: link.token, givenName: "Nora", birthDate: "1990-01-01", roles: {} });
  assert.equal(refused.status, 422);
  assert.ok(!refused.raw.includes(irene.ctx.actorId) && !refused.raw.includes(irene.ctx.tenantId));
  const join = await t.call("POST", "/v1/join", nora, { token: link.token, givenName: "Nora", birthDate: "1990-01-01", roles: { rider: true } });
  assert.equal(join.status, 200);
  assert.deepEqual(Object.keys(join.body.value as object).sort(), ["member", "personId", "tenantId"]);
  assert.ok(!join.raw.includes(irene.ctx.actorId), "the inviter id stays server-side");
  const elena = await member("Elsa", "+15550116103");
  const teen = must(
    await asActor(h, elena.ctx, (tx) =>
      addHouseholdPerson(tx, elena.ctx, clock, { givenName: "Tom", birthDate: "2011-11-11", sex: "male", carSeatNeed: "none", iAmParentOrGuardian: true }, "2026-10-08"),
    ),
  ).personId;
  const invite = must(await asActor(h, elena.ctx, (tx) => inviteTeen(tx, elena.ctx, clock, teen)));
  const taken = await t.call("POST", "/v1/activation", elena.session, { token: invite.token });
  assert.equal(taken.status, 422, "her own number already signs in her account");
  assert.ok(!taken.raw.includes(teen) && !taken.raw.includes(elena.ctx.actorId));
});

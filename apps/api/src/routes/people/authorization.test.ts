/**
 * WP-02 API authorization-negative checks (variant api / authorization-negative), on real PostgreSQL
 * through Fastify inject. Sessions are obtained through the sign-in routes with a mock delivery sink.
 * For each clause: the forbidden role or a session/link that lost its authority is refused, the body
 * carries only a neutral message, and a control with the right authority succeeds.
 * PLACEHOLDER seats-d02-api-wiring: the routes are registered on a test app, not D13's bootstrap.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { FakeVerifySink } from "../../../../../packages/domain/auth/src/index.ts";
import { addHouseholdPerson, attestParent, createInvitation, inviteTeen, must, requestNoPhoneEntry } from "../../../../../packages/domain/people/src/index.ts";
import { anonymous, asActor, openHarness, ownerRows, seedConsent, seedHousehold, seedMember, type Harness } from "../../../../../packages/domain/people/test/harness.ts";
import { registerAuthRoutes } from "../auth/index.ts";
import { registerConsentRoutes } from "../consent/index.ts";
import { registerPeopleRoutes } from "./index.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
const sink = new FakeVerifySink();

let h: Harness;
let app: FastifyInstance;

async function call(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, token: string | null, payload?: object) {
  const response = await app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: response.statusCode, body: response.json() as Record<string, unknown>, raw: response.body };
}

/** A real session for a seeded member, through POST /v1/auth/code and /v1/auth/verify. */
async function sessionFor(phone: string): Promise<string> {
  const asked = await call("POST", "/v1/auth/code", null, { kind: "phone", value: phone });
  const challengeId = (asked.body.value as { challengeId: string }).challengeId;
  const verified = await call("POST", "/v1/auth/verify", null, { challengeId, code: sink.lastCode(phone) ?? "" });
  const token = (verified.body.value as { sessionToken: string | null } | undefined)?.sessionToken;
  if (!token) throw new Error(`no session for ${phone}: ${verified.raw}`);
  return token;
}

async function member(name: string, phone: string, extra: Partial<Parameters<typeof seedMember>[1]> = {}): Promise<{ ctx: AuthorizedContext; token: string }> {
  const ctx = await seedMember(h, { givenName: name, birthDate: "1980-01-01", sex: "unspecified", phone, ...extra });
  return { ctx, token: await sessionFor(phone) };
}

function neutral(body: Record<string, unknown>): void {
  assert.deepEqual(Object.keys(body).sort(), ["family", "message"], "a refusal carries only its family and neutral message");
}

before(async () => {
  h = await openHarness();
  app = Fastify({ logger: false });
  registerPeopleRoutes(app, { pool: h.appPool, clock });
  registerConsentRoutes(app, { pool: h.appPool, clock });
  registerAuthRoutes(app, { pool: h.appPool, clock, verify: sink });
  await app.ready();
});

after(async () => {
  await app.close();
  await h.close();
});

test("signed-out requests get one neutral 401 everywhere", async () => {
  for (const [method, url] of [
    ["GET", "/v1/people/10000000-0000-4000-8000-000000000099"],
    ["POST", "/v1/consent/verbal"],
    ["POST", "/v1/entries"],
    ["GET", "/v1/consent/roster?ids="],
  ] as const) {
    const response = await call(method, url, null, method === "GET" ? undefined : {});
    assert.equal(response.status, 401, url);
    assert.deepEqual(response.body, { error: "sign-in-required", message: "Sign in to continue." });
    const forged = await call(method, url, "not-a-session", method === "GET" ? undefined : {});
    assert.equal(forged.status, 401);
  }
});

test("BL-002.A3 api: another adult cannot change a claimed adult's languages, facts or consent; she can", async () => {
  const rafael = await member("Rafael", "+15550112001");
  const carla = await member("Carla", "+15550112002");
  await seedHousehold(h, [rafael.ctx.actorId, carla.ctx.actorId]);
  const languages = await call("PUT", `/v1/people/${carla.ctx.actorId}/languages`, rafael.token, { messageLanguage: "en", spoken: [] });
  assert.equal(languages.status, 403);
  neutral(languages.body);
  const facts = await call("PATCH", `/v1/people/${carla.ctx.actorId}/facts`, rafael.token, { expectedRevision: 1, patch: { sex: null } });
  assert.equal(facts.status, 403);
  const consent = await call("POST", "/v1/consent/verbal", rafael.token, { personId: carla.ctx.actorId, phone: "+15550112002" });
  assert.equal(consent.status, 403);
  const own = await call("PUT", `/v1/people/${carla.ctx.actorId}/languages`, carla.token, { messageLanguage: "pt-BR", spoken: [] });
  assert.equal(own.status, 200, "control: Carla changes her own");
  assert.equal((await ownerRows<{ message_language: string }>(h, "SELECT message_language FROM people_profile WHERE person_id = $1::uuid", [carla.ctx.actorId]))[0]?.message_language, "pt-BR");
});

test("BL-002.G1 api: after Carla leaves, Rafael's same session can no longer read her", async () => {
  const rafael = await member("Rafa", "+15550112011");
  const carla = await member("Carol", "+15550112012");
  await seedHousehold(h, [rafael.ctx.actorId, carla.ctx.actorId]);
  assert.equal((await call("GET", `/v1/people/${carla.ctx.actorId}`, rafael.token)).status, 200, "control: same household");
  assert.equal((await call("POST", "/v1/household/leave", carla.token, {})).status, 200);
  const after = await call("GET", `/v1/people/${carla.ctx.actorId}`, rafael.token);
  assert.equal(after.status, 403);
  neutral(after.body);
  assert.doesNotMatch(after.raw, /Carol|reason|address/i);
});

test("BL-003.A1 api: once the teen activates, the guardian no longer reads or sets his private settings; the used link is refused", async () => {
  const elena = await member("Elena", "+15550113001");
  const mateo = must(
    await asActor(h, elena.ctx, (tx) =>
      addHouseholdPerson(tx, elena.ctx, clock, { givenName: "Mateo", birthDate: "2012-10-07", sex: "male", carSeatNeed: "none", iAmParentOrGuardian: true }, "2026-10-08"),
    ),
  ).personId;
  assert.equal((await call("GET", `/v1/people/${mateo}/languages`, elena.token)).status, 200, "control: the record is hers to manage");
  const invite = must(await asActor(h, elena.ctx, (tx) => inviteTeen(tx, elena.ctx, clock, mateo)));
  const started = await call("POST", "/v1/activation/start", null, { token: invite.token, phone: "+15550113002" });
  const challengeId = (started.body.value as { challengeId: string }).challengeId;
  const done = await call("POST", "/v1/activation/complete", null, { token: invite.token, challengeId, code: sink.lastCode("+15550113002") ?? "" });
  assert.equal(done.status, 200);
  assert.equal((await call("GET", `/v1/people/${mateo}/languages`, elena.token)).status, 403);
  assert.equal((await call("PUT", `/v1/people/${mateo}/languages`, elena.token, { messageLanguage: "en", spoken: [] })).status, 403);
  const reused = await call("POST", "/v1/activation/start", null, { token: invite.token, phone: "+15550113003" });
  assert.equal(reused.status, 404);
  assert.deepEqual(reused.body, { family: "not_found", message: "This link is no longer usable." });
});

test("BL-003.A4 api: a teen's driver offer is refused for age only; nobody else can offer for him", async () => {
  const mateo = await member("Teo", "+15550113011", { birthDate: "2011-01-01" });
  const elena = await member("Elle", "+15550113012");
  const own = await call("GET", `/v1/people/${mateo.ctx.actorId}/driver-eligibility?on=2026-10-11`, mateo.token);
  assert.equal(own.status, 422);
  assert.deepEqual(own.body, { family: "known_policy_denial", message: "Drivers must be 18 or older." });
  const forOther = await call("GET", `/v1/people/${mateo.ctx.actorId}/driver-eligibility?on=2026-10-11`, elena.token);
  assert.equal(forOther.status, 403);
  assert.equal((await call("GET", `/v1/people/${elena.ctx.actorId}/driver-eligibility?on=2026-10-11`, elena.token)).status, 200, "control: an adult passes");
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
  const denied = await call("POST", "/v1/consent/verbal", ordinary.token, { personId: ana, phone: "+15550115004" });
  assert.equal(denied.status, 403);
  neutral(denied.body);
  assert.equal((await call("POST", "/v1/consent/verbal", sam.token, { personId: ana, phone: "+15550115004" })).status, 200, "control: the seated leader");
  await ownerRows(h, "UPDATE membership SET capabilities = ARRAY['member'] WHERE person_id = $1::uuid", [sam.ctx.actorId]);
  const stale = await call("POST", "/v1/consent/verbal", sam.token, { personId: ana, phone: "+15550115004" });
  assert.equal(stale.status, 403, "the same session lost the seat's authority at once");
  await ownerRows(h, "UPDATE membership SET capabilities = ARRAY['member','super-leader'] WHERE person_id = $1::uuid", [sam.ctx.actorId]);
  await ownerRows(
    h,
    `INSERT INTO consent_event (tenant_id, event_id, person_id, phone, kind, recorded_by, recorded_at) VALUES ($1::uuid, gen_random_uuid(), $2::uuid, '+15550115004', 'stop', $2::uuid, now())`,
    [sam.ctx.tenantId, ana],
  );
  const afterStop = await call("POST", "/v1/consent/verbal", sam.token, { personId: ana, phone: "+15550115004" });
  assert.equal(afterStop.status, 422);
});

test("BL-006.A4 api: a revoked link refuses neutrally; only its inviter (or a super-leader) can revoke, and others learn nothing", async () => {
  const irene = await member("Irene", "+15550116001");
  const other = await member("Otto", "+15550116002");
  const link = must(await asActor(h, irene.ctx, (tx) => createInvitation(tx, irene.ctx, clock, "membership", null)));
  const byOther = await call("DELETE", `/v1/invitations/${link.invitationId}`, other.token);
  assert.equal(byOther.status, 404, "not 403: the link's existence is not confirmed");
  neutral(byOther.body);
  assert.equal((await call("DELETE", `/v1/invitations/${link.invitationId}`, irene.token)).status, 200, "control: the inviter");
  const join = await call("POST", "/v1/join/start", null, { token: link.token, phone: "+15550116003", givenName: "Wendy", birthDate: "1985-05-05" });
  assert.equal(join.status, 404);
  assert.deepEqual(join.body, { family: "not_found", message: "This link is no longer usable." });
});

test("BL-007.A2 api: the preparer reads only name and state; another clerk reads nothing of it", async () => {
  const alvarez = await member("Alvarez", "+15550117001", { capabilities: ["member", "clerk"] });
  const otherClerk = await member("Beto", "+15550117002", { capabilities: ["member", "clerk"] });
  const prepared = await call("POST", "/v1/entries", alvarez.token, { givenName: "Priya", birthDate: "1984-04-04", sex: "female" });
  const entryId = (prepared.body.value as { entryId: string }).entryId;
  const own = await call("GET", `/v1/entries/${entryId}`, alvarez.token);
  assert.equal(own.status, 200);
  assert.deepEqual(Object.keys(own.body.value as object).sort(), ["givenName", "possibleDuplicate", "status"]);
  assert.doesNotMatch(own.raw, /address|phone|ride/i);
  const other = await call("GET", `/v1/entries/${entryId}`, otherClerk.token);
  assert.equal(other.status, 404);
  neutral(other.body);
});

test("BL-007.A3 api: an assignment-edit seat cannot create an entry or mark consent; nothing is created", async () => {
  const ivo = await member("Ivo", "+15550117011", { capabilities: ["member", "assignment-editor"] });
  const before = (await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM enrollment_entry"))[0]?.n;
  const entry = await call("POST", "/v1/entries", ivo.token, { givenName: "Raj", birthDate: "1980-01-01", sex: "male" });
  assert.equal(entry.status, 403);
  assert.deepEqual(entry.body, { family: "forbidden", message: "Ask an enrollment coordinator. Your seat cannot create a membership or record consent." });
  const consent = await call("POST", "/v1/consent/verbal", ivo.token, { personId: ivo.ctx.actorId, phone: "+15550117011" });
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
  const record = await call("POST", "/v1/no-phone/arrangements", ned.token, { personId: hale, legs: "both", namedContact: "Ned", contactMethod: "I tell her", startsOn: "2026-10-11" });
  assert.equal(record.status, 403);
  const read = await call("GET", `/v1/people/${hale}`, ned.token);
  assert.equal(read.status, 403);
  assert.equal(read.body.message, "For help with someone else's rides, ask an enrollment coordinator.");
  const ok = await call("POST", "/v1/no-phone/arrangements", nolan.token, { personId: hale, legs: "both", namedContact: "Tom", contactMethod: "Tom phones her", startsOn: "2026-10-11" });
  assert.equal(ok.status, 200, "control: the seated coordinator");
});

test("BL-010.A2 api: nobody reads another person's spoken languages, and no route filters people by language", async () => {
  const ana = await member("Ana", "+15550110001");
  const leader = await member("Lia", "+15550110002", { capabilities: ["member", "super-leader"] });
  assert.equal((await call("PUT", `/v1/people/${ana.ctx.actorId}/languages`, ana.token, { messageLanguage: "es", spoken: [{ language: "Portuguese", level: "fluent" }] })).status, 200);
  const byLeader = await call("GET", `/v1/people/${ana.ctx.actorId}/languages`, leader.token);
  assert.equal(byLeader.status, 403);
  assert.doesNotMatch(byLeader.raw, /Portuguese/);
  const filter = await call("GET", "/v1/people?spokenLanguage=Portuguese", leader.token);
  assert.equal(filter.status, 404, "no such route exists");
  assert.doesNotMatch(filter.raw, /Ana|fluent|"value"/, "nothing about any person comes back");
  assert.equal((await call("GET", `/v1/people/${ana.ctx.actorId}/languages`, ana.token)).status, 200, "control: her own");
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
  assert.equal((await call("GET", `/v1/people/${ella}`, grace.token)).status, 200, "control: a live guardian outside the household");
  assert.equal(((await call("GET", `/v1/people/${ella}/parent-record?on=2026-10-11`, grace.token)).body.value as string), "recorded");
  assert.equal((await call("DELETE", `/v1/guardian-links/${linkId}`, grace.token)).status, 200);
  const read = await call("GET", `/v1/people/${ella}`, grace.token);
  assert.equal(read.status, 403);
  neutral(read.body);
  assert.equal((await call("GET", `/v1/people/${ella}/languages`, grace.token)).status, 403);
  assert.equal(((await call("GET", `/v1/people/${ella}/parent-record?on=2026-10-11`, grace.token)).body.value as string), "missing fact");
  await seedConsent(h, dana.ctx.actorId, "+15550111001");
});

test("BL-004.G2 api: after adult A signs out on a shared device, B's session shows only B and A's late action is discarded", async () => {
  const a = await member("Helena", "+15550114001");
  const b = await member("Caio", "+15550114002");
  assert.equal(((await call("GET", "/v1/me", a.token)).body.value as { givenName: string }).givenName, "Helena");
  assert.equal((await call("POST", "/v1/auth/sign-out", a.token, {})).status, 200);
  const bView = await call("GET", "/v1/me", b.token);
  assert.equal((bView.body.value as { givenName: string }).givenName, "Caio");
  assert.doesNotMatch(bView.raw, /Helena/);
  const late = await call("PUT", `/v1/people/${a.ctx.actorId}/languages`, a.token, { messageLanguage: "es", spoken: [] });
  assert.equal(late.status, 401, "a late request with A's ended session is not applied");
  assert.deepEqual(late.body, { error: "sign-in-required", message: "Sign in to continue." });
  assert.equal((await ownerRows<{ message_language: string | null }>(h, "SELECT message_language FROM people_profile WHERE person_id = $1::uuid", [a.ctx.actorId]))[0]?.message_language, null);
  assert.equal((await call("GET", "/v1/me", a.token)).status, 401);
});

test("N4 api: join and activation responses carry only the opaque handle and message, never inviter or subject ids", async () => {
  const irene = await member("Ines", "+15550116101");
  const link = must(await asActor(h, irene.ctx, (tx) => createInvitation(tx, irene.ctx, clock, "membership", null)));
  const join = await call("POST", "/v1/join/start", null, { token: link.token, phone: "+15550116102", givenName: "Nora", birthDate: "1990-01-01" });
  assert.equal(join.status, 200);
  assert.deepEqual(Object.keys(join.body.value as object).sort(), ["challengeId", "message"]);
  assert.ok(!join.raw.includes(irene.ctx.actorId), "the inviter id stays server-side");
  const subject = (await ownerRows<{ id: string }>(h, "SELECT person_id::text AS id FROM people_profile WHERE given_name = 'Nora'"))[0]?.id ?? "";
  assert.ok(subject && !join.raw.includes(subject), "the subject id stays server-side");
  assert.ok(!join.raw.includes(irene.ctx.tenantId), "the ward id stays server-side");
  const elena = await member("Elsa", "+15550116103");
  const teen = must(
    await asActor(h, elena.ctx, (tx) =>
      addHouseholdPerson(tx, elena.ctx, clock, { givenName: "Tom", birthDate: "2011-11-11", sex: "male", carSeatNeed: "none", iAmParentOrGuardian: true }, "2026-10-08"),
    ),
  ).personId;
  const invite = must(await asActor(h, elena.ctx, (tx) => inviteTeen(tx, elena.ctx, clock, teen)));
  const activation = await call("POST", "/v1/activation/start", null, { token: invite.token, phone: "+15550116104" });
  assert.deepEqual(Object.keys(activation.body.value as object).sort(), ["challengeId", "message"]);
  assert.ok(!activation.raw.includes(teen) && !activation.raw.includes(elena.ctx.actorId));
});
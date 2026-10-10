/**
 * WP-02 join-code, approval and no-phone routes (BL-006 A3, G4; BL-009 A1; review N8), on real PostgreSQL
 * through Fastify inject on D13's server (./test-app.ts). Public requests carry no session, are refused
 * cross-site, and are rate-limited by the origin the server observed (request.ip, from the socket: no
 * trustProxy is configured), never by a client-sent X-Forwarded-For. Each refusal has a control.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { JOIN_LIMIT_PER_ORIGIN, TRY_LATER, WAITING_FOR_APPROVAL, createInvitation, must } from "../../../../../packages/domain/people/src/index.ts";
import { asActor, openHarness, ownerRows, seedMember, type Harness } from "../../../../../packages/domain/people/test/harness.ts";
import { INVALID_ID } from "./http.ts";
import { openTestApp, type Session, type TestApp } from "./test-app.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
let h: Harness;
let t: TestApp;
let sam: { ctx: AuthorizedContext; session: Session };

async function member(name: string, phone: string, extra: Partial<Parameters<typeof seedMember>[1]> = {}): Promise<{ ctx: AuthorizedContext; session: Session }> {
  const ctx = await seedMember(h, { givenName: name, birthDate: "1975-01-01", sex: "unspecified", phone, ...extra });
  return { ctx, session: await t.signIn(phone, ctx.tenantId) };
}

before(async () => {
  h = await openHarness();
  t = await openTestApp(h, clock);
  sam = await member("Sam", "+15550126001", { capabilities: ["member", "super-leader"] });
});

after(async () => {
  await t.close();
  await h.close();
});

test("BL-006.A3 api: only a super-leader sets the code; an applicant waits; only a super-leader decides; she joins after signing in with her number", async () => {
  const olive = await member("Olive", "+15550126002");
  const notLeader = await t.call("PUT", "/v1/join-code", olive.session, { code: "RIVERSIDE-2026" });
  assert.equal(notLeader.status, 403);
  assert.equal((await t.call("PUT", "/v1/join-code", sam.session, { code: "RIVERSIDE-2026" })).status, 200, "control: the super-leader");
  const wrong = await t.call("POST", "/v1/join-requests", null, { code: "nope-nope", givenName: "Mia", birthDate: "1990-01-01", phone: "+15550126099" }, {}, "198.51.100.1");
  assert.equal(wrong.status, 404);
  const submitted = await t.call("POST", "/v1/join-requests", null, { code: "riverside-2026", givenName: "Marisol", birthDate: "1988-09-09", phone: "+15550126010" }, {}, "198.51.100.2");
  assert.equal(submitted.status, 200, submitted.raw);
  const { statusToken, message } = submitted.body.value as { statusToken: string; message: string };
  assert.equal(message, WAITING_FOR_APPROVAL);
  assert.equal((await ownerRows(h, "SELECT 1 FROM people_profile WHERE given_name = 'Marisol'")).length, 0, "no person yet");
  assert.deepEqual((await t.call("POST", "/v1/join-requests/status", null, { statusToken })).body, { value: { state: "waiting", message: WAITING_FOR_APPROVAL } });
  assert.equal((await t.call("GET", "/v1/join-requests", olive.session)).status, 403, "an ordinary member sees no requests");
  const list = await t.call("GET", "/v1/join-requests", sam.session);
  const pending = list.body.value as Array<{ requestId: string; givenName: string }>;
  assert.deepEqual(pending.map((row) => row.givenName), ["Marisol"]);
  const requestId = pending[0]?.requestId ?? "";
  assert.deepEqual((await t.call("POST", "/v1/join-requests/not-a-uuid/decision", sam.session, { approve: true })).body, INVALID_ID);
  assert.equal((await t.call("POST", `/v1/join-requests/${requestId}/decision`, sam.session, { approve: "yes" })).status, 422, "a decision is a boolean");
  assert.equal((await t.call("POST", `/v1/join-requests/${randomUUID()}/decision`, sam.session, { approve: true })).status, 404);
  assert.equal((await t.call("POST", `/v1/join-requests/${requestId}/decision`, olive.session, { approve: true })).status, 403);
  assert.equal((await t.call("POST", `/v1/join-requests/${requestId}/decision`, sam.session, { approve: true })).status, 200, "control: the super-leader approves");
  assert.equal(((await t.call("POST", "/v1/join-requests/status", null, { statusToken })).body.value as { state: string }).state, "approved");
  // Review N15: the same token in a URL is never read; it answers like an unknown token.
  const viaUrl = await t.call("POST", `/v1/join-requests/status?statusToken=${encodeURIComponent(statusToken)}`, null, {});
  assert.deepEqual(viaUrl.body, { value: { state: "waiting", message: WAITING_FOR_APPROVAL } }, "a query-string token is ignored");
  const marisol = await t.signIn("+15550126010", sam.ctx.tenantId);
  const joined = await t.call("POST", "/v1/join/approved", marisol, { statusToken, roles: { rider: true } });
  assert.equal(joined.status, 200, joined.raw);
  assert.equal(((await t.call("GET", "/v1/me", marisol)).body.value as { givenName: string }).givenName, "Marisol");
  assert.equal((await ownerRows(h, "SELECT 1 FROM text_consent tc JOIN people_profile p ON p.person_id = tc.person_id WHERE p.given_name = 'Marisol'")).length, 0, "no consent");
});

test("N8: the origin limit counts the address the server observed; a client's X-Forwarded-For neither escapes nor frames it", async () => {
  must(await asActor(h, sam.ctx, async (tx) => (await import("../../../../../packages/domain/people/src/index.ts")).setJoinCode(tx, sam.ctx, clock, "LAKE-CODE-1")));
  const from = (n: number, socket: string, forwarded: string) =>
    t.call("POST", "/v1/join-requests", null, { code: "LAKE-CODE-1", givenName: `N8-${n}`, birthDate: "1990-01-01", phone: `+1555012610${n}` }, { "x-forwarded-for": forwarded }, socket);
  const outcomes: number[] = [];
  for (let n = 0; n < JOIN_LIMIT_PER_ORIGIN + 1; n += 1) {
    outcomes.push((await from(n, "203.0.113.50", `192.0.2.${n + 1}`)).status);
  }
  assert.deepEqual(outcomes, [...Array(JOIN_LIMIT_PER_ORIGIN).fill(200), 422], "six forwarded addresses, one socket: the sixth is limited");
  const spoof = await from(7, "203.0.113.50", "203.0.113.51");
  assert.equal(spoof.status, 422, "naming another address in the header does not escape");
  assert.equal(spoof.body.message, TRY_LATER);
  const other = await from(8, "203.0.113.51", "203.0.113.50");
  assert.equal(other.status, 200, "control: another socket address is not limited, even if the header names the limited one");
});

test("public routes: a cross-site or Origin-less request is refused and writes nothing; bad input is a typed 422", async () => {
  assert.equal((await t.call("PUT", "/v1/join-code", sam.session, { code: "RIVERSIDE-2026" })).status, 200);
  const before = (await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM join_request"))[0]?.n;
  for (const origin of [undefined, "https://evil.example"]) {
    const refused = await t.call("POST", "/v1/join-requests", null, { code: "riverside-2026", givenName: "X", birthDate: "1990-01-01", phone: "+15550126200" }, { origin }, "198.51.100.9");
    assert.equal(refused.status, 403, String(origin));
  }
  assert.equal((await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM join_request"))[0]?.n, before);
  const badDate = await t.call("POST", "/v1/join-requests", null, { code: "riverside-2026", givenName: "X", birthDate: "1990-02-31", phone: "+15550126201" }, {}, "198.51.100.10");
  assert.equal(badDate.status, 422, "an impossible day is refused before any database work");
  assert.doesNotMatch(badDate.raw, /22007|22008|invalid input/);
  assert.equal((await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM join_request"))[0]?.n, before);
  const good = await t.call("POST", "/v1/join-requests", null, { code: "riverside-2026", givenName: "X", birthDate: "1990-02-28", phone: "+15550126201" }, {}, "198.51.100.10");
  assert.equal(good.status, 200, "control: a real date");
  const unknown = await t.call("POST", "/v1/join-requests/status", null, { statusToken: "never-issued" });
  assert.deepEqual(unknown.body, { value: { state: "waiting", message: WAITING_FOR_APPROVAL } }, "an unknown token looks like waiting");
});

test("BL-009.A1 api: from the link, a person without a phone asks for entry once; help names no sign-in; a used-up link is neutral", async () => {
  const nolan = await member("Nolan", "+15550126300", { capabilities: ["member", "enrollment-coordinator"] });
  const link = must(await asActor(h, nolan.ctx, (tx) => createInvitation(tx, nolan.ctx, clock, "membership", null)));
  const help = await t.call("POST", "/v1/no-phone/help", null, { token: link.token });
  assert.equal(help.status, 200);
  assert.equal((help.body.value as { signInCode: boolean }).signInCode, false);
  const unnamed = await t.call("POST", "/v1/no-phone/requests", null, { token: link.token, givenName: "  " });
  assert.equal(unnamed.status, 422);
  const asked = await t.call("POST", "/v1/no-phone/requests", null, { token: link.token, givenName: "Dorothy" });
  assert.equal(asked.status, 200, asked.raw);
  assert.equal((asked.body.value as { status: string }).status, "pending");
  const again = await t.call("POST", "/v1/no-phone/requests", null, { token: link.token, givenName: "Dorothy" });
  assert.equal(again.status, 200);
  assert.equal((await ownerRows(h, "SELECT 1 FROM people_profile WHERE given_name = 'Dorothy'")).length, 1, "asking again creates no second record");
  for (const token of ["never-issued", ""]) {
    const neutral = await t.call("POST", "/v1/no-phone/requests", null, { token, givenName: "Edna" });
    assert.equal(neutral.status, 404);
    assert.deepEqual(neutral.body, { family: "not_found", message: "This link is no longer usable." });
  }
  assert.equal((await t.call("POST", "/v1/no-phone/requests", null, { token: link.token, givenName: "Dorothy" }, { origin: "https://evil.example" })).status, 403);
});

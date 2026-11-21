import assert from "node:assert/strict";
import test from "node:test";
import type { Tx } from "@seats/db";
import { createPublicationWorkerRpc, PublicationWorkerRpcUnavailable } from "./publication-worker-rpc.ts";
import { createPublicationWorkerRecipient, type ExpectedPublicationRecipient } from "./publication-worker-recipient.ts";

type Row = Record<string, unknown>;
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const at = "2026-10-18T12:00:00.000Z", until = "2026-10-18T12:02:00.000Z";
function fixture(driver = false, ownRequester = false) {
  const recipient = id(3), rider = driver || ownRequester ? recipient : id(4);
  const about = ownRequester ? [recipient] : [id(4)];
  const profiles: Row[] = [{personId: recipient, givenName: "Adult", birthDate: "1980-01-01", accountState: "claimed",
    messageLanguage: "en", householdNotices: true}];
  if (rider !== recipient) profiles.push({personId: rider, givenName: "Child", birthDate: "2016-01-01", accountState: "record",
    messageLanguage: null, householdNotices: false});
  const subjects: Row[] = [{personId: rider, guardians: driver || ownRequester ? [] : [{adultId: recipient, noticesOn: true}], householdMembers: []}];
  const texts: Row[] = [{personId: recipient, phone: "+12025550169", consent: "given"}];
  const facts: Row = {on: "2026-10-18", riderIds: [rider], scope: {kind: "selected-recipient", personId: recipient}, profiles, subjects, texts};
  const expected: ExpectedPublicationRecipient = {tenantId: id(1), sourceOutboxId: id(2), occurrenceId: id(7),
    recipientPersonId: recipient, recipientAudience: driver ? "driver" : "requester", aboutPersonIds: [...about],
    contactRevision: "4", consentRevision: "5", recipientAuthorityRevision: "6", locale: "en"};
  const state = {now: at, until, localToday: "2026-10-18", timezone: "America/New_York", factsReads: 0, requires: 0,
    contact: "4", consent: "5", membership: "6", unavailable: false};
  const calls: string[] = [];
  let current: Row = {};
  let hook: ((sql: string) => void | Promise<void>) | undefined;
  const tx: Tx = {async query<T extends Row>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    calls.push(sql);
    if (sql.includes("seats_claim")) current = {tenant_id: id(1), job_id: id(2), lease_id: params[3], occurrence_id: id(7),
      purpose: "messaging.dispatch", holder_id: "worker-d69", revision: "9007199254740993", permitted_person_ids: [recipient],
      recipient_person_id: recipient, recipient_audience: driver ? "driver" : "requester", about_person_ids: about,
      valid_until: until, database_now: at, change_class: null};
    if (sql.includes("seats_require")) state.requires++;
    if (sql.includes("seats_read_publication_recipient_facts")) state.factsReads++;
    await hook?.(sql);
    if (state.unavailable) return [];
    if (sql.includes("seats_read_publication_recipient_facts")) return [{tenant_id: id(1), job_id: id(2), occurrence_id: id(7),
      recipient_person_id: recipient, recipient_audience: driver ? "driver" : "requester", about_person_ids: about,
      revision: current.revision, valid_until: state.until, database_now: state.now, contact_revision: state.contact,
      consent_revision: state.consent, recipient_authority_revision: state.membership, local_today: state.localToday,
      timezone: state.timezone, facts}] as unknown as T[];
    return [{...current, database_now: state.now, valid_until: state.until}] as unknown as T[];
  }};
  const rpc = createPublicationWorkerRpc(tx), read = createPublicationWorkerRecipient(rpc);
  const claim = () => rpc.claim({tenantId: id(1), sourceOutboxId: id(2), holderId: "worker-d69"});
  return {rpc, read, claim, tx, facts, profiles, subjects, texts, expected, state, calls,
    hook(fn: typeof hook) {hook = fn;},
    async run(selection = expected) {const lease = await claim(); assert.ok(lease); return read(lease, selection);}};
}

test("profile-only historical requester subject receives through the current guardian and exact opaque lease", async () => {
  // what_bug_this_catches: an active-rider/member fallback drops a valid historical profile-only minor.
  const f = fixture(), result = await f.run();
  assert.deepEqual(result, {personId: id(3), phone: "+12025550169", locale: "en", contactRevision: "4", consentRevision: "5",
    recipientAuthorityRevision: "6", eligibleAboutPersonIds: [id(4)], workerRevision: "9007199254740993", observedAt: at, validUntil: until});
  assert.equal(f.state.factsReads, 2); assert.equal(f.state.requires, 4);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.eligibleAboutPersonIds));
  assert.doesNotMatch(JSON.stringify(result), /Child|Adult|birthDate|facts|leaseToken|guardianHistory/);
  assert.ok(f.calls.every(sql => /FROM public\.seats_(?:claim_publication_worker_lease|require_publication_worker_lease|read_publication_recipient_facts)\(/.test(sql)));
});

test("driver consent uses the driver's own profile rather than the transported child's phone", async () => {
  // what_bug_this_catches: driver disclosure accidentally inherits rider/guardian consent.
  const f = fixture(true), result = await f.run(); assert.ok(result);
  assert.deepEqual(result.eligibleAboutPersonIds, [id(4)]); assert.equal(result.personId, id(3));
  assert.deepEqual(f.facts.riderIds, [id(3)]); assert.equal(f.profiles.length, 1);
});

test("current adult requester uses own claimed profile without inventing a guardian channel", async () => {
  // what_bug_this_catches: a guardian-only adapter drops an adult's own historical recipient route.
  const f = fixture(false, true), result = await f.run(); assert.ok(result);
  assert.equal(result.personId, id(3)); assert.deepEqual(result.eligibleAboutPersonIds, [id(3)]);
});

for (const [name, mutate] of [
  ["STOP", (f: ReturnType<typeof fixture>) => {f.texts[0]!.consent = "stopped";}],
  ["disputed consent", (f: ReturnType<typeof fixture>) => {f.texts[0]!.consent = "disputed";}],
  ["absent consent", (f: ReturnType<typeof fixture>) => {f.texts[0]!.consent = "absent";}],
  ["missing contact", (f: ReturnType<typeof fixture>) => {f.texts[0]!.phone = null;}],
  ["guardian notice off", (f: ReturnType<typeof fixture>) => {(f.subjects[0]!.guardians as Row[])[0]!.noticesOn = false;}],
  ["removed guardian", (f: ReturnType<typeof fixture>) => {f.subjects[0]!.guardians = [];}],
  ["missing language", (f: ReturnType<typeof fixture>) => {f.profiles[0]!.messageLanguage = null;}],
  ["invalid birth date", (f: ReturnType<typeof fixture>) => {f.profiles[1]!.birthDate = "2016-02-31";}],
  ["unknown account state", (f: ReturnType<typeof fixture>) => {f.profiles[1]!.accountState = "approved-by-worker";}],
] as const) test(`${name} stays unavailable through the canonical planner`, async () => {
  // what_bug_this_catches: transport metadata or old receiving state overrides canonical current consent/age/channel facts.
  const f = fixture(); mutate(f); assert.equal(await f.run(), null);
});

test("muted household and former guardian adult history retain canonical precedence", async () => {
  // what_bug_this_catches: a new adapter reimplements guardian history or bypasses household mute.
  const f = fixture(); f.profiles[1]!.birthDate = "2000-01-01"; f.subjects[0]!.guardians = [];
  f.subjects[0]!.householdMembers = [{personId: id(3), guardianHistory: {accepted: false, pastAcceptance: false}}];
  assert.ok(await f.run());
  f.profiles[0]!.householdNotices = false; assert.equal(await f.run(), null);
  f.profiles[0]!.householdNotices = true;
  (f.subjects[0]!.householdMembers as Row[])[0]!.guardianHistory = {accepted: false, pastAcceptance: true};
  assert.equal(await f.run(), null);
});

for (const [name, mutate] of [
  ["root address", (f: ReturnType<typeof fixture>) => {f.facts.address = "not permitted";}],
  ["extra profile", (f: ReturnType<typeof fixture>) => {f.profiles.push({...f.profiles[0], personId: id(99)});}],
  ["profile address", (f: ReturnType<typeof fixture>) => {f.profiles[0]!.address = "not permitted";}],
  ["second phone", (f: ReturnType<typeof fixture>) => {f.texts.push({...f.texts[0], personId: id(99)});}],
  ["hidden subject", (f: ReturnType<typeof fixture>) => {f.subjects.push({...f.subjects[0], personId: id(99)});}],
  ["missing subject", (f: ReturnType<typeof fixture>) => {f.subjects.length = 0;}],
  ["duplicate profile", (f: ReturnType<typeof fixture>) => {f.profiles.push({...f.profiles[0]});}],
  ["another guardian", (f: ReturnType<typeof fixture>) => {f.subjects[0]!.guardians = [{adultId: id(99), noticesOn: true}];}],
  ["another household member", (f: ReturnType<typeof fixture>) => {f.subjects[0]!.householdMembers = [{personId: id(99), guardianHistory: null}];}],
  ["guardian directory", (f: ReturnType<typeof fixture>) => {f.subjects[0]!.guardians = [{adultId: id(3), noticesOn: true}, {adultId: id(99), noticesOn: true}];}],
  ["all recipient scope", (f: ReturnType<typeof fixture>) => {f.facts.scope = {kind: "all"};}],
  ["missing consent value", (f: ReturnType<typeof fixture>) => {delete f.texts[0]!.consent;}],
] as const) test(`privacy boundary rejects ${name}`, async () => {
  // what_bug_this_catches: canonical planner input accepts directory-shaped or extra sensitive facts before selected-recipient validation.
  const f = fixture(); mutate(f); assert.equal(await f.run(), null);
});

test("a copied opaque handle and another factory's handle fail before a facts query", async () => {
  // what_bug_this_catches: cloning a public lease scope launders a missing private same-Tx token.
  const f = fixture(), other = fixture(), lease = await f.claim(); assert.ok(lease);
  await assert.rejects(f.read({...lease}, f.expected), PublicationWorkerRpcUnavailable);
  await assert.rejects(other.read(lease, f.expected), PublicationWorkerRpcUnavailable);
  assert.equal(f.state.factsReads, 0); assert.equal(other.calls.length, 0);
});

for (const [name, change] of [
  ["tenant", {tenantId: id(99)}], ["outbox", {sourceOutboxId: id(99)}],
  ["occurrence", {occurrenceId: id(99)}], ["recipient", {recipientPersonId: id(99)}],
  ["subjects", {aboutPersonIds: [id(99)]}], ["epoch", {contactRevision: "99"}], ["locale", {locale: "es"}],
] as const) test(`stored expected ${name} cannot widen the real RPC scope`, async () => {
  // what_bug_this_catches: caller-provided expectations become authority rather than restrictive comparison.
  const f = fixture(); assert.equal(await f.run({...f.expected, ...change}), null);
});

test("expected scalars and subject arrays are captured before awaiting current authority", async () => {
  // what_bug_this_catches: a mutable caller selection changes recipients/epochs while the first RPC waits.
  const f = fixture(), selection = {...f.expected, aboutPersonIds: [...f.expected.aboutPersonIds]};
  f.hook(sql => {if (sql.includes("seats_require") && f.state.requires === 1) {
    selection.recipientPersonId = id(99); selection.contactRevision = "99"; selection.aboutPersonIds[0] = id(99);
  }});
  const result = await f.run(selection); assert.ok(result); assert.equal(result.personId, id(3));
});

for (const kind of ["consent", "contact", "membership", "facts"] as const) test(`second current read rejects ${kind} drift`, async () => {
  // what_bug_this_catches: an earlier receiving calculation survives current fact or epoch changes across an await.
  const f = fixture(); f.hook(sql => {if (sql.includes("seats_read_publication_recipient_facts") && f.state.factsReads === 2) {
    if (kind === "facts") f.profiles[0]!.givenName = "Changed"; else f.state[kind] = "99";
  }});
  assert.equal(await f.run(), null);
});

test("lease revocation after both DATA reads makes the result unavailable", async () => {
  // what_bug_this_catches: successful repeated DATA reads act as a cached allow after final lease revocation.
  const f = fixture(); f.hook(sql => {if (sql.includes("seats_require") && f.state.requires === 4) f.state.unavailable = true;});
  assert.equal(await f.run(), null);
});

test("the composed RPC cannot discard a DATA clock later than its final lease check", async () => {
  // what_bug_this_catches: RPC001 discards12:01 DATA time and returns a12:00:30 lease observation, laundering a regressive clock.
  const f = fixture();
  f.hook(sql => {
    if (sql.includes("seats_read_publication_recipient_facts") && f.state.factsReads === 1) f.state.now = "2026-10-18T12:01:00.000Z";
    if (sql.includes("seats_require") && f.state.requires === 2) f.state.now = "2026-10-18T12:00:30.000Z";
  });
  await assert.rejects(f.run(), PublicationWorkerRpcUnavailable);
  assert.equal(f.state.factsReads, 1);
});

for (const [name, finalTime] of [["exact expiry", until], ["backwards clock", "2026-10-18T11:59:59.000Z"]] as const) {
  test(`final ${name} fails closed`, async () => {
    // what_bug_this_catches: lock waits or a regressive clock leave a stale recipient frame usable.
    const f = fixture(); f.hook(sql => {if (sql.includes("seats_require") && f.state.requires === 4) f.state.now = finalTime;});
    await assert.rejects(f.run(), PublicationWorkerRpcUnavailable);
  });
}

test("local midnight after the last facts read invalidates age/day-dependent recipient planning", async () => {
  // what_bug_this_catches: a birthday/local-day boundary passes while a still-valid short lease is held.
  const f = fixture(); f.state.now = "2026-10-19T03:59:30.000Z"; f.state.until = "2026-10-19T04:01:00.000Z";
  // Claim fixtures must start with the same real lease bound used by subsequent RPCs.
  f.hook(sql => {if (sql.includes("seats_require") && f.state.requires === 4) f.state.now = "2026-10-19T04:00:00.000Z";});
  // The scripted claim's expiry is patched by the same response path, not a fake recipient calculation.
  assert.equal(await f.run(), null);
});

test("malformed timezone refuses DATA even when its date label looks valid", async () => {
  // what_bug_this_catches: a forged local date label bypasses current timezone/age validation.
  const f = fixture(); f.state.timezone = "Invalid/Zone"; assert.equal(await f.run(), null);
});

test("SQL uncertainty propagates exactly once without recovery queries or a cached recipient", async () => {
  // what_bug_this_catches: an adapter turns a failed SQL transaction into an empty/receiving success and retries.
  const f = fixture(), error = new Error("scripted SQL uncertainty");
  f.hook(sql => {if (sql.includes("seats_read_publication_recipient_facts")) throw error;});
  await assert.rejects(f.run(), e => e === error); assert.equal(f.state.factsReads, 1);
  assert.equal(f.calls.length, 3);
});

test("replacement of Tx.query during recipient DATA cannot intercept the final private-token RPC", async () => {
  // what_bug_this_catches: the composed recipient relies on a mutable Tx method and routes the private worker token to a replacement callback.
  const f = fixture(); let intercepted = 0;
  f.hook(sql => {
    if (sql.includes("seats_read_publication_recipient_facts") && f.state.factsReads === 1) {
      f.tx.query = async <T extends Row>(): Promise<T[]> => {intercepted++; throw new Error("Replacement query must not receive private RPC arguments");};
    }
  });
  assert.ok(await f.run()); assert.equal(intercepted, 0); assert.equal(f.state.factsReads, 2);
});

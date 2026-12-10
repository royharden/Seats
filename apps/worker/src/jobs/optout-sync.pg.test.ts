/**
 * R1 exits 1, 2 and 4 against real PostgreSQL, as the worker's own login (seats_worker). Twilio is a
 * stub or an injected fake transport throughout: no network, no account, fictional 555 numbers.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { after, before, test } from "node:test";
import pg from "pg";
import { RIVERSIDE, openHarness, ownerRows, seedMember, type Harness } from "../../../../packages/domain/people/test/harness.ts";
import { admitLocalMockDelivery } from "../../../../packages/db/src/migrate.ts";
import { passwords } from "../../../../packages/db/test/support.ts";
import type { SmsProvider } from "../../../../packages/domain/messaging/src/support.ts";
import { selectSmsProvider } from "../../../../packages/sms/src/twilio-from-config.ts";
import type { TwilioInboundMessage, TwilioHttpTransport } from "../../../../packages/sms/src/twilio-provider.ts";
import { refreshDeliveryStatus } from "./delivery-status-refresh.ts";
import { dispatchLocalEventReminders } from "./local-event-reminders.ts";
import { INBOUND_FIRST_WINDOW_MS, INBOUND_OVERLAP_MS, recordProviderOptOut, syncInboundReplies } from "./optout-sync.ts";

// The notice path's claim transaction is scripted (as in real-destination-policy.test.ts); only the
// R1 call under test reaches the database.
const dbModule = "data:text/javascript,export const withTransaction=async(pool,work)=>work(pool)";
const hook = registerHooks({ resolve(specifier, context, next) {
  return specifier === "@seats/db" ? { url: dbModule, shortCircuit: true } : next(specifier, context);
} });
const { createLocalPublicationBinding } = await import("../bootstrap/local-publication-binding.ts");
hook.deregister();

const sid = (n: number) => `SM${n.toString(16).padStart(32, "0")}`;
const account = `AC${"0".repeat(32)}`, service = `MG${"1".repeat(32)}`;
const twilioEnv = { SEATS_ENV: "local", SMS_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: account, TWILIO_AUTH_TOKEN: "f".repeat(32),
  TWILIO_MESSAGING_SERVICE_SID: service, SMS_SUBMISSION_WITNESS_KEY: "5e".repeat(32) };
/** Twilio's documented refusal for a number that has opted out. */
const refuses21610: TwilioHttpTransport = async () => new Response(
  JSON.stringify({ code: 21610, message: "Attempt to send to unsubscribed recipient", more_info: "https://www.twilio.com/docs/errors/21610", status: 400 }),
  { status: 400, headers: { "content-type": "application/json" } });

let h: Harness;
let worker: pg.Pool;
let phoneSeq = 0;

interface Member { tenantId: string; personId: string; phone: string }
/** A member with a stored number who has agreed to texts on it. */
async function member(name: string): Promise<Member> {
  const phone = `+1555012${(7000 + ++phoneSeq).toString()}`;
  const seeded = await seedMember(h, { givenName: name, birthDate: "1980-01-01", phone });
  await ownerRows(h, `INSERT INTO text_consent (tenant_id, person_id, phone, state, route, recorded_by, recorded_at)
    VALUES ($1::uuid, $2::uuid, $3, 'given', 'web', $2::uuid, '2026-12-01T12:00:00Z')`, [seeded.tenantId, seeded.actorId, phone]);
  await ownerRows(h, `INSERT INTO consent_event (tenant_id, event_id, person_id, phone, kind, recorded_by, recorded_at, detail)
    VALUES ($1::uuid, gen_random_uuid(), $2::uuid, $3, 'consent-web', $2::uuid, '2026-12-01T12:00:00Z', '{}'::jsonb)`, [seeded.tenantId, seeded.actorId, phone]);
  return { tenantId: seeded.tenantId, personId: seeded.actorId, phone };
}
/** Everything a STOP stores for one member, with the person's own id reduced to "self". */
async function stored(m: Member) {
  const consent = await ownerRows<{ state: string; route: string; by_self: boolean }>(h,
    "SELECT state, route, recorded_by = person_id AS by_self FROM text_consent WHERE tenant_id = $1::uuid AND person_id = $2::uuid AND phone = $3",
    [m.tenantId, m.personId, m.phone]);
  const stops = await ownerRows<{ kind: string; by_self: boolean }>(h,
    "SELECT kind, recorded_by = person_id AS by_self FROM consent_event WHERE tenant_id = $1::uuid AND person_id = $2::uuid AND phone = $3 AND kind = 'stop'",
    [m.tenantId, m.personId, m.phone]);
  return { consent, stops };
}
const AFTER_STOP = { consent: [{ state: "stopped", route: "stop", by_self: true }], stops: [{ kind: "stop", by_self: true }] };
const inboundStop = (m: Member, n: number) => worker.query("SELECT known FROM public.seats_twilio_reply_consent($1, 'stop', $2)", [m.phone, sid(n)]);
const text = (m: Member, n: number, body: string, iso: string): TwilioInboundMessage => ({ sid: sid(n), from: m.phone, body, sentAt: new Date(iso) });

before(async () => {
  h = await openHarness();
  await admitLocalMockDelivery(h.ownerUrl, "test");
  const url = new URL(h.ownerUrl);
  url.username = "seats_worker";
  url.password = (await passwords()).worker;
  worker = new pg.Pool({ connectionString: url.toString(), max: 2 });
});
after(async () => {
  await worker.end();
  await h.close();
});

test("exit 1 (reminder): a 21610 refusal leaves the member's stored consent identical to an inbound STOP", async () => {
  const [refused, replied] = [await member("Ana"), await member("Bea")];
  await inboundStop(replied, 1);
  assert.deepEqual(await stored(replied), AFTER_STOP, "the reference: what an inbound STOP stores");

  const finished: unknown[] = [];
  // The real job and the real R1 function as seats_worker; the tick, claim, witness and finish
  // steps are scripted so the test needs no event fixture.
  const pool = { query: (sql: string, params?: unknown[]) =>
    sql.includes("seats_tick_local_event_reminders") ? Promise.resolve({ rows: [] })
      : sql.includes("seats_claim_local_event_reminders") ? Promise.resolve({ rows: [{ notice: randomUUID(), destination: refused.phone, locale: "en" }] })
        : sql.includes("seats_witness_local_event_reminder") ? Promise.resolve({ rows: [{ ok: true }] })
          : sql.includes("seats_finish_local_event_reminder") ? (finished.push(params?.[1]), Promise.resolve({ rows: [{ ok: true }] }))
            : worker.query(sql, params) } as unknown as pg.Pool;
  const selected = selectSmsProvider(twilioEnv, refuses21610);
  assert.equal(selected.kind, "twilio");
  if (selected.kind !== "twilio") return;
  await dispatchLocalEventReminders(pool, selected.provider);
  assert.deepEqual(finished, ["failed"], "the reminder still ends failed and is not resent");
  assert.deepEqual(await stored(refused), await stored(replied));

  await dispatchLocalEventReminders(pool, selected.provider);
  assert.equal(await recordProviderOptOut(worker, refused.phone), false, "an already stopped number writes nothing");
  assert.equal((await stored(refused)).stops.length, 1, "repeated refusals record one STOP");
});

test("exit 1 (notice): a 21610 refusal on a ride notice records the same STOP", async () => {
  const refused = await member("Cy");
  const source = { tenantId: refused.tenantId, sourceOutboxId: randomUUID(), recipientPersonId: refused.personId };
  const claim = { notice_tenant_id: source.tenantId, notice_recipient_id: source.recipientPersonId, notice_audience: "requester",
    notice_destination: refused.phone, notice_template: "rider-assignment.v1", notice_template_version: 1, notice_locale: "en",
    notice_params: { driverFirstName: "Dana", vehicle: "Blue Honda", readyWindow: "9:00 AM - 9:15 AM", leg: "outbound" } };
  const events: Record<string, unknown>[] = [];
  const pool = { query: (sql: string, params?: unknown[]) => {
    if (sql.includes("seats_twilio_refusal_stop")) return worker.query(sql, params);
    if (sql.startsWith("SET TRANSACTION")) return Promise.resolve([]);
    if (sql.includes("seats_read_local_notice_schedule")) return Promise.resolve([{ notice_timezone: "UTC", notice_class: "first_assignment",
      notice_state: "pending", database_now: new Date("2026-12-12T15:00:00Z") }]);
    if (sql.includes("seats_claim_local_notice_dispatch")) return Promise.resolve([claim]);
    if (sql.includes("seats_witness_local_notice_dispatch")) return Promise.resolve([{ stored: true }]);
    if (sql.includes("seats_record_local_notice_outcome")) return Promise.resolve([{ recorded: true }]);
    return Promise.reject(new Error("unexpected SQL: " + sql));
  } } as unknown as pg.Pool;
  const selected = selectSmsProvider(twilioEnv, refuses21610);
  if (selected.kind !== "twilio") throw new Error("twilio expected");
  const binding = createLocalPublicationBinding({ pool, witnessKey: selected.witnessKey, witnessKeyId: selected.witnessKeyId,
    publicBaseUrl: "http://127.0.0.1:20950", provider: selected.provider, log: event => events.push(event) });
  await assert.rejects(binding.dispatchCommitted(source, selected.provider), /retained for reconciliation/, "the notice outcome is unchanged");
  assert.deepEqual(await stored(refused), AFTER_STOP);
  assert.ok(events.some(e => e.event === "publication-notice-optout" && e.recorded === "stopped"), JSON.stringify(events));
  assert.equal(JSON.stringify(events).includes(refused.phone), false, "no phone number in the log");
});

test("exit 2: the catch-up reader stores a repeated message id once, in the order sent, and moves its cursor only after a complete pass", async () => {
  const [dee, eli] = [await member("Dee"), await member("Eli")];
  const seen = async () => (await worker.query<{ seen: Date | null }>("SELECT public.seats_twilio_inbound_seen() AS seen")).rows[0]!.seen;
  assert.equal(await seen(), null, "no pass has completed yet");

  const sinces: Date[] = [];
  // This machine's clock is three hours fast. Only Twilio's times may decide what has been read.
  const fastClock = () => new Date("2026-12-06T18:00:00Z");
  const twilioNewest = new Date("2026-12-06T14:59:00Z"); // a text Seats sent, the newest row listed
  const listing = (newestSentAt: Date | null, ...messages: TwilioInboundMessage[]) =>
    ({ listInbound: async (query: { since: Date }) => { sinces.push(query.since); return { unusable: 0, messages, newestSentAt }; } });
  const provider = listing(twilioNewest,
    text(dee, 20, "Stop", "2026-12-06T14:55:00Z"),
    text(eli, 21, "STOP", "2026-12-06T14:56:00Z"), text(eli, 22, "START", "2026-12-06T14:57:00Z"),
    text(dee, 23, "thanks!", "2026-12-06T14:58:00Z"));

  // Nothing listed yet: nothing is recorded as seen, and the next pass still reads a day back.
  assert.deepEqual(await syncInboundReplies(worker, listing(null), fastClock), { read: 0, stops: 0, starts: 0, unusable: 0 });
  assert.equal(await seen(), null);

  assert.deepEqual(await syncInboundReplies(worker, provider, fastClock), { read: 4, stops: 2, starts: 1, unusable: 0 });
  assert.deepEqual(sinces, Array(2).fill(new Date(fastClock().getTime() - INBOUND_FIRST_WINDOW_MS)), "before Twilio has listed anything the reader looks one day back");
  assert.deepEqual(await stored(dee), AFTER_STOP);
  assert.deepEqual((await stored(eli)).consent, [{ state: "given", route: "reply-yes", by_self: true }], "STOP then START ends as on");
  assert.deepEqual(await seen(), twilioNewest, "the place kept is Twilio's newest sent time, not the fast local clock");

  // The next pass re-reads the overlap before Twilio's time and so sees the same message ids again.
  assert.deepEqual(await syncInboundReplies(worker, provider, fastClock), { read: 4, stops: 2, starts: 1, unusable: 0 });
  assert.deepEqual(sinces[2], new Date(twilioNewest.getTime() - INBOUND_OVERLAP_MS), "a fast local clock cannot skip a STOP");
  assert.equal((await stored(dee)).stops.length, 1, "the same message id is recorded once");
  assert.equal((await stored(eli)).stops.length, 1);
  assert.deepEqual((await stored(eli)).consent, [{ state: "given", route: "reply-yes", by_self: true }], "a replayed STOP does not undo the later START");

  // An unreadable list records nothing as seen; an empty one or an older time never moves the place back.
  assert.equal(await syncInboundReplies(worker, { listInbound: async () => null }, fastClock), null);
  await syncInboundReplies(worker, listing(null), fastClock);
  await syncInboundReplies(worker, listing(new Date("2026-12-06T14:00:00Z")), fastClock);
  assert.deepEqual(await seen(), twilioNewest);
  const later = new Date("2026-12-06T15:30:00Z");
  await syncInboundReplies(worker, listing(later), fastClock);
  assert.deepEqual(await seen(), later);
});

test("exit 4 (reminder): a sent reminder with a Twilio id takes its final status too, until three days after its event", async () => {
  const [fay, gus] = [await member("Fay"), await member("Gus")];
  const witness = { version: "v1", keyId: "00000000-0000-4000-8000-000000000001", mac: "c".repeat(64) };
  // The smallest event a reminder row can point at (as in the P11 webhook test), starting at `startsAt`.
  const reminder = async (who: Member, provider: string, startsAt: string) => {
    const event = randomUUID(), series = randomUUID(), outbox = randomUUID();
    const day = startsAt.slice(0, 10), before = (hours: number) => new Date(Date.parse(startsAt) - hours * 3_600_000).toISOString();
    await ownerRows(h, `INSERT INTO event_series (tenant_id, series_id, label, start_local, duration_minutes, venue, effective_from, version, kind)
      VALUES ($1::uuid, $2::uuid, 'R1 social', '18:00', 60, 'Hall', $3, 1, 'one_off')`, [RIVERSIDE, series, day]);
    await ownerRows(h, `INSERT INTO occurrence (tenant_id, occurrence_id, series_id, local_date, start_local, venue, status, revision, input_version, progress_version, kind)
      VALUES ($1::uuid, $2::uuid, $3::uuid, $4, '18:00', 'Hall', 'scheduled', 1, 1, 0, 'one_off')`, [RIVERSIDE, event, series, day]);
    await ownerRows(h, `INSERT INTO one_off_event (tenant_id, occurrence_id, timezone, starts_at, ends_at, destination_place_id, destination_revision, draft, preview_digest,
        request_opens_at, confirmation_closes_at, publish_at, request_closes_at, driver_offer_opens_at, driver_offer_closes_at)
      VALUES ($1::uuid, $2::uuid, 'America/New_York', $4, $5, 'hall', 1, '{}', $3, $6, $7, $7, $8, $6, $7)`,
      [RIVERSIDE, event, "a".repeat(64), startsAt, before(-1), before(59), before(35), before(11)]);
    await ownerRows(h, `INSERT INTO one_off_event_revision (tenant_id, occurrence_id, revision, draft, preview_digest, status, recorded_by, recorded_at)
      VALUES ($1::uuid, $2::uuid, 1, '{}', $3, 'scheduled', $4::uuid, $5)`, [RIVERSIDE, event, "a".repeat(64), who.personId, before(60)]);
    await ownerRows(h, `INSERT INTO domain_outbox (tenant_id, outbox_id, command_id, intent, payload, created_at)
      VALUES ($1::uuid, $2::uuid, gen_random_uuid(), 'r1.fixture', '{}', now())`, [RIVERSIDE, outbox]);
    await ownerRows(h, `INSERT INTO local_event_reminder (tenant_id, occurrence_id, revision, source_outbox_id, scheduled_at, due_at, expires_at, state)
      VALUES ($1::uuid, $2::uuid, 1, $3::uuid, $4, $5, $6, 'completed')`, [RIVERSIDE, event, outbox, before(60), before(35), startsAt]);
    const rows = await ownerRows<{ notice: string }>(h, `INSERT INTO local_event_reminder_recipient
        (tenant_id, occurrence_id, revision, person_id, state, provider_sid, witness_key_id, witness_mac)
      VALUES ($1::uuid, $2::uuid, 1, $3::uuid, 'sent', $4, $5, $6) RETURNING notice_id::text AS notice`,
      [RIVERSIDE, event, who.personId, provider, witness.keyId, witness.mac]);
    const notice = rows[0]!.notice;
    return { notice, state: async () => (await ownerRows<{ state: string }>(h, "SELECT state FROM local_event_reminder_recipient WHERE notice_id = $1::uuid", [notice]))[0]!.state };
  };
  const recent = await reminder(fay, sid(40), new Date(Date.now() + 86_400_000).toISOString());
  const longPast = await reminder(gus, sid(41), new Date(Date.now() - 10 * 86_400_000).toISOString());
  const asked: unknown[] = [];
  const provider: Pick<SmsProvider, "fetchKnown"> = { fetchKnown: async (submission) => {
    asked.push(submission);
    return { sid: submission.sid, status: "delivered", providerTime: null };
  } };
  const reminderSids = [sid(40), sid(41)];
  const result = await refreshDeliveryStatus(worker, provider);
  assert.deepEqual((asked as { sid: string }[]).filter(a => reminderSids.includes(a.sid)), [{ sid: sid(40), clientRef: recent.notice, witness }],
    "the reminder is asked about with its notice id and stored witness; one long past its event is not asked about");
  assert.ok(result.updated >= 1);
  assert.deepEqual([await recent.state(), await longPast.state()], ["delivered", "sent"]);
});

test("exit 4: a text still at accepted takes its final status from the provider's fetchKnown, forward only", async () => {
  const witness = { version: "v1" as const, keyId: "00000000-0000-4000-8000-000000000001", mac: "b".repeat(64) };
  const notice = async (provider: string) => {
    const [intentId, attemptId] = [randomUUID(), randomUUID()];
    await ownerRows(h,
      `INSERT INTO message_intent (tenant_id, intent_id, state, source_outbox_id, plan_id, occurrence_id, recipient_person_id, logical_key,
         purpose, delivery_class, template_id, template_version, params, revision_pins, subject_revision)
       VALUES ($1::uuid, $2::uuid, 'provider_accepted', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), $3,
         'assignment', 'first_assignment', 'rider_assignment', 1, '{}'::jsonb, '{}'::jsonb, 1)`, [RIVERSIDE, intentId, `r1-${provider}`]);
    await ownerRows(h, `INSERT INTO delivery_attempt (tenant_id, attempt_id, intent_id, client_ref, provider_sid, state, request_witness)
      VALUES ($1::uuid, $2::uuid, $3::uuid, $2::text, $4, 'provider_accepted', $5::jsonb)`, [RIVERSIDE, attemptId, intentId, provider, JSON.stringify(witness)]);
    return { attemptId, state: async () => (await ownerRows<{ state: string }>(h, "SELECT state FROM delivery_attempt WHERE attempt_id = $1::uuid", [attemptId]))[0]!.state };
  };
  const [arrived, lost, onItsWay, unanswered] = [await notice(sid(30)), await notice(sid(31)), await notice(sid(32)), await notice(sid(33))];
  const answers: Record<string, "delivered" | "undelivered" | "accepted" | null> = { [sid(30)]: "delivered", [sid(31)]: "undelivered", [sid(32)]: "accepted", [sid(33)]: null };
  const asked: { sid: string; clientRef: string; witness: unknown }[] = [];
  const provider: Pick<SmsProvider, "fetchKnown"> = { fetchKnown: async (submission) => {
    asked.push(submission);
    const status = answers[submission.sid];
    return status ? { sid: submission.sid, status, providerTime: null } : null;
  } };
  assert.deepEqual(await refreshDeliveryStatus(worker, provider), { checked: 4, updated: 2 });
  assert.deepEqual(asked.find(a => a.sid === sid(30)), { sid: sid(30), clientRef: arrived.attemptId, witness }, "fetchKnown gets the stored reference and witness");
  assert.deepEqual([await arrived.state(), await lost.state(), await onItsWay.state(), await unanswered.state()],
    ["delivered", "definite_failure", "provider_accepted", "provider_accepted"]);
  // Final rows are no longer listed, and a later contrary answer cannot move them.
  answers[sid(30)] = "undelivered";
  assert.deepEqual(await refreshDeliveryStatus(worker, provider), { checked: 2, updated: 0 });
  assert.equal(await arrived.state(), "delivered");
});

test("grants: the API login cannot call the worker-only R1 functions", async () => {
  for (const call of ["SELECT public.seats_twilio_refusal_stop('+15550127999')", "SELECT public.seats_twilio_inbound_seen()",
    "SELECT public.seats_twilio_inbound_advance(now())", "SELECT * FROM public.seats_twilio_accepted_texts(1)"]) {
    await assert.rejects(h.appPool.query(call), { code: "42501" }, call);
  }
  await assert.rejects(worker.query("SELECT * FROM public.twilio_inbound_cursor"), { code: "42501" }, "no table privilege for the worker");
});

import assert from "node:assert/strict";

export const ids = Object.freeze({
  tenant: "d1330000-0000-4000-8000-000000000001", actor: "d1330000-0000-4000-8000-000000000002",
  occurrence: "d1330000-0000-4000-8000-000000000003", series: "d1330000-0000-4000-8000-000000000004",
  request: "d1330000-0000-4000-8000-000000000005", person: "d1330000-0000-4000-8000-000000000006",
  before: "2026-11-14T20:59:59.999Z", close: "2026-11-14T21:00:00.000Z", after: "2026-11-14T21:00:00.001Z",
});

export const SQL = Object.freeze({
  occurrenceLock: `SELECT o.occurrence_id::text, o.series_id::text, o.local_date::text,
         to_char(o.start_local, 'HH24:MI') AS start_local, o.venue, o.status, o.revision,
         o.input_version, o.progress_version, o.fresh_answers_from, t.timezone
  FROM occurrence o
  JOIN tenant t ON t.tenant_id = o.tenant_id
  WHERE o.tenant_id = $1::uuid AND o.occurrence_id = $2::uuid FOR UPDATE OF o`,
  requestIds: `SELECT r.request_id::text FROM ride_request r WHERE r.tenant_id = $1::uuid AND r.occurrence_id = $2::uuid
     ORDER BY r.request_id`,
  requestLock: "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
  requestRow: `SELECT occurrence_id::text, requested_by::text, confirmation_phase, version, received_at
     FROM ride_request WHERE tenant_id = $1::uuid AND request_id = $2::uuid FOR UPDATE`,
  riders: "SELECT person_id::text FROM request_person WHERE tenant_id = $1::uuid AND request_id = $2::uuid ORDER BY person_id",
  answers: `SELECT person_id::text, value, answered_by::text, received_at, recorded_seq::text
     FROM request_answer WHERE tenant_id = $1::uuid AND request_id = $2::uuid`,
  legs: `SELECT leg, intent, state, reason_class, required_from FROM request_leg
     WHERE tenant_id = $1::uuid AND request_id = $2::uuid ORDER BY CASE leg WHEN 'outbound' THEN 0 ELSE 1 END`,
  standingUpdate: `UPDATE standing_booking b SET change_status = 'not_confirmed'
     FROM standing_ride s
     WHERE s.tenant_id = b.tenant_id AND s.standing_id = b.standing_id
       AND b.tenant_id = $1::uuid AND b.occurrence_id = $2::uuid AND b.change_status = 'awaiting_contact'
     RETURNING s.participant_id::text`,
  leaderInsert: `INSERT INTO leader_call_item (tenant_id, item_id, occurrence_id, person_id, reason, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'standing_change_unconfirmed', $5::timestamptz)
       ON CONFLICT (tenant_id, occurrence_id, person_id, reason) DO NOTHING`,
});

type Query = <T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) => Promise<T[]>;
type Options = { now: string; capability?: boolean; occurrenceMissing?: boolean; missingFacts?: boolean; standingBatches?: readonly (readonly { participant_id: string }[])[] };
type Facts = { isChild: boolean; textConsent: boolean; assisted: boolean; hasPhone: boolean };
const normalize = (sql: string) => sql.replace(/\s+/g, " ").trim();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class CloseConsumerTx {
  readonly query: Query;
  readonly events: string[] = [];
  readonly calls: Array<{ statement: keyof typeof SQL; sql: string; params: readonly unknown[] }> = [];
  readonly factsReads: Array<{ tenant: string; people: readonly string[]; on: string | undefined }> = [];
  readonly fakeLeaderItems: Array<{ itemId: string; personId: string; reason: string; createdAt: string }> = [];
  readonly declaredFakeStatusEffects: Array<{ personId: string; status: "not_confirmed" }> = [];
  readonly existingRequests = [{ requestId: ids.request, version: 7, phase: "received" }];
  readonly existingBookings = [{ requestId: ids.request, outcome: "booked", occurrenceId: ids.occurrence }];
  readonly authorized: { tenantId: string; actorId: string; capabilities: string[] };
  readonly clock: { now(): Date };
  readonly deps: { facts: { read(tx: { query: Query }, tenant: string, people: readonly string[], on?: string): Promise<Map<string, Facts>> } };
  clockReads = 0;
  private completedLocks = 0;
  private batch = 0;
  private readonly options: Options;

  constructor(options: Options) {
    assert.ok([ids.before, ids.close, ids.after].some(value => value === options.now));
    this.options = structuredClone(options);
    this.authorized = { tenantId: ids.tenant, actorId: ids.actor, capabilities: options.capability === false ? [] : ["weekly_close"] };
    this.clock = { now: () => {
      assert.equal(this.completedLocks, this.clockReads + 1, "one clock read only after each completed occurrence lock");
      this.clockReads++; this.events.push("clock"); return new Date(this.options.now);
    } };
    this.deps = { facts: { read: async (tx, tenant, people, on) => {
      assert.equal(this.options.missingFacts, true, "unexpected facts callback: no default facts reader permitted");
      assert.equal(tx, this); assert.equal(tenant, ids.tenant); assert.deepEqual(people, [ids.person]); assert.equal(on, "2026-11-15");
      this.events.push("facts"); this.factsReads.push({ tenant, people: [...people], on });
      return new Map<string, Facts>();
    } } };
    const owner = this;
    this.query = async function<T extends Record<string, unknown>>(this: CloseConsumerTx, sql: string, params: readonly unknown[] = []): Promise<T[]> {
      assert.equal(this, owner, "query uses original own DATA receiver");
      const entry = Object.entries(SQL).find(([, literal]) => normalize(sql) === normalize(literal));
      if (!entry) throw new Error("Unknown close-consumer SQL; no backend fallback");
      const statement = entry[0] as keyof typeof SQL;
      assert.equal(params.length, statement === "requestLock" ? 1 : statement === "leaderInsert" ? 5 : 2, "exact query arity");
      if (statement === "requestLock") assert.deepEqual(params, [`demand:request:${ids.tenant}:${ids.request}`]);
      else {
        assert.equal(params[0], ids.tenant);
        if (statement === "leaderInsert") {
          assert.equal(typeof params[1], "string"); assert.match(params[1] as string, uuid);
          assert.equal(params[2], ids.occurrence); assert.equal(params[3], ids.person); assert.equal(params[4], owner.options.now);
          assert.ok(!owner.fakeLeaderItems.some(item => item.itemId === params[1]));
        } else assert.equal(params[1], ["occurrenceLock", "requestIds", "standingUpdate"].includes(statement) ? ids.occurrence : ids.request);
      }
      if (["requestLock", "requestRow", "riders", "answers", "legs"].includes(statement)) assert.equal(owner.options.missingFacts, true, "unexpected request detail callback");
      let rows: Record<string, unknown>[] = [];
      if (statement === "occurrenceLock") {
        if (!owner.options.occurrenceMissing) {
          rows = [{ occurrence_id: ids.occurrence, series_id: ids.series, local_date: "2026-11-15", start_local: "11:00", venue: "Synthetic venue", status: "scheduled", revision: 1, input_version: 3, progress_version: 0, fresh_answers_from: null, timezone: "America/New_York" }];
          owner.completedLocks++;
        }
      } else if (statement === "requestIds") rows = owner.options.missingFacts ? [{ request_id: ids.request }] : [];
      else if (statement === "requestRow") rows = [{ occurrence_id: ids.occurrence, requested_by: ids.actor, confirmation_phase: "before_ask", version: 7, received_at: new Date("2026-11-13T18:00:00.000Z") }];
      else if (statement === "riders") rows = [{ person_id: ids.person }];
      else if (statement === "standingUpdate") {
        const batches = owner.options.standingBatches ?? [];
        assert.ok(owner.batch < batches.length, "unexpected standing callback");
        const selected = batches[owner.batch++]!;
        for (const row of selected) { assert.deepEqual(row, { participant_id: ids.person }); owner.declaredFakeStatusEffects.push({ personId: row.participant_id, status: "not_confirmed" }); }
        rows = selected.map(row => ({ ...row }));
      } else if (statement === "leaderInsert") owner.fakeLeaderItems.push({ itemId: params[1] as string, personId: ids.person, reason: "standing_change_unconfirmed", createdAt: params[4] as string });
      owner.calls.push({ statement, sql, params: structuredClone(params) }); owner.events.push(statement);
      return structuredClone(rows) as T[];
    };
  }
}

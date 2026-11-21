import assert from "node:assert/strict";

export const ids = Object.freeze({
  tenant: "d1300000-0000-4000-8000-000000000001", actor: "d1300000-0000-4000-8000-000000000002",
  occurrence: "d1300000-0000-4000-8000-000000000003", series: "d1300000-0000-4000-8000-000000000004",
  request: "d1300000-0000-4000-8000-000000000005", person: "d1300000-0000-4000-8000-000000000006",
});
export const times = Object.freeze({
  received: "2026-11-13T18:00:00.000Z", answer: "2026-11-14T15:00:00.000Z",
  requiredFrom: "2026-11-15T13:30:00.000Z", meeting: "2026-11-15T16:00:00.000Z",
  beforeMeeting: "2026-11-15T15:59:59.999Z",
});
export const occurrence = () => ({
  occurrenceId: ids.occurrence, seriesId: ids.series, localDate: { year: 2026, month: 11, day: 15 },
  start: { hour: 11, minute: 0 }, venue: "Synthetic late-leg venue", status: "scheduled" as const,
  revision: 1, inputVersion: 3, progressVersion: 0, freshAnswersFrom: null, timeZone: "America/New_York",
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
  leaderInsert: `INSERT INTO leader_call_item (tenant_id, item_id, occurrence_id, person_id, reason, created_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'late_leg_required', $5::timestamptz)
           ON CONFLICT (tenant_id, occurrence_id, person_id, reason)
           DO UPDATE SET resolved_at = NULL, resolved_by = NULL`,
  outboxInsert: `INSERT INTO domain_outbox (tenant_id, outbox_id, command_id, intent, payload, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6::timestamptz)`,
  legUpdate: `UPDATE request_leg SET state = $4, reason_class = $5
         WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND leg = $3`,
  requestVersion: `UPDATE ride_request SET version = version + 1
     WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND version = $3
     RETURNING version`,
  standingUpdate: `UPDATE standing_booking b SET change_status = 'not_confirmed'
     FROM standing_ride s
     WHERE s.tenant_id = b.tenant_id AND s.standing_id = b.standing_id
       AND b.tenant_id = $1::uuid AND b.occurrence_id = $2::uuid AND b.change_status = 'awaiting_contact'
     RETURNING s.participant_id::text`,
  occurrenceVersion: `UPDATE occurrence SET input_version = input_version + 1
     WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND input_version = $3
     RETURNING input_version`,
});
type Query = <T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) => Promise<T[]>;
type Fact = { isChild: boolean; textConsent: boolean; assisted: boolean; hasPhone: boolean };
type Call = { statement: keyof typeof SQL; params: readonly unknown[] };
export type HandoffPayload = { request_id: string; occurrence_id: string; leg: string; received_at: string; route: string; logical_key: string };
export const expectedPayload: HandoffPayload = Object.freeze({
  request_id: ids.request, occurrence_id: ids.occurrence, leg: "return", received_at: times.requiredFrom,
  route: "leaders_only", logical_key: `late-leg:${ids.request}:return:${times.requiredFrom}:leaders`,
});
const normalize = (sql: string) => sql.replace(/\s+/g, " ").trim();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A query/row-contract fake, not a database, transaction, queue or notification implementation. */
export class LateLegTx {
  readonly query: Query;
  readonly now: string;
  readonly authorized = { tenantId: ids.tenant, actorId: ids.actor, capabilities: ["weekly_close"] };
  readonly events: string[] = [];
  readonly calls: Call[] = [];
  readonly fakeWrites: Call[] = [];
  readonly factsReads: Array<{ tenant: string; people: readonly string[]; on: string | undefined }> = [];
  readonly fakeLeaderItems: Array<{ itemId: string; personId: string; reason: string; createdAt: string }> = [];
  readonly outbox: Array<{ outboxId: string; commandId: string; intent: string; payload: HandoffPayload; createdAt: string }> = [];
  readonly generatedIds: string[] = [];
  readonly booking = { requestId: ids.request, occurrenceId: ids.occurrence, outcome: "booked", changeStatus: "confirmed" };
  returnState: "late_pending" | "unmet" = "late_pending";
  requestVersion = 7;
  occurrenceInputVersion = 3;
  clockReads = 0;
  private completedLocks = 0;
  readonly clock = { now: (): Date => {
    assert.equal(this.completedLocks, this.clockReads + 1, "clock follows actual occurrence lock callback");
    this.clockReads++; this.events.push("clock"); return new Date(this.now);
  } };
  readonly deps = { facts: { read: async (tx: { query: Query }, tenant: string, people: readonly string[], on?: string): Promise<Map<string, Fact>> => {
    assert.equal(tx, this); assert.equal(tenant, ids.tenant); assert.deepEqual(people, [ids.person]); assert.equal(on, "2026-11-15");
    this.events.push("facts"); this.factsReads.push({ tenant, people: [...people], on });
    return new Map([[ids.person, { isChild: false, textConsent: true, assisted: false, hasPhone: true }]]);
  } } };

  constructor(now: typeof times.meeting | typeof times.beforeMeeting) {
    assert.ok(now === times.meeting || now === times.beforeMeeting, "only the two fixed fixture instants");
    this.now = now;
    const owner = this;
    const acceptUuid = (value: unknown): string => {
      assert.equal(typeof value, "string"); assert.match(value as string, uuid);
      assert.ok(!Object.values(ids).includes(value as typeof ids.tenant), "generated UUID is not a fixed fixture identity");
      assert.ok(!owner.generatedIds.includes(value as string), "generated UUID roles remain distinct");
      owner.generatedIds.push(value as string); return value as string;
    };
    this.query = async function<T extends Record<string, unknown>>(this: LateLegTx, sql: string, params: readonly unknown[] = []): Promise<T[]> {
      assert.equal(this, owner, "original own DATA query receiver");
      const found = Object.entries(SQL).find(([, literal]) => normalize(sql) === normalize(literal));
      if (!found) throw new Error("Unknown late-leg SQL; no backend, queue or permissive fallback");
      const statement = found[0] as keyof typeof SQL;
      let rows: Record<string, unknown>[] = [], writes = false;
      if (statement === "requestLock") assert.deepEqual(params, [`demand:request:${ids.tenant}:${ids.request}`]);
      else if (["occurrenceLock", "requestIds", "standingUpdate"].includes(statement)) assert.deepEqual(params, [ids.tenant, ids.occurrence]);
      else if (["requestRow", "riders", "answers", "legs"].includes(statement)) assert.deepEqual(params, [ids.tenant, ids.request]);
      if (statement === "occurrenceLock") {
        rows = [{ occurrence_id: ids.occurrence, series_id: ids.series, local_date: "2026-11-15", start_local: "11:00", venue: "Synthetic late-leg venue", status: "scheduled", revision: 1, input_version: owner.occurrenceInputVersion, progress_version: 0, fresh_answers_from: null, timezone: "America/New_York" }];
        owner.completedLocks++;
      } else if (statement === "requestIds") rows = [{ request_id: ids.request }];
      else if (statement === "requestRow") rows = [{ occurrence_id: ids.occurrence, requested_by: ids.person, confirmation_phase: "before_ask", version: owner.requestVersion, received_at: new Date(times.received) }];
      else if (statement === "riders") rows = [{ person_id: ids.person }];
      else if (statement === "answers") rows = [{ person_id: ids.person, value: "yes", answered_by: ids.person, received_at: new Date(times.answer), recorded_seq: "1" }];
      else if (statement === "legs") rows = [
        { leg: "outbound", intent: "declined", state: null, reason_class: null, required_from: null },
        { leg: "return", intent: "required", state: owner.returnState, reason_class: null, required_from: new Date(times.requiredFrom) },
      ];
      else if (statement === "leaderInsert") {
        const itemId = acceptUuid(params[1]);
        assert.deepEqual(params, [ids.tenant, itemId, ids.occurrence, ids.person, owner.now]);
        owner.fakeLeaderItems.push({ itemId, personId: ids.person, reason: "late_leg_required", createdAt: owner.now }); writes = true;
      } else if (statement === "outboxInsert") {
        const outboxId = acceptUuid(params[1]), commandId = acceptUuid(params[2]);
        assert.deepEqual(params, [ids.tenant, outboxId, commandId, "demand.late_leg_handoff", JSON.stringify(expectedPayload), owner.now]);
        owner.outbox.push({ outboxId, commandId, intent: "demand.late_leg_handoff", payload: JSON.parse(params[4] as string) as HandoffPayload, createdAt: owner.now }); writes = true;
      } else if (statement === "legUpdate") {
        assert.deepEqual(params, [ids.tenant, ids.request, "return", "unmet", null]);
        assert.equal(owner.returnState, "late_pending"); owner.returnState = "unmet"; writes = true;
      } else if (statement === "requestVersion") {
        assert.deepEqual(params, [ids.tenant, ids.request, 7]); assert.equal(owner.requestVersion, 7);
        owner.requestVersion++; rows = [{ version: owner.requestVersion }]; writes = true;
      } else if (statement === "occurrenceVersion") {
        assert.deepEqual(params, [ids.tenant, ids.occurrence, 3]); assert.equal(owner.occurrenceInputVersion, 3);
        owner.occurrenceInputVersion++; rows = [{ input_version: owner.occurrenceInputVersion }]; writes = true;
      } else if (statement === "standingUpdate") {
        // No awaiting_contact booking: this query returns no participant and writes nothing.
        assert.equal(owner.booking.changeStatus, "confirmed");
      } else if (statement !== "requestLock") throw new Error("Unimplemented late-leg SQL");
      const call = { statement, params: structuredClone(params) };
      owner.calls.push(call); owner.events.push(statement); if (writes) owner.fakeWrites.push(structuredClone(call));
      return structuredClone(rows) as T[];
    };
  }
}

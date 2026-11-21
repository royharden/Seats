import assert from "node:assert/strict";

export const ids = Object.freeze({
  tenant: "d1340000-0000-4000-8000-000000000001", actor: "d1340000-0000-4000-8000-000000000002",
  occurrence: "d1340000-0000-4000-8000-000000000003", series: "d1340000-0000-4000-8000-000000000004",
  request: "d1340000-0000-4000-8000-000000000005", person: "d1340000-0000-4000-8000-000000000006",
  now: "2026-11-14T21:00:00.000Z",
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
  leaderInsert: `INSERT INTO leader_call_item (tenant_id, item_id, occurrence_id, person_id, reason, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'standing_change_unconfirmed', $5::timestamptz)
       ON CONFLICT (tenant_id, occurrence_id, person_id, reason) DO NOTHING`,
  occurrenceVersion: `UPDATE occurrence SET input_version = input_version + 1
     WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND input_version = $3
     RETURNING input_version`,
});
type Query = <T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) => Promise<T[]>;
type Fact = { isChild: boolean; textConsent: boolean; assisted: boolean; hasPhone: boolean };
type Call = { statement: keyof typeof SQL; params: readonly unknown[] };
const normalize = (sql: string) => sql.replace(/\s+/g, " ").trim();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class ChangedCloseTx {
  readonly query: Query;
  readonly authorized = { tenantId: ids.tenant, actorId: ids.actor, capabilities: ["weekly_close"] };
  readonly events: string[] = [];
  readonly calls: Call[] = [];
  readonly fakeWrites: Call[] = [];
  readonly factsReads: Array<{ tenant: string; people: readonly string[]; on: string | undefined }> = [];
  readonly fakeLeaderItems: Array<{ itemId: string; personId: string; reason: string; createdAt: string }> = [];
  readonly outbox: unknown[] = [];
  readonly booking = { requestId: ids.request, outcome: "booked", occurrenceId: ids.occurrence };
  outboundState: "awaiting_confirmation" | "excluded_no_reply" = "awaiting_confirmation";
  requestVersion = 7;
  occurrenceInputVersion = 3;
  standingStatus: "awaiting_contact" | "not_confirmed" = "awaiting_contact";
  clockReads = 0;
  private completedLocks = 0;
  readonly clock = { now: (): Date => {
    assert.equal(this.completedLocks, this.clockReads + 1, "one clock read after actual occurrence lock callback");
    this.clockReads++; this.events.push("clock"); return new Date(ids.now);
  } };
  readonly deps = { facts: { read: async (tx: { query: Query }, tenant: string, people: readonly string[], on?: string): Promise<Map<string, Fact>> => {
    assert.equal(tx, this); assert.equal(tenant, ids.tenant); assert.deepEqual(people, [ids.person]); assert.equal(on, "2026-11-15");
    this.events.push("facts"); this.factsReads.push({ tenant, people: [...people], on });
    return new Map([[ids.person, { isChild: false, textConsent: true, assisted: false, hasPhone: true }]]);
  } } };

  constructor() {
    const owner = this;
    this.query = async function<T extends Record<string, unknown>>(this: ChangedCloseTx, sql: string, params: readonly unknown[] = []): Promise<T[]> {
      assert.equal(this, owner, "original own DATA query receiver");
      const found = Object.entries(SQL).find(([, literal]) => normalize(sql) === normalize(literal));
      if (!found) throw new Error("Unknown changed-close SQL; no backend or outbox fallback");
      const statement = found[0] as keyof typeof SQL;
      const arity = statement === "requestLock" ? 1 : ["legUpdate", "leaderInsert"].includes(statement) ? 5 : ["requestVersion", "occurrenceVersion"].includes(statement) ? 3 : 2;
      assert.equal(params.length, arity, "exact query arity");
      if (statement === "requestLock") assert.deepEqual(params, [`demand:request:${ids.tenant}:${ids.request}`]);
      else {
        assert.equal(params[0], ids.tenant);
        if (statement === "leaderInsert") {
          assert.equal(typeof params[1], "string"); assert.match(params[1] as string, uuid);
          assert.equal(params[2], ids.occurrence); assert.equal(params[3], ids.person); assert.equal(params[4], ids.now);
          assert.ok(!owner.fakeLeaderItems.some(item => item.itemId === params[1]));
        } else assert.equal(params[1], ["occurrenceLock", "requestIds", "standingUpdate", "occurrenceVersion"].includes(statement) ? ids.occurrence : ids.request);
      }
      let rows: Record<string, unknown>[] = [];
      let writes = false;
      if (statement === "occurrenceLock") {
        rows = [{ occurrence_id: ids.occurrence, series_id: ids.series, local_date: "2026-11-15", start_local: "11:00", venue: "Synthetic venue", status: "scheduled", revision: 1, input_version: owner.occurrenceInputVersion, progress_version: 0, fresh_answers_from: null, timezone: "America/New_York" }];
        owner.completedLocks++;
      } else if (statement === "requestIds") rows = [{ request_id: ids.request }];
      else if (statement === "requestRow") rows = [{ occurrence_id: ids.occurrence, requested_by: ids.person, confirmation_phase: "before_ask", version: owner.requestVersion, received_at: new Date("2026-11-13T18:00:00.000Z") }];
      else if (statement === "riders") rows = [{ person_id: ids.person }];
      else if (statement === "legs") rows = [
        { leg: "outbound", intent: "required", state: owner.outboundState, reason_class: null, required_from: null },
        { leg: "return", intent: "declined", state: null, reason_class: null, required_from: null },
      ];
      else if (statement === "legUpdate") {
        assert.deepEqual(params, [ids.tenant, ids.request, "outbound", "excluded_no_reply", null]);
        owner.outboundState = "excluded_no_reply"; writes = true;
      } else if (statement === "requestVersion") {
        assert.equal(params[2], owner.requestVersion); owner.requestVersion++; rows = [{ version: owner.requestVersion }]; writes = true;
      } else if (statement === "standingUpdate" && owner.standingStatus === "awaiting_contact") {
        owner.standingStatus = "not_confirmed"; rows = [{ participant_id: ids.person }]; writes = true;
      } else if (statement === "leaderInsert") {
        owner.fakeLeaderItems.push({ itemId: params[1] as string, personId: ids.person, reason: "standing_change_unconfirmed", createdAt: ids.now }); writes = true;
      } else if (statement === "occurrenceVersion") {
        assert.equal(params[2], owner.occurrenceInputVersion); owner.occurrenceInputVersion++; rows = [{ input_version: owner.occurrenceInputVersion }]; writes = true;
      }
      const call = { statement, params: structuredClone(params) };
      owner.calls.push(call); owner.events.push(statement); if (writes) owner.fakeWrites.push(structuredClone(call));
      return structuredClone(rows) as T[];
    };
  }
}

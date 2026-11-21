/** In-memory SQL protocol for standing-rides.ts, never PostgreSQL/transaction proof.
 * Exact normalized statements + arity only; unknown SQL/foreign writes throw.
 * No pool, environment, socket, people harness, receipt shortcut or default facts. */
import assert from "node:assert/strict";
import type { Tx } from "@seats/db";
import type { AuthorizedContext, Clock, CommandEnvelope } from "@seats/shared";
import type { StandingDependencies } from "../src/standing-rides.ts";
import type { MemberFacts } from "../src/member-facts-placeholder.ts";

export const id = (n: number): string => `c1000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const ids = { tenant: id(1), series: id(2), participant: id(3), contact: id(4), coordinator: id(5), chase: id(6), worker: id(7), outsider: id(8), standing: id(9), past: id(10), due: id(11), sunday: id(12), next: id(13), later: id(14) };
export const coordinator: AuthorizedContext = { tenantId: ids.tenant, actorId: ids.coordinator, capabilities: ["enrollment_coordinator"] };
export const contact: AuthorizedContext = { tenantId: ids.tenant, actorId: ids.contact, capabilities: ["member"] };
export const chase: AuthorizedContext = { tenantId: ids.tenant, actorId: ids.chase, capabilities: ["chase_seat"] };
export const worker: AuthorizedContext = { tenantId: ids.tenant, actorId: ids.worker, capabilities: ["weekly_close", "messaging_worker"] };
export const clock: Clock = { now: () => new Date("2026-10-16T15:00:00.000Z") };
export const fixedClock = (at: string): Clock => ({ now: () => new Date(at) });
export const command = (number: number, payload: unknown, version = 1, tenant = ids.tenant): CommandEnvelope =>
  ({ command_id: id(100 + number), expected_version: version, tenant_context: tenant, payload });
export const enrollPayload = (since = "2026-08-16") => ({ series_id: ids.series, participant_id: ids.participant, contact_id: ids.contact, since, address_line: "Fictional pickup", outbound: "required", return: "required" });
export const actionPayload = (action: "confirm_review" | "leave_out" | "stop") => ({ standing_id: ids.standing, action, source: "web" });

const normalize = (sql: string): string => sql.trim().replace(/\s+/g, " ");
// Literal source protocol; no includes()/startsWith() matching of SQL.
export const SQL = {
  lock: "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
  receipt: "SELECT payload_digest, committed_version, result FROM command_receipt WHERE tenant_id = $1::uuid AND actor_id = $2::uuid AND command_id = $3::uuid",
  putReceipt: "INSERT INTO command_receipt (tenant_id, actor_id, command_id, payload_digest, result, committed_version, created_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6, $7::timestamptz)",
  series: "SELECT 1 FROM event_series WHERE tenant_id = $1::uuid AND series_id = $2::uuid",
  putStanding: "INSERT INTO standing_ride (tenant_id, standing_id, series_id, participant_id, contact_id, enrolled_by, address_line, outbound, return_leg, since, review_due, version, created_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7, $8, $9, $10::date, $11::date, 1, $12::timestamptz)",
  standingSeries: "SELECT series_id::text FROM standing_ride WHERE tenant_id = $1::uuid AND standing_id = $2::uuid",
  occurrenceSeries: "SELECT series_id::text FROM occurrence WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid",
  timezone: "SELECT timezone FROM tenant WHERE tenant_id = $1::uuid",
  affected: "SELECT occurrence_id::text FROM occurrence WHERE tenant_id = $1::uuid AND series_id = $2::uuid AND local_date >= $3::date AND ($4::date IS NULL OR local_date = $4::date) ORDER BY occurrence_id",
  standing: "SELECT standing_id::text, series_id::text, participant_id::text, contact_id::text, enrolled_by::text, address_line, outbound, return_leg, since::text, review_due::text, version, stopped_at FROM standing_ride WHERE tenant_id = $1::uuid AND standing_id = $2::uuid FOR UPDATE",
  occurrence: "SELECT o.occurrence_id::text, o.series_id::text, o.local_date::text, to_char(o.start_local, 'HH24:MI') AS start_local, o.venue, o.status, o.revision, o.input_version, o.progress_version, o.fresh_answers_from, t.timezone FROM occurrence o JOIN tenant t ON t.tenant_id = o.tenant_id WHERE o.tenant_id = $1::uuid AND o.occurrence_id = $2::uuid FOR UPDATE OF o",
  review: "INSERT INTO standing_review (tenant_id, review_id, standing_id, confirmed_by, recorded_by, source, confirmed_at, previous_due, next_due) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7::timestamptz, $8::date, $9::date)",
  advance: "UPDATE standing_ride SET version = version + 1 WHERE tenant_id = $1::uuid AND standing_id = $2::uuid AND version = $3 RETURNING version",
  advanceReview: "UPDATE standing_ride SET version = version + 1, review_due = $4::date WHERE tenant_id = $1::uuid AND standing_id = $2::uuid AND version = $3 RETURNING version",
  advanceStop: "UPDATE standing_ride SET version = version + 1, stopped_at = $4::timestamptz, stopped_by = $5::uuid WHERE tenant_id = $1::uuid AND standing_id = $2::uuid AND version = $3 RETURNING version",
  exclude: "INSERT INTO standing_exclusion (tenant_id, standing_id, local_date, recorded_by, recorded_at) VALUES ($1::uuid, $2::uuid, $3::date, $4::uuid, $5::timestamptz) ON CONFLICT DO NOTHING",
  bookedDate: "SELECT b.occurrence_id::text, b.request_id::text FROM standing_booking b JOIN occurrence o ON o.tenant_id = b.tenant_id AND o.occurrence_id = b.occurrence_id WHERE b.tenant_id = $1::uuid AND b.standing_id = $2::uuid AND o.local_date = $3::date AND b.outcome = 'booked'",
  bookedFuture: "SELECT b.occurrence_id::text, b.request_id::text FROM standing_booking b JOIN occurrence o ON o.tenant_id = b.tenant_id AND o.occurrence_id = b.occurrence_id WHERE b.tenant_id = $1::uuid AND b.standing_id = $2::uuid AND o.local_date >= $3::date AND b.outcome = 'booked'",
  cancelLegs: "UPDATE request_leg SET state = 'cancelled', reason_class = 'withdrawn' WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND intent = 'required' AND state <> 'cancelled'",
  releaseLegs: "UPDATE request_rider_leg SET active = false WHERE tenant_id = $1::uuid AND request_id = $2::uuid",
  requestVersion: "SELECT version FROM ride_request WHERE tenant_id = $1::uuid AND request_id = $2::uuid FOR UPDATE",
  advanceRequest: "UPDATE ride_request SET version = version + 1 WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND version = $3 RETURNING version",
  advanceOccurrence: "UPDATE occurrence SET input_version = input_version + 1 WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND input_version = $3 RETURNING input_version",
  advanceBookingOccurrence: "UPDATE occurrence SET input_version = input_version + 1 WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND input_version = $3",
  markExcluded: "UPDATE standing_booking SET outcome = 'excluded', request_id = NULL, decided_at = $4::timestamptz WHERE tenant_id = $1::uuid AND standing_id = $2::uuid AND occurrence_id = $3::uuid",
  markStopped: "UPDATE standing_booking SET outcome = 'stopped', request_id = NULL, decided_at = $4::timestamptz WHERE tenant_id = $1::uuid AND standing_id = $2::uuid AND occurrence_id = $3::uuid",
  outbox: "INSERT INTO domain_outbox (tenant_id, outbox_id, command_id, intent, payload, created_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6::timestamptz)",
  screen: "SELECT contact_id::text, stopped_at IS NOT NULL AS stopped FROM standing_ride WHERE tenant_id = $1::uuid AND standing_id = $2::uuid",
  rides: "SELECT s.standing_id::text, s.series_id::text, s.participant_id::text, s.contact_id::text, s.enrolled_by::text, s.address_line, s.outbound, s.return_leg, s.since::text, s.review_due::text, s.version, s.stopped_at, EXISTS (SELECT 1 FROM standing_booking b WHERE b.tenant_id = s.tenant_id AND b.standing_id = s.standing_id AND b.occurrence_id = $3::uuid) AS decided, EXISTS (SELECT 1 FROM standing_exclusion e WHERE e.tenant_id = s.tenant_id AND e.standing_id = s.standing_id AND e.local_date = $4::date) AS excluded FROM standing_ride s WHERE s.tenant_id = $1::uuid AND s.series_id = $2::uuid AND s.since <= $4::date ORDER BY s.standing_id FOR UPDATE OF s",
  callItem: "INSERT INTO leader_call_item (tenant_id, item_id, occurrence_id, person_id, reason, created_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'unconfirmed_standing', $5::timestamptz) ON CONFLICT (tenant_id, occurrence_id, person_id, reason) DO NOTHING",
  heldLeg: "SELECT 1 FROM request_rider_leg WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND active AND person_id = $3::uuid AND leg = ANY($4::text[])",
  pickup: "INSERT INTO pickup_snapshot (tenant_id, snapshot_id, person_id, address_line, source, created_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'entered', $5::timestamptz)",
  request: "INSERT INTO ride_request (tenant_id, request_id, occurrence_id, requested_by, pickup_snapshot_id, confirmation_phase, version, occurrence_revision, created_command_id, received_at, created_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, 1, $7, $2::uuid, $8::timestamptz, $8::timestamptz)",
  person: "INSERT INTO request_person (tenant_id, request_id, person_id) VALUES ($1::uuid, $2::uuid, $3::uuid)",
  leg: "INSERT INTO request_leg (tenant_id, request_id, leg, intent, state) VALUES ($1::uuid, $2::uuid, $3, $4, $5)",
  riderLeg: "INSERT INTO request_rider_leg (tenant_id, request_id, person_id, leg, occurrence_id, active) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, true)",
  booking: "INSERT INTO standing_booking (tenant_id, standing_id, occurrence_id, outcome, request_id, decided_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6::timestamptz)",
  confirmChange: "UPDATE standing_booking SET change_status = 'confirmed' WHERE tenant_id = $1::uuid AND standing_id = $2::uuid AND occurrence_id = $3::uuid AND change_status IN ('awaiting_contact', 'not_confirmed') RETURNING 1",
} as const;

export interface StandingRow {
  standing_id: string; series_id: string; participant_id: string; contact_id: string; enrolled_by: string;
  address_line: string; outbound: "required" | "declined"; return_leg: "required" | "declined";
  since: string; review_due: string; version: number; stopped_at: Date | null;
}
export interface OccurrenceRow {
  occurrence_id: string; series_id: string; local_date: string; start_local: string; venue: string;
  status: string; revision: number; input_version: number; progress_version: number; fresh_answers_from: null; timezone: string;
}
export interface RequestRow {
  requestId: string; occurrenceId: string; requestedBy: string; snapshotId: string; phase: string;
  version: number; occurrenceRevision: number; receivedAt: string;
}
export interface BookingRow { standingId: string; occurrenceId: string; outcome: string; requestId: string | null; decidedAt: string; changeStatus: string | null }
export interface LegRow { requestId: string; leg: string; intent: string; state: string | null; reason?: string }
export interface RiderLegRow { requestId: string; personId: string; leg: string; occurrenceId: string; active: boolean }
type ReceiptRow = { payload_digest: string; result: Record<string, unknown>; committed_version: number };
type ReviewRow = { standingId: string; confirmedBy: string; recordedBy: string; source: string; confirmedAt: string; previousDue: string; nextDue: string };

export class StandingReviewTx implements Tx {
  readonly query: Tx["query"];
  readonly log: Array<{ statement: keyof typeof SQL; sql: string; params: readonly unknown[] }> = [];
  readonly standings = new Map<string, StandingRow>();
  readonly occurrences = new Map<string, OccurrenceRow>();
  readonly receipts = new Map<string, ReceiptRow>();
  readonly reviews: ReviewRow[] = [];
  readonly exclusions = new Map<string, { standingId: string; localDate: string; recordedBy: string; recordedAt: string }>();
  readonly bookings = new Map<string, BookingRow>();
  readonly requests = new Map<string, RequestRow>();
  readonly pickups: Array<{ snapshotId: string; personId: string; address: string }> = [];
  readonly persons: Array<{ requestId: string; personId: string }> = [];
  readonly legs: LegRow[] = [];
  readonly riderLegs: RiderLegRow[] = [];
  readonly callItems = new Map<string, { occurrenceId: string; personId: string; reason: string }>();
  readonly outbox: Array<{ commandId: string; intent: string; payload: Record<string, unknown>; createdAt: string }> = [];
  readonly missingFacts = new Set<string>();
  readonly factsReads: Array<{ tenant: string; people: readonly string[]; on: string }> = [];
  readonly deps: StandingDependencies;

  constructor(seed = true) {
    const owner = this;
    this.query = async function<T extends Record<string, unknown>>(this: Tx, sql: string, params: readonly unknown[] = []): Promise<T[]> {
      assert.equal(this, owner, "SQL uses the original fixture receiver");
      return structuredClone(owner.execute(sql, params)) as T[];
    };
    for (const [key, date] of [[ids.past, "2026-08-16"], [ids.due, "2026-10-11"], [ids.sunday, "2026-10-18"], [ids.next, "2026-10-25"], [ids.later, "2026-11-01"]]) {
      this.occurrences.set(key!, { occurrence_id: key!, series_id: ids.series, local_date: date!, start_local: "11:00", venue: "Fictional venue", status: "scheduled", revision: 1, input_version: 3, progress_version: 0, fresh_answers_from: null, timezone: "America/New_York" });
    }
    if (seed) this.seedStanding();
    this.deps = { facts: { read: async (tx, tenant, people, on) => {
      assert.equal(tx, this); assert.equal(tenant, ids.tenant); assert.ok(on);
      this.factsReads.push({ tenant, people: [...people], on });
      const rows = new Map<string, MemberFacts>();
      for (const person of people) {
        assert.ok(person === ids.participant || person === ids.contact, "only explicit synthetic facts exist");
        if (!this.missingFacts.has(person)) rows.set(person, { isChild: false, assisted: false, textConsent: person === ids.contact, hasPhone: person === ids.contact });
      }
      return rows;
    } } };
  }

  seedStanding(patch: Partial<StandingRow> = {}): StandingRow {
    const row: StandingRow = { standing_id: ids.standing, series_id: ids.series, participant_id: ids.participant, contact_id: ids.contact, enrolled_by: ids.coordinator, address_line: "Fictional pickup", outbound: "required", return_leg: "required", since: "2026-08-16", review_due: "2026-10-11", version: 1, stopped_at: null, ...patch };
    this.standings.set(row.standing_id, structuredClone(row)); return structuredClone(row);
  }
  booking(occurrenceId: string): BookingRow | undefined { return this.bookings.get(`${ids.standing}:${occurrenceId}`); }
  domainState(): unknown {
    return structuredClone({ standings: [...this.standings], reviews: this.reviews, exclusions: [...this.exclusions], bookings: [...this.bookings], requests: [...this.requests], pickups: this.pickups, persons: this.persons, legs: this.legs, riderLegs: this.riderLegs, calls: [...this.callItems], outbox: this.outbox, occurrences: [...this.occurrences] });
  }
  seedPastBooking(): string {
    const requestId = id(60);
    this.requests.set(requestId, { requestId, occurrenceId: ids.past, requestedBy: ids.participant, snapshotId: id(61), phase: "standing", version: 1, occurrenceRevision: 1, receivedAt: "2026-08-14T15:00:00.000Z" });
    this.legs.push({ requestId, leg: "outbound", intent: "required", state: "confirmed" });
    this.riderLegs.push({ requestId, occurrenceId: ids.past, personId: ids.participant, leg: "outbound", active: true });
    this.bookings.set(`${ids.standing}:${ids.past}`, { standingId: ids.standing, occurrenceId: ids.past, outcome: "booked", requestId, decidedAt: "2026-08-14T15:00:00.000Z", changeStatus: null });
    return requestId;
  }

  private execute(sql: string, p: readonly unknown[]): Record<string, unknown>[] {
    const statement = (Object.keys(SQL) as Array<keyof typeof SQL>).find(name => normalize(SQL[name]) === normalize(sql));
    if (!statement) throw new Error(`Unrecognized standing fixture SQL: ${sql}`);
    const placeholders = [...SQL[statement].matchAll(/\$(\d+)/g)].map(m => Number(m[1]));
    const arity = Math.max(0, ...placeholders);
    assert.equal(p.length, arity, `exact bind arity for ${statement}`);
    this.log.push({ statement, sql, params: structuredClone(p) });
    if (statement === "lock") { assert.equal(typeof p[0], "string"); assert.match(String(p[0]), /^demand:(?:command|standing-series):/); return []; }
    const tenant = String(p[0]);
    if (tenant !== ids.tenant) {
      assert.ok(!/^(?:INSERT|UPDATE|DELETE)/.test(normalize(sql)), "foreign write never simulated as success"); return [];
    }
    const string = (index: number): string => { assert.equal(typeof p[index], "string"); return p[index] as string; };
    const number = (index: number): number => { assert.equal(typeof p[index], "number"); assert.ok(Number.isSafeInteger(p[index])); return p[index] as number; };
    const ride = (): StandingRow => { const row = this.standings.get(string(1)); assert.ok(row, "standing must exist before mutation"); return row; };
    const req = (): RequestRow => { const row = this.requests.get(string(1)); assert.ok(row, "request must exist before mutation"); return row; };
    const occ = (): OccurrenceRow => { const row = this.occurrences.get(string(1)); assert.ok(row, "occurrence must exist before mutation"); return row; };
    switch (statement) {
      case "receipt": { const row = this.receipts.get(`${tenant}:${string(1)}:${string(2)}`); return row ? [row] : []; }
      case "putReceipt": { const key = `${tenant}:${string(1)}:${string(2)}`; assert.equal(this.receipts.has(key), false, "receipt inserted once"); this.receipts.set(key, { payload_digest: string(3), result: JSON.parse(string(4)) as Record<string, unknown>, committed_version: number(5) }); return []; }
      case "series": return p[1] === ids.series ? [{ present: 1 }] : [];
      case "putStanding": {
        assert.equal(this.standings.has(string(1)), false); assert.equal(p[2], ids.series); assert.equal(p[3], ids.participant); assert.equal(p[4], ids.contact);
        assert.ok(p[7] === "required" || p[7] === "declined"); assert.ok(p[8] === "required" || p[8] === "declined");
        this.standings.set(string(1), { standing_id: string(1), series_id: string(2), participant_id: string(3), contact_id: string(4), enrolled_by: string(5), address_line: string(6), outbound: p[7], return_leg: p[8], since: string(9), review_due: string(10), version: 1, stopped_at: null }); return [];
      }
      case "standingSeries": { const row = this.standings.get(string(1)); return row ? [{ series_id: row.series_id }] : []; }
      case "occurrenceSeries": { const row = this.occurrences.get(string(1)); return row ? [{ series_id: row.series_id }] : []; }
      case "timezone": return [{ timezone: "America/New_York" }];
      case "affected": return [...this.occurrences.values()].filter(o => o.series_id === p[1] && o.local_date >= string(2) && (p[3] === null || o.local_date === p[3])).sort((a, b) => a.occurrence_id.localeCompare(b.occurrence_id)).map(o => ({ occurrence_id: o.occurrence_id }));
      case "standing": { const row = this.standings.get(string(1)); return row ? [{ ...row }] : []; }
      case "occurrence": { const row = this.occurrences.get(string(1)); return row ? [{ ...row }] : []; }
      case "review": this.reviews.push({ standingId: string(2), confirmedBy: string(3), recordedBy: string(4), source: string(5), confirmedAt: string(6), previousDue: string(7), nextDue: string(8) }); return [];
      case "advance": case "advanceReview": case "advanceStop": {
        const row = ride(); if (row.version !== number(2)) return [];
        row.version++; if (statement === "advanceReview") row.review_due = string(3); if (statement === "advanceStop") { row.stopped_at = new Date(string(3)); assert.equal(p[4], row.contact_id); } return [{ version: row.version }];
      }
      case "exclude": this.exclusions.set(`${string(1)}:${string(2)}`, { standingId: string(1), localDate: string(2), recordedBy: string(3), recordedAt: string(4) }); return [];
      case "bookedDate": case "bookedFuture": return [...this.bookings.values()].filter(b => b.standingId === p[1] && b.outcome === "booked" && (statement === "bookedDate" ? this.occurrences.get(b.occurrenceId)!.local_date === p[2] : this.occurrences.get(b.occurrenceId)!.local_date >= string(2))).map(b => ({ occurrence_id: b.occurrenceId, request_id: b.requestId }));
      case "cancelLegs": for (const row of this.legs) if (row.requestId === p[1] && row.intent === "required" && row.state !== "cancelled") { row.state = "cancelled"; row.reason = "withdrawn"; } return [];
      case "releaseLegs": for (const row of this.riderLegs) if (row.requestId === p[1]) row.active = false; return [];
      case "requestVersion": { const row = this.requests.get(string(1)); return row ? [{ version: row.version }] : []; }
      case "advanceRequest": { const row = req(); if (row.version !== number(2)) return []; return [{ version: ++row.version }]; }
      case "advanceOccurrence": case "advanceBookingOccurrence": { const row = occ(); if (row.input_version !== number(2)) return []; row.input_version++; return statement === "advanceOccurrence" ? [{ input_version: row.input_version }] : []; }
      case "markExcluded": case "markStopped": { const row = this.bookings.get(`${string(1)}:${string(2)}`); assert.ok(row); row.outcome = statement === "markExcluded" ? "excluded" : "stopped"; row.requestId = null; row.decidedAt = string(3); return []; }
      case "outbox": this.outbox.push({ commandId: string(2), intent: string(3), payload: JSON.parse(string(4)) as Record<string, unknown>, createdAt: string(5) }); return [];
      case "screen": { const row = this.standings.get(string(1)); return row ? [{ contact_id: row.contact_id, stopped: row.stopped_at !== null }] : []; }
      case "rides": return [...this.standings.values()].filter(s => s.series_id === p[1] && s.since <= string(3)).sort((a, b) => a.standing_id.localeCompare(b.standing_id)).map(s => ({ ...s, decided: this.bookings.has(`${s.standing_id}:${string(2)}`), excluded: this.exclusions.has(`${s.standing_id}:${string(3)}`) }));
      case "callItem": this.callItems.set(`${string(2)}:${string(3)}:unconfirmed_standing`, { occurrenceId: string(2), personId: string(3), reason: "unconfirmed_standing" }); return [];
      case "heldLeg": { assert.ok(Array.isArray(p[3])); return this.riderLegs.some(l => l.active && l.occurrenceId === p[1] && l.personId === p[2] && (p[3] as unknown[]).includes(l.leg)) ? [{ present: 1 }] : []; }
      case "pickup": this.pickups.push({ snapshotId: string(1), personId: string(2), address: string(3) }); return [];
      case "request": { assert.equal(this.requests.has(string(1)), false); this.requests.set(string(1), { requestId: string(1), occurrenceId: string(2), requestedBy: string(3), snapshotId: string(4), phase: string(5), version: 1, occurrenceRevision: number(6), receivedAt: string(7) }); return []; }
      case "person": this.persons.push({ requestId: string(1), personId: string(2) }); return [];
      case "leg": { assert.ok(p[4] === null || typeof p[4] === "string"); this.legs.push({ requestId: string(1), leg: string(2), intent: string(3), state: p[4] }); return []; }
      case "riderLeg": this.riderLegs.push({ requestId: string(1), personId: string(2), leg: string(3), occurrenceId: string(4), active: true }); return [];
      case "booking": { const key = `${string(1)}:${string(2)}`; assert.equal(this.bookings.has(key), false, "one decision per standing/occurrence"); assert.ok(p[4] === null || typeof p[4] === "string"); this.bookings.set(key, { standingId: string(1), occurrenceId: string(2), outcome: string(3), requestId: p[4], decidedAt: string(5), changeStatus: null }); return []; }
      case "confirmChange": { const row = this.bookings.get(`${string(1)}:${string(2)}`); if (!row || !["awaiting_contact", "not_confirmed"].includes(row.changeStatus ?? "")) return []; row.changeStatus = "confirmed"; return [{ confirmed: 1 }]; }
    }
    throw new Error(`Unhandled standing fixture statement: ${statement}`);
  }
}

/** Addressing guard only, not proof of rendered/provider delivery. Subject IDs in
 * audit/domain payloads are not themselves addressed recipients. */
export function assertNoParticipantAddressed(tx: StandingReviewTx): void {
  const addressedKeys = new Set(["recipient", "recipient_id", "recipientId", "to", "to_person_id", "toPersonId", "person_id", "personId"]);
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { for (const child of value) visit(child); return; }
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (addressedKeys.has(key)) assert.notEqual(child, ids.participant, `no personal recipient at ${key}`);
      visit(child);
    }
  };
  for (const item of tx.outbox) visit(item.payload);
}

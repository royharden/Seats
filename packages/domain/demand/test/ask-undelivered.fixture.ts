import assert from "node:assert/strict";

export const ids = Object.freeze({
  tenant: "d1404000-0000-4000-8000-000000000001", foreignTenant: "d1404000-0000-4000-8000-000000000002",
  actor: "d1404000-0000-4000-8000-000000000003", occurrence: "d1404000-0000-4000-8000-000000000004",
  series: "d1404000-0000-4000-8000-000000000005", person: "d1404000-0000-4000-8000-000000000006",
  command: "d1404000-0000-4000-8000-000000000007", existingItem: "d1404000-0000-4000-8000-000000000008",
  now: "2026-11-14T17:00:00.000Z", existingCreatedAt: "2026-11-14T16:59:00.000Z",
});
export const SQL = Object.freeze({
  occurrenceLock: `SELECT o.occurrence_id::text, o.series_id::text, o.local_date::text,
         to_char(o.start_local, 'HH24:MI') AS start_local, o.venue, o.status, o.revision,
         o.input_version, o.progress_version, o.fresh_answers_from, t.timezone
  FROM occurrence o
  JOIN tenant t ON t.tenant_id = o.tenant_id
  WHERE o.tenant_id = $1::uuid AND o.occurrence_id = $2::uuid FOR UPDATE OF o`,
  leaderInsert: `INSERT INTO leader_call_item (tenant_id, item_id, occurrence_id, person_id, reason, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'ask_undelivered', $5::timestamptz)
     ON CONFLICT (tenant_id, occurrence_id, person_id, reason) DO NOTHING
     RETURNING item_id::text`,
  leaderLookup: `SELECT item_id::text FROM leader_call_item
     WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND person_id = $3::uuid AND reason = 'ask_undelivered'`,
});
type Query = <T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) => Promise<T[]>;
type Mode = "insert" | "conflict" | "tenant_refusal";
type Call = { statement: keyof typeof SQL; params: readonly unknown[] };
type Item = { tenantId: string; itemId: string; occurrenceId: string; personId: string; reason: string; createdAt: string };
const normalize = (sql: string) => sql.replace(/\s+/g, " ").trim();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Fixed query/row-contract fake. No provider, queue, database or authorization adapter. */
export class AskUndeliveredTx {
  readonly query: Query;
  readonly mode: Mode;
  readonly authorized = { tenantId: ids.tenant, actorId: ids.actor, capabilities: ["messaging_worker"] };
  readonly events: string[] = [];
  readonly calls: Call[] = [];
  readonly fakeWrites: Call[] = [];
  readonly insertCandidates: string[] = [];
  readonly items: Item[];
  readonly envelope: { command_id: string; expected_version: number; tenant_context: string; payload: unknown };
  readonly occurrenceRow = { occurrence_id: ids.occurrence, series_id: ids.series, local_date: "2026-11-15", start_local: "11:00", venue: "Synthetic ask venue", status: "scheduled", revision: 1, input_version: 3, progress_version: 0, fresh_answers_from: null, timezone: "America/New_York" };
  clockReads = 0;
  private completedLocks = 0;
  readonly clock = { now: (): Date => {
    assert.notEqual(this.mode, "tenant_refusal", "refusal cannot read time");
    assert.equal(this.completedLocks, 1, "time follows successful actual occurrence lock");
    assert.equal(this.clockReads, 0, "one fixed clock read");
    this.clockReads++; this.events.push("clock"); return new Date(ids.now);
  } };

  constructor(mode: Mode) {
    assert.ok(["insert", "conflict", "tenant_refusal"].includes(mode));
    this.mode = mode;
    this.items = mode === "conflict" ? [{ tenantId: ids.tenant, itemId: ids.existingItem, occurrenceId: ids.occurrence, personId: ids.person, reason: "ask_undelivered", createdAt: ids.existingCreatedAt }] : [];
    this.envelope = {
      command_id: ids.command, expected_version: 0,
      tenant_context: mode === "tenant_refusal" ? ids.foreignTenant : ids.tenant,
      // Deliberately invalid for the refusal case: the actual tenant guard must return before parsing.
      payload: mode === "tenant_refusal" ? null : { occurrence_id: ids.occurrence, person_id: ids.person },
    };
    const owner = this;
    this.query = async function<T extends Record<string, unknown>>(this: AskUndeliveredTx, sql: string, params: readonly unknown[] = []): Promise<T[]> {
      assert.equal(this, owner, "original own DATA query receiver");
      assert.notEqual(owner.mode, "tenant_refusal", "early refusal cannot access Tx");
      const found = Object.entries(SQL).find(([, literal]) => normalize(sql) === normalize(literal));
      if (!found) throw new Error("Unknown ask-undelivered SQL; no permissive/dependency fallback");
      const statement = found[0] as keyof typeof SQL;
      let rows: Record<string, unknown>[] = [], writes = false;
      if (statement === "occurrenceLock") {
        assert.deepEqual(params, [ids.tenant, ids.occurrence]); assert.equal(owner.calls.length, 0);
        rows = [{ ...owner.occurrenceRow }]; owner.completedLocks++;
      } else if (statement === "leaderInsert") {
        assert.equal(owner.clockReads, 1); assert.equal(owner.calls.length, 1); assert.equal(params.length, 5);
        const candidate = params[1]; assert.equal(typeof candidate, "string"); assert.match(candidate as string, uuid);
        assert.ok(!Object.values(ids).some(value => value === candidate), "native UUID candidate is not a fixed identity");
        assert.equal(owner.insertCandidates.length, 0, "only one insert attempt");
        assert.deepEqual(params, [ids.tenant, candidate, ids.occurrence, ids.person, ids.now]);
        owner.insertCandidates.push(candidate as string);
        if (owner.mode === "insert") {
          assert.deepEqual(owner.items, [] as Item[]);
          const item = { tenantId: ids.tenant, itemId: candidate as string, occurrenceId: ids.occurrence, personId: ids.person, reason: "ask_undelivered", createdAt: ids.now };
          owner.items.push(item); rows = [{ item_id: item.itemId }]; writes = true;
        } else {
          assert.equal(owner.mode, "conflict"); assert.equal(owner.items.length, 1);
          // Faithful to the fixed DO NOTHING conflict: no returned insert row, no fake write.
        }
      } else if (statement === "leaderLookup") {
        assert.equal(owner.mode, "conflict"); assert.equal(owner.calls.length, 2);
        assert.deepEqual(params, [ids.tenant, ids.occurrence, ids.person]);
        assert.equal(owner.items.length, 1);
        rows = owner.items.map(item => ({ item_id: item.itemId }));
      } else throw new Error("Unimplemented ask-undelivered statement");
      const call = { statement, params: structuredClone(params) };
      owner.calls.push(call); owner.events.push(statement); if (writes) owner.fakeWrites.push(structuredClone(call));
      return structuredClone(rows) as T[];
    };
  }
}

import type { Tx } from "@seats/db";
import type { HeldPublicationSupplyAccess } from "../../dispatch/src/producer-bindings.ts";
import { createYesSupplyReader, type SupplySnapshotGrant, type StoredYes, type YesSupplyResult } from "./matching-supply.ts";
import { createSupplySqlFactPorts, type SqlSupplyGrant, type SupplySqlDependencies } from "./matching-supply-sql.ts";
import { currentEventOfferReceipt } from "./accepted-offer-receipt.ts";
import { ageOn } from "./rules.ts";

export interface HeldSqlSupplyGrant extends SqlSupplyGrant {
  /** Observed database clock immediately before the disposition port, not request time. */
  databaseNow: string;
  eventPreviewDigest?: string;
}
export interface HeldSupplySqlDependencies extends Omit<SupplySqlDependencies, "localDate" | "disposition" | "supplement"> {
  disposition(grant: HeldSqlSupplyGrant, stored: StoredYes, tx: Tx): ReturnType<SupplySqlDependencies["disposition"]>;
  /** Exact repository-minted held capability, not the serializable grant DTO. */
  supplement(grant:HeldSqlSupplyGrant,stored:StoredYes,tx:Tx,access:HeldPublicationSupplyAccess<Tx>):ReturnType<SupplySqlDependencies["supplement"]>;
}

/** Actual stored state and tenant-local current date from one database clock observation.
 * No transaction/context/lock mutation. The repository owns canonical authority,
 * occurrence and input locks; this reader does not assert selected resource locks.
 */
export const HELD_SUPPLY_STATE_SQL = `WITH observed AS MATERIALIZED (SELECT clock_timestamp() AS now)
 SELECT o.local_date::text AS sunday, o.status, o.revision, o.input_version, o.kind,
 o.fresh_answers_from::text, t.timezone, observed.now::text AS database_now,
 (observed.now AT TIME ZONE t.timezone)::date::text AS local_today,
 current_setting('seats.tenant_id', true) AS context_tenant,
 current_setting('transaction_isolation') AS isolation
 FROM occurrence o JOIN tenant t ON t.tenant_id=o.tenant_id CROSS JOIN observed
 WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid`;

const HELD_EVENT_EDITION_SQL = `SELECT e.preview_digest FROM one_off_event e
 JOIN one_off_event_revision v ON v.tenant_id=e.tenant_id AND v.occurrence_id=e.occurrence_id
 AND v.preview_digest=e.preview_digest AND v.revision=$3 AND v.status='scheduled'
 WHERE e.tenant_id=$1::uuid AND e.occurrence_id=$2::uuid`;

/** Driver membership/claim/attributed eligibility are CURRENT stored facts.
 * Missing readiness columns or permissions fail closed; no inferred missionary=false.
 * Ride-along children need not have claimed their own account.
 */
export const HELD_SUPPLY_DRIVER_SQL = `SELECT p.person_id::text, p.account_state, p.birth_date::text,
 p.revision AS profile_revision, m.revision::text AS membership_revision,
 ('member'=ANY(m.capabilities)) AS member_active, p.full_time_missionary,
 p.missionary_recorded_at::text, p.missionary_recorded_by::text
 FROM people_profile p JOIN membership m ON m.tenant_id=p.tenant_id AND m.person_id=p.person_id
 WHERE p.tenant_id=$1::uuid AND p.person_id=$2::uuid`;

interface State extends Record<string, unknown> {
  kind: string; event_digest: string | null; sunday: string; status: string; revision: number; input_version: number;
  fresh_answers_from: string | null; timezone: string; database_now: string;
  local_today: string; context_tenant: string; isolation: string;
}
const date = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)
  && Number.isFinite(Date.parse(v + "T12:00:00Z")) && new Date(v + "T12:00:00Z").toISOString().slice(0, 10) === v;
const instant = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const fail = () => ({ ok: false as const, reason: "source_unavailable" as const });
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

/** DISTINCT current reader. Never adapts the strict public snapshot factory,
 * starts a transaction, changes context or accepts a caller-selected isolation flag.
 * Real current-purpose/disposition/supplement/intake adapters must use the passed
 * original Tx; a missing adapter cannot turn a stored YES into usable capacity.
 */
// Inferred owned V2 result until Foundation adopts reviewed D48 nullable-household
// canonical types. No cast to the incompatible inherited boolean-only reader.
export function createHeldPublicationSqlSupplyReader(deps: HeldSupplySqlDependencies) {
  return { async yesOffersForHeldPublication(requested:SupplySnapshotGrant['scope'], tx:Tx, access:HeldPublicationSupplyAccess<Tx>):Promise<YesSupplyResult> {
    const scope = Object.freeze({ tenantId: requested.tenantId, occurrenceId: requested.occurrenceId, inputVersion: requested.inputVersion });
    let first: State | null = null;
    let current: State | null = null;
    let active = true;
    const grants = new WeakMap<SupplySnapshotGrant, HeldSqlSupplyGrant>();
    const sameTuple = (a: State, b: State) => a.kind === b.kind && a.event_digest === b.event_digest && a.sunday === b.sunday && a.local_today === b.local_today
      && a.timezone === b.timezone && a.status === b.status && a.revision === b.revision
      && a.input_version === b.input_version && a.fresh_answers_from === b.fresh_answers_from;
    const live = async () => {
      if (!active || !access || typeof access.assertCurrent !== "function") throw Error("held access unavailable");
      await access.assertCurrent(tx, scope);
      // Capture this observation before the next authority await can expose aliases.
      const rows = freeze(structuredClone(await tx.query<State>(HELD_SUPPLY_STATE_SQL, [scope.tenantId, scope.occurrenceId])));
      await access.assertCurrent(tx, scope);
      const row = rows[0];
      let digest = null;
      if (rows.length === 1 && row?.kind === "one_off" && row.context_tenant === scope.tenantId) {
        const edition = await tx.query(HELD_EVENT_EDITION_SQL,[scope.tenantId,scope.occurrenceId,row.revision]);
        digest = edition.length === 1 && typeof edition[0]?.preview_digest === "string" ? edition[0].preview_digest : null;
        await access.assertCurrent(tx,scope);
      }
      const s = row && {...row,event_digest:digest};
      if (!active || rows.length !== 1 || !s || s.context_tenant !== scope.tenantId || s.isolation !== "read committed"
        || !(s.kind === "sunday" || (s.kind === "one_off" && typeof s.event_digest === "string" && /^[a-f0-9]{64}$/.test(s.event_digest)))
        || s.status !== "scheduled" || !integer(s.revision) || s.revision < 1 || !integer(s.input_version)
        || String(s.input_version) !== scope.inputVersion || !date(s.sunday) || !date(s.local_today)
        || typeof s.timezone !== "string" || !s.timezone.trim() || !instant(s.database_now)
        || (s.fresh_answers_from !== null && !instant(s.fresh_answers_from))
        || (first && !sameTuple(first, s)) || (current && Date.parse(s.database_now) < Date.parse(current.database_now))) throw Error("held source changed");
      current = freeze(structuredClone(s)); first ??= current;
    };
    const guarded: Tx = { async query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> {
      await live();
      const rows = freeze(structuredClone(await tx.query<T>(sql, params)));
      await live();
      return rows;
    } };
    const original = async <T>(work: () => Promise<T>): Promise<T> => {
      await live(); const result = freeze(structuredClone(await work())); await live(); return result;
    };
    const own = (grant: SupplySnapshotGrant, received: Tx): HeldSqlSupplyGrant => {
      const result = grants.get(grant);
      if (!active || received !== guarded || !result) throw Error("unbound held supply grant");
      return result;
    };
    const driver = async (stored: StoredYes) => {
      const event = current!;
      if (event.kind === "one_off") {
        const audience = await guarded.query(`SELECT 1 FROM membership m WHERE m.tenant_id=$1::uuid
          AND m.person_id=$2::uuid AND 'member'=ANY(m.capabilities) AND ('super-leader'=ANY(m.capabilities)
          OR EXISTS (SELECT 1 FROM occurrence_member_grant g WHERE g.tenant_id=m.tenant_id
            AND g.person_id=m.person_id AND g.occurrence_id=$3::uuid AND g.revoked_at IS NULL))`,
          [scope.tenantId, stored.driver_person_id, scope.occurrenceId]);
        if (audience.length !== 1 || !await currentEventOfferReceipt(guarded,scope.tenantId,scope.occurrenceId,
          stored.driver_person_id,stored,event.revision,event.event_digest!)) return false;
      }
      const rows = await guarded.query(HELD_SUPPLY_DRIVER_SQL, [scope.tenantId, stored.driver_person_id]);
      const p = rows[0];
      return rows.length === 1 && p?.person_id === stored.driver_person_id && p.account_state === "claimed"
        && p.member_active === true && p.full_time_missionary === false && integer(p.profile_revision) && p.profile_revision >= 1
        && date(p.birth_date) && ageOn(p.birth_date, current!.sunday) >= 18
        && typeof p.membership_revision === "string" && /^[1-9][0-9]*$/.test(p.membership_revision)
        && instant(p.missionary_recorded_at) && p.missionary_recorded_by === stored.driver_person_id;
    };
    const factDeps: SupplySqlDependencies = {
      authorize: (_s, _t) => original(() => deps.authorize(scope, tx)),
      localDate: () => current!.local_today,
      disposition: (grant, stored) => original(async () => {
        if (!await driver(stored)) return "phase_unresolved";
        return deps.disposition(freeze({ ...grant, databaseNow: current!.database_now }), stored, tx);
      }),
      supplement: (grant, stored) => original(async () => {
        if (!await driver(stored)) return null;
        const result = freeze(structuredClone(await deps.supplement(own(grant,guarded), stored, tx, access)));
        if (!result || result.fullTimeMissionary !== false || !await driver(stored)) return null;
        return result;
      }),
      acceptedSmsIntake: (grant, stored, receipt) => original(async () =>
        await deps.acceptedSmsIntake?.(grant, stored, receipt, tx) ?? "unknown"),
    };
    const facts = createSupplySqlFactPorts(factDeps, own);
    try {
      const reader = createYesSupplyReader({
        ...facts,
        async snapshot(received, actual) {
          if (actual !== guarded || received.tenantId !== scope.tenantId || received.occurrenceId !== scope.occurrenceId
            || received.inputVersion !== scope.inputVersion) return null;
          await live();
          if (!await original(() => deps.authorize(scope, tx))) return null;
          const s = current!;
          const grant: HeldSqlSupplyGrant = freeze({ scope, sunday: s.sunday, localDate: s.local_today,
            ...(s.kind === "one_off" ? { eventPreviewDigest: s.event_digest! } : {}),
            scheduled: true, occurrenceRevision: s.revision, numericInputVersion: s.input_version,
            freshAnswersFrom: s.fresh_answers_from, databaseNow: s.database_now });
          grants.set(grant, grant); return grant;
        },
      });
      const result = await reader.yesOffersForMatching(scope, guarded);
      await live();
      return result;
    } catch { return fail(); }
    finally { active = false; }
  } };
}

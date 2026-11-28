import type { Tx } from "@seats/db";
import { canonicalDigest } from "@seats/shared";
import type { SundayMatchScope } from "./matching-supply-contract.ts";
import { createYesSupplyReader, type CurrentYesFacts, type StoredYes, type SupplySnapshotGrant, type YesSupplyPorts } from "./matching-supply.ts";

/** Concrete reads of migrations 0004/0006/0008. This adapter never starts a
 * transaction, changes its context, sends messages or grants matching authority.
 * The caller must supply an authorized REPEATABLE READ/SERIALIZABLE transaction.
 * Missing schema facts remain explicit integration ports, not inferred defaults.
 */
export interface SqlSupplyGrant extends SupplySnapshotGrant {
  occurrenceRevision: number;
  numericInputVersion: number;
  freshAnswersFrom: string | null;
}
export type SupplySupplement = Pick<CurrentYesFacts,
  "resting" | "servedWorkload" | "standingLegIds" | "twoCarsOptIn" | "limitsResolved" | "legs" | "consent" | "providedRestraintsByLeg" | "rideAlongFactsByLeg"> & {
  fullTimeMissionary: boolean | null;
  vehicle: Pick<CurrentYesFacts["vehicle"], "restraintPositions" | "providedRestraints" | "supportedNeeds">;
  rideAlongs: readonly Pick<CurrentYesFacts["rideAlongs"][number], "id" | "restraint" | "seatOccupyingEquipment" | "travelNeeds" | "householdMembership">[];
};
export interface AcceptedSupplyReceipt {
  commandId: string;
  outboxId: string;
  committedVersion: number;
  committedAt: string;
}
export interface SupplySqlDependencies {
  /** Actual authenticated server/worker-purpose authority, never browser input. */
  authorize(scope: SundayMatchScope, tx: Tx): Promise<boolean>;
  localDate(): string;
  disposition(grant: SqlSupplyGrant, stored: StoredYes, tx: Tx): ReturnType<YesSupplyPorts["disposition"]>;
  /** PROVISIONAL until missionary/equipment/rest/limits/route facts are stored and
   * integrated. Person, household, seat count and license facts below come from SQL.
   * Implementations must use this same authorized transaction, not an in-memory directory.
   */
  supplement(grant: SqlSupplyGrant, stored: StoredYes, tx: Tx): Promise<SupplySupplement | null>;
  /** PROVISIONAL WP-06 intake-origin binding: existing command_receipt does NOT
   * retain original SMS phone/prompt/history. A committed offer alone cannot prove
   * acceptance before STOP. Verify the original accepted intake for THIS command,
   * driver and occurrence, independently of current delivery suppression.
   */
  acceptedSmsIntake?(grant: SqlSupplyGrant, stored: StoredYes, receipt: AcceptedSupplyReceipt, tx: Tx): Promise<"accepted_at_receipt" | "not_accepted_at_receipt" | "unknown">;
}

export const SUPPLY_SNAPSHOT_SQL = `SELECT o.local_date::text AS sunday,
 o.status, o.revision, o.input_version, o.fresh_answers_from::text,
 current_setting('seats.tenant_id', true) AS context_tenant,
 current_setting('transaction_isolation') AS isolation
 FROM occurrence o WHERE o.tenant_id = $1::uuid AND o.occurrence_id = $2::uuid`;

/** Unnest preserves the declared ride-along order, including missing profiles.
 * Household membership is CURRENT, not inferred from vehicle ownership or surname.
 */
export const SUPPLY_PEOPLE_SQL = `SELECT p.tenant_id::text AS tenant_id,q.person_id::text, q.position::integer,
 p.birth_date::text, p.sex, h.household_id::text, h.revision AS household_revision,
 hm.joined_on::text,hm.left_on::text,
 (p.person_id IS NOT NULL) AS profile_present,
 EXISTS (SELECT 1 FROM membership m WHERE m.tenant_id = $1::uuid AND m.person_id = q.person_id) AS member_present,
 s.license_attested_at IS NOT NULL AS license_attested
 FROM unnest($2::uuid[]) WITH ORDINALITY AS q(person_id, position)
 LEFT JOIN people_profile p ON p.tenant_id = $1::uuid AND p.person_id = q.person_id
 LEFT JOIN household_member hm ON hm.tenant_id = $1::uuid AND hm.person_id = q.person_id AND hm.left_on IS NULL
 LEFT JOIN household h ON h.tenant_id = hm.tenant_id AND h.household_id = hm.household_id
 LEFT JOIN supply_driver_setup s ON s.tenant_id = $1::uuid AND s.person_id = q.person_id
 ORDER BY q.position`;

/** The accepted supply command and its durable intent must agree. Refusals,
 * another actor's receipt, replaced car/legs and foreign occurrences cannot qualify.
 * This proves command acceptance only; the SMS-origin port supplies historical intake.
 */
export const SUPPLY_ACCEPTED_RECEIPT_SQL = `SELECT r.command_id::text, b.outbox_id::text,
 r.committed_version, r.created_at::text AS committed_at
 FROM command_receipt r JOIN domain_outbox b
 ON b.tenant_id = r.tenant_id AND b.command_id = r.command_id
 WHERE r.tenant_id = $1::uuid AND r.actor_id = $2::uuid
 AND r.result->>'family' = 'committed'
 AND r.result->>'commandId' = r.command_id::text
 AND r.result->>'committedVersion' = r.committed_version::text
 AND r.result->'value'->>'offerId' = $3
 AND r.result->'value'->>'vehicleId' = $4
 AND r.result->'value'->'legs' = $6::jsonb
 AND r.result->>'outboxId' = b.outbox_id::text
 AND b.intent = 'supply.offer_confirmed'
 AND b.payload->>'offer_id' = $3 AND b.payload->>'occurrence_id' = $5
 AND b.payload->'legs' = $6::jsonb`;

interface PersonRow extends Record<string, unknown> {
  person_id: string; position: number; birth_date: string | null; sex: string | null;
  household_id: string | null; household_revision: number | null;
  joined_on:string|null;left_on:string|null;
  profile_present: boolean; member_present: boolean; license_attested: boolean;
}
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const instant = (v: string) => Number.isFinite(Date.parse(v));
const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)
  && Number.isFinite(Date.parse(v + "T12:00:00Z")) && new Date(v + "T12:00:00Z").toISOString().slice(0, 10) === v;
/** Revision for the exact current0004 membership edition, not a parent link.
 * No absent-row/household defaults: this supply path requires the named current
 * driver household. Requester known-no-household handling is a separate reader. */
export function supplyHouseholdMembership(tenantId:string,personId:string,row:Record<string,unknown>){
  if(typeof row.household_id!=="string"||!row.household_id||!integer(row.household_revision)||!isDate(row.joined_on)||row.left_on!==null)return null;
  return {householdId:row.household_id,sourceRevision:canonicalDigest({schema:"seats.current-household-membership.v1",tenantId,personId,
    householdId:row.household_id,householdRevision:row.household_revision,joinedOn:row.joined_on,leftOn:null})};
}

export function createSqlYesSupplyReader(deps: SupplySqlDependencies) {
  // Grants are generated by this adapter and valid only on the exact transaction.
  const grants = new WeakMap<SupplySnapshotGrant, { tx: Tx; grant: SqlSupplyGrant }>();
  function own(grant: SupplySnapshotGrant, tx: Tx): SqlSupplyGrant {
    const value = grants.get(grant);
    if (!value || value.tx !== tx) throw new Error("unbound supply grant");
    return value.grant;
  }
  const ports: YesSupplyPorts = {
    async snapshot(scope, tx) {
      if (!(await deps.authorize(scope, tx))) return null;
      const rows = await tx.query<{ sunday: string; status: string; revision: number; input_version: number; fresh_answers_from: string | null; context_tenant: string; isolation: string }>(SUPPLY_SNAPSHOT_SQL, [scope.tenantId, scope.occurrenceId]);
      if (rows.length !== 1) return null;
      const row = rows[0]!;
      if (row.context_tenant !== scope.tenantId || !["repeatable read", "serializable"].includes(row.isolation)
        || !integer(row.revision) || row.revision < 1 || !integer(row.input_version) || !isDate(row.sunday)
        || !["scheduled", "cancelled", "no_meeting"].includes(row.status)
        || (row.fresh_answers_from !== null && !instant(row.fresh_answers_from))) return null;
      const localDate = deps.localDate();
      if (!isDate(localDate)) return null;
      // Integration boundary routing001: integer -> canonical decimal, never normalize
      // the requested stamp. "07" therefore mismatches stored 7 rather than passing.
      const version = String(row.input_version);
      const grant: SqlSupplyGrant = { scope: { tenantId: scope.tenantId, occurrenceId: scope.occurrenceId, inputVersion: version },
        sunday: row.sunday, localDate, scheduled: row.status === "scheduled", occurrenceRevision: row.revision,
        numericInputVersion: row.input_version, freshAnswersFrom: row.fresh_answers_from };
      grants.set(grant, { tx, grant });
      return grant;
    },
    ...createSupplySqlFactPorts(deps, own),
  };
  return createYesSupplyReader(ports);
}

/** Internal current-fact/receipt SQL shared by distinct public readers. No isolation bypass. */
export function createSupplySqlFactPorts(deps: SupplySqlDependencies, own: (grant: SupplySnapshotGrant, tx: Tx) => SqlSupplyGrant): Pick<YesSupplyPorts, "disposition" | "facts" | "acceptedReceipt"> {
  return {
    disposition(grant, stored, tx) { return deps.disposition(own(grant, tx), stored, tx); },
    async facts(grant, stored, tx) {
      const current = own(grant, tx);
      if (!instant(stored.answered_at) || (current.freshAnswersFrom !== null && Date.parse(stored.answered_at) < Date.parse(current.freshAnswersFrom))) return null;
      if (!Array.isArray(stored.ride_alongs) || stored.ride_alongs.some(p => p === null)) return null;
      const ids = [stored.driver_person_id, ...stored.ride_alongs];
      if (new Set(ids).size !== ids.length) return null;
      const people = await tx.query<PersonRow>(SUPPLY_PEOPLE_SQL, [grant.scope.tenantId, ids]);
      if (people.length !== ids.length || people.some((p, i) => p.person_id !== ids[i] || p.position !== i + 1
        || p.profile_present !== true || (i===0 && p.member_present !== true) || !p.household_id || !integer(p.household_revision)
        || !isDate(p.joined_on)||p.joined_on>grant.localDate||p.left_on!==null
        || !["male", "female", "unspecified"].includes(p.sex ?? "") || (p.birth_date !== null && !isDate(p.birth_date)))) return null;
      const driver = people[0]!;
      if (people.some(p => p.household_id !== driver.household_id)) return null;
      const extra = await deps.supplement(current, stored, tx);
      if (!extra || extra.rideAlongs.length !== ids.length - 1 || extra.rideAlongs.some((p,i) => p.id !== ids[i+1])) return null;
      return { resting: extra.resting, servedWorkload: extra.servedWorkload, standingLegIds: extra.standingLegIds,
        providedRestraintsByLeg:extra.providedRestraintsByLeg,
        rideAlongFactsByLeg:extra.rideAlongFactsByLeg,
        twoCarsOptIn: extra.twoCarsOptIn, limitsResolved: extra.limitsResolved, legs: extra.legs, consent: extra.consent,
        driver: { id: driver.person_id, sex: driver.sex === "unspecified" ? null : driver.sex as "male" | "female",
          birthDate: driver.birth_date, licenseAttested: driver.license_attested, fullTimeMissionary: extra.fullTimeMissionary },
        householdId: driver.household_id!, householdRevision: driver.household_revision!, membershipActive: driver.member_present,
        vehicle: { vehicleId: stored.vehicle_id, declaredSeats: stored.seat_count, restraintPositions: extra.vehicle.restraintPositions,
          providedRestraints: extra.vehicle.providedRestraints, supportedNeeds: extra.vehicle.supportedNeeds },
        rideAlongs: people.slice(1).map((p,i) => ({ id: p.person_id, role: "ride_along" as const, inDriverHousehold: null,
          householdMembership:supplyHouseholdMembership(grant.scope.tenantId,p.person_id,p)!,
          sex: p.sex === "unspecified" ? null : p.sex as "male" | "female", birthDate: p.birth_date,
          restraint: extra.rideAlongs[i]!.restraint, seatOccupyingEquipment: extra.rideAlongs[i]!.seatOccupyingEquipment,
          travelNeeds: extra.rideAlongs[i]!.travelNeeds })) };
    },
    async acceptedReceipt(grant, stored, tx) {
      const current = own(grant, tx);
      const rows = await tx.query<{ command_id: string; outbox_id: string; committed_version: number; committed_at: string }>(SUPPLY_ACCEPTED_RECEIPT_SQL,
        [grant.scope.tenantId, stored.driver_person_id, stored.offer_id, stored.vehicle_id, grant.scope.occurrenceId, JSON.stringify(stored.legs)]);
      if (rows.length !== 1) return "unknown";
      const row = rows[0]!;
      if (!integer(row.committed_version) || !instant(row.committed_at) || Date.parse(row.committed_at) < Date.parse(stored.answered_at)) return "unknown";
      return await deps.acceptedSmsIntake?.(current, stored, { commandId: row.command_id, outboxId: row.outbox_id,
        committedVersion: row.committed_version, committedAt: row.committed_at }, tx) ?? "unknown";
    },
  };
}

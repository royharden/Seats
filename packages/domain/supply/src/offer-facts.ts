import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import { ageOn, assertIsoDate } from "../../people/src/dates.ts";

/** Current SQL facts, in the same canonically fenced command transaction.
 * No browser readiness/vehicle/consent snapshot confers authority. STOP affects
 * delivery, not an explicit in-app YES or an already accepted ride obligation.
 */
export interface OfferFacts extends Record<string, unknown> {
  household_id: string | null; household_revision: number | null;
  profile_revision?: number; birth_date: string | null; full_time_missionary: boolean | null;
  missionary_recorded_by: string | null; missionary_recorded_at: string | null;
  account_state: string; message_language: string | null;
  volunteering: string | null; license_attested: boolean; tier: string | null;
  driving_vehicle_id: string | null; vehicle_id: string | null; vehicle_label:string|null;
  vehicle_household_id: string | null; seat_count: number | null;
  restraint_positions: number | null; vehicle_revision: number | null;
  vehicle_retired: boolean; consent_state: string | null;
}

export const OFFER_FACTS_SQL = `/* supply:current-facts */ SELECT
 h.household_id::text,h.revision AS household_revision,p.revision AS profile_revision,p.birth_date::text,p.account_state,p.message_language,
 (to_jsonb(p)->>'full_time_missionary')::boolean AS full_time_missionary,
 to_jsonb(p)->>'missionary_recorded_by' AS missionary_recorded_by,
 to_jsonb(p)->>'missionary_recorded_at' AS missionary_recorded_at,
 s.volunteering,s.license_attested_at IS NOT NULL AS license_attested,s.tier,s.driving_vehicle_id::text,
 v.vehicle_id::text,v.label AS vehicle_label,v.household_id::text AS vehicle_household_id,pv.seat_count,pv.restraint_positions,
 pv.revision AS vehicle_revision,
 (v.retired_at IS NOT NULL OR pv.retired_at IS NOT NULL) AS vehicle_retired,
 c.state AS consent_state
 FROM membership m JOIN people_profile p ON p.tenant_id=m.tenant_id AND p.person_id=m.person_id
 LEFT JOIN household_member hm ON hm.tenant_id=m.tenant_id AND hm.person_id=m.person_id
   AND hm.left_on IS NULL AND hm.joined_on <= $3::date
 LEFT JOIN household h ON h.tenant_id=hm.tenant_id AND h.household_id=hm.household_id
 LEFT JOIN supply_driver_setup s ON s.tenant_id=m.tenant_id AND s.person_id=m.person_id
 LEFT JOIN supply_vehicle v ON v.tenant_id=m.tenant_id AND v.vehicle_id=s.driving_vehicle_id
 LEFT JOIN supply_physical_vehicle pv ON pv.vehicle_id=v.vehicle_id
 LEFT JOIN LATERAL (SELECT cp.value FROM contact_point cp
   WHERE cp.tenant_id=m.tenant_id AND cp.person_id=m.person_id AND cp.kind='phone'
   AND cp.state IN ('verified','unverified')
   ORDER BY (cp.state='verified') DESC,cp.sign_in DESC,cp.created_at DESC,cp.contact_id LIMIT 1) phone ON true
 LEFT JOIN text_consent c ON c.tenant_id=m.tenant_id AND c.person_id=m.person_id AND c.phone=phone.value
 WHERE m.tenant_id=$1::uuid AND m.person_id=$2::uuid AND 'member'=ANY(m.capabilities)
 AND m.tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid
 AND m.person_id=NULLIF(current_setting('seats.actor_id',true),'')::uuid`;

export async function readOfferFacts(tx: Tx, actor: AuthorizedContext, today: string): Promise<OfferFacts | null> {
  const rows = await tx.query<OfferFacts>(OFFER_FACTS_SQL, [actor.tenantId,actor.actorId,today]);
  return rows.length === 1 ? rows[0]! : null;
}

export function driverEligibility(f: OfferFacts | null, sunday: string, actorId: string):
  "ready" | "forbidden" | "missing_fact" | "known_policy_denial" {
  if (!f || f.account_state !== "claimed") return "forbidden";
  if (!f.birth_date || f.full_time_missionary === null || f.missionary_recorded_by !== actorId
    || !f.missionary_recorded_at || !Number.isFinite(Date.parse(f.missionary_recorded_at))) return "missing_fact";
  try { assertIsoDate(f.birth_date); assertIsoDate(sunday); } catch { return "missing_fact"; }
  if (ageOn(f.birth_date,sunday) < 18 || f.full_time_missionary) return "known_policy_denial";
  return "ready";
}

export function offerReadiness(f: OfferFacts | null, sunday: string, actorId: string, vehicleId?: string):
  "ready" | "forbidden" | "missing_fact" | "known_policy_denial" {
  const eligible = driverEligibility(f, sunday, actorId);
  if (!f || eligible !== "ready") return eligible;
  if (f.volunteering !== "driving" || f.license_attested !== true || !f.tier
    || !["every_week","every_week_with_breaks","ask_others_first","emergencies_only"].includes(f.tier)
    || !["en","es","pt-BR"].includes(f.message_language ?? "")) return "missing_fact";
  if (!f.household_id || !Number.isSafeInteger(f.household_revision) || Number(f.household_revision) < 0
    || !f.vehicle_id || f.vehicle_id !== f.driving_vehicle_id || f.vehicle_household_id !== f.household_id
    || f.vehicle_retired !== false || (vehicleId !== undefined && vehicleId !== f.vehicle_id)) return "forbidden";
  if (!Number.isSafeInteger(f.seat_count) || Number(f.seat_count) < 2 || Number(f.seat_count) > 15
    || !Number.isSafeInteger(f.restraint_positions) || Number(f.restraint_positions) < 0
    || Number(f.restraint_positions) > Number(f.seat_count)-1 || !Number.isSafeInteger(f.vehicle_revision)
    || Number(f.vehicle_revision) < 1) return "missing_fact";
  // Consent is observed for delivery; absence/STOP never silently becomes consent.
  return "ready";
}

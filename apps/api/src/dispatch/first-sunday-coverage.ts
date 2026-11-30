import { ageOn, assertIsoDate } from "../../../../packages/domain/people/src/dates.ts";
import type { Relationships } from "../../../../packages/policy/src/types.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type { SundayMatchScope } from "../../../../packages/matching/src/sunday-input.ts";
import type { SyntheticSourceScope } from "../../../../packages/db/src/local-synthetic-runtime.ts";

export interface FirstSundayCoverage {
  event?: { revision: number; digest: string };
  coverageId: string;
  inputVersion: string;
  requestId: string;
  offerId: string;
  riderId: string;
  driverId: string;
}

// A reviewed coverage record selects a complete graph edition. Missing state,
// missing subject coverage, extra participants and stale editions yield no row.
const COVERAGE_SQL = `SELECT o.local_date::text AS service_date,p.birth_date::text AS rider_birth,
  d.birth_date::text AS driver_birth,c.contact_id::text,c.contact_decision,
  g.spouses,g.blocked
  FROM dispatch_first_sunday_coverage c JOIN occurrence o USING (tenant_id,occurrence_id)
  JOIN dispatch_current_fixture_pair g USING (tenant_id,occurrence_id,coverage_id,graph_source_ref,graph_revision)
  JOIN people_profile p ON p.tenant_id=c.tenant_id AND p.person_id=c.rider_id AND p.account_state='claimed'
  JOIN people_profile d ON d.tenant_id=c.tenant_id AND d.person_id=c.driver_id AND d.account_state='claimed'
  JOIN ride_request q ON q.tenant_id=c.tenant_id AND q.occurrence_id=c.occurrence_id AND q.request_id=c.request_id
    AND q.requested_by=c.rider_id
  JOIN supply_offer f ON f.tenant_id=c.tenant_id AND f.occurrence_id=c.occurrence_id AND f.offer_id=c.offer_id
    AND f.driver_person_id=c.driver_id AND f.status='confirmed'
  WHERE c.tenant_id=$1 AND c.occurrence_id=$2 AND c.input_version=$3 AND o.input_version=c.input_version
    AND c.coverage_id=$4 AND c.fixture_ref=$5 AND c.authority_ref=$6 AND c.source_revision=$7
    AND c.request_id=$8 AND c.offer_id=$9 AND c.rider_id=$10 AND c.driver_id=$11 AND c.rider_id<>c.driver_id
    AND g.relationship_receipts_current IS TRUE
    AND (($14::text IS NULL AND o.kind='sunday') OR (o.kind='one_off' AND EXISTS
      (SELECT FROM one_off_event e WHERE e.tenant_id=o.tenant_id AND e.occurrence_id=o.occurrence_id AND e.preview_digest=$14
        AND o.revision=$15 AND clock_timestamp()<e.publish_at))) AND o.status='scheduled' AND o.publication_revision=$12
    AND c.effective_from<=clock_timestamp() AND clock_timestamp()<c.effective_until AND c.revoked_at IS NULL
    AND session_user='seats_app' AND current_user='seats_app' AND current_setting('transaction_isolation')='read committed'
    AND current_setting('seats.tenant_id',true)=c.tenant_id::text AND current_setting('seats.actor_id',true)=$13
    AND NOT EXISTS (SELECT 1 FROM ride_request x WHERE x.tenant_id=c.tenant_id AND x.occurrence_id=c.occurrence_id
      AND x.request_id<>q.request_id AND EXISTS (SELECT FROM request_leg l WHERE l.tenant_id=x.tenant_id
        AND l.request_id=x.request_id AND l.intent='required' AND l.state<>'cancelled'))
    AND ARRAY(SELECT x.person_id FROM request_person x WHERE x.tenant_id=c.tenant_id AND x.request_id=q.request_id)=ARRAY[c.rider_id]
    AND NOT EXISTS (SELECT 1 FROM request_rider_leg x WHERE x.tenant_id=c.tenant_id AND x.occurrence_id=c.occurrence_id AND x.active AND x.person_id<>c.rider_id)
    AND NOT EXISTS (SELECT 1 FROM supply_offer x WHERE x.tenant_id=c.tenant_id AND x.occurrence_id=c.occurrence_id AND x.status='confirmed' AND x.offer_id<>f.offer_id)
    AND ARRAY(SELECT x.leg::text FROM supply_offer_leg x WHERE x.tenant_id=c.tenant_id AND x.offer_id=f.offer_id)=ARRAY['outbound']
    AND NOT EXISTS (SELECT 1 FROM supply_ride_along x WHERE x.tenant_id=c.tenant_id AND x.offer_id=f.offer_id)
    AND NOT EXISTS (SELECT 1 FROM supply_offer_leg_ride_along x WHERE x.tenant_id=c.tenant_id AND x.offer_id=f.offer_id)
  `;

export async function readFirstSundayCoverage(tx: PublicationTx, key: SundayMatchScope, actorId: string,
  selected: Readonly<FirstSundayCoverage>, source: Readonly<SyntheticSourceScope>, revision: 0 | 1) {
  if (source.tenantId !== key.tenantId || selected.inputVersion !== key.inputVersion || selected.driverId === selected.riderId) return null;
  const params = [key.tenantId,key.occurrenceId,key.inputVersion,selected.coverageId,source.fixtureRef,
    source.authorityRef,source.sourceRevision,selected.requestId,selected.offerId,selected.riderId,selected.driverId,revision,actorId,selected.event?.digest ?? null,selected.event?.revision ?? null];
  // A separate statement matters under READ COMMITTED: the observation gets
  // a new snapshot after any waiting graph writer commits. Hold through commit.
  const lock = await tx.query<{locked:boolean}>(`SELECT true AS locked
    FROM pg_advisory_xact_lock_shared(hashtextextended('seats:fixture-graph:' || $1::uuid::text,0))`, [key.tenantId]);
  if (lock.length !== 1 || lock[0]?.locked !== true) return null;
  const rows = await tx.query<{service_date:string; rider_birth:string; driver_birth:string; spouses:boolean;
    blocked:boolean; contact_decision:string; contact_id:string|null}>(COVERAGE_SQL, params);
  const row = rows[0];
  if (rows.length !== 1 || !row || !row.rider_birth || !row.driver_birth || !row.service_date
    || typeof row.spouses !== "boolean" || typeof row.blocked !== "boolean"
    || ageOn(row.rider_birth,row.service_date)<18 || ageOn(row.driver_birth,row.service_date)<18
    || !(row.contact_decision === "withheld" && row.contact_id === null
      || row.contact_decision === "direct" && typeof row.contact_id === "string" && row.contact_id.length > 0)) return null;
  const pair = {aId:selected.riderId,bId:selected.driverId};
  // The selected graph has exactly two adults on the service date. An
  // adult-to-minor guardian relationship cannot apply to this pair.
  assertIsoDate(row.service_date);
  assertIsoDate(row.rider_birth);
  assertIsoDate(row.driver_birth);
  const relationships: Relationships = {guardianLinks:[],spouses:row.spouses?[pair]:[],blocks:row.blocked?[pair]:[]};
  return {relationships, contactId:row.contact_id, serviceDate:row.service_date};
}

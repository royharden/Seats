/** DATA projections for the actual selected published request. Raw booked text
 * stays private inside the server. D47 owns decoding/digest/provenance; D45 owns
 * genuine same-Tx source/job purpose/RPC. These strings confer no permission. */
export const SELECTED_PUBLISHED_REQUEST_SQL=`SELECT q.tenant_id::text,q.occurrence_id::text,q.occurrence_revision,q.request_id::text,q.version AS request_version,l.leg AS direction,l.intent,l.state,
 ARRAY(SELECT rl.person_id::text FROM request_rider_leg rl WHERE rl.tenant_id=q.tenant_id AND rl.request_id=q.request_id AND rl.occurrence_id=q.occurrence_id AND rl.leg=l.leg AND rl.active ORDER BY rl.person_id) AS rider_ids,
 q.pickup_snapshot_id::text,p.tenant_id::text AS snapshot_tenant_id,p.snapshot_id::text,q.requested_by::text,p.person_id::text,p.address_line,p.source,p.source_revision,
 o.input_version,o.revision AS current_occurrence_revision,o.publication_revision,r.route_id::text,plan.plan_id::text,plan.plan_revision,
 a.request_version AS assignment_request_version,
 ARRAY(SELECT ap.person_id::text FROM dispatch_assignment_person ap WHERE ap.tenant_id=a.tenant_id AND ap.assignment_id=a.assignment_id AND ap.active ORDER BY ap.person_id) AS assignment_person_ids,
 current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,current_setting('transaction_isolation') AS isolation,clock_timestamp()::text AS database_now
 FROM dispatch_assignment_leg a JOIN dispatch_route r ON r.tenant_id=a.tenant_id AND r.route_id=a.route_id AND r.occurrence_id=a.occurrence_id AND r.direction=a.direction
 JOIN dispatch_plan plan ON plan.tenant_id=r.tenant_id AND plan.occurrence_id=r.occurrence_id AND plan.plan_id=r.plan_id
 JOIN occurrence o ON o.tenant_id=r.tenant_id AND o.occurrence_id=r.occurrence_id AND o.publication_revision=plan.plan_revision AND o.status='scheduled'
 JOIN ride_request q ON q.tenant_id=a.tenant_id AND q.occurrence_id=a.occurrence_id AND q.request_id=a.request_id
 JOIN request_leg l ON l.tenant_id=q.tenant_id AND l.request_id=q.request_id AND l.leg=a.direction
 JOIN pickup_snapshot p ON p.tenant_id=q.tenant_id AND p.snapshot_id=q.pickup_snapshot_id
 WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND r.plan_id=$3::uuid AND r.route_id=$4::uuid AND a.request_id=$5::uuid AND a.direction=$6 AND a.active`;
export const SELECTED_REQUEST_OPERATION_SQL=`WITH observed AS MATERIALIZED(SELECT clock_timestamp() AS now)
 SELECT f.tenant_id::text,f.request_id::text,f.request_version,f.revision::text,f.source_ref,f.qualification,f.effective_from::text,f.effective_to::text,f.revoked_at::text,f.speaker_flag,f.standing_review_valid_until::text,observed.now::text AS database_now
 FROM matching_request_operation_fact f CROSS JOIN observed
 WHERE f.tenant_id=$1::uuid AND f.request_id=$2::uuid AND f.request_version=$3
 AND f.revoked_at IS NULL AND f.effective_from<=observed.now AND observed.now<f.effective_to`;
export const SELECTED_BOOKED_PLACE_SQL=`WITH observed AS MATERIALIZED(SELECT clock_timestamp() AS now)
 SELECT f.tenant_id::text,f.pickup_snapshot_id::text,f.revision::text,f.source_ref,f.qualification,f.effective_from::text,f.effective_to::text,f.revoked_at::text,f.snapshot_digest,f.place_id,f.place_revision,f.precision,f.confirmed_at::text,f.provider_result,observed.now::text AS database_now
 FROM matching_pickup_place_fact f CROSS JOIN observed
 WHERE f.tenant_id=$1::uuid AND f.pickup_snapshot_id=$2::uuid
 AND f.revoked_at IS NULL AND f.effective_from<=observed.now AND observed.now<f.effective_to`;
export interface SelectedPublishedRequestKey {routeId:string;requestId:string;direction:"outbound"|"return";inputVersion:string;personIds:readonly string[]}
export interface SelectedPublishedRequestRows {
 readonly booked:readonly Readonly<Record<string,unknown>>[];
 readonly operation:readonly Readonly<Record<string,unknown>>[];
 readonly place:readonly Readonly<Record<string,unknown>>[];
}

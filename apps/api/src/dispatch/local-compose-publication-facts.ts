/** Local compose profile (SEATS_ENV local or test only): when a leader prepares or publishes a
 * Sunday plan, store the rows the unchanged publication validators read, for the one request and
 * the one confirmed outbound-only offer on that Sunday. Nothing here decides who rides with whom:
 * the rows describe what the members entered through the product (the request, the offer, the
 * vehicle, the profiles) plus leader-accepted policies and labelled synthetic source data (a pickup place,
 * empty travel needs). Relationship evidence is read from the canonical tables, never assumed.
 *
 * It runs in one READ COMMITTED transaction on the stack's owner connection, because the fixture
 * graph guards (migrations 0051 to 0053) refuse the application login by design; none of those
 * guards is changed. The database must carry the local marker role, which production never has.
 * Any refusal throws and the caller rolls the whole transaction back; publication then stays
 * unavailable, exactly as before this existed. */
import { localPickupId } from "./local-compose-route-matrix.ts";
import { canonicalDigest } from "../../../../packages/shared/src/digest.ts";
import { bookedPickupDigest } from "../../../../packages/domain/demand/src/selected-request-data.ts";

export interface OwnerTx {
  query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
}
export interface LocalComposeSource { readonly fixtureRef: string; readonly authorityRef: string; readonly sourceRevision: number }
export type LocalComposePublicationFacts = "provisioned" | "current" | "not-applicable";

const CONFIGURATION_REVISION = "local-compose-producer-v1";
const GRAPH_SOURCE = "local-compose-graph-v1";
const REVIEW = "local-compose-canonical-read-v1";
const PRODUCT_VERSION = "local-compose-synthetic-v1", STORAGE_POLICY = "local-compose-synthetic", COORDINATE_REVISION = 1;
const SYNTHETIC_POINT = Object.freeze({ lat: 40, lon: -75 });
/** The accepted contact policy for local stacks: the working default of three hours after the last promised leg. */
const CONTACT_POLICY = Object.freeze({ policy_id: "seats.assignment-contact", version: 1, post_last_promised_leg_ms: 10_800_000 });
const VALID_DAYS = 7;

const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const refuse = (why: string): never => { throw new Error(`Local compose publication facts unavailable: ${why}.`); };

const SELECT_SQL = `/* dispatch:local-compose-publication-selection */
  SELECT o.revision AS occurrence_revision,o.input_version,u.auth_user_id::text AS leader_user,
    q.request_id::text,q.version AS request_version,q.requested_by::text AS rider_id,q.pickup_snapshot_id::text,
    ps.address_line,ps.source,ps.source_revision,rp.revision AS rider_profile_revision,rp.car_seat_need,
    f.offer_id::text,f.driver_person_id::text AS driver_id,f.vehicle_id::text,f.vehicle_revision AS offer_vehicle_revision,
    dp.revision AS driver_profile_revision,h.revision AS household_revision,pv.revision AS physical_revision,pv.restraint_positions,
    c.config_revision,c.matrix_revision,mx.venue_place_id,
    to_char(date_trunc('milliseconds',clock_timestamp()) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS database_now
  FROM public.occurrence o
  JOIN public.membership lm ON lm.tenant_id=o.tenant_id AND lm.person_id=$3::uuid AND lm.capabilities @> ARRAY['member','super-leader']::text[]
  JOIN public.person_auth_link u ON u.person_id=lm.person_id AND u.auth_user_id=$4::uuid AND u.revoked_at IS NULL
  JOIN public.ride_request q ON q.tenant_id=o.tenant_id AND q.occurrence_id=o.occurrence_id
  JOIN public.pickup_snapshot ps ON ps.tenant_id=q.tenant_id AND ps.snapshot_id=q.pickup_snapshot_id AND ps.person_id=q.requested_by
  JOIN public.people_profile rp ON rp.tenant_id=q.tenant_id AND rp.person_id=q.requested_by
  JOIN public.supply_offer f ON f.tenant_id=o.tenant_id AND f.occurrence_id=o.occurrence_id AND f.status='confirmed'
  JOIN public.people_profile dp ON dp.tenant_id=f.tenant_id AND dp.person_id=f.driver_person_id
  JOIN public.supply_driver_setup s ON s.tenant_id=f.tenant_id AND s.person_id=f.driver_person_id AND s.driving_vehicle_id=f.vehicle_id
  JOIN public.supply_vehicle v ON v.tenant_id=f.tenant_id AND v.vehicle_id=f.vehicle_id AND v.retired_at IS NULL
  JOIN public.supply_physical_vehicle pv ON pv.vehicle_id=v.vehicle_id AND pv.retired_at IS NULL
  JOIN public.household h ON h.tenant_id=v.tenant_id AND h.household_id=v.household_id
  JOIN public.dispatch_planning_context c ON c.tenant_id=o.tenant_id AND c.occurrence_id=o.occurrence_id AND c.held IS FALSE
  JOIN public.dispatch_recorded_matrix mx ON mx.tenant_id=c.tenant_id AND mx.matrix_revision=c.matrix_revision
  WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid AND o.kind IN ('sunday','one_off') AND o.status='scheduled' AND o.publication_revision=0
    AND q.requested_by<>f.driver_person_id
    -- A cancelled or otherwise settled request is never covered: it needs a required leg still confirmed.
    AND EXISTS (SELECT 1 FROM public.request_leg l WHERE l.tenant_id=q.tenant_id AND l.request_id=q.request_id
      AND l.intent='required' AND l.state='confirmed')`;

const CURRENT_SQL = `/* dispatch:local-compose-publication-current */
  SELECT c.coverage_id::text FROM public.dispatch_first_sunday_coverage c
  JOIN public.dispatch_fixture_graph_epoch e ON e.tenant_id=c.tenant_id AND e.revision=c.graph_revision
  WHERE c.tenant_id=$1::uuid AND c.occurrence_id=$2::uuid AND c.fixture_ref=$3 AND c.authority_ref=$4 AND c.source_revision=$5
    AND c.input_version=$6 AND c.request_id=$7::uuid AND c.offer_id=$8::uuid AND c.revoked_at IS NULL
    AND c.effective_from<=clock_timestamp() AND clock_timestamp()+interval '1 hour'<c.effective_until`;

const WITNESS_SQL = `/* dispatch:local-compose-pair-witness */
  INSERT INTO public.dispatch_fixture_pair_witness(tenant_id,occurrence_id,input_version,coverage_id,fixture_ref,authority_ref,source_revision,
    graph_source_ref,graph_revision,request_id,offer_id,rider_id,driver_id,contact_decision,contact_id,effective_from,effective_until,revoked_at,
    configuration_revision,guardian_review_ref,spouse_review_ref,block_review_ref,guardian_ids,spouses,block_ids)
  SELECT $1::uuid,$2::uuid,$3,$4::uuid,$5,$6,$7,$8,e.revision,$9::uuid,$10::uuid,$11::uuid,$12::uuid,'withheld',NULL,
    $13::timestamptz,$14::timestamptz,NULL,$15,$16,$16,$16,
    ARRAY(SELECT g.link_id FROM public.guardian_link g WHERE g.tenant_id=$1::uuid AND g.adult_id IN ($11::uuid,$12::uuid)
      AND g.minor_id IN ($11::uuid,$12::uuid) AND g.state='accepted' AND g.ended_at IS NULL ORDER BY g.link_id),
    EXISTS(SELECT 1 FROM public.spouse_pair s WHERE s.tenant_id=$1::uuid AND s.left_person_id IN ($11::uuid,$12::uuid)
      AND s.right_person_id IN ($11::uuid,$12::uuid)),
    ARRAY(SELECT b.block_id FROM public.person_block b WHERE b.tenant_id=$1::uuid AND b.revoked_at IS NULL
      AND EXISTS(SELECT 1 FROM public.person_block_endpoint l JOIN public.person_block_endpoint r USING (tenant_id,block_id)
        WHERE (l.tenant_id,l.block_id)=(b.tenant_id,b.block_id) AND l.side='left' AND r.side='right'
          AND l.person_id IN ($11::uuid,$12::uuid) AND r.person_id IN ($11::uuid,$12::uuid)) ORDER BY b.block_id)
  FROM public.dispatch_fixture_graph_epoch e WHERE e.tenant_id=$1::uuid
  RETURNING graph_revision::text`;

const COMPLETE_SQL = `/* dispatch:local-compose-pair-completion */
  INSERT INTO public.dispatch_pair_completion(tenant_id,occurrence_id,coverage_id,domain,binding_id,low_id,high_id,position,source_edition,
    graph_revision,review_ref,rider_to_driver_ref,driver_to_rider_ref,facts)
  SELECT w.tenant_id,w.occurrence_id,w.coverage_id,p.domain,p.binding_id,least(w.rider_id,w.driver_id),greatest(w.rider_id,w.driver_id),
    m.position,m.source_edition,w.graph_revision,
    CASE p.domain WHEN 'spouse' THEN w.spouse_review_ref ELSE w.block_review_ref END,$4,$5,
    CASE p.domain WHEN 'spouse' THEN to_jsonb(w.spouses) ELSE
      (SELECT coalesce(jsonb_agg(jsonb_build_object('block_id',x.block_id,'side',x.side,'person_id',x.person_id)
         ORDER BY x.block_id,x.side COLLATE "C",x.person_id),'[]'::jsonb)
       FROM public.person_block b JOIN public.person_block_endpoint x USING (tenant_id,block_id)
       WHERE b.tenant_id=w.tenant_id AND b.revoked_at IS NULL AND b.block_id=ANY(w.block_ids)) END
  FROM public.dispatch_fixture_pair_witness w
  JOIN public.dispatch_pair_producer p ON p.tenant_id=w.tenant_id AND p.domain IN ('spouse','block') AND p.revoked_at IS NULL
  JOIN LATERAL (SELECT x.position,x.source_edition FROM public.dispatch_pair_mutation x
    WHERE x.binding_id=p.binding_id AND x.low_id=least(w.rider_id,w.driver_id) AND x.high_id=greatest(w.rider_id,w.driver_id)
    ORDER BY x.position DESC LIMIT 1) m ON true
  WHERE w.tenant_id=$1::uuid AND w.occurrence_id=$2::uuid AND w.coverage_id=$3::uuid
  RETURNING domain`;

const GUARDIAN_SQL = `/* dispatch:local-compose-guardian-completion */
  SELECT public.dispatch_complete_guardian($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,p.binding_id,c.position,c.event_id::text,
    $6::bigint,$7,$8,$9) AS completed
  FROM public.dispatch_pair_producer p
  JOIN LATERAL (SELECT x.position,x.event_id FROM public.dispatch_guardian_capture x
    WHERE x.binding_id=p.binding_id AND x.low_id=least($4::uuid,$5::uuid) AND x.high_id=greatest($4::uuid,$5::uuid)
    ORDER BY x.position DESC LIMIT 1) c ON true
  WHERE p.tenant_id=$1::uuid AND p.domain='guardian' AND p.revoked_at IS NULL`;

/** The next revision of one append-only stream; with `now`, the stream's current row is revoked first. */
async function nextRevision(tx: OwnerTx, table: string, where: string, args: readonly unknown[], now?: string): Promise<number> {
  if (now !== undefined) await tx.query(`/* dispatch:local-compose-revoke */ UPDATE public.${table} SET revoked_at=$${args.length + 1}::timestamptz
    WHERE ${where} AND revoked_at IS NULL`, [...args, now]);
  const rows = await tx.query<{ next: string }>(`/* dispatch:local-compose-next-revision */
    SELECT (coalesce(max(revision),0)+1)::text AS next FROM public.${table} WHERE ${where}`, args);
  const next = Number(rows[0]?.next);
  return Number.isSafeInteger(next) && next >= 1 ? next : refuse("fact revision");
}

export async function provisionLocalComposePublicationFacts(tx: OwnerTx,
  key: Readonly<{ tenantId: string; occurrenceId: string; actorId: string; authenticatedUserId: string }>, selected: Readonly<LocalComposeSource>): Promise<LocalComposePublicationFacts> {
  const tenantId = key.tenantId, occurrenceId = key.occurrenceId, actorId = key.actorId;
  const source = Object.freeze({ fixtureRef: selected.fixtureRef, authorityRef: selected.authorityRef, sourceRevision: selected.sourceRevision });
  if (![tenantId, occurrenceId, actorId, key.authenticatedUserId].every(uuid) || !source.fixtureRef?.trim() || !source.authorityRef?.trim()
    || !Number.isSafeInteger(source.sourceRevision) || source.sourceRevision < 1) return refuse("selection");

  // The same refusal the offer-time function (0055) makes, and the same lock order every graph writer uses.
  const session = await tx.query<{ ok: boolean }>(`/* dispatch:local-compose-publication-session */
    SELECT (public.seats_local_mock_delivery_admitted() AND current_user=session_user
      AND session_user NOT IN ('seats_app','seats_worker','seats_publication_worker')
      AND current_setting('transaction_isolation')='read committed' AND current_setting('transaction_read_only')='off') AS ok`);
  if (session.length !== 1 || session[0]?.ok !== true) return refuse("session");
  await tx.query("SELECT set_config('seats.tenant_id',$1,true),set_config('seats.actor_id',$2,true)", [tenantId, actorId]);
  await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('seats-current-authority-v1',0))");
  await tx.query("SELECT 1 FROM public.occurrence WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid FOR UPDATE", [tenantId, occurrenceId]);
  await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('seats:occ-input:'||$1||':'||$2,0))", [tenantId, occurrenceId]);
  await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('seats:fixture-graph:'||$1,0))", [tenantId]);

  const rows = await tx.query<Record<string, unknown>>(SELECT_SQL, [tenantId, occurrenceId, actorId, key.authenticatedUserId]);
  const s = rows[0];
  // Zero rows: no request, no confirmed offer, no leader, already published. Several: more than this path covers.
  if (rows.length !== 1 || !s) return "not-applicable";
  const inputVersion = s.input_version as number, occurrenceRevision = s.occurrence_revision as number;
  const requestId = s.request_id as string, requestVersion = s.request_version as number, riderId = s.rider_id as string;
  const offerId = s.offer_id as string, driverId = s.driver_id as string, vehicleId = s.vehicle_id as string;
  const snapshotId = s.pickup_snapshot_id as string, leaderUser = s.leader_user as string, now = s.database_now as string;
  if (![requestId, riderId, offerId, driverId, vehicleId, snapshotId, leaderUser].every(uuid) || !Number.isSafeInteger(inputVersion) || inputVersion < 1
    || typeof now !== "string" || !Number.isFinite(Date.parse(now))) return refuse("selected rows");
  // A rider whose restraint need is unknown or needed has no honest synthetic travel fact; leave publication unavailable.
  if (s.car_seat_need !== "none") return "not-applicable";

  const contactDigest = canonicalDigest(CONTACT_POLICY);
  const policies = await tx.query(`SELECT 1 FROM public.dispatch_policy_acceptance contact
    JOIN public.dispatch_policy_acceptance planning ON planning.tenant_id=contact.tenant_id
    JOIN public.dispatch_planning_context c ON c.tenant_id=planning.tenant_id AND c.policy_digest=planning.policy_digest
    WHERE c.tenant_id=$1 AND c.occurrence_id=$2 AND contact.policy_digest=$3
      AND contact.acceptance_authority_ref='leader-web-policy-v1' AND planning.acceptance_authority_ref='leader-web-policy-v1'`,
    [tenantId, occurrenceId, contactDigest]);
  if (policies.length !== 1) return "not-applicable";
  const current = await tx.query(CURRENT_SQL, [tenantId, occurrenceId, source.fixtureRef, source.authorityRef, source.sourceRevision,
    inputVersion, requestId, offerId]);
  if (current.length === 1) return "current";

  const until = new Date(Date.parse(now) + VALID_DAYS * 86_400_000).toISOString();
  const span = [now, until] as const;

  // --- Planning context, contact policy and producer configuration at the current input version.
  await tx.query(`/* dispatch:local-compose-context-input */ UPDATE public.dispatch_planning_context SET source_input_version=$3
    WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND source_input_version<>$3`, [tenantId, occurrenceId, inputVersion]);
  // One configuration row per occurrence. The witness guard needs it written in this transaction.
  const configured = await tx.query(`/* dispatch:local-compose-producer-configuration */
    INSERT INTO public.dispatch_publication_producer_configuration(tenant_id,occurrence_id,configuration_revision,config_revision,
      config_authority_ref,source_input_version,fixture_ref,source_authority_ref,source_revision,qualification,matrix_revision,
      contact_policy_digest,contact_policy_id,contact_policy_version,effective_from,effective_to)
    SELECT c.tenant_id,c.occurrence_id,$3,c.config_revision,c.config_authority_ref,c.source_input_version,$4,$5,$6,'synthetic-fixture',
      c.matrix_revision,$7,'seats.assignment-contact',$8,$9::timestamptz,$10::timestamptz
    FROM public.dispatch_planning_context c WHERE c.tenant_id=$1::uuid AND c.occurrence_id=$2::uuid
    ON CONFLICT (tenant_id,occurrence_id,configuration_revision) DO UPDATE
      SET source_input_version=EXCLUDED.source_input_version,effective_from=EXCLUDED.effective_from,effective_to=EXCLUDED.effective_to
    RETURNING configuration_revision`,
    [tenantId, occurrenceId, CONFIGURATION_REVISION, source.fixtureRef, source.authorityRef, source.sourceRevision,
      contactDigest, CONTACT_POLICY.version, ...span]);
  if (configured.length !== 1) return refuse("producer configuration");

  // --- Relationship graph: enrol the ward, bind this login as recorder and producer, open the pair's streams.
  await tx.query(`/* dispatch:local-compose-graph-epoch */ INSERT INTO public.dispatch_fixture_graph_epoch(tenant_id,revision)
    VALUES ($1::uuid,1) ON CONFLICT (tenant_id) DO NOTHING`, [tenantId]);
  await tx.query(`/* dispatch:local-compose-recorder */ INSERT INTO public.dispatch_fixture_recorder_scope(recorder,tenant_id)
    VALUES (session_user,$1::uuid) ON CONFLICT DO NOTHING`, [tenantId]);
  await tx.query(`/* dispatch:local-compose-pair-producers */ INSERT INTO public.dispatch_pair_producer(binding_id,tenant_id,domain,producer_login,authority_ref)
    SELECT gen_random_uuid(),$1::uuid,d,session_user,$2 FROM unnest(ARRAY['guardian','spouse','block']) d
    WHERE NOT EXISTS (SELECT 1 FROM public.dispatch_pair_producer p WHERE p.tenant_id=$1::uuid AND p.domain=d AND p.revoked_at IS NULL)`,
    [tenantId, source.authorityRef]);
  const producers = await tx.query<{ n: string }>(`SELECT count(*)::text AS n FROM public.dispatch_pair_producer
    WHERE tenant_id=$1::uuid AND revoked_at IS NULL AND producer_login=session_user`, [tenantId]);
  if (producers[0]?.n !== "3") return refuse("pair producers");
  await tx.query(`/* dispatch:local-compose-guardian-enrollment */ INSERT INTO public.dispatch_guardian_enrollment(binding_id,tenant_id,domain,low_id,high_id)
    SELECT p.binding_id,p.tenant_id,'guardian',least($2::uuid,$3::uuid),greatest($2::uuid,$3::uuid) FROM public.dispatch_pair_producer p
    WHERE p.tenant_id=$1::uuid AND p.domain='guardian' AND p.revoked_at IS NULL ON CONFLICT DO NOTHING`, [tenantId, riderId, driverId]);
  await tx.query(`/* dispatch:local-compose-pair-streams */ INSERT INTO public.dispatch_pair_mutation(tenant_id,domain,binding_id,low_id,high_id,position,event_id,source_edition)
    SELECT p.tenant_id,p.domain,p.binding_id,least($2::uuid,$3::uuid),greatest($2::uuid,$3::uuid),1,gen_random_uuid(),$4
    FROM public.dispatch_pair_producer p WHERE p.tenant_id=$1::uuid AND p.domain IN ('spouse','block') AND p.revoked_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.dispatch_pair_mutation m WHERE m.binding_id=p.binding_id
        AND m.low_id=least($2::uuid,$3::uuid) AND m.high_id=greatest($2::uuid,$3::uuid))`, [tenantId, riderId, driverId, GRAPH_SOURCE]);

  // --- Earlier coverage of this Sunday (an older input or graph edition) stops being current.
  await tx.query(`/* dispatch:local-compose-revoke-coverage */ UPDATE public.dispatch_first_sunday_coverage SET revoked_at=clock_timestamp()
    WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND fixture_ref=$3 AND authority_ref=$4 AND source_revision=$5 AND revoked_at IS NULL`,
    [tenantId, occurrenceId, source.fixtureRef, source.authorityRef, source.sourceRevision]);

  // --- Witness with the canonical relationship facts, the three completions, then the coverage record.
  const coverage = await tx.query<{ id: string }>("SELECT gen_random_uuid()::text AS id");
  const coverageId = coverage[0]?.id;
  if (!uuid(coverageId)) return refuse("coverage id");
  const witness = await tx.query<{ graph_revision: string }>(WITNESS_SQL, [tenantId, occurrenceId, inputVersion, coverageId, source.fixtureRef,
    source.authorityRef, source.sourceRevision, GRAPH_SOURCE, requestId, offerId, riderId, driverId, ...span, CONFIGURATION_REVISION, REVIEW]);
  const graphRevision = witness[0]?.graph_revision;
  if (witness.length !== 1 || !graphRevision || !/^[1-9]\d*$/.test(graphRevision)) return refuse("pair witness");
  const forward = "local-compose:rider-to-driver", reverse = "local-compose:driver-to-rider";
  const completed = await tx.query(COMPLETE_SQL, [tenantId, occurrenceId, coverageId, forward, reverse]);
  if (completed.length !== 2) return refuse("pair completions");
  const guardian = await tx.query<{ completed: boolean }>(GUARDIAN_SQL, [tenantId, occurrenceId, coverageId, riderId, driverId,
    graphRevision, REVIEW, forward, reverse]);
  if (guardian.length !== 1 || guardian[0]?.completed !== true) return refuse("guardian completion");
  const provisioned = await tx.query<{ coverage_id: string }>(`/* dispatch:local-compose-coverage */
    SELECT public.provision_first_sunday_fixture_pair($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5,$6,$7,$8)::text AS coverage_id`,
    [tenantId, occurrenceId, coverageId, graphRevision, source.fixtureRef, source.authorityRef, source.sourceRevision, CONFIGURATION_REVISION]);
  if (provisioned[0]?.coverage_id !== coverageId) return refuse("coverage");

  // --- Request operation and pickup place facts, each bound to its own source edition.
  await tx.query(`/* dispatch:local-compose-request-revision */ INSERT INTO public.dispatch_request_revision
    (tenant_id,request_id,request_version,occurrence_id,pickup_snapshot_id,captured_at)
    VALUES ($1::uuid,$2::uuid,$3,$4::uuid,$5::uuid,clock_timestamp()) ON CONFLICT (tenant_id,request_id,request_version) DO NOTHING`,
    [tenantId, requestId, requestVersion, occurrenceId, snapshotId]);
  const snapshotDigest = bookedPickupDigest({ tenantId, snapshotId, personId: riderId, addressLine: s.address_line as string,
    source: s.source as "profile" | "entered", sourceRevision: s.source_revision as number | null });
  // The rider pickup matches the intermediate stop in the offer-time matrix.
  const placeId = localPickupId(occurrenceId), candidateId = "local-compose-synthetic-candidate";
  const providerResult = { schema: "seats.booked-pickup-place.v1", selectedCandidateId: candidateId,
    geocode: { provider: "geoapify", product_version: PRODUCT_VERSION, coordinate_revision: COORDINATE_REVISION, profile: "geocode",
      departure_bucket: null, generated_at: now, freshness_expires_at: until, storage_policy_id: STORAGE_POLICY, persistence_allowed: true,
      attribution: "Synthetic local estimate, not provider data",
      result: [{ candidateId, matchKind: "address_point", lat: SYNTHETIC_POINT.lat, lon: SYNTHETIC_POINT.lon, confidence: 1 }] } };
  const sourceEdition = async (sourceRef: string, revision: number, packet: unknown) => {
    await tx.query(`/* dispatch:local-compose-source-revision */ INSERT INTO public.matching_source_revision(tenant_id,source_ref,revision,
      occurrence_id,occurrence_revision,source_input_version,qualification,provenance_kind,provenance_ref,packet_digest,operation_authority_ref,
      accepted_by,accepted_at,acceptance_authority_ref,effective_from,effective_to)
      VALUES ($1::uuid,$2,$3::bigint,$4::uuid,$5,$6,'synthetic-fixture','synthetic_fixture',$7,$8,$9,$10::uuid,$11::timestamptz,$9,$11::timestamptz,$12::timestamptz)`,
      [tenantId, sourceRef, revision, occurrenceId, occurrenceRevision, inputVersion, source.fixtureRef, canonicalDigest(packet),
        source.authorityRef, leaderUser, now, until]);
  };
  const operationRef = `local-compose:operation:${requestId}`, placeRef = `local-compose:place:${snapshotId}`;
  const operationRevision = Math.max(
    await nextRevision(tx, "matching_request_operation_fact", "tenant_id=$1::uuid AND request_id=$2::uuid AND request_version=$3", [tenantId, requestId, requestVersion], now),
    await nextRevision(tx, "matching_source_revision", "tenant_id=$1::uuid AND source_ref=$2", [tenantId, operationRef]));
  await sourceEdition(operationRef, operationRevision, { requestId, requestVersion, speakerFlag: false });
  await tx.query(`/* dispatch:local-compose-operation-fact */ INSERT INTO public.matching_request_operation_fact(tenant_id,request_id,request_version,
    occurrence_id,pickup_snapshot_id,subject_person_id,revision,source_ref,qualification,source_input_version,effective_from,effective_to,
    speaker_flag,standing_review_valid_until)
    VALUES ($1::uuid,$2::uuid,$3,$4::uuid,$5::uuid,$6::uuid,$7::bigint,$8,'synthetic-fixture',$9,$10::timestamptz,$11::timestamptz,false,NULL)`,
    [tenantId, requestId, requestVersion, occurrenceId, snapshotId, riderId, operationRevision, operationRef, inputVersion, ...span]);
  const placeRevision = Math.max(
    await nextRevision(tx, "matching_pickup_place_fact", "tenant_id=$1::uuid AND pickup_snapshot_id=$2::uuid", [tenantId, snapshotId], now),
    await nextRevision(tx, "matching_source_revision", "tenant_id=$1::uuid AND source_ref=$2", [tenantId, placeRef]));
  await sourceEdition(placeRef, placeRevision, { snapshotDigest, placeId, providerResult });
  await tx.query(`/* dispatch:local-compose-place-fact */ INSERT INTO public.matching_pickup_place_fact(tenant_id,request_id,request_version,
    occurrence_id,pickup_snapshot_id,subject_person_id,revision,source_ref,qualification,source_input_version,effective_from,effective_to,
    snapshot_digest,place_id,place_revision,precision,confirmed_at,provider_result)
    VALUES ($1::uuid,$2::uuid,$3,$4::uuid,$5::uuid,$6::uuid,$7::bigint,$8,'synthetic-fixture',$9,$10::timestamptz,$11::timestamptz,
      $12,$13,1,'exact',$10::timestamptz,$14::jsonb)`,
    [tenantId, requestId, requestVersion, occurrenceId, snapshotId, riderId, placeRevision, placeRef, inputVersion, ...span,
      snapshotDigest, placeId, JSON.stringify(providerResult)]);

  // --- The rider's travel fact and the driver, vehicle and offer-leg supplement facts.
  const factRef = "local-compose-declared-none-v1";
  const riderRevision = await nextRevision(tx, "matching_person_travel_fact", "tenant_id=$1::uuid AND person_id=$2::uuid", [tenantId, riderId], now);
  await tx.query(`/* dispatch:local-compose-rider-travel */ INSERT INTO public.matching_person_travel_fact(tenant_id,person_id,revision,source_ref,
    qualification,profile_revision,restraint_state,restraint_kind,restraint_supplied_by,seat_occupying_equipment,travel_needs,effective_from,effective_to)
    VALUES ($1::uuid,$2::uuid,$3::bigint,$4,'synthetic-fixture',$5,'none',NULL,NULL,0,'[]'::jsonb,$6::timestamptz,$7::timestamptz)`,
    [tenantId, riderId, riderRevision, factRef, s.rider_profile_revision, ...span]);
  const driverRevision = await nextRevision(tx, "matching_driver_occurrence_supply_fact",
    "tenant_id=$1::uuid AND occurrence_id=$2::uuid AND driver_person_id=$3::uuid", [tenantId, occurrenceId, driverId], now);
  await tx.query(`/* dispatch:local-compose-driver-supply */ INSERT INTO public.matching_driver_occurrence_supply_fact(tenant_id,occurrence_id,
    driver_person_id,revision,source_ref,qualification,history_revision,occurrence_revision,profile_revision,household_revision,setup_updated_at,
    resting,served_workload,standing_leg_ids,two_cars_opt_in,recorded_at,effective_from,effective_to)
    SELECT $1::uuid,$2::uuid,$3::uuid,$4::bigint,$5,'synthetic-fixture','local-compose-no-history-v1',$6,$7,$8,st.updated_at,
      false,0,'{}'::text[],false,$9::timestamptz,$9::timestamptz,$10::timestamptz
    FROM public.supply_driver_setup st WHERE st.tenant_id=$1::uuid AND st.person_id=$3::uuid`,
    [tenantId, occurrenceId, driverId, driverRevision, factRef, occurrenceRevision, s.driver_profile_revision, s.household_revision, ...span]);
  const positions = Array.from({ length: Number(s.restraint_positions) }, (_unused, index) => ({ positionId: `position-${index + 1}`, fits: [] }));
  const equipmentRevision = await nextRevision(tx, "matching_vehicle_equipment_fact", "vehicle_id=$1::uuid", [vehicleId], now);
  await tx.query(`/* dispatch:local-compose-vehicle-equipment */ INSERT INTO public.matching_vehicle_equipment_fact(vehicle_id,physical_revision,
    revision,source_ref,qualification,restraint_positions,supported_needs,recorded_at,effective_from,effective_to)
    VALUES ($1::uuid,$2,$3::bigint,$4,'synthetic-fixture',$5::jsonb,'[]'::jsonb,$6::timestamptz,$6::timestamptz,$7::timestamptz)`,
    [vehicleId, s.physical_revision, equipmentRevision, factRef, JSON.stringify(positions), ...span]);
  const inventoryRevision = await nextRevision(tx, "matching_offer_leg_inventory_fact", "tenant_id=$1::uuid AND offer_id=$2::uuid", [tenantId, offerId], now);
  await tx.query(`/* dispatch:local-compose-leg-inventory */ INSERT INTO public.matching_offer_leg_inventory_fact(tenant_id,offer_id,leg,vehicle_revision,
    offer_answered_at,revision,source_ref,qualification,provided_restraints,recorded_at,effective_from,effective_to)
    SELECT l.tenant_id,l.offer_id,l.leg,f.vehicle_revision,f.answered_at,$3::bigint,$4,'synthetic-fixture','[]'::jsonb,
      $5::timestamptz,$5::timestamptz,$6::timestamptz
    FROM public.supply_offer_leg l JOIN public.supply_offer f ON f.tenant_id=l.tenant_id AND f.offer_id=l.offer_id
    WHERE l.tenant_id=$1::uuid AND l.offer_id=$2::uuid`, [tenantId, offerId, inventoryRevision, factRef, ...span]);
  return "provisioned";
}

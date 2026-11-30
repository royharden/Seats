import type { SyntheticSourceScope } from "../../../../packages/db/src/local-synthetic-runtime.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import { selectCurrentFirstSundayCoverage } from "./first-sunday-coverage-resolver.ts";
import type { SundayPublicationSource } from "./request-publication.ts";
import { validProducerConfigurationSelection } from "./stored-source-config.ts";

/** RD-3 local compose profile: the first-Sunday publication facts that the
 * pre-selected profile takes from LOCAL_PUBLICATION_FIRST_SUNDAY_JSON are read
 * here, per request, from the rows already stored for the ward's occurrence and
 * the stack's source identity. This is SELECTION of data only. Every value read
 * here is re-checked against the same stored rows, in the publication
 * transaction, by the unchanged validators (readFirstSundayCoverage,
 * createSqlPublicationTimingPolicy, createSqlStoredProducerConfiguration, the
 * planning demand source and rider facts). A missing or ambiguous row yields
 * null and the publication is unavailable. It provisions nothing: the rows are
 * stored beforehand by local-compose-publication-facts.ts. */
export type LocalComposeSundayFacts = Omit<SundayPublicationSource, "seal" | "scope" | "acceptedSmsIntake">;

export const LOCAL_COMPOSE_CANDIDATE_FINGERPRINT = "local-compose-stack-v1";

export const LOCAL_COMPOSE_POLICY_CONFIGURATION_SQL = `/* dispatch:local-compose-policy-configuration */
  SELECT c.config_revision,c.config_authority_ref,c.matrix_revision,m.source_authority_ref AS matrix_authority_ref,
    c.timing_policy_revision,c.timing_policy_source_ref,c.timing_policy_authority_ref,c.timing_policy_qualification,
    k.configuration_revision,k.config_revision AS configuration_config_revision,
    k.config_authority_ref AS configuration_config_authority_ref,k.matrix_revision AS configuration_matrix_revision,
    k.qualification,k.contact_policy_digest,k.contact_policy_version,a.accepted_by::text AS contact_accepted_by,
    to_char(a.accepted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS contact_accepted_at,
    a.acceptance_authority_ref AS contact_acceptance_authority_ref
  FROM public.dispatch_planning_context c
  JOIN public.dispatch_recorded_matrix m ON m.tenant_id=c.tenant_id AND m.matrix_revision=c.matrix_revision
  JOIN public.dispatch_publication_producer_configuration k ON k.tenant_id=c.tenant_id AND k.occurrence_id=c.occurrence_id
    AND k.fixture_ref=$3 AND k.source_authority_ref=$4 AND k.source_revision=$5
    AND k.effective_from<=clock_timestamp() AND clock_timestamp()<k.effective_to
  JOIN public.dispatch_policy_acceptance a ON a.tenant_id=k.tenant_id AND a.policy_digest=k.contact_policy_digest
  JOIN public.dispatch_policy_acceptance planning ON planning.tenant_id=c.tenant_id AND planning.policy_digest=c.policy_digest
  WHERE a.acceptance_authority_ref='leader-web-policy-v1' AND planning.acceptance_authority_ref='leader-web-policy-v1'
    AND c.tenant_id=$1::uuid AND c.occurrence_id=$2::uuid
  ORDER BY k.configuration_revision LIMIT 2`;

export const LOCAL_COMPOSE_REQUEST_SOURCE_SQL = `/* dispatch:local-compose-request-source */
  SELECT f.source_ref AS operation_source_ref,f.revision::text AS operation_revision,f.qualification AS operation_qualification,
    p.source_ref AS place_source_ref,p.revision::text AS place_revision,p.qualification AS place_qualification,
    p.provider_result->'geocode'->>'product_version' AS product_version,p.provider_result->'geocode'->>'storage_policy_id' AS storage_policy_id,
    p.provider_result->'geocode'->'coordinate_revision' AS coordinate_revision
  FROM public.ride_request q
  JOIN public.matching_request_operation_fact f ON f.tenant_id=q.tenant_id AND f.request_id=q.request_id AND f.request_version=q.version
    AND f.revoked_at IS NULL AND f.effective_from<=clock_timestamp() AND clock_timestamp()<f.effective_to
  JOIN public.matching_pickup_place_fact p ON p.tenant_id=q.tenant_id AND p.pickup_snapshot_id=q.pickup_snapshot_id
    AND p.revoked_at IS NULL AND p.effective_from<=clock_timestamp() AND clock_timestamp()<p.effective_to
  WHERE q.tenant_id=$1::uuid AND q.occurrence_id=$2::uuid AND q.request_id=$3::uuid
  LIMIT 2`;

export const LOCAL_COMPOSE_PERSON_SOURCE_SQL = `/* dispatch:local-compose-person-source */
  SELECT f.source_ref,f.revision::text AS revision
  FROM public.matching_person_travel_fact f
  WHERE f.tenant_id=$1::uuid AND f.person_id=$2::uuid
    AND f.revoked_at IS NULL AND f.effective_from<=clock_timestamp() AND clock_timestamp()<f.effective_to
  LIMIT 2`;

type Row = Record<string, unknown>;
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const one = (rows: readonly Row[]): Row | null => rows.length === 1 && rows[0] ? rows[0] : null;

export async function readLocalComposeSundayFacts(tx: PublicationTx, key: Readonly<{ tenantId: string; occurrenceId: string }>,
  source: Readonly<SyntheticSourceScope>, publicBaseUrl: string): Promise<LocalComposeSundayFacts | null> {
  try {
    const tenantId = key.tenantId, occurrenceId = key.occurrenceId;
    const selected = Object.freeze({ ...source });
    if (selected.tenantId !== tenantId || !text(publicBaseUrl)) return null;
    const coverage = await selectCurrentFirstSundayCoverage(tx, { tenantId, occurrenceId }, selected);
    if (!coverage) return null;
    const stored = one(await tx.query<Row>(LOCAL_COMPOSE_POLICY_CONFIGURATION_SQL,
      [tenantId, occurrenceId, selected.fixtureRef, selected.authorityRef, selected.sourceRevision]));
    if (!stored || stored.timing_policy_qualification !== "synthetic-fixture" || stored.qualification !== "synthetic-fixture"
      || ![stored.config_revision, stored.config_authority_ref, stored.matrix_revision, stored.matrix_authority_ref,
        stored.timing_policy_revision, stored.timing_policy_source_ref, stored.timing_policy_authority_ref,
        stored.configuration_revision, stored.contact_policy_digest, stored.contact_accepted_by, stored.contact_accepted_at,
        stored.contact_acceptance_authority_ref].every(text)
      || stored.configuration_config_revision !== stored.config_revision
      || stored.configuration_config_authority_ref !== stored.config_authority_ref
      || stored.configuration_matrix_revision !== stored.matrix_revision
      || typeof stored.contact_policy_version !== "number") return null;
    const shared = { configSourceRevision: stored.config_revision as string, configAuthorityRef: stored.config_authority_ref as string,
      matrixRevision: stored.matrix_revision as string, matrixAuthorityRef: stored.matrix_authority_ref as string };
    const policy: LocalComposeSundayFacts["policy"] = Object.freeze({ tenantId, occurrenceId,
      policyRevision: stored.timing_policy_revision as string, sourceRef: stored.timing_policy_source_ref as string,
      authorityRef: stored.timing_policy_authority_ref as string, qualification: "synthetic-fixture", ...shared });
    const configuration: LocalComposeSundayFacts["configuration"] = Object.freeze({ tenantId, occurrenceId,
      fixtureRef: selected.fixtureRef, authorityRef: selected.authorityRef, sourceRevision: selected.sourceRevision,
      configurationRevision: stored.configuration_revision as string, ...shared, qualification: "synthetic-fixture",
      contactPolicy: Object.freeze({ digest: stored.contact_policy_digest as string, version: stored.contact_policy_version,
        acceptedBy: stored.contact_accepted_by as string, acceptedAt: stored.contact_accepted_at as string,
        authorityRef: stored.contact_acceptance_authority_ref as string }) });
    if (!validProducerConfigurationSelection(configuration)) return null;
    const request = one(await tx.query<Row>(LOCAL_COMPOSE_REQUEST_SOURCE_SQL, [tenantId, occurrenceId, coverage.requestId]));
    if (!request || request.operation_qualification !== "synthetic-fixture" || request.place_qualification !== "synthetic-fixture"
      || ![request.operation_source_ref, request.operation_revision, request.place_source_ref, request.place_revision,
        request.product_version, request.storage_policy_id].every(text)
      || typeof request.coordinate_revision !== "number" || !Number.isSafeInteger(request.coordinate_revision)
      || request.coordinate_revision < 1) return null;
    const person = one(await tx.query<Row>(LOCAL_COMPOSE_PERSON_SOURCE_SQL, [tenantId, coverage.riderId]));
    if (!person || !text(person.source_ref) || !text(person.revision)) return null;
    return Object.freeze({ candidateFingerprint: LOCAL_COMPOSE_CANDIDATE_FINGERPRINT, publicBaseUrl, policy, coverage, configuration,
      demand: Object.freeze({
        personSources: new Map([[coverage.riderId, Object.freeze({ sourceRef: person.source_ref, revision: person.revision })]]),
        requestSources: new Map([[coverage.requestId, Object.freeze({
          operation: Object.freeze({ sourceRef: request.operation_source_ref as string, revision: request.operation_revision as string,
            qualification: "synthetic-fixture" as const }),
          place: Object.freeze({ sourceRef: request.place_source_ref as string, revision: request.place_revision as string,
            qualification: "synthetic-fixture" as const, productVersion: request.product_version as string,
            storagePolicyId: request.storage_policy_id as string, coordinateRevision: request.coordinate_revision }) })]]),
      }) });
  } catch {
    return null;
  }
}

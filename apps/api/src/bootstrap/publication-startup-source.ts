import type { SundayPublicationSource } from "../dispatch/request-publication.ts";

type ServerFacts = Omit<SundayPublicationSource, "seal" | "scope" | "acceptedSmsIntake">;
const unavailable = () => new Error("Local publication facts unavailable.");
const isText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const isId = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

function record(value: unknown, keys?: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw unavailable();
  const result = value as Record<string, unknown>;
  if (keys && (Object.keys(result).length !== keys.length || keys.some(key => !Object.hasOwn(result, key)))) throw unavailable();
  return result;
}

function operation(value: Record<string, unknown>) {
  const { sourceRef, revision, qualification } = value;
  if (!isText(sourceRef) || !isText(revision) || qualification !== "synthetic-fixture") throw unavailable();
  return { sourceRef, revision, qualification } as const;
}

/** Nonsecret selectors only. Mount construction checks the selected ward, occurrence,
 * policy/configuration and scope against the real attestation before storing the facts. */
export function parseLocalFirstSundayFacts(json: string, publicBaseUrl: string): ServerFacts {
  try {
    const parsed = record(JSON.parse(json), ["schema", "candidateFingerprint", "policy", "coverage",
      "configuration", "personSources", "requestSources"]);
    if (parsed.schema !== "seats.local-first-sunday-source.v1" || !isText(parsed.candidateFingerprint)) throw unavailable();
    const personSources = new Map(Object.entries(record(parsed.personSources)).map(([id, value]) => {
      const { sourceRef, revision } = record(value, ["sourceRef", "revision"]);
      if (!isId(id) || !isText(sourceRef) || !isText(revision)) throw unavailable();
      return [id, { sourceRef, revision }] as const;
    }));
    const requestSources = new Map(Object.entries(record(parsed.requestSources)).map(([id, value]) => {
      const source = record(value, ["operation", "place"]);
      const place = record(source.place, ["sourceRef", "revision", "qualification", "productVersion", "storagePolicyId", "coordinateRevision"]);
      const { productVersion, storagePolicyId, coordinateRevision } = place;
      if (!isId(id) || !isText(productVersion) || !isText(storagePolicyId)
        || typeof coordinateRevision !== "number" || !Number.isSafeInteger(coordinateRevision) || coordinateRevision < 1) throw unavailable();
      return [id, { operation: operation(record(source.operation, ["sourceRef", "revision", "qualification"])),
        place: { ...operation(place), productVersion, storagePolicyId, coordinateRevision } }] as const;
    }));
    const policy = record(parsed.policy, ["tenantId", "occurrenceId", "policyRevision", "sourceRef", "authorityRef",
      "qualification", "configSourceRevision", "configAuthorityRef", "matrixRevision", "matrixAuthorityRef"]) as unknown as ServerFacts["policy"];
    const coverage = record(parsed.coverage, ["coverageId", "inputVersion", "requestId", "offerId", "riderId", "driverId"]) as unknown as ServerFacts["coverage"];
    const suppliedConfig = record(parsed.configuration, ["tenantId", "occurrenceId", "fixtureRef", "authorityRef", "sourceRevision",
      "configurationRevision", "configSourceRevision", "configAuthorityRef", "matrixRevision", "matrixAuthorityRef", "qualification", "contactPolicy"]);
    record(suppliedConfig.contactPolicy, ["digest", "version", "acceptedBy", "acceptedAt", "authorityRef"]);
    const configuration = suppliedConfig as unknown as ServerFacts["configuration"];
    if (!personSources.has(coverage.riderId) || !requestSources.has(coverage.requestId)) throw unavailable();
    return { candidateFingerprint: parsed.candidateFingerprint, publicBaseUrl, policy, coverage, configuration,
      demand: { personSources, requestSources } };
  } catch {
    throw unavailable();
  }
}

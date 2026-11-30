/** Local source/bootstrap composition. This edition mounts genuine own-supply
 * and current-publication READS only. Publication writes remain unavailable
 * until planning, recipient display and disclosure adapters are reconciled.
 * No source label, caller callback, serialized seal or numeric default grants
 * authority. Owner credentials and owner connections never enter the mount. */
import type { Pool } from "pg";
import {databaseTimestampMicros as micros} from "../../../../packages/shared/src/database-clock.ts";
import { withTransaction, type Tx } from "@seats/db";
import type { PublicationPorts, PublicationRequestContext } from "../routes/dispatch/index.ts";
import { allowsLocalSyntheticSource, attestLocalSyntheticRuntime,
  attestLocalComposeRuntime, scopeLocalComposeRuntime, LOCAL_COMPOSE_MAX_VALIDITY_MS,
  localSyntheticOwnerLogin, type LocalSyntheticOwnerProfile, type LocalSyntheticTarget,
  type SyntheticSourceScope, type VerifiedLocalSyntheticRuntime } from "../../../../packages/db/src/local-synthetic-runtime.ts";
import type { SupplyRouteDeps } from "../routes/supply/index.ts";
import type { AuthContext } from "../platform/session.ts";
import type { SundayPublicationSource } from "../dispatch/request-publication.ts";
import { createCanonicalStoredSourceOptions, validProducerConfigurationSelection } from "../dispatch/stored-source-config.ts";
import { createRequestBoundSupplyFactory } from "./supply-runtime.ts";

/** Data selects an already provisioned, explicitly qualified local target. The
 * actual owner/application probes mint the private same-module seal separately.
 * This narrow packet contains no timing-policy values or publication authority. */
export interface LocalPublicationSourceSelection {
  readonly schema: "seats.local-publication-source.v1" | "seats.local-publication-source.v2";
  readonly ownerProfile: LocalSyntheticOwnerProfile;
  readonly target: Readonly<LocalSyntheticTarget> & { readonly login: "seats_app" };
  readonly scope: Readonly<SyntheticSourceScope>;
  readonly occurrenceId: string;
  readonly validFrom: string;
  readonly validUntil: string;
}

type SundayPublicationFacts = Omit<SundayPublicationSource, "seal" | "scope">;

declare const mountBrand: unique symbol;
export interface LocalPublicationMount { readonly [mountBrand]: true }
interface Mounted {
  readonly pool: Pool;
  readonly supplyForRequest: SupplyRouteDeps["supplyForRequest"];
  readonly sunday?: SundayPublicationSource;
  /** Local compose profile only: facts are selected per request, never pre-bound. */
  readonly sundayForRequest?: (context: Readonly<{ key: Readonly<{ tenantId: string; occurrenceId: string }>; actorId: string; authenticatedUserId?: string; action: "prepare" | "publish" }>,
    read: ComposeSundayFactsReader) => Promise<SundayPublicationSource | null>;
}
type ComposeSundayFactsReader = (tx: Tx, key: Readonly<{ tenantId: string; occurrenceId: string }>,
  source: Readonly<SyntheticSourceScope>, publicBaseUrl: string) => Promise<SundayPublicationFacts | null>;
const mounts = new WeakMap<LocalPublicationMount, Mounted>();
const unavailable = () => new Error("Local publication source unavailable.");
const uuid = (v: unknown): v is string => typeof v === "string"
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim();
const instant = (v: unknown): v is string => micros(v)!==null;
function record(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw unavailable();
  return v as Record<string, unknown>;
}
function exact(v: Record<string, unknown>, keys: readonly string[]) {
  if (Object.keys(v).length !== keys.length || keys.some(k => !Object.hasOwn(v, k))) throw unavailable();
}

/** Strict nonsecret loader. Omission is handled by main as an unavailable
 * feature; malformed or extra authority/credential fields never become defaults. */
export function parseLocalPublicationSourceSelection(json: string): Readonly<LocalPublicationSourceSelection> {
  try {
    const v = record(JSON.parse(json));
    const legacy = v.schema === "seats.local-publication-source.v1";
    exact(v, legacy ? ["schema", "target", "scope", "occurrenceId", "validFrom", "validUntil"]
      : ["schema", "ownerProfile", "target", "scope", "occurrenceId", "validFrom", "validUntil"]);
    const ownerProfile = legacy ? "legacy-t6-owner-v1" : v.ownerProfile;
    const target = record(v.target), scope = record(v.scope);
    exact(target, ["database", "databaseOid", "systemIdentifier", "login"]);
    exact(scope, ["tenantId", "fixtureRef", "authorityRef", "sourceRevision"]);
    if ((!legacy && v.schema !== "seats.local-publication-source.v2")
      || (ownerProfile !== "legacy-t6-owner-v1" && ownerProfile !== "controls-t8-owner-v1")
      || target.login !== "seats_app"
      || typeof target.database !== "string" || !/^[a-z][a-z0-9_]*_scratch_[a-z0-9_]+$/.test(target.database)
      || typeof target.databaseOid !== "string" || !/^[1-9]\d*$/.test(target.databaseOid)
      || typeof target.systemIdentifier !== "string" || !/^[1-9]\d*$/.test(target.systemIdentifier)
      || !uuid(scope.tenantId) || !text(scope.fixtureRef) || !text(scope.authorityRef)
      || typeof scope.sourceRevision !== "number" || !Number.isSafeInteger(scope.sourceRevision) || scope.sourceRevision < 1
      || !uuid(v.occurrenceId) || !instant(v.validFrom) || !instant(v.validUntil)
      || micros(v.validUntil)! <= micros(v.validFrom)!) throw unavailable();
    return Object.freeze({ schema: legacy ? "seats.local-publication-source.v1" : "seats.local-publication-source.v2", ownerProfile,
      target: Object.freeze({ database: target.database, databaseOid: target.databaseOid, systemIdentifier: target.systemIdentifier, login: target.login }),
      scope: Object.freeze({ tenantId: scope.tenantId, fixtureRef: scope.fixtureRef, authorityRef: scope.authorityRef, sourceRevision: scope.sourceRevision }),
      occurrenceId: v.occurrenceId, validFrom: v.validFrom, validUntil: v.validUntil });
  } catch { throw unavailable(); }
}

/** Owner and application URLs must name exactly the same loopback endpoint and
 * database. Actual SQL then verifies cluster identity, login, OID and validity.
 * URL credentials are used only by main's short-lived PG owner pool. */
export function assertLocalPublicationProbeTarget(applicationURL: string, ownerURL: string,
  selection: Readonly<LocalPublicationSourceSelection>): void {
  try {
    const app = new URL(applicationURL), owner = new URL(ownerURL);
    const eligible = (url: URL) => ["postgres:", "postgresql:"].includes(url.protocol)
      && ["127.0.0.1", "[::1]"].includes(url.hostname) && /^\d+$/.test(url.port)
      && Number(url.port) >= 20000 && Number(url.port) <= 29999 && !url.search && !url.hash
      && decodeURIComponent(url.pathname.slice(1)) === selection.target.database;
    if (!eligible(app) || !eligible(owner) || app.hostname !== owner.hostname || app.port !== owner.port
      || app.pathname !== owner.pathname || decodeURIComponent(app.username) !== "seats_app"
      || decodeURIComponent(owner.username) !== localSyntheticOwnerLogin(selection.ownerProfile)) throw unavailable();
  } catch { throw unavailable(); }
}

/** Bootstrap uses the actual route pool as its application probe. It cannot
 * accept a caller-supplied application observation or copied private seal.
 * No transaction/listener/migration/source provisioning occurs here. */
export async function createLocalPublicationRuntime(input: {
  pool: Pool;
  ownerPool: Pick<Pool, "connect">;
  environment: "local" | "test" | "production";
  databaseURL: string;
  ownerDatabaseURL: string;
  selectionJSON: string;
  readSundayFacts?: (selection: Readonly<LocalPublicationSourceSelection>) => Promise<SundayPublicationFacts>;
}): Promise<LocalPublicationMount> {
  const { pool, ownerPool, environment, databaseURL, ownerDatabaseURL, selectionJSON, readSundayFacts } = input;
  if (readSundayFacts !== undefined && typeof readSundayFacts !== "function") throw unavailable();
  const selection = parseLocalPublicationSourceSelection(selectionJSON);
  const ownerConnect = ownerPool.connect.bind(ownerPool), applicationConnect = pool.connect.bind(pool);
  assertLocalPublicationProbeTarget(databaseURL, ownerDatabaseURL, selection);
  if (!["local", "test"].includes(environment)) throw unavailable();
  const seal = await (async () => {
    const owner = await ownerConnect();
    const ownerQuery = owner.query.bind(owner), ownerRelease = owner.release.bind(owner);
    try {
      const application = await applicationConnect();
      const applicationQuery = application.query.bind(application), applicationRelease = application.release.bind(application);
      try {
        return await attestLocalSyntheticRuntime({ environment, databaseURL, ownerProfile: selection.ownerProfile,
          target: selection.target, scope: selection.scope, validFrom: selection.validFrom, validUntil: selection.validUntil,
          ownerProbe: { query: sql => ownerQuery(sql) }, applicationProbe: { query: sql => applicationQuery(sql) } });
      } finally { applicationRelease(); }
    } finally { ownerRelease(); }
  })().catch(() => { throw unavailable(); });
  let sunday: SundayPublicationSource | undefined;
  if (readSundayFacts !== undefined) {
    try {
      sunday = ownSundayFacts(await readSundayFacts(selection), selection, seal);
    } catch {
      throw unavailable();
    }
  }
  return createSourceMount(pool, selection, seal, sunday);
}

function ownSundayFacts(facts: SundayPublicationFacts, selection: Readonly<Pick<LocalPublicationSourceSelection, "scope" | "occurrenceId">>,
  seal: VerifiedLocalSyntheticRuntime): SundayPublicationSource {
  if (facts === null || typeof facts !== "object") throw unavailable();
  const { demand, acceptedSmsIntake, candidateFingerprint, publicBaseUrl } = facts;
  const coverage = Object.freeze({ ...facts.coverage });
  const configuration = structuredClone(facts.configuration);
  const policy = Object.freeze({ ...facts.policy });
  if (policy.tenantId !== selection.scope.tenantId || policy.occurrenceId !== selection.occurrenceId
    || policy.qualification !== "synthetic-fixture"
    || ![policy.policyRevision, policy.sourceRef, policy.authorityRef, policy.configSourceRevision,
      policy.configAuthorityRef, policy.matrixRevision, policy.matrixAuthorityRef, candidateFingerprint, publicBaseUrl].every(text)
    || typeof demand?.personSources?.[Symbol.iterator] !== "function"
    || typeof demand?.requestSources?.[Symbol.iterator] !== "function"
    || ![coverage.coverageId, coverage.requestId, coverage.offerId, coverage.riderId, coverage.driverId]
      .every(id => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))
    || coverage.riderId === coverage.driverId || typeof coverage.inputVersion !== "string"
    || !/^[1-9]\d*$/.test(coverage.inputVersion) || Number(coverage.inputVersion) > 2_147_483_647
    || !validProducerConfigurationSelection(configuration) || configuration.qualification !== "synthetic-fixture"
    || configuration.tenantId !== selection.scope.tenantId || configuration.occurrenceId !== selection.occurrenceId
    || configuration.fixtureRef !== selection.scope.fixtureRef || configuration.authorityRef !== selection.scope.authorityRef
    || configuration.sourceRevision !== selection.scope.sourceRevision
    || configuration.configSourceRevision !== policy.configSourceRevision || configuration.configAuthorityRef !== policy.configAuthorityRef
    || configuration.matrixRevision !== policy.matrixRevision || configuration.matrixAuthorityRef !== policy.matrixAuthorityRef
    || (acceptedSmsIntake !== undefined && typeof acceptedSmsIntake !== "function")) throw unavailable();
  const base = new URL(publicBaseUrl);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) throw unavailable();
  return Object.freeze({
    seal, scope: selection.scope, policy, candidateFingerprint, publicBaseUrl,
    demand: Object.freeze({ personSources: structuredClone(new Map(demand.personSources)),
      requestSources: structuredClone(new Map(demand.requestSources)) }),
    coverage, configuration: Object.freeze({ ...configuration, contactPolicy: Object.freeze(configuration.contactPolicy) }),
    ...(acceptedSmsIntake === undefined ? {} : { acceptedSmsIntake }),
  });
}

/** Separate closure scope: neither the owner pool nor either credential-bearing
 * URL is reachable from the mounted callbacks. */
function createSourceMount(pool: Pool, selection: Readonly<LocalPublicationSourceSelection>, seal: VerifiedLocalSyntheticRuntime, sunday?: SundayPublicationSource): LocalPublicationMount {
  const supplyForRequest = boundSupplyForRequest(selection, seal);
  const mount = Object.freeze({}) as LocalPublicationMount;
  mounts.set(mount, Object.freeze({ pool, supplyForRequest, ...(sunday ? { sunday } : {}) }));
  return mount;
}

/** Fixed provisioned-source identity of a local compose stack. These refs select
 * rows provisioned for the stack; they are data, never a permission. */
export const LOCAL_COMPOSE_SOURCE = Object.freeze({ fixtureRef: "local-compose-stack-v1",
  authorityRef: "local-compose-stack-authority-v1", sourceRevision: 1 });

/** Local compose profile (SEATS_ENV local or test only): no pre-bound ward,
 * occurrence or coverage. The cluster attestation happens once at start; each
 * request derives its exact ward scope from the canonical actor and its
 * occurrence from the canonical own-offer purpose, then runs the same bound
 * supply checks as the pre-selected path. Publication writes are not mounted by
 * this function. When a publicBaseUrl is given, the owner pool must stay open
 * for the life of the process: each prepare or publish request uses one owner
 * transaction to store that occurrence's local source rows. */
export async function createLocalComposePublicationRuntime(input: {
  pool: Pool;
  ownerPool: Pick<Pool, "connect">;
  environment: string;
  databaseURL: string;
  ownerDatabaseURL: string;
  validForMs?: number;
  /** Omitted: own-supply and publication reads only. Given: publication writes resolve per request. */
  publicBaseUrl?: string;
}): Promise<LocalPublicationMount> {
  const { pool, ownerPool, environment, databaseURL, ownerDatabaseURL } = input;
  const validForMs = input.validForMs ?? LOCAL_COMPOSE_MAX_VALIDITY_MS;
  if (environment !== "local" && environment !== "test") throw unavailable();
  const ownerConnect = ownerPool.connect.bind(ownerPool), applicationConnect = pool.connect.bind(pool);
  const runtime = await (async () => {
    const owner = await ownerConnect();
    const ownerQuery = owner.query.bind(owner), ownerRelease = owner.release.bind(owner);
    try {
      const application = await applicationConnect();
      const applicationQuery = application.query.bind(application), applicationRelease = application.release.bind(application);
      try {
        return await attestLocalComposeRuntime({ environment, databaseURL, ownerDatabaseURL, validForMs,
          ownerProbe: { query: sql => ownerQuery(sql) }, applicationProbe: { query: sql => applicationQuery(sql) } });
      } finally { applicationRelease(); }
    } finally { ownerRelease(); }
  })().catch(() => { throw unavailable(); });
  const seals = new Map<string, VerifiedLocalSyntheticRuntime>();
  const wardSource = (tenantId: unknown) => {
    if (!uuid(tenantId)) throw unavailable();
    const scope = Object.freeze({ tenantId, ...LOCAL_COMPOSE_SOURCE });
    let seal = seals.get(tenantId);
    if (!seal) {
      try { seal = scopeLocalComposeRuntime(runtime, scope); } catch { throw unavailable(); }
      seals.set(tenantId, seal);
    }
    return { scope, seal };
  };
  const supplyForRequest: SupplyRouteDeps["supplyForRequest"] = async context => {
    const occurrenceId = context.purpose.occurrenceId;
    const { scope, seal } = wardSource(context.actor.tenantId);
    if (!uuid(occurrenceId)) throw unavailable();
    const ports = await boundSupplyForRequest({ scope, occurrenceId }, seal)(context);
    // Local compose only: a UI-made offer has no provisioned timing source, so store the synthetic
    // rows for this driver's own vehicle (migration 0055) just before the unchanged timing read.
    const { provisionLocalComposeOfferFacts } = await import("../dispatch/local-compose-offer-facts.ts");
    const { provisionLocalComposeEventOfferFacts } = await import("../dispatch/local-compose-event-offer-facts.ts");
    return { ...ports, async timing(tx, input) {
      const provision = input.eventPreviewDigest === undefined ? provisionLocalComposeOfferFacts : provisionLocalComposeEventOfferFacts;
      await provision(tx, input, LOCAL_COMPOSE_SOURCE);
      return ports.timing(tx, input);
    } };
  };
  // Publication writes: the route has already admitted this actor for this ward and occurrence.
  // One short read-only application transaction selects the stored facts; the publication
  // transaction then re-validates every one of them through the pre-selected path's validators.
  const publicBaseUrl = input.publicBaseUrl;
  const sundayForRequest: Mounted["sundayForRequest"] = publicBaseUrl === undefined ? undefined : async (context, read) => {
    const tenantId = context.key.tenantId, occurrenceId = context.key.occurrenceId, actorId = context.actorId;
    if (!uuid(tenantId) || !uuid(occurrenceId) || !uuid(actorId)) return null;
    const { scope, seal } = wardSource(tenantId);
    // Local compose only: store the rows the read below selects, in one owner transaction of its
    // own. A refusal rolls back and leaves the read empty, so the publication stays unavailable.
    if (context.action === "prepare") await (async () => {
      const authenticatedUserId = context.authenticatedUserId;
      if (!authenticatedUserId || !uuid(authenticatedUserId)) return;
      const { provisionLocalComposePublicationFacts } = await import("../dispatch/local-compose-publication-facts.ts");
      const owner = await ownerConnect();
      const ownerQuery = owner.query.bind(owner);
      try {
        await ownerQuery("BEGIN ISOLATION LEVEL READ COMMITTED");
        await provisionLocalComposePublicationFacts({ query: async (sql, params) => (await ownerQuery(sql, params === undefined ? [] : [...params])).rows },
          { tenantId, occurrenceId, actorId, authenticatedUserId }, LOCAL_COMPOSE_SOURCE);
        await ownerQuery("COMMIT");
      } catch {
        await ownerQuery("ROLLBACK").catch(() => undefined);
        process.stdout.write('{"service":"api","local_publication_facts":"refused"}\n');
      } finally { owner.release(); }
    })().catch(() => undefined);
    const facts = await withTransaction(pool, async tx => {
      await tx.query("SELECT seats_set_context($1::uuid, $2::uuid, $3::text)", [tenantId, actorId, ""]);
      if (!await allowsLocalSyntheticSource(seal, { query: async sql => ({ rows: await tx.query(sql) }) }, scope)) return null;
      return read(tx, { tenantId, occurrenceId }, scope, publicBaseUrl);
    }).catch(() => null);
    if (!facts) return null;
    try { return ownSundayFacts(facts, { scope, occurrenceId }, seal); } catch { return null; }
  };
  const mount = Object.freeze({}) as LocalPublicationMount;
  mounts.set(mount, Object.freeze({ pool, supplyForRequest, ...(sundayForRequest ? { sundayForRequest } : {}) }));
  return mount;
}

function boundSupplyForRequest(selection: Readonly<Pick<LocalPublicationSourceSelection, "scope" | "occurrenceId">>,
  seal: VerifiedLocalSyntheticRuntime): SupplyRouteDeps["supplyForRequest"] {
  const source = createRequestBoundSupplyFactory(createCanonicalStoredSourceOptions(selection.scope));
  const qualifies = async (tx: Tx) => allowsLocalSyntheticSource(seal,
    { query: async sql => ({ rows: await tx.query(sql) }) }, selection.scope);
  const supplyForRequest: SupplyRouteDeps["supplyForRequest"] = async context => {
    // Keep the original purpose handle (never clone it), but privately capture
    // every surrounding primitive/Tx before the first target-probe await.
    const bound = Object.freeze({ tx: context.tx, purpose: context.purpose,
      session: Object.freeze({ userId: context.session.userId, sessionId: context.session.sessionId }),
      actor: Object.freeze({ tenantId: context.actor.tenantId, actorId: context.actor.actorId,
        capabilities: Object.freeze([...context.actor.capabilities]) }) });
    if (bound.actor.tenantId !== selection.scope.tenantId
      || bound.purpose.occurrenceId !== selection.occurrenceId || !await qualifies(bound.tx)) throw unavailable();
    // Reuse canonical own-offer binding and matrix exports. Do not mint another
    // purpose or use synthetic source qualification as member permission.
    const ports = await source(bound), tx = bound.tx;
    if (!await qualifies(tx)) throw unavailable();
    return {
      async timing(received, scope) {
        const selected = Object.freeze({ ...scope, legs: Object.freeze([...scope.legs]) });
        if (received !== tx || selected.tenantId !== selection.scope.tenantId
          || selected.occurrenceId !== selection.occurrenceId || !await qualifies(tx)) return null;
        const result = await ports.timing(tx, selected);
        return await qualifies(tx) ? result : null;
      },
      async publicationCustody(received, scope) {
        const selected = Object.freeze({ ...scope });
        if (received !== tx || selected.tenantId !== selection.scope.tenantId
          || selected.occurrenceId !== selection.occurrenceId || !await qualifies(tx)) return "unavailable";
        const result = await ports.publicationCustody(tx, selected);
        return await qualifies(tx) ? result : "unavailable";
      },
    };
  };
  return supplyForRequest;
}

/** Check module provenance and actual pool before registering any routes. A
 * clone/JSON DTO or valid mount minted for another pool is unavailable. */
export function bindLocalPublicationRuntime(mount: LocalPublicationMount, pool: Pool): SupplyRouteDeps["supplyForRequest"] {
  const mounted = mount && typeof mount === "object" ? mounts.get(mount) : undefined;
  if (!mounted || mounted.pool !== pool) throw unavailable();
  return mounted.supplyForRequest;
}

/** A server-owned planning source can select writes only for its original attested mount and pool. */
export async function bindLocalPublicationWrites(mount: LocalPublicationMount, pool: Pool, auth: AuthContext) {
  const mounted = mount && typeof mount === "object" ? mounts.get(mount) : undefined;
  if (!mounted || mounted.pool !== pool) throw unavailable();
  const { createSundayPublicationForRequest } = await import("../dispatch/request-publication.ts");
  if (mounted.sunday === undefined) {
    const resolve = mounted.sundayForRequest;
    if (resolve === undefined) return undefined;
    const { readLocalComposeSundayFacts } = await import("../dispatch/local-compose-sunday-source.ts");
    const { PublicationUnavailable } = await import("../../../../packages/domain/dispatch/src/sunday-publication.ts");
    return async (context: Readonly<PublicationRequestContext>): Promise<PublicationPorts> => {
      const source = await resolve(context, readLocalComposeSundayFacts);
      if (!source) throw new PublicationUnavailable();
      return createSundayPublicationForRequest({ auth }, source)(context);
    };
  }
  return createSundayPublicationForRequest({ auth }, mounted.sunday);
}

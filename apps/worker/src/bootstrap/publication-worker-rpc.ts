/** Private transport for SQL14/15. The caller owns this exact Tx and its final
 * enqueue/commit; these reads do not select recipients or authorize sending. */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { types } from "node:util";
import type { Tx } from "@seats/db";
import { PUBLICATION_RECIPIENT_ALGORITHM, PUBLICATION_RECIPIENT_DECISION, type PublicationDecisionContext } from "./publication-decision-contract.ts";
import { PUBLICATION_V3_ALGORITHM as PUBLICATION_CURRENT_ALGORITHM, PUBLICATION_V3_DECISION as PUBLICATION_CURRENT_DECISION } from "./publication-current-decision-v3.ts";
import { observeActualDatabaseClockBatch,observedDatabaseClockMicros,databaseClockHistoryFailed } from "../../../../packages/shared/src/database-clock.ts";
const APPLY=Reflect.apply;

export type PublicationCurrentDecisionContext = Omit<PublicationDecisionContext,"algorithmVersion"|"decision"> & {
  readonly algorithmVersion: typeof PUBLICATION_CURRENT_ALGORITHM;
  readonly decision: typeof PUBLICATION_CURRENT_DECISION;
};
/** IDs-only current source DATA for selecting a trusted server catalog. This
 * locator grants no lease, recipient disclosure, enqueue or send authority. */
export interface CurrentPublicationLocator {
  readonly tenantId:string;readonly sourceOutboxId:string;
  readonly occurrenceId:string;readonly databaseNow:string;
}

export interface PublicationWorkerRpcLease {
  readonly tenantId: string;
  readonly sourceOutboxId: string;
  readonly leaseId: string;
  readonly occurrenceId: string;
  readonly holderId: string;
  readonly revision: string;
  readonly permittedPersonIds: readonly string[];
  readonly recipientPersonId: string;
  readonly recipientAudience: "driver" | "requester";
  readonly aboutPersonIds: readonly string[];
  readonly validUntil: string;
  readonly databaseNow: string;
  readonly changeClass: "changed_pickup" | "other_plan_change" | null;
}

export interface PublicationWorkerRecipientFacts {
  readonly lease: PublicationWorkerRpcLease;
  readonly contactRevision: string;
  readonly consentRevision: string;
  readonly recipientAuthorityRevision: string;
  readonly localToday: string;
  readonly timezone: string;
  /** Private canonical parser input, potentially including a selected phone.
   * Never place this frame in HTTP, queue, logs or execution receipts. */
  readonly facts: unknown;
}

export interface PublicationEnqueuePreparation {
  readonly tenantId: string;
  readonly attemptId: string;
  readonly outcome: "prepared" | "observed_enqueued" | "withheld" | "reconcile_required";
  readonly intentId: string | null;
  readonly intentState: string | null;
}
export interface PublicationEnqueueResult {
  readonly intentId: string | null;
  readonly created: boolean;
  readonly intentState: string | null;
  readonly outcome: "enqueued" | "withheld";
}

export class PublicationWorkerRpcUnavailable extends Error {
  constructor() { super("Current publication worker RPC unavailable."); }
}

type Row = Record<string, unknown>;
const fail = (): never => { throw new PublicationWorkerRpcUnavailable(); };
const uuid = (v: unknown): v is string => typeof v === "string"
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
function id(v: unknown): string { return uuid(v) ? v : fail(); }
function revision(v: unknown, minimum = 0n): string {
  if (typeof v !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(v)) return fail();
  const n = BigInt(v);
  return n >= minimum && n <= 9223372036854775807n ? v : fail();
}
function text(v: unknown): string { return typeof v === "string" && v.trim() ? v : fail(); }
function instant(v: unknown): string {
  const s = text(v);
  timestampMicros(s);
  return s;
}
/** PostgreSQL timestamps retain microseconds; Date.parse alone discards three
 * digits and can conceal a final clock that is older than the DATA observation. */
function timestampMicros(s: string): bigint {
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/.exec(s);
  if (!match || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) return fail();
  const date = match[1]!, time = `${match[2]}:${match[3]}:${match[4]}`;
  const day = Date.parse(date + "T00:00:00Z");
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date) return fail();
  const rawZone = match[6]!, zone = rawZone === "Z" ? "Z"
    : rawZone.length === 3 ? rawZone + ":00" : rawZone.includes(":") ? rawZone : rawZone.slice(0, 3) + ":" + rawZone.slice(3);
  const seconds = Date.parse(`${date}T${time}${zone}`);
  if (!Number.isFinite(seconds)) return fail();
  return BigInt(seconds) * 1000n + BigInt((match[5] ?? "").padEnd(6, "0"));
}
/** One precise parser shared by private composition clock checks. */
export function publicationWorkerTimestampMicros(value: string): bigint { return timestampMicros(value); }
function object(v: unknown): Row {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Row : fail();
}
function exact(row: Row, keys: readonly string[]): void {
  if (Object.keys(row).length !== keys.length || keys.some(k => !Object.hasOwn(row, k))) fail();
}
function ids(v: unknown): readonly string[] {
  if (!Array.isArray(v) || v.length === 0) return fail();
  const result = v.map(id);
  if (new Set(result).size !== result.length) return fail();
  return Object.freeze(result);
}
function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
/** Copy JSON across SQL awaits without retaining mutable driver/consumer objects. */
function json(v: unknown, depth = 0): unknown {
  if (depth > 32) return fail();
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : fail();
  if (Array.isArray(v)) return Object.freeze(v.map(x => json(x, depth + 1)));
  const row = object(v);
  if (Object.getPrototypeOf(row) !== Object.prototype && Object.getPrototypeOf(row) !== null) return fail();
  return Object.freeze(Object.fromEntries(Object.entries(row).map(([k, x]) => [k, json(x, depth + 1)])));
}
const leaseColumns = `tenant_id::text,job_id::text,lease_id::text,occurrence_id::text,
  purpose,holder_id,revision::text,permitted_person_ids,recipient_person_id::text,
  recipient_audience,about_person_ids,valid_until::text,database_now::text,change_class`;
const leaseKeys = ["tenant_id", "job_id", "lease_id", "occurrence_id", "purpose", "holder_id",
  "revision", "permitted_person_ids", "recipient_person_id", "recipient_audience", "about_person_ids",
  "valid_until", "database_now", "change_class"];

function leaseRow(row: Row): PublicationWorkerRpcLease {
  exact(row, leaseKeys);
  if (row.purpose !== "messaging.dispatch" || (row.recipient_audience !== "driver" && row.recipient_audience !== "requester")
    || (row.change_class !== null && row.change_class !== "changed_pickup" && row.change_class !== "other_plan_change")) return fail();
  const permitted = ids(row.permitted_person_ids), recipient = id(row.recipient_person_id);
  if (permitted.length !== 1 || permitted[0] !== recipient) return fail();
  const validUntil = instant(row.valid_until), databaseNow = instant(row.database_now);
  if (timestampMicros(validUntil) <= timestampMicros(databaseNow)) return fail();
  return Object.freeze({ tenantId: id(row.tenant_id), sourceOutboxId: id(row.job_id), leaseId: id(row.lease_id),
    occurrenceId: id(row.occurrence_id), holderId: text(row.holder_id), revision: revision(row.revision, 1n),
    permittedPersonIds: permitted, recipientPersonId: recipient, recipientAudience: row.recipient_audience,
    aboutPersonIds: ids(row.about_person_ids), validUntil, databaseNow, changeClass: row.change_class });
}
function sameLease(a: PublicationWorkerRpcLease, b: PublicationWorkerRpcLease): boolean {
  return a.tenantId === b.tenantId && a.sourceOutboxId === b.sourceOutboxId && a.leaseId === b.leaseId
    && a.occurrenceId === b.occurrenceId && a.holderId === b.holderId && a.revision === b.revision
    && a.recipientPersonId === b.recipientPersonId && a.recipientAudience === b.recipientAudience
    && a.changeClass === b.changeClass && sameIds(a.aboutPersonIds, b.aboutPersonIds)
    && sameIds(a.permittedPersonIds, b.permittedPersonIds)
    && timestampMicros(a.validUntil) === timestampMicros(b.validUntil)
    && timestampMicros(b.databaseNow) >= timestampMicros(a.databaseNow);
}

/** No pool, nested transaction, ambient actor, direct table query or automatic retry.
 * An RPC/outer transaction error escapes unchanged, including uncertain COMMIT. */
const unavailableRpcTransactions=new WeakSet<object>();
/** Original query custody never evaluates a caller getter or proxy trap.
 * The captured RPC transport remains fixed after construction. The higher
 * current-source boundary additionally supplies its expected method identity. */
export function capturePublicationWorkerQuery(tx:Tx,expected?:Tx["query"]):Tx["query"]{
 const reject=():never=>{unavailableRpcTransactions.add(tx);observeActualDatabaseClockBatch(tx,[]);return fail();};
 if(unavailableRpcTransactions.has(tx)||databaseClockHistoryFailed(tx))return reject();
 if(types.isProxy(tx))return reject();
 const descriptor=Object.getOwnPropertyDescriptor(tx,"query");
 if(!descriptor||!Object.hasOwn(descriptor,"value")||typeof descriptor.value!=="function"||types.isProxy(descriptor.value)||(expected!==undefined&&descriptor.value!==expected))return reject();
 return descriptor.value as Tx["query"];
}
export function createPublicationWorkerRpc(tx: Tx) {
  // Snapshot the capability before any await. Later mutation of the caller-owned
  // Tx object must not reroute a lease-token query to a replacement function.
  const execute = capturePublicationWorkerQuery(tx);
  if (typeof execute !== "function") return fail();
  const poison=()=>{unavailableRpcTransactions.add(tx);observeActualDatabaseClockBatch(tx,[]);};
  const query:Tx["query"]=async<T extends Row>(sql:string,parameters?:readonly unknown[]):Promise<T[]>=>{
    if(unavailableRpcTransactions.has(tx)||databaseClockHistoryFailed(tx)){poison();return fail();}
    try{return await APPLY(execute,tx,[sql,parameters]) as T[];}catch(error){poison();throw error;}
  };
  const issued = new WeakMap<PublicationWorkerRpcLease, string>();
  const observe=(value:unknown):void=>{if(!observeActualDatabaseClockBatch(tx,[value])){unavailableRpcTransactions.add(tx);fail();}};
  const observeFrame=(value:unknown):void=>{
    if(value&&typeof value==="object"&&!Array.isArray(value)&&Object.hasOwn(value,"databaseNow"))observe((value as Row).databaseNow);
  };
  const observeMicros=(value:unknown):void=>{
    if(typeof value!=="string"||!/^[1-9][0-9]{0,24}$/.test(value))return observe(undefined);
    const at=BigInt(value);if(at>253402300799999999n)return observe(undefined);
    const iso=new Date(Number(at/1000n)).toISOString();
    observe(iso.slice(0,-1)+(at%1000n).toString().padStart(3,"0")+"Z");
  };
  function args(lease: PublicationWorkerRpcLease): readonly unknown[] {
    const token = issued.get(lease);
    if (!token) return fail(); // Reject forged handles and handles from another Tx/factory.
    return [lease.tenantId, lease.sourceOutboxId, lease.leaseId, token, lease.holderId, lease.revision];
  }
  function one(rows: Row[]): Row | null {
    // A zero/ambiguous reply can hide an internal native observation. Preserve
    // ordinary null HOLD for this call, but the ORIGINAL Tx must roll back;
    // neither a later row nor another factory can restore this history.
    if(rows.length!==1){poison();if(rows.length>1)return fail();return null;}
    return rows[0] ?? null;
  }
  async function requireLease(lease: PublicationWorkerRpcLease): Promise<PublicationWorkerRpcLease | null> {
    const parameters = args(lease);
    const rows = await query<Row>(`SELECT ${leaseColumns}
      FROM public.seats_require_publication_worker_lease($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::bigint)`, parameters);
    const row = one(rows);
    if (!row) return null;
    observe(row.database_now);
    const current = leaseRow(row);
    if (!sameLease(lease, current)) return fail();
    issued.set(current, issued.get(lease)!);
    return current;
  }
  return Object.freeze({
    async resolveCurrentSource(sourceOutboxId:string):Promise<CurrentPublicationLocator|null>{
      const source=id(sourceOutboxId);
      const row=one(await query<Row>(`SELECT tenant_id::text,source_outbox_id::text,occurrence_id::text,database_now::text
        FROM public.seats_resolve_current_publication_locator($1::uuid)`,[source]));
      if(!row)return null;
      observe(row.database_now);
      exact(row,["tenant_id","source_outbox_id","occurrence_id","database_now"]);
      const value={tenantId:id(row.tenant_id),sourceOutboxId:id(row.source_outbox_id),occurrenceId:id(row.occurrence_id),databaseNow:instant(row.database_now)};
      if(value.sourceOutboxId!==source)return fail();
      return Object.freeze(value);
    },
    async prepare(scope: { readonly sourceOutboxId: string; readonly attemptId: string; readonly holderId: string }): Promise<PublicationEnqueuePreparation | null> {
      const source = id(scope.sourceOutboxId), attempt = id(scope.attemptId), holder = text(scope.holderId);
      if (holder !== holder.trim() || holder.length > 200) return fail();
      const row = one(await query<Row>(`SELECT tenant_id::text,attempt_id::text,outcome,intent_id::text,intent_state
        FROM public.seats_prepare_publication_enqueue($1::uuid,$2::uuid,$3::text)`, [source, attempt, holder]));
      if (!row) return null;
      exact(row, ["tenant_id", "attempt_id", "outcome", "intent_id", "intent_state"]);
      if (!["prepared", "observed_enqueued", "withheld", "reconcile_required"].includes(String(row.outcome))) return fail();
      const result = {tenantId: id(row.tenant_id), attemptId: id(row.attempt_id), outcome: row.outcome as PublicationEnqueuePreparation["outcome"],
        intentId: row.intent_id === null ? null : id(row.intent_id), intentState: row.intent_state === null ? null : text(row.intent_state)};
      if ((result.outcome === "prepared" && result.attemptId !== attempt)
        || (result.outcome === "observed_enqueued" ? !result.intentId || !result.intentState : result.intentId !== null || result.intentState !== null)) return fail();
      return Object.freeze(result);
    },
    async withhold(scope: { readonly sourceOutboxId: string; readonly attemptId: string; readonly holderId: string }): Promise<boolean> {
      const source = id(scope.sourceOutboxId), attempt = id(scope.attemptId), holder = text(scope.holderId);
      if (holder !== holder.trim() || holder.length > 200) return fail();
      const row = one(await query<Row>(`SELECT public.seats_withhold_publication_enqueue($1::uuid,$2::uuid,$3::text) AS withheld`, [source, attempt, holder]));
      if (!row) return false;
      exact(row, ["withheld"]);
      return typeof row.withheld === "boolean" ? row.withheld : fail();
    },
    async decisionContext(lease: PublicationWorkerRpcLease, attemptId: string): Promise<PublicationDecisionContext | null> {
      const parameters = args(lease), attempt = id(attemptId);
      const row = one(await query<Row>(`SELECT target_id::text,key_id::text,key_version,database_oid::text,server_started_micros,
        backend_pid::text,transaction_id,lease_token_binding,algorithm_version,decision,expires_micros,database_now_micros
        FROM public.seats_publication_decision_context($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::bigint,$7::uuid)`, [...parameters,attempt]));
      if (!row) return null;
      exact(row,["target_id","key_id","key_version","database_oid","server_started_micros","backend_pid","transaction_id",
        "lease_token_binding","algorithm_version","decision","expires_micros","database_now_micros"]);
      observeMicros(row.database_now_micros);
      if (row.key_version !== "v1" || row.algorithm_version !== PUBLICATION_RECIPIENT_ALGORITHM || row.decision !== PUBLICATION_RECIPIENT_DECISION
        || typeof row.lease_token_binding !== "string" || !/^[0-9a-f]{64}$/.test(row.lease_token_binding)) return fail();
      const numberText = (value: unknown): string => typeof value === "string" && /^[1-9][0-9]{0,24}$/.test(value) ? value : fail();
      const expiresMicros=numberText(row.expires_micros), databaseNowMicros=numberText(row.database_now_micros);
      if (BigInt(expiresMicros)<=BigInt(databaseNowMicros) || BigInt(expiresMicros)>timestampMicros(lease.validUntil)
        || BigInt(databaseNowMicros)<timestampMicros(lease.databaseNow)) return fail();
      return Object.freeze({targetId:id(row.target_id),keyId:id(row.key_id),keyVersion:"v1",databaseOid:numberText(row.database_oid),
        serverStartedMicros:numberText(row.server_started_micros),backendPid:numberText(row.backend_pid),transactionId:numberText(row.transaction_id),
        leaseTokenBinding:row.lease_token_binding,algorithmVersion:PUBLICATION_RECIPIENT_ALGORITHM,decision:PUBLICATION_RECIPIENT_DECISION,
        expiresMicros,databaseNowMicros});
    },
    async finalize(lease: PublicationWorkerRpcLease, input: { readonly attemptId: string; readonly originFingerprint: string; readonly recipientFingerprint: string; readonly proof: string }): Promise<PublicationEnqueueResult | null> {
      const parameters = args(lease), attempt = id(input.attemptId);
      const origin = input.originFingerprint, recipient = input.recipientFingerprint;
      const proof = input.proof;
      if (!/^[0-9a-f]{64}$/.test(origin) || !/^[0-9a-f]{64}$/.test(recipient) || typeof proof !== "string" || !/^[0-9a-f]{64}$/.test(proof)) return fail();
      const row = one(await query<Row>(`SELECT intent_id::text,created,intent_state,outcome
        FROM public.seats_finalize_publication_enqueue($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::bigint,$7::uuid,$8::text,$9::text,$10::text)`,
      [...parameters, attempt, origin, recipient, proof]));
      if (!row) return null;
      exact(row, ["intent_id", "created", "intent_state", "outcome"]);
      if (typeof row.created !== "boolean" || !["enqueued", "withheld"].includes(String(row.outcome))) return fail();
      const result = {intentId: row.intent_id === null ? null : id(row.intent_id), created: row.created,
        intentState: row.intent_state === null ? null : text(row.intent_state), outcome: row.outcome as PublicationEnqueueResult["outcome"]};
      if (result.outcome === "enqueued" ? !result.intentId || !result.intentState : result.created || result.intentId !== null || result.intentState !== null) return fail();
      return Object.freeze(result);
    },
    /** Version2 accepts only the genuine issuer's original opaque lease. The
     * SQL context is physical target/Tx DATA, never permission to mint. */
    async currentDecisionContext(lease: PublicationWorkerRpcLease, attemptId: string): Promise<PublicationCurrentDecisionContext | null> {
      const parameters=args(lease),attempt=id(attemptId);
      const row=one(await query<Row>(`SELECT target_id::text,key_id::text,key_version,database_oid::text,server_started_micros,
        backend_pid::text,transaction_id,lease_token_binding,algorithm_version,decision,expires_micros,database_now_micros
        FROM public.seats_publication_decision_context($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::bigint,$7::uuid)`,[...parameters,attempt]));
      if(!row)return null;
      exact(row,["target_id","key_id","key_version","database_oid","server_started_micros","backend_pid","transaction_id",
        "lease_token_binding","algorithm_version","decision","expires_micros","database_now_micros"]);
      observeMicros(row.database_now_micros);
      if(row.key_version!=="v1"||row.algorithm_version!==PUBLICATION_CURRENT_ALGORITHM||row.decision!==PUBLICATION_CURRENT_DECISION
        ||typeof row.lease_token_binding!=="string"||row.lease_token_binding!==createHash("sha256").update(String(parameters[3])).digest("hex"))return fail();
      const positive=(v:unknown):string=>typeof v==="string"&&/^[1-9][0-9]{0,24}$/.test(v)?v:fail();
      const expiresMicros=positive(row.expires_micros),databaseNowMicros=positive(row.database_now_micros);
      if(BigInt(expiresMicros)<=BigInt(databaseNowMicros)||BigInt(expiresMicros)>timestampMicros(lease.validUntil)
        ||BigInt(databaseNowMicros)<timestampMicros(lease.databaseNow))return fail();
      return Object.freeze({targetId:id(row.target_id),keyId:id(row.key_id),keyVersion:"v1",databaseOid:positive(row.database_oid),
        serverStartedMicros:positive(row.server_started_micros),backendPid:positive(row.backend_pid),transactionId:positive(row.transaction_id),
        leaseTokenBinding:row.lease_token_binding,algorithmVersion:PUBLICATION_CURRENT_ALGORITHM,decision:PUBLICATION_CURRENT_DECISION,
        expiresMicros,databaseNowMicros});
    },
    /** Fixed fourteen-argument v3 transition. The actual root authenticates its
     * prior observation in the MAC; this floor alone is never permission. */
    async finalizeCurrent(lease:PublicationWorkerRpcLease,input:{readonly attemptId:string;readonly originFingerprint:string;
      readonly recipientFingerprint:string;readonly proof:string;readonly noticePurpose:"assignment"|"changed_assignment";
      readonly currentSafetyFingerprint:string;readonly expiresMicros:string;readonly priorObservedMicros:string}):Promise<PublicationEnqueueResult|null>{
      const parameters=args(lease),attempt=id(input.attemptId);
      const origin=input.originFingerprint,recipient=input.recipientFingerprint,proof=input.proof,current=input.currentSafetyFingerprint;
      const purpose=input.noticePurpose,expires=input.expiresMicros,prior=input.priorObservedMicros;
      if([origin,recipient,proof,current].some(v=>typeof v!=="string"||!/^[0-9a-f]{64}$/.test(v))
        ||(purpose!=="assignment"&&purpose!=="changed_assignment")||typeof expires!=="string"||!/^[1-9][0-9]{0,24}$/.test(expires)
        ||BigInt(expires)<=timestampMicros(lease.databaseNow)||BigInt(expires)>timestampMicros(lease.validUntil)
        ||typeof prior!=="string"||!/^[1-9][0-9]{0,20}$/.test(prior)||BigInt(prior)<timestampMicros(lease.databaseNow)||BigInt(prior)>=BigInt(expires))return fail();
      // Never record a caller's floor as a real SQL sample. It must equal this
      // ORIGINAL Tx's genuine observed maximum; SQL independently authenticates
      // that exact value as MAC field21 and fences its first native sample.
      const maximum=observedDatabaseClockMicros(tx);
      if(maximum===null||BigInt(prior)!==maximum)return fail();
      const row=one(await query<Row>(`SELECT intent_id::text,created,intent_state,outcome
        FROM public.seats_finalize_publication_enqueue($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::bigint,$7::uuid,$8::text,$9::text,$10::text,$11::text,$12::text,$13::text,$14::text)`,
        [...parameters,attempt,origin,recipient,proof,purpose,current,expires,prior]));
      if(!row)return null;
      exact(row,["intent_id","created","intent_state","outcome"]);
      if(typeof row.created!=="boolean"||!["enqueued","withheld"].includes(String(row.outcome)))return fail();
      const result={intentId:row.intent_id===null?null:id(row.intent_id),created:row.created,
        intentState:row.intent_state===null?null:text(row.intent_state),outcome:row.outcome as PublicationEnqueueResult["outcome"]};
      if(result.outcome==="enqueued"?!result.intentId||!result.intentState:result.created||result.intentId!==null||result.intentState!==null)return fail();
      return Object.freeze(result);
    },
    async claim(scope: { readonly tenantId: string; readonly sourceOutboxId: string; readonly holderId: string }): Promise<PublicationWorkerRpcLease | null> {
      const tenant = id(scope.tenantId), source = id(scope.sourceOutboxId), holder = text(scope.holderId);
      if (holder !== holder.trim() || holder.length > 200) return fail();
      const selectedLease = randomUUID(), token = randomBytes(32).toString("hex");
      const hash = createHash("sha256").update(token).digest("hex");
      const row = one(await query<Row>(`SELECT ${leaseColumns}
        FROM public.seats_claim_publication_worker_lease($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text)`,
      [tenant, source, holder, selectedLease, hash]));
      if (!row) return null;
      observe(row.database_now);
      const lease = leaseRow(row);
      if (lease.tenantId !== tenant || lease.sourceOutboxId !== source || lease.holderId !== holder || lease.leaseId !== selectedLease) return fail();
      issued.set(lease, token);
      return lease;
    },
    require: requireLease,
    async readOrigin(lease: PublicationWorkerRpcLease): Promise<unknown | null> {
      const parameters = args(lease);
      const row = one(await query<Row>(`SELECT origin FROM public.seats_read_publication_origin(
        $1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::bigint)`, parameters));
      if (!row) return null;
      exact(row, ["origin"]);
      const origin = json(object(row.origin));
      observeFrame(origin);
      // Snapshot DATA before the final await. Recheck the same actual persisted lease.
      return await requireLease(lease) ? origin : null;
    },
    async readRelationships(lease: PublicationWorkerRpcLease): Promise<Readonly<{graph: unknown; lease: PublicationWorkerRpcLease}> | null> {
      const parameters=args(lease);
      const row=one(await query<Row>(`SELECT graph FROM public.seats_read_publication_relationship_facts(
        $1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::bigint)`,parameters));
      if(!row) return null;
      exact(row,["graph"]);
      const graph=json(object(row.graph));
      observeFrame(graph);
      const current=await requireLease(lease);
      return current ? Object.freeze({graph,lease:current}) : null;
    },
    /** Complete raw22 bundle is DATA. Its closed-wire decoder and actual
     * canonical route/contact/SMS decisions remain private-root obligations. */
    async readCurrentSafety(lease: PublicationWorkerRpcLease): Promise<Readonly<{safety: unknown; lease: PublicationWorkerRpcLease}> | null> {
      const parameters=args(lease);
      const row=one(await query<Row>(`SELECT safety FROM public.seats_read_publication_current_safety(
        $1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::bigint)`,parameters));
      if(!row)return null;
      exact(row,["safety"]);
      const safety=json(object(row.safety));
      observeFrame(safety);
      const current=await requireLease(lease);
      return current?Object.freeze({safety,lease:current}):null;
    },
    async readRecipientFacts(lease: PublicationWorkerRpcLease): Promise<PublicationWorkerRecipientFacts | null> {
      const parameters = args(lease);
      const row = one(await query<Row>(`SELECT tenant_id::text,job_id::text,occurrence_id::text,
        recipient_person_id::text,recipient_audience,about_person_ids,revision::text,valid_until::text,
        database_now::text,contact_revision,consent_revision,recipient_authority_revision,local_today,timezone,facts
        FROM public.seats_read_publication_recipient_facts($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::bigint)`, parameters));
      if (!row) return null;
      exact(row, ["tenant_id", "job_id", "occurrence_id", "recipient_person_id", "recipient_audience", "about_person_ids",
        "revision", "valid_until", "database_now", "contact_revision", "consent_revision", "recipient_authority_revision", "local_today", "timezone", "facts"]);
      observe(row.database_now);
      if (row.tenant_id !== lease.tenantId || row.job_id !== lease.sourceOutboxId || row.occurrence_id !== lease.occurrenceId
        || row.recipient_person_id !== lease.recipientPersonId || row.recipient_audience !== lease.recipientAudience
        || revision(row.revision, 1n) !== lease.revision || !sameIds(ids(row.about_person_ids), lease.aboutPersonIds)
        || timestampMicros(instant(row.valid_until)) !== timestampMicros(lease.validUntil)
        || timestampMicros(instant(row.database_now)) < timestampMicros(lease.databaseNow)
        || timestampMicros(row.database_now as string) >= timestampMicros(lease.validUntil)) return fail();
      const factsDatabaseNow = instant(row.database_now);
      const localToday = text(row.local_today);
      const day = Date.parse(localToday + "T00:00:00Z");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(localToday) || !Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== localToday) return fail();
      const data = { contactRevision: revision(row.contact_revision), consentRevision: revision(row.consent_revision),
        recipientAuthorityRevision: revision(row.recipient_authority_revision), localToday, timezone: text(row.timezone), facts: json(object(row.facts)) };
      const current = await requireLease(lease);
      if (current && timestampMicros(current.databaseNow) < timestampMicros(factsDatabaseNow)) return fail();
      return current ? Object.freeze({ ...data, lease: current }) : null;
    },
  });
}

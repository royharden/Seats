/** Actual SQL job lease, not a capability-array or member-session fallback.
 * Issuance is worker-service-only and must originate from an authenticated canonical job in the integration step
 * bootstrap. D29 separately uses this exact persisted scope for current-recipient authorization.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Tx } from "@seats/db";

export type MessagingPurpose = "messaging.dispatch" | "messaging.ingress" | "messaging.callback" | "messaging.reconcile" | "messaging.schedule";
export interface WorkerLease {
  tenantId: string; leaseId: string; leaseToken: string; jobId: string; occurrenceId: string | null;
  purpose: MessagingPurpose; holderId: string; permittedPersonIds: readonly string[]; revision: string; leaseUntil: string;
}
export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
/** Bind D29 lockWorkerCurrentAuthority to this SAME Tx row-array adapter. Required at every
 * owned lease entry, including issuance/purpose-only/pre-RLS paths; never a capability fallback.
 */
export type WorkerAuthoritySynchronization = (tx: Tx) => Promise<void>;
async function synchronizeAuthority(tx: Tx, synchronize: WorkerAuthoritySynchronization): Promise<void> {
  if(typeof synchronize!=="function")throw new Error("Canonical worker authority synchronization required");
  await synchronize(tx); // missing SQL helper / wrong role must escape to outer transaction rollback
}

export async function claimWorkerLease(tx: Tx, request: Omit<WorkerLease, "leaseId" | "leaseToken" | "revision" | "leaseUntil">,
  synchronize: WorkerAuthoritySynchronization): Promise<WorkerLease | null> {
  await synchronizeAuthority(tx,synchronize);
  const role = await tx.query<{ actor: string }>("SELECT current_user AS actor");
  if (role[0]?.actor !== "seats_worker") throw new Error("Messaging lease issuance requires worker-service role");
  const leaseId = randomUUID(), leaseToken = randomBytes(32).toString("hex");
  const rows = await tx.query<{ lease_id: string; revision: string; lease_until: string }>(
    `INSERT INTO messaging_worker_lease
       (tenant_id,lease_id,job_id,occurrence_id,purpose,holder_id,lease_token_hash,permitted_person_ids,lease_until)
     SELECT $1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,$6,$7,$8::uuid[],clock_timestamp()+interval '2 minutes'
     FROM domain_outbox b WHERE b.tenant_id=$1::uuid AND b.outbox_id=$3::uuid AND b.intent=$5
       AND (b.payload->>'occurrenceId')::uuid IS NOT DISTINCT FROM $4::uuid
       AND b.payload->'permittedPersonIds'=to_jsonb($8::uuid[])
     ON CONFLICT (tenant_id,job_id,purpose) DO UPDATE SET
       holder_id=EXCLUDED.holder_id,lease_token_hash=EXCLUDED.lease_token_hash,lease_until=EXCLUDED.lease_until
     WHERE messaging_worker_lease.revoked_at IS NULL AND messaging_worker_lease.lease_until <= clock_timestamp()
       AND messaging_worker_lease.occurrence_id IS NOT DISTINCT FROM EXCLUDED.occurrence_id
       AND messaging_worker_lease.permitted_person_ids=EXCLUDED.permitted_person_ids
     RETURNING lease_id::text,revision::text,lease_until::text`,
    [request.tenantId,leaseId,request.jobId,request.occurrenceId,request.purpose,request.holderId,tokenHash(leaseToken),[...request.permittedPersonIds]],
  );
  const row = rows[0];
  return row ? { ...request, leaseId: row.lease_id, leaseToken, revision: row.revision, leaseUntil: row.lease_until } : null;
}

/** No member fallback: expiry/revocation/token/scope/person are read from the actual locked row. */
export async function requireWorkerLease(tx: Tx, grant: WorkerLease, synchronize: WorkerAuthoritySynchronization, personId?: string): Promise<void> {
  await synchronizeAuthority(tx,synchronize);
  const rows = await tx.query<{ lease_token_hash: string }>(
    `SELECT l.lease_token_hash FROM messaging_worker_lease l JOIN domain_outbox b
       ON b.tenant_id=l.tenant_id AND b.outbox_id=l.job_id AND b.intent=l.purpose
       AND (b.payload->>'occurrenceId')::uuid IS NOT DISTINCT FROM l.occurrence_id
       AND b.payload->'permittedPersonIds'=to_jsonb(l.permitted_person_ids)
     WHERE current_user='seats_worker' AND l.tenant_id=$1::uuid AND l.lease_id=$2::uuid
       AND l.job_id=$3::uuid AND l.holder_id=$4 AND l.purpose=$5
       AND l.occurrence_id IS NOT DISTINCT FROM $6::uuid AND l.revision=$7::bigint
       AND l.revoked_at IS NULL AND l.lease_until > clock_timestamp()
       AND ($8::uuid IS NULL OR $8::uuid=ANY(l.permitted_person_ids)) FOR UPDATE OF l FOR SHARE OF b`,
    [grant.tenantId,grant.leaseId,grant.jobId,grant.holderId,grant.purpose,grant.occurrenceId,grant.revision,personId ?? null],
  );
  const stored = rows[0]?.lease_token_hash;
  if (rows.length !== 1 || !stored || !/^[0-9a-f]{64}$/.test(stored)
    || !timingSafeEqual(Buffer.from(stored,"hex"),Buffer.from(tokenHash(grant.leaseToken),"hex"))) {
    throw new Error("Current messaging worker lease unavailable");
  }
}

/** Required bridge from server-issued actual SQL leases to worker composition. No member fallback. */
import type { Tx } from "@seats/db";
import type { MessagingAccess } from "./ingress-repository.ts";
import { requireWorkerLease,type MessagingPurpose,type WorkerLease,type WorkerAuthoritySynchronization } from "./worker-lease.ts";
export interface CurrentPersonPurpose {
  /** Bootstrap binds D29 current-purpose/current-person reader, including its canonical lock protocol. */
  require(tx: Tx, lease: Readonly<WorkerLease>, personId: string): Promise<void>;
}
export function createLeasedMessagingAccess(input: Readonly<Partial<Record<MessagingPurpose,WorkerLease>>>,
  current: CurrentPersonPurpose, synchronize: WorkerAuthoritySynchronization): MessagingAccess {
  const leases=new Map<MessagingPurpose,Readonly<WorkerLease>>();
  for (const value of Object.values(input)) if(value) {
    const snapshot=Object.freeze({...value,permittedPersonIds:Object.freeze([...value.permittedPersonIds])});
    if(leases.has(snapshot.purpose))throw new Error("Duplicate messaging purpose lease");
    leases.set(snapshot.purpose,snapshot);
  }
  return {async require(tx,auth,purpose,personId) {
    const lease=leases.get(purpose);
    if(!lease||lease.tenantId!==auth.tenantId||lease.purpose!==purpose)throw new Error("Messaging purpose not leased");
    await requireWorkerLease(tx,lease,synchronize,personId);
    if(personId) {
      await current.require(tx,lease,personId);
      await requireWorkerLease(tx,lease,synchronize,personId); // current-person lookup can wait past expiry
    }
  }};
}

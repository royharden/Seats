import type { Tx } from "../../db/src/tx.ts";
import type { AuthorizedContext } from "../../shared/src/envelope.ts";
import { authorizeCurrentPolicyPurpose, recheckCurrentPolicyPurpose, type PolicyPurposeScope } from "../auth/src/policy-purpose.ts";
import type { ServerSessionIdentity } from "../auth/src/current-purpose.ts";
import { POLICY_V2, policyDigest } from "../../policy/src/version.ts";
import type { PolicyContent } from "../../policy/src/types.ts";

export type Edition = { version: number; digest: string };
export class PolicyUnavailable extends Error {}
export class PolicyDenied extends Error {}
export class EditionChanged extends Error {}

function validateEdition(row: Record<string, unknown> | undefined) {
  const content = row?.policy_content as Partial<PolicyContent> | undefined;
  const digest = row?.policy_digest;
  if (!content || content.policy_id !== POLICY_V2.policy_id || !Number.isSafeInteger(content.version)
    || typeof content.version !== "number" || content.version < POLICY_V2.version
    || typeof content.rules !== "string" || !content.rules.trim()
    || !Number.isSafeInteger(content.minimum_driver_age) || typeof content.license_attestation_required !== "boolean"
    || typeof content.missionary_driving !== "boolean" || typeof content.predecessor_digest !== "string"
    || !/^[0-9a-f]{64}$/.test(content.predecessor_digest)
    || ![content.source_refs, content.source_decision_dates].every(list =>
      Array.isArray(list) && list.length > 0 && list.every(value => typeof value === "string" && value.trim()))
    || typeof digest !== "string" || policyDigest(content as PolicyContent) !== digest
    || (content.version === POLICY_V2.version && digest !== policyDigest(POLICY_V2))) throw new PolicyUnavailable();
  return { version: content.version, rules: content.rules, digest, predecessor: content.predecessor_digest };
}

export async function currentAcceptance(tx: Tx, identity: ServerSessionIdentity, tenantId: string,
  submission: Edition | null, currentWard: () => Promise<AuthorizedContext | null>) {
  const actor = await currentWard();
  if (!actor || actor.tenantId !== tenantId) throw new PolicyDenied();
  const scope: PolicyPurposeScope = submission
    ? { tenantId, purpose: "accept-policy-operator", version: submission.version, semanticDigest: submission.digest }
    : { tenantId, purpose: "read-policy" };
  const scopedRead = !submission && actor.capabilities.includes("read-policy");
  const operator = scopedRead ? null : await authorizeCurrentPolicyPurpose(tx, identity, scope);
  if (!scopedRead && (!operator?.ok || operator.grant.principalId !== actor.actorId)) throw new PolicyDenied();
  async function recheck() {
    const live = await currentWard();
    if (!live || live.tenantId !== tenantId || live.actorId !== actor?.actorId) throw new PolicyDenied();
    if (scopedRead ? !live.capabilities.includes("read-policy")
      : !operator?.ok || !await recheckCurrentPolicyPurpose(tx, operator.grant, scope)) throw new PolicyDenied();
  }

  await tx.query("SELECT pg_advisory_xact_lock_shared(190775, 10)");
  const selected = await tx.query(`SELECT a.policy_digest, a.policy_content FROM public.privacy_active_policy s
    JOIN public.dispatch_policy_acceptance a USING (tenant_id, policy_digest)
    WHERE s.tenant_id=$1`, [tenantId]);
  if (selected.length !== 1) throw new PolicyUnavailable();
  const edition = validateEdition(selected[0]);
  // Only an immutable, approved same-ward chain rooted in the known launch content is supported.
  let ancestor = edition;
  while (ancestor.version > POLICY_V2.version) {
    const rows = await tx.query(`SELECT policy_digest, policy_content FROM public.dispatch_policy_acceptance
      WHERE tenant_id=$1 AND policy_digest=$2`, [tenantId, ancestor.predecessor]);
    const previous = validateEdition(rows[0]);
    if (rows.length !== 1 || previous.version !== ancestor.version - 1 || previous.digest !== ancestor.predecessor)
      throw new PolicyUnavailable();
    ancestor = previous;
  }
  await recheck();
  if (submission && (submission.digest !== edition.digest || submission.version !== edition.version)) throw new EditionChanged();
  const key = [tenantId, edition.digest];
  if (submission && operator?.ok) {
    await tx.query(`INSERT INTO public.privacy_policy_receipt (tenant_id, policy_digest, person_id, authority_id)
      VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,policy_digest) DO NOTHING`, [...key, actor.actorId, operator.grant.authorityId]);
  }
  const receipts = await tx.query(`SELECT accepted_at::text FROM public.privacy_policy_receipt
    WHERE tenant_id=$1 AND policy_digest=$2`, key);
  if (receipts.length > 1 || (submission && !receipts.length)
    || (receipts.length && typeof receipts[0]?.accepted_at !== "string")) throw new PolicyUnavailable();
  await recheck();
  return { version: edition.version, digest: edition.digest, rules: edition.rules, acceptedAt: receipts[0]?.accepted_at ?? null };
}

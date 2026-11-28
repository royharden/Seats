/** PROVISIONAL notice boundary from PUBLICATION-CONTRACT.md, routed by the integration step.
 * No dirty peer import: this small structural input is intentionally replaceable by a canonical
 * shared type after review. Call on the publisher/outbox consumer's existing tenant transaction.
 * Insertion records an intended message, never a delivery/acknowledgement or send permission.
 */
import type { Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import type { Locale } from "@seats/i18n";
import { enqueueIntent, type DeliveryClass } from "./outbound.ts";
import { assignmentTemplate, publicationParamsValid } from "./publication-render.ts";
import { publicationDisclosureValid } from "./publication-disclosure.ts";
import type { CurrentMessagingRecipient } from "./current-recipient.ts";

export interface PublicationNoticeInput {
  sourceOutboxId: string;
  planId?: string;
  assignmentId?: string;
  tenantId: string;
  occurrenceId: string;
  occurrenceRevision: string;
  planRevision: string;
  recipientPersonId: string;
  contactRevision: string;
  template: string;
  templateVersion: string;
  params: Readonly<Record<string, string>>;
  logicalKey: string;
  purpose: "assignment" | "changed_assignment" | "cancellation";
  expiresAt: string | null;
  locale: Locale;
  consentRevision: string;
  recipientAuthorityRevision: string;
}

export interface CanonicalPublicationOrigin extends Omit<PublicationNoticeInput,"planId"|"assignmentId"> {
  planId: string;
  /** Actual canonical dispatch_notice_assignment rows; no second relation is written here. */
  assignmentIds: readonly string[];
  /** Ephemeral actual canonical contact from THIS Tx; never persisted in intent/receipt. */
  currentRecipient?: Readonly<CurrentMessagingRecipient>;
  disclosure: Readonly<{
    recipientAudience: "driver" | "requester";
    aboutPersonIds: readonly string[];
    subjectFirstNames: readonly string[];
    driverFirstNames: readonly string[];
  }>;
}
export interface PublicationOriginSource {
  /** Validate/lock actual messaging.dispatch outbox (eventType dispatch.publication_notice,
   * messagingPurpose messaging.dispatch) + publication notice/recipient and
   * shared many-assignment relation in THIS Tx under current canonical authorization.
   * No caller DTO or in-memory projection may implement the readiness mount.
   */
  lockCurrent(tx: Tx, authorized: AuthorizedContext, sourceOutboxId: string): Promise<CanonicalPublicationOrigin | null>;
}

function paramsMatch(a: Readonly<Record<string,string>>,b: Readonly<Record<string,string>>): boolean {
  const keys=Object.keys(a).sort(),other=Object.keys(b).sort();
  return keys.length===other.length && keys.every((key,index)=>key===other[index] && typeof a[key]==="string" && a[key]===b[key]);
}

function revision(value: string): number {
  if (!/^(0|[1-9]\d*)$/.test(value)) throw new Error("Notice revision must be canonical decimal");
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0) throw new Error("Unsafe notice revision");
  return result;
}

export async function enqueuePublicationNotice(
  tx: Tx, authorized: AuthorizedContext, notice: PublicationNoticeInput, clock: Clock,
  origins: PublicationOriginSource,
  /** Publisher must identify actual changed pickup/ready time vs other already-sent plan change. */
  changeClass?: Extract<DeliveryClass, "changed_pickup" | "other_plan_change">,
  publicBaseUrl?: string,
) {
  // Capture before awaiting the canonical adapter; a mutable caller cannot replace the checked tuple.
  if (!notice || !publicationParamsValid(notice.params)) throw new Error("Invalid publication params");
  notice=Object.freeze({...notice,params:Object.freeze({...notice.params})});
  if (notice.tenantId !== authorized.tenantId) throw new Error("Foreign publication notice");
  if (typeof notice.sourceOutboxId!=="string" || !notice.sourceOutboxId.trim()) throw new Error("Canonical causing outbox required");
  if (!notice.occurrenceId || !notice.recipientPersonId || !notice.logicalKey || !notice.template) throw new Error("Incomplete publication notice");
  if (!["en", "es", "pt-BR"].includes(notice.locale)) throw new Error("Unsupported notice locale");
  const deliveryClass: DeliveryClass | undefined = notice.purpose === "assignment" ? "first_assignment"
    : notice.purpose === "cancellation" ? "cancellation"
      : notice.purpose === "changed_assignment" ? changeClass : undefined;
  if (!deliveryClass) throw new Error("Publication change needs its actual quiet-hours class");
  const pins = { occurrence: revision(notice.occurrenceRevision), plan: revision(notice.planRevision),
    contact: revision(notice.contactRevision), consent: revision(notice.consentRevision), recipientAuthority: revision(notice.recipientAuthorityRevision) };
  const templateVersion = revision(notice.templateVersion);
  if (pins.occurrence < 1 || templateVersion < 1) throw new Error("Invalid occurrence/template version");
  const expiresAt = notice.expiresAt === null ? undefined : new Date(notice.expiresAt);
  if (expiresAt && !Number.isFinite(expiresAt.getTime())) throw new Error("Invalid notice expiry");
  if (typeof origins?.lockCurrent!=="function")throw new Error("Canonical publication origin adapter required");
  const origin=await origins.lockCurrent(tx,authorized,notice.sourceOutboxId);
  const fields=["sourceOutboxId","tenantId","occurrenceId","occurrenceRevision","planRevision","recipientPersonId",
    "contactRevision","template","templateVersion","logicalKey","purpose","expiresAt","locale","consentRevision","recipientAuthorityRevision"] as const;
  if(!origin || fields.some(key=>origin[key]!==notice[key]) || !origin.planId
    || !Array.isArray(origin.assignmentIds) || origin.assignmentIds.length===0
    || origin.assignmentIds.some(id=>typeof id!=="string"||!id)
    || !publicationParamsValid(origin.params) || !paramsMatch(notice.params,origin.params)
    || (notice.planId!==undefined && notice.planId!==origin.planId)
    || (notice.assignmentId!==undefined && !origin.assignmentIds.includes(notice.assignmentId))) {
    throw new Error("Canonical publication origin mismatch");
  }
  const rich = assignmentTemplate(notice.template);
  // The canonical disclosure check also pins cancellation v2; never normalize queued legacy records.
  if (!publicationDisclosureValid(origin, publicBaseUrl))
    throw new Error("Publication assignment display unavailable");
  return enqueueIntent(tx, authorized, {
    sourceOutboxId: origin.sourceOutboxId, planId: origin.planId,
    logicalKey: notice.logicalKey,
    supersedeKey: `publication:${notice.occurrenceId}:${notice.recipientPersonId}:${notice.purpose}${rich ? `:${notice.template}:${notice.params.leg}` : ""}`,
    purpose: notice.purpose, deliveryClass, recipientPersonId: notice.recipientPersonId,
    templateId: notice.template, templateVersion, params: { ...notice.params }, occurrenceId: notice.occurrenceId,
    subjectRevision: pins.plan, revisionPins: pins, locale: notice.locale, expiresAt, dueAt: clock.now(),
  }, clock);
}

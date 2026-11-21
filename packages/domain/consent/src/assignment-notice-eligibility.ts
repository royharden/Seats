/**
 * Provisional wp02-current-assignment-notice-read-v1 seam (Addition018 / T3-307).
 * The production port must read the actual WP-04/06 commitment revision and call
 * canonical planNotices in the caller's current tenant transaction. It must apply
 * current membership/authority and the send-time clock, not return the queued plan.
 * This helper implements no SQL, guardian, birthday or STOP policy and sends nothing.
 * A decision is not an atomic send grant: worker claiming, revision locking, replay
 * and final provider-dispatch rechecks remain integration obligations.
 */
import type { PlannedRecipient } from "./text-consent.ts";

/** Local seam bounds; overflow holds for review, never truncates a product party. */
export const MAX_NOTICE_ABOUT_IDS = 64;
export const MAX_CURRENT_NOTICE_PLAN_ROWS = 1024;

export interface AssignmentNoticeRequest {
  readonly tenantId: string;
  readonly commitmentId: string;
  /** Opaque, canonical revision identity supplied by the commitment adapter. */
  readonly expectedCurrentRevision: string;
  readonly recipientPersonId: string;
  readonly aboutPersonIds: readonly string[];
  readonly queuedPhone: string;
  /** Current caller clock, serialized as a UTC ISO instant with milliseconds. */
  readonly now: string;
}

export interface CurrentAssignmentNoticePlan {
  readonly tenantId: string;
  readonly commitmentId: string;
  readonly currentRevision: string;
  readonly active: boolean;
  readonly plannedRecipients: readonly PlannedRecipient[];
}

export interface CurrentAssignmentNoticeReadPort {
  readonly name: "wp02-current-assignment-notice-read-v1";
  readCurrent(request: AssignmentNoticeRequest): Promise<CurrentAssignmentNoticePlan | null>;
}

export type AssignmentNoticeHoldReason =
  | "invalid-request"
  | "current-plan-unavailable"
  | "current-plan-mismatch"
  | "current-plan-invalid"
  | "no-eligible-content"
  | "contact-changed";

export type AssignmentNoticeEligibility =
  | { decision: "hold"; reason: AssignmentNoticeHoldReason }
  | {
      decision: "allow";
      recipientPersonId: string;
      eligibleAboutPersonIds: readonly string[];
      phone: string;
      renderLanguage: NonNullable<PlannedRecipient["language"]>;
    };

function boundedText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}

function language(value: unknown): value is NonNullable<PlannedRecipient["language"]> {
  return value === "en" || value === "es" || value === "pt-BR";
}

function validRow(row: PlannedRecipient): boolean {
  return row !== null && typeof row === "object"
    && boundedText(row.personId, 128) && boundedText(row.about, 128)
    && typeof row.name === "string"
    && (row.channel === "own" || row.channel === "household" || row.channel === "guardian")
    && ["receiving", "consent absent", "opted out", "consent disputed", "language needed",
      "household notices muted", "guardian notice off", "missing fact"].includes(row.status)
    && (row.phone === null || boundedText(row.phone, 32))
    && (row.language === null || language(row.language));
}

const hold = (reason: AssignmentNoticeHoldReason): AssignmentNoticeEligibility => ({ decision: "hold", reason });

export async function assignmentNoticeEligibility(
  request: AssignmentNoticeRequest,
  port: CurrentAssignmentNoticeReadPort,
): Promise<AssignmentNoticeEligibility> {
  if (!request || !boundedText(request.tenantId, 128) || !boundedText(request.commitmentId, 128)
    || !boundedText(request.expectedCurrentRevision, 128) || !boundedText(request.recipientPersonId, 128)
    || !boundedText(request.queuedPhone, 32) || !Array.isArray(request.aboutPersonIds)
    || request.aboutPersonIds.length === 0 || request.aboutPersonIds.length > MAX_NOTICE_ABOUT_IDS
    || !Array.from(request.aboutPersonIds).every((id) => boundedText(id, 128))
    || new Set(request.aboutPersonIds).size !== request.aboutPersonIds.length
    || !boundedText(request.now, 24) || !Number.isFinite(Date.parse(request.now))
    || new Date(request.now).toISOString() !== request.now) return hold("invalid-request");

  // Capture the caller's identity before awaiting an adapter; it cannot move the
  // comparison target by changing the request/array during the current read.
  const scoped = Object.freeze({ ...request, aboutPersonIds: Object.freeze([...request.aboutPersonIds]) });
  let current: CurrentAssignmentNoticePlan | null;
  try {
    current = await port.readCurrent(scoped);
  } catch {
    // No provider/SQL error strings or other tenant metadata enter the decision.
    return hold("current-plan-unavailable");
  }
  if (!current) return hold("current-plan-unavailable");
  if (current.tenantId !== scoped.tenantId || current.commitmentId !== scoped.commitmentId
    || current.currentRevision !== scoped.expectedCurrentRevision || current.active !== true) {
    return hold("current-plan-mismatch");
  }
  if (!Array.isArray(current.plannedRecipients) || current.plannedRecipients.length > MAX_CURRENT_NOTICE_PLAN_ROWS) {
    return hold("current-plan-invalid");
  }
  // for-of includes sparse slots as undefined; Array.every would skip them.
  for (const row of current.plannedRecipients) if (!validRow(row)) return hold("current-plan-invalid");

  const requested = new Set(scoped.aboutPersonIds);
  const rows = current.plannedRecipients.filter((row) => row.personId === scoped.recipientPersonId);
  const seen = new Set<string>();
  const contact = rows[0];
  for (const row of rows) {
    // Canonical planNotices produces one row per recipient/about pair and one
    // current contact/language per person. Check every row for this recipient
    // before excluding unrequested/nonreceiving content; never heal a bad read.
    if (seen.has(row.about) || (contact && (row.phone !== contact.phone || row.language !== contact.language))) {
      return hold("current-plan-invalid");
    }
    seen.add(row.about);
  }
  const eligible = new Set(rows.filter((row) => requested.has(row.about) && row.status === "receiving" && row.phone && row.language).map((row) => row.about));
  if (eligible.size === 0 || !contact?.phone || !contact.language) return hold("no-eligible-content");
  if (contact.phone !== scoped.queuedPhone) return hold("contact-changed");
  return {
    decision: "allow",
    recipientPersonId: scoped.recipientPersonId,
    eligibleAboutPersonIds: scoped.aboutPersonIds.filter((id) => eligible.has(id)),
    phone: contact.phone,
    renderLanguage: contact.language,
  };
}

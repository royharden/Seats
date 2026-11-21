/**
 * PLACEHOLDER member facts for WP-04 (standing-orders addition 002/005 item 3).
 * Reads member_fact_placeholder from sql/proposed-demand.sql instead of WP-02's age/consent
 * records and WP-09's assisted status. A missing row is an unknown fact, never a default:
 * callers refuse with missing_fact rather than guessing "adult", "consented" or "not assisted".
 * The capability names below are also placeholders until WP-10 role seats exist.
 */
import type { Tx } from "@seats/db";

export interface MemberFacts {
  isChild: boolean;
  textConsent: boolean;
  assisted: boolean;
  /** No personal phone: a standing ride is kept through a named contact (A §I). */
  hasPhone: boolean;
}

export interface MemberFactSource {
  read(tx: Tx, tenantId: string, personIds: readonly string[], on?: string): Promise<Map<string, MemberFacts>>;
}

export const memberFactsPlaceholder: MemberFactSource = {
  async read(tx, tenantId, personIds) {
    const rows = await tx.query<{ person_id: string; is_child: boolean; text_consent: boolean; assisted: boolean; has_phone: boolean }>(
      `SELECT person_id::text, is_child, text_consent, assisted, has_phone FROM member_fact_placeholder
       WHERE tenant_id = $1::uuid AND person_id = ANY($2::uuid[])`,
      [tenantId, personIds],
    );
    return new Map(
      rows.map((row) => [
        row.person_id,
        { isChild: row.is_child, textConsent: row.text_consent, assisted: row.assisted, hasPhone: row.has_phone },
      ]),
    );
  },
};

/** PLACEHOLDER capability names (WP-10 role seats replace them). */
export const CAPABILITY = {
  member: "member",
  chaseSeat: "chase_seat",
  messagingWorker: "messaging_worker",
  weeklyClose: "weekly_close",
  /** Changes a Sunday or the regular time (BL-025/026 default: the same seats). A read-only seat lacks it. */
  calendarEditor: "calendar_editor",
  /** Enrolls members, including people with no phone (`people.enrollment`). */
  enrollmentCoordinator: "enrollment_coordinator",
} as const;

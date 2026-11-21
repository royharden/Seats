/** D56 frozen003 synthetic fixture, rebased on D59reader001 actual linked-plan rows. */
/** Historical submission source protocol doubles, not PostgreSQL/provider/actual send evidence. */
import assert from "node:assert/strict";
import type { Tx } from "@seats/db";
import { readPriorPublicationSubmission, type PriorPublicationNoticeKey } from "../../../../../packages/domain/messaging/src/prior-publication-submission.ts";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export function priorSubmissionFixture() {
  const key: PriorPublicationNoticeKey = { tenantId: id(1), occurrenceId: id(2), sourceOutboxId: id(3), planId: id(4), planRevision: "2",
    occurrenceRevision: "3", recipientPersonId: id(5), recipientAudience: "requester", direction: "outbound", aboutPersonIds: [id(6)], assignmentIds: [id(7)] };
  const params = { driverFirstName: "Sam", vehicle: "Blue van", readyWindow: "09:10–09:20", leg: "outbound" };
  const row: Record<string, unknown> = { tenant_id: key.tenantId, occurrence_id: key.occurrenceId, outbox_id: key.sourceOutboxId, plan_id: key.planId,
    recipient_person_id: key.recipientPersonId, recipient_audience: key.recipientAudience, logical_key: "prior-source", purpose: "assignment",
    template: "rider-assignment.v1", template_version: "1", locale: "en", notice_params: params, contact_revision: "4", consent_revision: "5", recipient_authority_revision: "6",
    plan_revision: key.planRevision, occurrence_revision: key.occurrenceRevision, previous_plan_revision: "1", intent_subject_revision: 2,
    outbox_intent: "messaging.dispatch", event_type: "dispatch.publication_notice",
    messaging_purpose: "messaging.dispatch", payload_tenant: key.tenantId, payload_outbox: key.sourceOutboxId, payload_occurrence: key.occurrenceId,
    payload_plan: key.planId, payload_plan_revision: key.planRevision, payload_occurrence_revision: key.occurrenceRevision,
    payload_recipient: key.recipientPersonId, payload_audience: key.recipientAudience, payload_recipient_kind: "member", payload_assignments: [id(7)], payload_assignment: null,
    payload_recipients: [key.recipientPersonId], payload_subjects: [id(6)], payload_displayed_subjects: [id(6)], payload_params: params,
    payload_logical_key: "prior-source", payload_template: "rider-assignment.v1", payload_template_version: "1", payload_locale: "en",
    payload_contact_revision: "4", payload_consent_revision: "5", payload_recipient_authority_revision: "6", payload_purpose: "assignment", change_class: null,
    intent_id: id(8), intent_state: "provider_accepted", intent_source: key.sourceOutboxId, intent_plan: key.planId, intent_occurrence: key.occurrenceId,
    intent_recipient: key.recipientPersonId, intent_logical_key: "prior-source", intent_purpose: "assignment", delivery_class: "first_assignment",
    template_id: "rider-assignment.v1", intent_template_version: 1, intent_params: params,
    revision_pins: { occurrence: 3, plan: 2, contact: 4, consent: 5, recipientAuthority: 6 }, pinned_locale: "en",
    attempt_id: id(9), attempt_intent: id(8), client_ref: id(10), provider_sid: "synthetic-submission-sid", attempt_state: "provider_accepted",
    context_tenant: key.tenantId, isolation: "read committed" };
  const links: Record<string, unknown>[] = [{ assignment_id: id(7), plan_id: key.planId, plan_revision: "2", actual_plan_revision: "2", direction: "outbound", driver_person_id: id(11) }];
  const subjects = [{ person_id: id(6) }];
  const state = { count: 1, authCalls: 0, revokeOnRecheck: false, sqlDenied: false };
  const events: string[] = [], argsSeen: readonly unknown[][] = [];
  const tx: Tx = { async query(sql, args = []) {
    events.push(sql); (argsSeen as unknown[][]).push([...args]);
    if (state.sqlDenied) throw Object.assign(Error("permission denied"), { code: "42501" });
    if (sql.includes("FROM dispatch_publication_notice")) return Array.from({ length: state.count }, () => structuredClone(row)) as never;
    if (sql.includes("FROM dispatch_notice_assignment")) return structuredClone(links) as never;
    if (sql.includes("FROM dispatch_notice_subject")) return structuredClone(subjects) as never;
    if (sql === "SELECT clock_timestamp()::text AS at") return [{ at: "2026-10-18T12:00:00.000Z" }] as never;
    throw Error("unexpected query");
  } };
  const authority = { async requireCurrentProducer(actualTx: Tx, selection: Readonly<PriorPublicationNoticeKey>) {
    assert.equal(actualTx, tx); assert.equal(selection.sourceOutboxId, id(3)); assert.ok(Object.isFrozen(selection));
    events.push("actual-original-producer-check"); state.authCalls++;
    if (state.revokeOnRecheck && state.authCalls > 1) throw Error("producer current purpose revoked");
  } };
  return { key, row, links, subjects, state, events, argsSeen, tx, authority, run: () => readPriorPublicationSubmission(tx, key, authority) };
}

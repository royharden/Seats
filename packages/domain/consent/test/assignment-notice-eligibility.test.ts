/**
 * Synthetic units for provisional wp02-current-assignment-notice-read-v1.
 * Birthday, guardian removal, membership and STOP/dispute cases below simulate
 * upstream current plans. They do NOT exercise planNotices, SQL, worker atomicity,
 * provider delivery or the preserved NOTRUN former-guardian database regressions.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assignmentNoticeEligibility,
  MAX_CURRENT_NOTICE_PLAN_ROWS,
  MAX_NOTICE_ABOUT_IDS,
  type AssignmentNoticeRequest,
  type CurrentAssignmentNoticePlan,
  type CurrentAssignmentNoticeReadPort,
} from "../src/assignment-notice-eligibility.ts";
import type { PlannedRecipient } from "../src/text-consent.ts";

function request(overrides: Partial<AssignmentNoticeRequest> = {}): AssignmentNoticeRequest {
  return { tenantId: "riverside", commitmentId: "sunday-outbound", expectedCurrentRevision: "revision-7",
    recipientPersonId: "adult", aboutPersonIds: ["adult"], queuedPhone: "+15550129001",
    now: "2026-10-20T04:00:00.000Z", ...overrides };
}

function row(overrides: Partial<PlannedRecipient> = {}): PlannedRecipient {
  return { personId: "adult", name: "Synthetic adult", channel: "own", about: "adult",
    status: "receiving", phone: "+15550129001", language: "en", ...overrides };
}

function plan(rows: PlannedRecipient[] = [row()], overrides: Partial<CurrentAssignmentNoticePlan> = {}): CurrentAssignmentNoticePlan {
  return { tenantId: "riverside", commitmentId: "sunday-outbound", currentRevision: "revision-7",
    active: true, plannedRecipients: rows, ...overrides };
}

/** Named construction fixture, not a production authority/transaction adapter. */
function syntheticCurrentNoticePlan(value: CurrentAssignmentNoticePlan | null): CurrentAssignmentNoticeReadPort {
  return { name: "wp02-current-assignment-notice-read-v1", async readCurrent() { return value; } };
}

test("current own/minor plans allow only the requested content in the current language", async () => {
  // what_bug_this_catches: queued content or a queued language bypasses the current scoped plan.
  const decision = await assignmentNoticeEligibility(request({ aboutPersonIds: ["minor", "adult"] }),
    syntheticCurrentNoticePlan(plan([row({ language: "pt-BR" }),
      row({ about: "minor", channel: "guardian", language: "pt-BR" }),
      row({ about: "unrequested", channel: "household", language: "pt-BR" }),
      row({ personId: "someone-else", about: "minor" })])));
  assert.deepEqual(decision, { decision: "allow", recipientPersonId: "adult",
    eligibleAboutPersonIds: ["minor", "adult"], phone: "+15550129001", renderLanguage: "pt-BR" });
});

for (const upstream of ["birthday18", "removed guardian", "rider membership removed"] as const) {
  test("simulated upstream " + upstream + " removes the about-child notice while own survives", async () => {
    // what_bug_this_catches: a queue's about list survives after upstream current authority removes it.
    const decision = await assignmentNoticeEligibility(request({ aboutPersonIds: ["minor", "adult"] }),
      syntheticCurrentNoticePlan(plan([row()])));
    assert.equal(decision.decision, "allow");
    if (decision.decision === "allow") assert.deepEqual(decision.eligibleAboutPersonIds, ["adult"]);
    const childOnly = await assignmentNoticeEligibility(request({ aboutPersonIds: ["minor"] }),
      syntheticCurrentNoticePlan(plan([row()])));
    assert.deepEqual(childOnly, { decision: "hold", reason: "no-eligible-content" });
  });
}

for (const status of ["consent absent", "opted out", "consent disputed", "language needed",
  "household notices muted", "guardian notice off", "missing fact"] as const) {
  test("simulated current nonreceiving status holds: " + status, async () => {
    // what_bug_this_catches: previously queued receiving status overrides a current deny/mute/STOP.
    assert.deepEqual(await assignmentNoticeEligibility(request(), syntheticCurrentNoticePlan(plan([row({ status })]))),
      { decision: "hold", reason: "no-eligible-content" });
  });
}

test("a muted about item is filtered without dropping an independently eligible own item", async () => {
  // what_bug_this_catches: either leaking revoked content or suppressing unrelated own notices.
  const decision = await assignmentNoticeEligibility(request({ aboutPersonIds: ["minor", "adult"] }),
    syntheticCurrentNoticePlan(plan([row({ about: "minor", channel: "guardian", status: "guardian notice off" }), row()])));
  assert.equal(decision.decision, "allow");
  if (decision.decision === "allow") assert.deepEqual(decision.eligibleAboutPersonIds, ["adult"]);
});

for (const current of [plan([]), plan([row({ personId: "someone-else" })]),
  plan([row({ phone: null })]), plan([row({ language: null })])] as const) {
  test("missing recipient/contact/language never uses the queue as fallback: " + JSON.stringify(current.plannedRecipients), async () => {
    // what_bug_this_catches: a missing current fact is filled from stale queue data.
    assert.deepEqual(await assignmentNoticeEligibility(request(), syntheticCurrentNoticePlan(current)),
      { decision: "hold", reason: "no-eligible-content" });
  });
}

test("changed current contact holds for fresh validation, without returning the new contact", async () => {
  // what_bug_this_catches: blind resend to a changed or recycled number.
  assert.deepEqual(await assignmentNoticeEligibility(request(), syntheticCurrentNoticePlan(plan([row({ phone: "+15550129002" })]))),
    { decision: "hold", reason: "contact-changed" });
});

for (const mismatch of [{ tenantId: "another-private-ward" }, { commitmentId: "another-commitment" },
  { currentRevision: "revision-8" }, { active: false }] as const) {
  test("identity/revision/inactive mismatch returns only a generic hold: " + JSON.stringify(mismatch), async () => {
    // what_bug_this_catches: wrong-tenant or stale commitment data becomes a send grant or response leak.
    const current = plan([row({ name: "DO NOT EXPOSE", phone: "+15550129099" })], mismatch);
    assert.deepEqual(await assignmentNoticeEligibility(request(), syntheticCurrentNoticePlan(current)),
      { decision: "hold", reason: "current-plan-mismatch" });
  });
}

test("missing and failing current read hold without disclosing adapter errors", async () => {
  // what_bug_this_catches: absent read or failure is treated as consent; error details leak a tenant.
  assert.deepEqual(await assignmentNoticeEligibility(request(), syntheticCurrentNoticePlan(null)),
    { decision: "hold", reason: "current-plan-unavailable" });
  const port: CurrentAssignmentNoticeReadPort = { name: "wp02-current-assignment-notice-read-v1",
    async readCurrent() { throw new Error("OTHER WARD / PRIVATE SQL DETAIL"); } };
  assert.deepEqual(await assignmentNoticeEligibility(request(), port),
    { decision: "hold", reason: "current-plan-unavailable" });
});

for (const rows of [[row(), row()], [row(), row({ about: "minor", phone: "+15550129002" })],
  [row(), row({ about: "minor", language: "es" })]]) {
  test("duplicate/inconsistent current rows fail closed: " + JSON.stringify(rows), async () => {
    // what_bug_this_catches: conflicting current authority rows are healed by selecting a convenient one.
    assert.deepEqual(await assignmentNoticeEligibility(request({ aboutPersonIds: ["adult", "minor"] }),
      syntheticCurrentNoticePlan(plan(rows))), { decision: "hold", reason: "current-plan-invalid" });
  });
}

test("invalid/bounded input holds before consulting a port, oversized plan holds without truncation", async () => {
  // what_bug_this_catches: ambiguous IDs, invalid clock or oversized content escapes the bounded seam.
  let reads = 0;
  const port: CurrentAssignmentNoticeReadPort = { name: "wp02-current-assignment-notice-read-v1",
    async readCurrent() { reads++; return plan(); } };
  for (const overrides of [{ aboutPersonIds: [] }, { aboutPersonIds: ["adult", "adult"] },
    { aboutPersonIds: Array.from({ length: MAX_NOTICE_ABOUT_IDS + 1 }, (_, i) => "person-" + i) },
    { tenantId: "" }, { recipientPersonId: "adult\nprivate" }, { now: "not-an-instant" },
    { aboutPersonIds: Array<string>(1) }]) {
    assert.deepEqual(await assignmentNoticeEligibility(request(overrides), port), { decision: "hold", reason: "invalid-request" });
  }
  assert.equal(reads, 0);
  assert.deepEqual(await assignmentNoticeEligibility(request(), syntheticCurrentNoticePlan(plan(
    Array.from({ length: MAX_CURRENT_NOTICE_PLAN_ROWS + 1 }, (_, i) => row({ about: "person-" + i }))))),
  { decision: "hold", reason: "current-plan-invalid" });
});

test("malformed or sparse current plan does not supply partial authority", async () => {
  // what_bug_this_catches: sparse/malformed adapter rows are silently skipped before granting content.
  const sparse = Array<PlannedRecipient>(2);
  sparse[1] = row();
  for (const rows of [sparse, [row({ language: "pt" as PlannedRecipient["language"] })],
    [row({ status: "delivered" as PlannedRecipient["status"] })]]) {
    assert.deepEqual(await assignmentNoticeEligibility(request(), syntheticCurrentNoticePlan(plan(rows))),
      { decision: "hold", reason: "current-plan-invalid" });
  }
});

test("adapter receives a stable caller-bound identity, not a mutable queued comparison target", async () => {
  // what_bug_this_catches: mutation during an async read moves the authorized tenant/revision/about set.
  const ids = ["adult"];
  const input = request({ aboutPersonIds: ids });
  const port: CurrentAssignmentNoticeReadPort = { name: "wp02-current-assignment-notice-read-v1",
    async readCurrent(observed) {
      assert.deepEqual(observed, input);
      assert.equal(Object.isFrozen(observed), true);
      assert.equal(Object.isFrozen(observed.aboutPersonIds), true);
      ids.push("minor");
      return plan([row(), row({ about: "minor", channel: "guardian" })]);
    } };
  const decision = await assignmentNoticeEligibility(input, port);
  assert.equal(decision.decision, "allow");
  if (decision.decision === "allow") assert.deepEqual(decision.eligibleAboutPersonIds, ["adult"]);
});

for (const conflict of [
  { name: "phone", change: { phone: "+15550129002" } },
  { name: "language", change: { language: "es" as const } },
  { name: "nonreceiving phone", change: { phone: "+15550129002", status: "guardian notice off" as const } },
] as const) {
  test("unrequested same-recipient " + conflict.name + " conflict holds before content filtering", async () => {
    // what_bug_this_catches: discarding an unrequested/nonreceiving row hides a contradictory recipient snapshot (316-F1).
    const unrequested = row({ about: "unrequested-child", channel: "guardian", ...conflict.change });
    assert.deepEqual(await assignmentNoticeEligibility(request(), syntheticCurrentNoticePlan(plan([row(), unrequested]))),
      { decision: "hold", reason: "current-plan-invalid" });
  });
}

test("duplicate unrequested recipient/about pair holds before content filtering", async () => {
  // what_bug_this_catches: unrequested content hides a noncanonical duplicate pair in the same recipient snapshot.
  const unrequested = row({ about: "unrequested-child", channel: "guardian" });
  assert.deepEqual(await assignmentNoticeEligibility(request(), syntheticCurrentNoticePlan(plan([row(), unrequested, { ...unrequested }]))),
    { decision: "hold", reason: "current-plan-invalid" });
});

test("coherent unrequested recipient content is checked but remains excluded", async () => {
  // what_bug_this_catches: widening the consistency check accidentally widens the approved content or denies a coherent muted item.
  const decision = await assignmentNoticeEligibility(request(), syntheticCurrentNoticePlan(plan([
    row({ about: "unrequested-child", channel: "guardian", status: "guardian notice off" }), row(),
  ])));
  assert.deepEqual(decision, { decision: "allow", recipientPersonId: "adult",
    eligibleAboutPersonIds: ["adult"], phone: "+15550129001", renderLanguage: "en" });
});

test("another recipient's different contact/language does not invalidate the requested recipient", async () => {
  // what_bug_this_catches: recipient-wide validation incorrectly becomes cross-recipient contact equality.
  const decision = await assignmentNoticeEligibility(request(), syntheticCurrentNoticePlan(plan([
    row(), row({ personId: "other-adult", phone: "+15550129002", language: "es" }),
  ])));
  assert.deepEqual(decision, { decision: "allow", recipientPersonId: "adult",
    eligibleAboutPersonIds: ["adult"], phone: "+15550129001", renderLanguage: "en" });
});

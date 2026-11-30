import type { PublicationDisplaySource } from "../../../../packages/domain/dispatch/src/recipient-effects.ts";

interface DisplayRow extends Record<string, unknown> {
  assignment_id: string;
  route_id: string;
  request_id: string;
  person_id: string;
  given_name: string;
  driver_id: string;
  driver_name: string;
  vehicle_id: string;
  vehicle_label: string;
  ready_from: string;
  ready_until: string;
}

// Only selected subjects of the new, current plan can contribute display
// fields. Address, phone and other passengers' names never enter rider text.
const DISPLAY_SQL = `SELECT a.assignment_id::text, a.route_id::text, a.request_id::text,
  p.person_id::text, p.given_name, r.driver_person_id::text AS driver_id, d.given_name AS driver_name,
  v.vehicle_id::text, v.label AS vehicle_label,
  to_char(a.ready_from_at AT TIME ZONE a.timing_timezone,'HH24:MI') AS ready_from,
  to_char(a.ready_until_at AT TIME ZONE a.timing_timezone,'HH24:MI') AS ready_until
  FROM occurrence o JOIN dispatch_plan plan ON plan.tenant_id=o.tenant_id
    AND plan.occurrence_id=o.occurrence_id AND plan.plan_revision=o.publication_revision
  JOIN dispatch_route r ON r.tenant_id=plan.tenant_id AND r.occurrence_id=plan.occurrence_id AND r.plan_id=plan.plan_id
  JOIN dispatch_assignment_leg a ON a.tenant_id=r.tenant_id AND a.route_id=r.route_id AND a.occurrence_id=o.occurrence_id
  JOIN dispatch_assignment_person ap ON ap.tenant_id=a.tenant_id AND ap.assignment_id=a.assignment_id AND ap.active
  JOIN people_profile p ON p.tenant_id=ap.tenant_id AND p.person_id=ap.person_id
  JOIN people_profile d ON d.tenant_id=r.tenant_id AND d.person_id=r.driver_person_id
  JOIN supply_vehicle v ON v.tenant_id=r.tenant_id AND v.vehicle_id=r.vehicle_id AND v.retired_at IS NULL
  WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid AND plan.proposal_id=$3::uuid
    AND plan.published_by=$4::uuid AND plan.plan_revision=1 AND o.status='scheduled'
    AND a.active AND a.direction=$5 AND r.direction=a.direction AND a.timing_revoked_at IS NULL
    AND a.ready_from_at<=a.ready_until_at AND a.timing_timezone IS NOT NULL
    AND a.assignment_id=ANY($6::uuid[]) AND ap.person_id=ANY($7::uuid[])
  ORDER BY r.route_id,a.stop_position,a.assignment_id,p.person_id
  FOR SHARE OF p,d,v`;

export function createInitialPublicationDisplay(publicBaseUrl: string): PublicationDisplaySource["read"] {
  const signInUrl = new URL("/app", publicBaseUrl).href;
  return async (tx, { plan, assignments, aboutPersonIds, direction, audience, recipientPersonId }) => {
    if (plan.revisions.plan !== "0" || !assignments.length || !aboutPersonIds.length) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check display-43"); return null; }
    const selected = new Set(aboutPersonIds);
    const expected = new Map<string, Set<string>>();
    for (const assignment of assignments) {
      if (assignment.direction !== direction || expected.has(assignment.assignmentId)
        || (audience === "driver" && assignment.driverId !== recipientPersonId)) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check display-48"); return null; }
      const people = new Set(assignment.personIds.filter(id => selected.has(id)));
      if (people.size === 0 || (audience === "driver" && people.size !== assignment.personIds.length)) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check display-50"); return null; }
      expected.set(assignment.assignmentId, people);
    }
    const byId = new Map(assignments.map(a => [a.assignmentId, a]));
    const rows = await tx.query<DisplayRow>(DISPLAY_SQL, [plan.tenantId, plan.occurrenceId, plan.proposalId,
      plan.actorId, direction, [...expected.keys()], [...selected]]);
    const names = new Map<string, string>();
    const stops: { label: string; time: string }[] = [];
    const first = rows[0];
    if (!first) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check display-59"); return null; }
    for (const row of rows) {
      const assignment = byId.get(row.assignment_id);
      if (!assignment || assignment.driverId !== row.driver_id || assignment.routeId !== row.route_id
        || assignment.requestId !== row.request_id || !expected.get(row.assignment_id)?.delete(row.person_id)
        || !row.given_name?.trim() || !row.driver_name?.trim() || !row.vehicle_label?.trim()
        || !/^\d{2}:\d{2}$/.test(row.ready_from) || !/^\d{2}:\d{2}$/.test(row.ready_until)) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check display-65"); return null; }
      if (audience === "requester" && (row.driver_id !== first.driver_id || row.vehicle_id !== first.vehicle_id
        || row.ready_from !== first.ready_from || row.ready_until !== first.ready_until)) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check display-67"); return null; }
      names.set(row.person_id, row.given_name);
      stops.push({ label: row.given_name, time: row.ready_from === row.ready_until ? row.ready_from : `${row.ready_from}–${row.ready_until}` });
    }
    if (names.size !== selected.size || [...expected.values()].some(people => people.size)) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check display-71"); return null; }
    const params: Record<string, string> = audience === "driver"
      ? { firstNames: JSON.stringify([...names.values()]), stops: JSON.stringify(stops), signInUrl, leg: direction }
      : { driverFirstName: first.driver_name, vehicle: first.vehicle_label,
        readyWindow: `${first.ready_from}–${first.ready_until}`, leg: direction };
    return { template: audience === "driver" ? "driver-assignment.v1" : "rider-assignment.v1",
      templateVersion: "1", params, displayedSubjectIds: [...names.keys()] };
  };
}

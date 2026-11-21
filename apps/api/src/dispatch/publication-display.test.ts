import assert from "node:assert/strict";
import test from "node:test";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type { PlanWrite } from "../../../../packages/domain/dispatch/src/sunday-publication.ts";
import { createInitialPublicationDisplay } from "./publication-display.ts";

const read = createInitialPublicationDisplay("https://seats.test");
const plan = { tenantId: "ward", occurrenceId: "sunday", actorId: "leader", proposalId: "proposal",
  revisions: { plan: "0" } } as PlanWrite;
const assignment = { assignmentId: "assignment", routeId: "route", requestId: "request",
  driverId: "driver", direction: "outbound" as const, personIds: ["rider", "companion"] };
const first = { assignment_id: "assignment", route_id: "route", request_id: "request", person_id: "rider",
  given_name: "Ada", driver_id: "driver", driver_name: "Jules", vehicle_id: "car", vehicle_label: "Silver van",
  ready_from: "08:30", ready_until: "08:30" };
const second = { ...first, person_id: "companion", given_name: "Lee" };
function scripted(rows: typeof first[], expectedSubjects: string[]): PublicationTx {
  return { async query<T extends Record<string, unknown>>(_sql: string, params?: readonly unknown[]) {
    assert.deepEqual(params, ["ward", "sunday", "proposal", "leader", "outbound", ["assignment"], expectedSubjects]);
    return structuredClone(rows) as unknown as T[];
  } };
}

test("driver display lists only its route's subjects and ordered ready times", async () => {
  const aboutPersonIds = ["rider", "companion"];
  const result = await read(scripted([first, second], aboutPersonIds), { plan, assignments: [assignment],
    direction: "outbound", audience: "driver", recipientPersonId: "driver", aboutPersonIds });
  assert.deepEqual(result?.displayedSubjectIds, aboutPersonIds);
  assert.deepEqual(JSON.parse(result!.params.stops!), [{ label: "Ada", time: "08:30" }, { label: "Lee", time: "08:30" }]);
  assert.deepEqual(JSON.parse(result!.params.firstNames!), ["Ada", "Lee"]);
  assert.equal(result!.params.signInUrl, "https://seats.test/app");
});

test("rider display retains both ready-window endpoints and omits other riders", async () => {
  const aboutPersonIds = ["rider"];
  const input = { plan, assignments: [assignment], direction: "outbound" as const, audience: "requester" as const,
    recipientPersonId: "rider", aboutPersonIds };
  const result = await read(scripted([first], aboutPersonIds), input);
  assert.deepEqual(result?.params, { driverFirstName: "Jules", vehicle: "Silver van", readyWindow: "08:30–08:30", leg: "outbound" });
  for (const rows of [[], [first, second], [{ ...first, route_id: "another" }], [first, first]]) {
    assert.equal(await read(scripted(rows, aboutPersonIds), input), null);
  }
});

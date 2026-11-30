// RD-2b journey on a running stack with a fresh database: an approved rider cancels a two-leg
// Sunday request before any plan is published, asks again for the same date (after a reload, and
// straight from the cancelled status), and then stops texts — all through the web UI, with the
// stored state read back. The starting state is reached the RD-2 way: the seed command,
// then sign-up and approval in the UI. No SQL writes, no scripted sign-in.
import { test } from "@playwright/test";
import {
  SLOW, acceptMembership, approve, chooseRideDate, count, expect, expectLegWords, reloadAndRecheck, requestBothLegs, rows,
  seedWard, setJoinCode, signIn, signUp, wardDates,
} from "./journey-helpers.ts";

test.use(SLOW);

test("a rider cancels a request before publication and stops texts", async ({ browser }, testInfo) => {
  test.setTimeout(420_000);
  // Own ward and people per viewport project, and different from signup-request.spec.ts, so both
  // specs and both projects can share one fresh database.
  const n = testInfo.project.name === "narrow-360" ? 1 : testInfo.project.name === "desktop-wide" ? 2 : 3;
  const timezone = "America/New_York";
  const joinCode = `HILL-${n}-2026`;
  const rider = { name: `Rita${n}`, birthDate: "1992-03-08", phone: `+1202555017${n}` };
  const ward = seedWard({ "ward-name": `Hillcrest Ward ${n}`, timezone, "leader-name": `Lois${n}`, "leader-phone": `+1202555016${n}` });

  const leader = await signIn(browser, ward.invitationUrl, ward.leaderPhone);
  await setJoinCode(leader.page, joinCode);
  const seat = await signUp(browser, ward.invitationUrl, rider, joinCode);
  await approve(leader.page, rider.name);
  await acceptMembership(seat.page, "Rider");
  const page = seat.page;
  const riderId = (await rows<{ person_id: string }>(
    "SELECT person_id::text FROM people_profile WHERE tenant_id = $1 AND given_name = $2", [ward.wardId, rider.name]))[0]!.person_id;

  // --- A two-leg request for next Sunday, then the rider cancels it.
  const { today, nextSunday } = wardDates(timezone);
  const occurrenceId = await chooseRideDate(page, today, nextSunday);
  const requestId = await requestBothLegs(page, `${n}7 Fictional Road`);
  expect(await count("SELECT count(*) AS n FROM request_rider_leg WHERE tenant_id = $1 AND request_id = $2 AND active", [ward.wardId, requestId])).toBe(2);
  expect((await rows<{ publication_revision: number }>(
    "SELECT publication_revision FROM occurrence WHERE tenant_id = $1 AND occurrence_id = $2", [ward.wardId, occurrenceId]))[0]?.publication_revision,
    "nothing has been published for this Sunday").toBe(0);

  await page.getByRole("button", { name: "Cancel this ride request" }).click();
  await expect(page.getByText("This cancels both your outbound and return ride for this date.")).toBeVisible();
  const cancelSent = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === `/v1/demand/requests/${requestId}/cancel`);
  await page.getByRole("button", { name: "Yes, cancel my request" }).click();
  const firstCancelBody = (await cancelSent).postData() ?? "";
  await expect(page.getByText("Your ride request is cancelled.")).toBeVisible();
  await expectLegWords(page, "cancelled", "cancelled");
  await expect(page.getByRole("button", { name: "Cancel this ride request" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Ask for a ride on this date again" })).toBeVisible();

  // --- The very same cancel command sent again (a retry) is answered as already applied; a second,
  // different cancel command for the same request is refused. Neither changes anything.
  const postCancel = (body: string) => page.evaluate(async ({ wardId, requestId, body }) => {
    const csrf = (await (await fetch("/v1/auth/csrf", { credentials: "same-origin", cache: "no-store", headers: { "x-seats-ward": wardId } })).json()) as { csrfToken: string };
    const response = await fetch(`/v1/demand/requests/${requestId}/cancel`, { method: "POST", credentials: "same-origin",
      headers: { "content-type": "application/json", "x-seats-ward": wardId, "x-seats-csrf": csrf.csrfToken }, body });
    return { status: response.status, body: (await response.json()) as { family?: string; reason?: string; committedVersion?: number } };
  }, { wardId: ward.wardId, requestId, body });
  expect(JSON.parse(firstCancelBody)).toMatchObject({ tenant_context: ward.wardId, expected_version: 1, payload: { request_id: requestId } });
  const replay = await postCancel(firstCancelBody);
  expect(replay.status).toBe(200);
  expect(replay.body).toMatchObject({ family: "already_applied", requestId, committedVersion: 2 });
  const again = await postCancel(JSON.stringify({ command_id: crypto.randomUUID(), tenant_context: ward.wardId, expected_version: 2, payload: { request_id: requestId } }));
  expect(again.status).toBeGreaterThanOrEqual(400);
  expect(again.body).toEqual({ family: "known_policy_denial", reason: "request_already_cancelled" });

  // --- After a reload the cancelled request no longer holds the date: the rider gets the request form.
  await reloadAndRecheck(page);
  expect(await chooseRideDate(page, today, nextSunday)).toBe(occurrenceId);
  await page.getByRole("button", { name: "Request or check a ride" }).click();
  await expect(page.getByText("You cancelled your earlier request for this date. You can ask for a ride again.")).toBeVisible();
  await expect(page.getByLabel("Pickup address")).toBeVisible();

  // --- Stored state of the cancellation.
  expect(await rows(
    `SELECT l.leg, l.intent, l.state, l.reason_class FROM request_leg l
     WHERE l.tenant_id = $1 AND l.request_id = $2 ORDER BY l.leg`, [ward.wardId, requestId])).toEqual([
    { leg: "outbound", intent: "required", state: "cancelled", reason_class: "withdrawn" },
    { leg: "return", intent: "required", state: "cancelled", reason_class: "withdrawn" },
  ]);
  expect(await count("SELECT count(*) AS n FROM request_rider_leg WHERE tenant_id = $1 AND request_id = $2 AND active", [ward.wardId, requestId]),
    "the rider's leg claims are released").toBe(0);
  expect(await rows("SELECT version FROM ride_request WHERE tenant_id = $1 AND request_id = $2", [ward.wardId, requestId])).toEqual([{ version: 2 }]);
  expect(await count("SELECT count(*) AS n FROM ride_request WHERE tenant_id = $1 AND occurrence_id = $2", [ward.wardId, occurrenceId])).toBe(1);
  expect(await count(
    "SELECT count(*) AS n FROM domain_outbox WHERE tenant_id = $1 AND intent = 'demand.leg_withdrawn' AND payload->>'request_id' = $2", [ward.wardId, requestId]),
    "one withdrawal event per leg").toBe(2);

  // --- The rider asks again for the same Sunday: a second request, and the first stays cancelled.
  const secondId = await requestBothLegs(page, `${n}8 Fictional Road`, true);
  expect(secondId).not.toBe(requestId);
  await expect(page.getByText("You cancelled your earlier request for this date.")).toHaveCount(0);
  const requestsForSunday = () => rows<{ request_id: string; version: number; open: string }>(
    `SELECT r.request_id::text, r.version,
       (SELECT count(*) FROM request_leg l WHERE l.tenant_id = r.tenant_id AND l.request_id = r.request_id AND l.state <> 'cancelled')::text AS open
     FROM ride_request r WHERE r.tenant_id = $1 AND r.occurrence_id = $2 ORDER BY r.created_at, r.request_id`, [ward.wardId, occurrenceId]);
  expect(await requestsForSunday()).toEqual([{ request_id: requestId, version: 2, open: "0" }, { request_id: secondId, version: 1, open: "2" }]);
  expect(await count("SELECT count(*) AS n FROM request_rider_leg WHERE tenant_id = $1 AND occurrence_id = $2 AND active", [ward.wardId, occurrenceId]),
    "only the new request holds the rider's two legs").toBe(2);

  // --- After a reload the rider lands on the live request, not on a choice between the two.
  await reloadAndRecheck(page);
  expect(await chooseRideDate(page, today, nextSunday)).toBe(occurrenceId);
  await page.getByRole("button", { name: "Request or check a ride" }).click();
  await expectLegWords(page, "requested", "requested");
  await expect(page.getByText("Choose one of your saved requests to check.")).toHaveCount(0);

  // --- Cancel that one too, and ask again straight from the cancelled status, with no reload.
  await page.getByRole("button", { name: "Cancel this ride request" }).click();
  await page.getByRole("button", { name: "Yes, cancel my request" }).click();
  await expect(page.getByText("Your ride request is cancelled.")).toBeVisible();
  await page.getByRole("button", { name: "Ask for a ride on this date again" }).click();
  const thirdId = await requestBothLegs(page, `${n}9 Fictional Road`, true);
  expect(await requestsForSunday()).toEqual([{ request_id: requestId, version: 2, open: "0" },
    { request_id: secondId, version: 2, open: "0" }, { request_id: thirdId, version: 1, open: "2" }]);
  await expect(page.getByText("Your ride request is cancelled.")).toHaveCount(0);

  // --- The rider agrees to texts, then stops them.
  const consent = () => rows<{ phone: string; state: string; route: string }>(
    "SELECT phone, state, route FROM text_consent WHERE tenant_id = $1 AND person_id = $2", [ward.wardId, riderId]);
  await page.getByRole("button", { name: "Text messages", exact: true }).click();
  await expect(page.getByText("You have not agreed to texts from Seats.")).toBeVisible();
  expect(await consent()).toEqual([]);
  await page.getByRole("button", { name: "Agree to texts from Seats" }).click();
  await expect(page.getByText("Texts from Seats are on for your number.")).toBeVisible();
  expect(await consent()).toEqual([{ phone: rider.phone, state: "given", route: "web" }]);
  await page.getByRole("button", { name: "Stop texts", exact: true }).click();
  await expect(page.getByText("Texts from Seats are stopped for your number.")).toBeVisible();
  expect(await consent()).toEqual([{ phone: rider.phone, state: "stopped", route: "stop" }]);

  // --- After a reload the choice still reads stopped, and only this person's record changed.
  await reloadAndRecheck(page);
  await page.getByRole("button", { name: "Text messages", exact: true }).click();
  await expect(page.getByText("Texts from Seats are stopped for your number.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop texts", exact: true })).toHaveCount(0);
  expect((await rows<{ kind: string }>(
    "SELECT kind FROM consent_event WHERE tenant_id = $1 AND person_id = $2 ORDER BY recorded_at", [ward.wardId, riderId])).map((row) => row.kind))
    .toEqual(["consent-web", "stop"]);
  expect(await count("SELECT count(*) AS n FROM text_consent WHERE tenant_id = $1 AND person_id <> $2", [ward.wardId, riderId]),
    "nobody else's text choice was written").toBe(0);
  // Stopping texts changed no ride: the cancelled request is exactly as it was.
  expect(await rows("SELECT version FROM ride_request WHERE tenant_id = $1 AND request_id = $2", [ward.wardId, requestId])).toEqual([{ version: 2 }]);
  for (const one of [leader, seat]) await one.context.close();
});

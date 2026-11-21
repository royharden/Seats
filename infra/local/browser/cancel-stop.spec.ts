// RD-2b journey on a running stack with a fresh database: an approved rider cancels a two-leg
// Sunday request before any plan is published, and then stops texts — both through the web UI,
// with the stored state read back. The starting state is reached the RD-2 way: the seed command,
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
  await page.getByRole("button", { name: "Yes, cancel my request" }).click();
  await expect(page.getByText("Your ride request is cancelled.")).toBeVisible();
  await expectLegWords(page, "cancelled", "cancelled");
  await expect(page.getByRole("button", { name: "Cancel this ride request" })).toHaveCount(0);

  // --- After a reload the request still reads cancelled on both legs.
  await reloadAndRecheck(page);
  expect(await chooseRideDate(page, today, nextSunday)).toBe(occurrenceId);
  await page.getByRole("button", { name: "Request or check a ride" }).click();
  await expectLegWords(page, "cancelled", "cancelled");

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

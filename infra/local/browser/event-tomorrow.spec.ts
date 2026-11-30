// RD-5 journey on a running stack with a fresh database: the leader creates a special event dated
// tomorrow in the web UI (local date, time, time zone, destination, explicit deadlines, both legs
// arranged separately), sees the deadlines in a preview before saving, and finds the event after a
// reload. An approved rider in a separate session selects the event and requests the outbound leg;
// an approved driver offers the outbound leg on it. A member who is not a leader is refused when
// creating an event. The database holds no job for the event dated before it was created, and the
// ward's ordinary Sunday schedule is unchanged.
//
// The only seed is the ward and its first leader (the documented seed command). Everything else
// goes through the web UI; the database is only read back. One-time codes come from the mock sink.
import { test, type Page } from "@playwright/test";
import {
  SLOW, planCommand, publishAndReplay, daytimeZone, notices, agreeToTexts, confirmRequestedRide, saveRideFacts, acceptMembership, approve, count, expect, reloadAndRecheck, rows, seedWard, setJoinCode, signIn, signUp, wardDates,
} from "./journey-helpers.ts";

import { zoneWhereQuiet } from "../journeys/rd4-stack.ts";

test.use({ ...SLOW, navigationTimeout: 90_000 });

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** The UTC instant of a wall-clock time in a time zone (no DST fold or gap at 18:00 in practice). */
function zonedInstant(localDate: string, time: string, timeZone: string): number {
  const [y, m, d] = localDate.split("-").map(Number), [hh, mm] = time.split(":").map(Number);
  const guess = Date.UTC(y!, m! - 1, d!, hh!, mm!);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(guess));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const shown = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return guess - (shown - guess);
}

/** Lists ride dates from..to and selects the one option for this event (by its name and date). */
async function chooseEvent(page: Page, from: string, to: string, label: string): Promise<string> {
  await page.getByLabel("From", { exact: true }).fill(from);
  await page.getByLabel("Through", { exact: true }).fill(to);
  await page.getByRole("button", { name: "Check ride dates" }).click();
  const picker = page.getByRole("combobox", { name: "Ride date", exact: true });
  const option = picker.locator("option", { hasText: `${label} · ${to}` });
  await expect(option).toHaveCount(1);
  const occurrenceId = (await option.getAttribute("value")) ?? "";
  expect(occurrenceId).toMatch(/^[0-9a-f-]{36}$/);
  await picker.selectOption(occurrenceId);
  return occurrenceId;
}

test("a leader creates tomorrow's event; a rider requests and a driver offers on it; a non-leader is refused", async ({ browser }, testInfo) => {
  test.setTimeout(600_000);
  // Own ward and people per viewport project, distinct from the other journeys, so every spec and
  // both projects can share one fresh database.
  const n = testInfo.project.name === "narrow-360" ? 1 : testInfo.project.name === "desktop-wide" ? 2 : 3;
  const scenario = process.env.EVENT_SCENARIO ?? "published";
  if (!["published", "held-cancel", "closed-cutoff"].includes(scenario)) throw new Error("Unknown event scenario");
  const timezone = scenario === "held-cancel" ? zoneWhereQuiet(true) : daytimeZone();
  // Separate fictional identities permit reruns while retaining earlier database evidence.
  const run = Number(process.env.EVENT_RUN ?? 0);
  if (!Number.isInteger(run) || run < 0 || run > 9) throw new Error("EVENT_RUN must be 0 through 9");
  const phone = (index: number) => {
    const first = run <= 4 ? 62 + (run - 1) * 8 : (run - 5) * 8;
    const suffix = run === 0 ? [43 + n - 1, 45 + n - 1, 47 + n - 1, n === 1 ? 49 : 60][index]!
      : first + (n - 1) * 4 + index;
    return `+120255501${String(suffix).padStart(2, "0")}`;
  };
  const joinCode = `RIDGE-${n}-${2026 + run}`;
  const rider = { name: "Erin", birthDate: "1990-04-11", phone: phone(1) };
  const driver = { name: "Evan", birthDate: "1984-09-23", phone: phone(2) };
  const ward = seedWard({ "ward-name": `Ridge Ward ${n} Run ${run}`, timezone, "leader-name": "Elise", "leader-phone": phone(0) });

  const leader = await signIn(browser, ward.invitationUrl, ward.leaderPhone);
  await setJoinCode(leader.page, joinCode);
  await leader.page.getByRole("button", { name: "Accept ride matching policy" }).click();
  await expect(leader.page.getByText("Ride matching policy accepted.")).toBeVisible();
  await leader.page.getByRole("button", { name: "Accept assignment contact policy" }).click();
  await expect(leader.page.getByText("Assignment contact policy accepted.")).toBeVisible();
  const r = await signUp(browser, ward.invitationUrl, rider, joinCode);
  const d = await signUp(browser, ward.invitationUrl, driver, joinCode);
  await approve(leader.page, rider.name);
  await approve(leader.page, driver.name);
  await acceptMembership(r.page, "Rider");
  await acceptMembership(d.page, "Driver");
  await saveRideFacts(r.page);
  await saveRideFacts(d.page);
  await agreeToTexts(r, ward.wardId);
  await agreeToTexts(d, ward.wardId);

  const { today } = wardDates(timezone);
  const tomorrow = iso(Date.parse(`${today}T00:00:00Z`) + DAY).slice(0, 10);
  const twoWeeks = iso(Date.parse(`${today}T00:00:00Z`) + 14 * DAY).slice(0, 10);
  const l = leader.page;

  // The leader lists the next two weeks first, so the ordinary Sundays are what they will stay.
  await l.getByLabel("From", { exact: true }).fill(today);
  await l.getByLabel("Through", { exact: true }).fill(twoWeeks);
  await l.getByRole("button", { name: "Check ride dates" }).click();
  await expect(l.getByText(/Choose a (Sunday )?ride date|No ride dates are available/).first()).toBeVisible();
  const sundays = () => rows(`SELECT o.occurrence_id::text, o.local_date::text, o.start_local::text, o.status, o.revision, o.input_version,
      o.publication_revision, s.label, s.version FROM occurrence o JOIN event_series s ON s.tenant_id = o.tenant_id AND s.series_id = o.series_id
    WHERE o.tenant_id = $1 AND o.kind = 'sunday' ORDER BY o.local_date`, [ward.wardId]);
  const sundaysBefore = await sundays();

  // --- The leader creates the event in the UI. Deadlines are explicit UTC instants; requests and
  // driver offers open two minutes from now, everything else closes hours before tomorrow 18:00.
  const label = `Ridge service day ${n}`;
  const startsAt = zonedInstant(tomorrow, "18:00", timezone);
  const opens = Math.ceil((Date.now() + 120_000) / 1000) * 1000;
  const publishAt = scenario === "closed-cutoff" ? opens + 180_000 : startsAt - 3 * 3_600_000;
  const deadlines = {
    requestOpen: iso(opens), confirmationClose: iso(Math.min(startsAt - 4 * 3_600_000, publishAt)), publish: iso(publishAt),
    requestClose: iso(startsAt - 2 * 3_600_000), driverOpen: iso(opens), driverClose: iso(publishAt),
  };
  await l.getByRole("button", { name: "Create a special event" }).click();
  const form = l.getByRole("region", { name: "Coordinate an event" });
  await expect(form.getByRole("heading", { name: "Create an event" })).toBeVisible();
  await expect(form.getByText("Outbound and return rides are arranged separately.", { exact: false })).toBeVisible();
  await form.getByLabel("Event name").fill(label);
  await form.getByLabel("Local event date").fill(tomorrow);
  await form.getByLabel("Local start time").fill("18:00");
  await form.getByLabel("Time zone (IANA)").fill(timezone);
  await form.getByLabel("Duration (minutes)").fill("120");
  await form.getByLabel("Destination name").fill(`Ridge Hall ${n}`);
  await form.getByLabel("Destination place reference").fill(`ridge-hall-${n}`);
  await form.getByLabel("Destination revision").fill("1");
  await form.getByLabel("Rider requests open (UTC)").fill(deadlines.requestOpen);
  await form.getByLabel("Rider confirmation closes (UTC)").fill(deadlines.confirmationClose);
  await form.getByLabel("Publish assignments (UTC)").fill(deadlines.publish);
  await form.getByLabel("Rider requests close (UTC)").fill(deadlines.requestClose);
  await form.getByLabel("Driver offers open (UTC)").fill(deadlines.driverOpen);
  await form.getByLabel("Driver offers close (UTC)").fill(deadlines.driverClose);
  const invited = form.getByRole("group", { name: "People invited to this event" });
  await invited.getByLabel(rider.name, { exact: true }).check();
  await invited.getByLabel(driver.name, { exact: true }).check();
  await expect(form.getByRole("button", { name: "Create event" })).toBeDisabled();
  await form.getByRole("button", { name: "Preview event" }).click();

  // The deadlines are shown in the preview before anything is saved.
  const preview = form.getByRole("complementary", { name: "Event preview" });
  await expect(preview.getByText(`${iso(startsAt)} to ${iso(startsAt + 120 * 60_000)} (${timezone})`)).toBeVisible();
  await expect(preview.getByText(`Ridge Hall ${n}`, { exact: true })).toBeVisible();
  const localClock = new Intl.DateTimeFormat("en-US", { timeZone: timezone, dateStyle: "medium", timeStyle: "long" });
  for (const [id, at] of [["rider_ask", deadlines.requestOpen], ["ordinary_close", deadlines.confirmationClose], ["publish", deadlines.publish],
    ["new_request_close", deadlines.requestClose], ["driver_ask", deadlines.driverOpen], ["driver_offer_close", deadlines.driverClose]] as const) {
    await expect(preview.getByText(`${id}: ${localClock.format(new Date(at))}`, { exact: true })).toBeVisible();
  }
  expect(await count("SELECT count(*) AS n FROM occurrence WHERE tenant_id = $1 AND kind = 'one_off'", [ward.wardId]), "a preview saves nothing").toBe(0);

  const createSent = l.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === "/v1/calendar/events");
  await form.getByRole("button", { name: "Create event" }).click();
  const createRequest = await createSent;
  const created = (await (await createRequest.response())!.json()) as { family: string; occurrenceId: string; committedVersion: number };
  expect(created).toMatchObject({ family: "committed", committedVersion: 1 });
  const savedDate = l.getByRole("combobox", {name:"Ride date", exact:true}).locator("option", {hasText:label});
  await expect(savedDate).toHaveAttribute("value", created.occurrenceId);
  const eventId = created.occurrenceId;

  const stored = await rows<{ local_date: string; start_local: string; status: string; timezone: string; starts_at: string; destination_place_id: string;
    publish_at: string; driver_offer_opens_at: string; series_kind: string }>(
    `SELECT o.local_date::text, to_char(o.start_local, 'HH24:MI') AS start_local, o.status, e.timezone,
       to_char(e.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS starts_at, e.destination_place_id,
       to_char(e.publish_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS publish_at,
       to_char(e.driver_offer_opens_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS driver_offer_opens_at, s.kind AS series_kind
     FROM occurrence o JOIN one_off_event e ON e.tenant_id = o.tenant_id AND e.occurrence_id = o.occurrence_id
     JOIN event_series s ON s.tenant_id = o.tenant_id AND s.series_id = o.series_id
     WHERE o.tenant_id = $1 AND o.occurrence_id = $2 AND o.kind = 'one_off'`, [ward.wardId, eventId]);
  expect(stored).toEqual([{ local_date: tomorrow, start_local: "18:00", status: "scheduled", timezone, starts_at: iso(startsAt),
    destination_place_id: `ridge-hall-${n}`, publish_at: deadlines.publish, driver_offer_opens_at: deadlines.driverOpen, series_kind: "one_off" }]);
  expect(await rows(`SELECT r.scheduled_at >= h.recorded_at AS scheduled_after_create,
      r.scheduled_at < r.due_at AS scheduled_before_due,
      r.due_at = $4::timestamptz AS matches_confirmation, r.expires_at = $5::timestamptz AS matches_start
    FROM public.local_event_reminder r JOIN public.one_off_event_revision h USING (tenant_id, occurrence_id, revision)
    WHERE r.tenant_id=$1 AND r.occurrence_id=$2 AND r.revision=$3`,
    [ward.wardId, eventId, created.committedVersion, deadlines.confirmationClose, iso(startsAt)]))
    .toEqual([{ scheduled_after_create: true, scheduled_before_due: true, matches_confirmation: true, matches_start: true }]);
  expect(await count("SELECT count(*) AS n FROM occurrence_member_grant WHERE tenant_id = $1 AND occurrence_id = $2 AND revoked_at IS NULL",
    [ward.wardId, eventId]), "the two invited people").toBe(2);

  // After reload the event is there for the leader.
  await reloadAndRecheck(l);
  expect(await chooseEvent(l, today, tomorrow, label)).toBe(eventId);

  // --- A member who is not a leader is refused when creating an event: in the UI, and when the
  // leader's own create command is sent from the rider's session with a new command id.
  const rp = r.page;
  await rp.getByRole("button", { name: "Create a special event" }).click();
  await expect(rp.getByText("You do not currently have permission to manage events.")).toBeVisible();
  const leaderBody = JSON.parse(createRequest.postData() ?? "{}") as Record<string, unknown>;
  const refused = await rp.evaluate(async ({ wardId, body }) => {
    const csrf = (await (await fetch("/v1/auth/csrf", { credentials: "same-origin", cache: "no-store", headers: { "x-seats-ward": wardId } })).json()) as { csrfToken: string };
    const response = await fetch("/v1/calendar/events", { method: "POST", credentials: "same-origin",
      headers: { "content-type": "application/json", "x-seats-ward": wardId, "x-seats-csrf": csrf.csrfToken }, body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as { family?: string } };
  }, { wardId: ward.wardId, body: { ...leaderBody, command_id: crypto.randomUUID() } });
  expect(refused.status).toBe(403);
  expect(refused.body.family).toBe("forbidden");
  expect(await count("SELECT count(*) AS n FROM occurrence WHERE tenant_id = $1 AND kind = 'one_off'", [ward.wardId]), "the refusal stored no event").toBe(1);

  // Requests and driver offers open at `opens`; wait for it on the real clock.
  const wait = opens + 2_000 - Date.now();
  if (wait > 0) await rp.waitForTimeout(wait);

  // --- The rider selects the event and requests the outbound leg only.
  await reloadAndRecheck(rp);
  expect(await chooseEvent(rp, today, tomorrow, label)).toBe(eventId);
  await rp.getByRole("button", { name: "Request or check a ride" }).click();
  await rp.getByLabel("Pickup address").fill(`${n}4 Fictional Lane`);
  await rp.getByLabel("Return ride needed").uncheck();
  await expect(rp.getByLabel("Outbound ride needed")).toBeChecked();
  const requestSent = rp.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === "/v1/demand/requests");
  await rp.getByRole("button", { name: "Save request" }).click();
  const requested = (await (await (await requestSent).response())!.json()) as { family: string; requestId: string };
  expect(requested.family).toBe("committed");
  const status = rp.getByRole("region", { name: "Your ride status" });
  await expect(status.getByRole("region", { name: "Outbound status" }).getByText("requested", { exact: true })).toBeVisible();
  const legs = () => rows<{ leg: string; active: boolean }>(
    "SELECT leg, active FROM request_rider_leg WHERE tenant_id = $1 AND request_id = $2 AND occurrence_id = $3 ORDER BY leg",
    [ward.wardId, requested.requestId, eventId]);
  expect((await legs()).filter((leg) => leg.active).map((leg) => leg.leg)).toEqual(["outbound"]);
  await reloadAndRecheck(rp);
  expect(await chooseEvent(rp, today, tomorrow, label)).toBe(eventId);
  await rp.getByRole("button", { name: "Request or check a ride" }).click();
  await expect(rp.getByRole("region", { name: "Your ride status" }).getByRole("region", { name: "Outbound status" })
    .getByText("requested", { exact: true })).toBeVisible();
  expect(await count("SELECT count(*) AS n FROM ride_request WHERE tenant_id = $1 AND occurrence_id = $2", [ward.wardId, eventId]), "one request on the event").toBe(1);
  await confirmRequestedRide(rp, ward.wardId, requested.requestId);

  // --- The driver declares a vehicle and offers the outbound leg on the event.
  const dp = d.page;
  await reloadAndRecheck(dp);
  expect(await chooseEvent(dp, today, tomorrow, label)).toBe(eventId);
  await dp.getByRole("button", { name: "Offer to drive" }).click();
  const missionary = dp.getByRole("group", { name: "Are you currently a full-time missionary?" });
  const vehicle = dp.getByRole("group", { name: "Declare your first vehicle" });
  const offer = dp.getByRole("region", { name: "Offer a ride" });
  await expect(missionary.or(vehicle).first()).toBeVisible();
  if (await missionary.isVisible()) {
    await missionary.getByLabel("No").check();
    await dp.getByRole("button", { name: "Save driver status" }).click();
  }
  await expect(vehicle).toBeVisible();
  const household = dp.getByLabel(/Create my household in this community/);
  if (await household.count()) await household.check();
  await dp.getByLabel("Vehicle name").fill(`Green van ${n}`);
  await dp.getByLabel("Usable seats including the driver").fill("6");
  await dp.getByLabel("Usable child-restraint positions").fill("0");
  await dp.getByLabel("Volunteer preference").selectOption("every_week");
  await dp.getByLabel("I have a current driver's license.").check();
  await dp.getByLabel("I volunteer to drive.").check();
  await dp.getByRole("button", { name: "Save vehicle" }).click();
  await expect(offer).toBeVisible();
  await offer.getByRole("group", { name: "Offer outbound" }).getByLabel("Yes").check();
  await offer.getByLabel("Start point").fill(`${n}2 Fictional Court`);
  // Both separate trips would reserve the same driver and vehicle at the event's end.
  await offer.getByRole("group", { name: "Offer return" }).getByLabel("Yes").check();
  await offer.getByLabel("Earliest leave (local time)").fill("20:00");
  for (const leg of ["outbound", "return"]) {
    await offer.getByLabel(`I confirm this is the complete ${leg} ride-along list, including nobody if empty.`).check();
  }
  const overlap = dp.waitForResponse(response => response.request().method() === "POST" &&
    new URL(response.url()).pathname === "/v1/supply/offers");
  await offer.getByRole("button", { name: "Save offer" }).click();
  expect(await (await overlap).json()).toMatchObject({ family: "missing_fact" });
  for (const table of ["supply_offer", "resource_commitment"]) {
    expect(await count(`SELECT count(*) AS n FROM ${table} WHERE tenant_id=$1`, [ward.wardId])).toBe(0);
  }
  await offer.getByRole("group", { name: "Offer return" }).getByLabel("No").check();
  await offer.getByLabel("Earliest leave (local time)").fill("16:30");
  await offer.getByLabel("I confirm this is the complete outbound ride-along list, including nobody if empty.").check();
  const offerSent = dp.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === "/v1/supply/offers");
  await offer.getByRole("button", { name: "Save offer" }).click();
  const offered = (await (await (await offerSent).response())!.json()) as { family: string; eventPreviewDigest?: string };
  expect(offered.family, JSON.stringify(offered)).toBe("committed");
  expect(offered.eventPreviewDigest).toMatch(/^[a-f0-9]{64}$/);
  const saved = dp.getByRole("region", { name: "Your saved offers" });
  await expect(saved.getByRole("heading", { name: "Saved availability offer" })).toBeVisible();
  await expect(saved.getByText("Return: Not offered.")).toBeVisible();
  expect(await rows(`SELECT l.leg FROM supply_offer o JOIN supply_offer_leg l ON l.tenant_id = o.tenant_id AND l.offer_id = o.offer_id
    WHERE o.tenant_id = $1 AND o.occurrence_id = $2 ORDER BY l.leg`, [ward.wardId, eventId])).toEqual([{ leg: "outbound" }]);
  await reloadAndRecheck(dp);
  expect(await chooseEvent(dp, today, tomorrow, label)).toBe(eventId);
  await dp.getByRole("button", { name: "Offer to drive" }).click();
  await expect(saved.getByRole("heading", { name: "Saved availability offer" })).toBeVisible();
  await expect(saved.getByText("Return: Not offered.")).toBeVisible();

  await chooseEvent(l, today, tomorrow, label);
  await l.getByRole("button", { name: "Leader coordination" }).click();
  const board = l.getByRole("region", { name: "Leader ride plan" });
  expect(await planCommand(l, board.getByRole("button", { name: "Prepare validated plan" }), "prepare")).toBe(200);
  await expect(board.getByText("1 legs covered; 0 legs with leaders.")).toBeVisible({ timeout: 120_000 });
  if (scenario === "closed-cutoff") {
    expect(Date.now()).toBeLessThan(publishAt);
    await l.waitForTimeout(publishAt - Date.now() + 1_000);
    const denied = l.waitForResponse(response => response.request().method() === "POST" &&
      new URL(response.url()).pathname.endsWith("/publish"));
    await board.getByRole("button", { name: "Publish this validated plan" }).click();
    const reply = await denied;
    expect(reply.ok()).toBe(false);
    expect(await count("SELECT count(*) AS n FROM dispatch_plan WHERE tenant_id=$1 AND occurrence_id=$2", [ward.wardId,eventId])).toBe(0);
    expect(await count("SELECT count(*) AS n FROM dispatch_publication_notice WHERE tenant_id=$1 AND occurrence_id=$2", [ward.wardId,eventId])).toBe(0);
    expect(await reply.json()).toMatchObject({ family: "cutoff_closed" });
    for (const seat of [leader, r, d]) await seat.context.close();
    return;
  }
  await publishAndReplay(l, board.getByRole("button", {name:"Publish this validated plan"}), ward.wardId);
  await board.getByRole("button", { name: "Reload current plan" }).click();
  await expect(board.getByText("Assignment 1: Outbound — Assigned; driver not acknowledged.")).toBeVisible();

  await dp.getByRole("button", { name: "Reload my published plan" }).click();
  const ackReply = dp.waitForResponse(response => {
    const path = new URL(response.url()).pathname;
    return response.request().method() === "POST" &&
      path.startsWith(`/v1/dispatch/occurrences/${eventId}/assignments/`) && path.endsWith("/ack");
  });
  await dp.getByRole("button", { name: "Acknowledge this outbound plan" }).click();
  const ack = await ackReply;
  expect(ack.status()).toBe(201);
  expect(await ack.json()).toMatchObject({ family: "acknowledged" });
  expect(await rows(`SELECT p.plan_revision, l.direction, l.request_id::text FROM dispatch_plan p
    JOIN occurrence o USING (tenant_id,occurrence_id) JOIN dispatch_driver_ack a USING (tenant_id,plan_id)
    JOIN dispatch_assignment_leg l ON l.tenant_id=a.tenant_id AND l.route_id=a.route_id
    WHERE p.tenant_id=$1 AND p.occurrence_id=$2 AND p.plan_revision=o.publication_revision AND l.active`,
    [ward.wardId,eventId])).toEqual([{plan_revision:1,direction:"outbound",request_id:requested.requestId}]);

  await expect(dp.getByText("Acknowledgment recorded")).toBeVisible();

  for (const page of [dp, rp, l]) {
    await reloadAndRecheck(page);
    await chooseEvent(page, today, tomorrow, label);
  }
  await dp.getByRole("button", { name: "Offer to drive" }).click();
  await expect(dp.getByText("Acknowledgment recorded")).toBeVisible();
  await rp.getByRole("button", { name: "Request or check a ride" }).click();
  await expect(rp.getByRole("region", { name: "Outbound status" }).getByText("assigned", { exact: true })).toBeVisible();
  await l.getByRole("button", { name: "Leader coordination" }).click();
  await expect(board.getByText("Assignment 1: Outbound — Assigned; driver acknowledged.")).toBeVisible();
  const intentStates = () => rows<{ state: string }>(`SELECT i.state FROM dispatch_publication_notice n
    JOIN message_intent i ON i.tenant_id=n.tenant_id AND i.source_outbox_id=n.outbox_id
    WHERE n.tenant_id=$1 AND n.occurrence_id=$2 ORDER BY n.recipient_audience`, [ward.wardId,eventId]);
  if (scenario === "held-cancel") {
    await expect.poll(intentStates, { timeout: 90_000 }).toEqual([{ state: "held_quiet" }, { state: "held_quiet" }]);
  } else {
    for (const phone of [rider.phone,driver.phone]) {
      await expect.poll(async () => (await notices(phone)).length, { timeout: 90_000 }).toBe(1);
    }
  }
  expect(await notices(ward.leaderPhone)).toHaveLength(0);

  const other = seedWard({ "ward-name": `Brookside Event Ward ${n} Run ${run}`, timezone, "leader-name": "Alma",
    "leader-phone": phone(3) });
  const outsider = await signIn(browser, other.invitationUrl, other.leaderPhone);
  const denials = await outsider.page.evaluate(async ({ ward, occurrence, request }) => {
    const results = [];
    for (const path of [`/v1/dispatch/occurrences/${occurrence}`, `/v1/demand/requests/${request}`]) {
      const reply = await fetch(path, { credentials: "same-origin", headers: { "x-seats-ward": ward } });
      results.push({ status: reply.status, body: await reply.text() });
    }
    return results;
  }, { ward: ward.wardId, occurrence: eventId, request: requested.requestId });
  for (const denial of denials) {
    expect([403, 404]).toContain(denial.status);
    for (const privateValue of [requested.requestId, rider.name, driver.name]) expect(denial.body).not.toContain(privateValue);
  }
  expect(await notices(other.leaderPhone)).toHaveLength(0);
  await outsider.context.close();

  // --- No timer or job for the event is dated before the event was created, and the ordinary
  // Sunday schedule is unchanged.
  const createdAt = (await rows<{ at: string }>(
    "SELECT recorded_at::text AS at FROM one_off_event_revision WHERE tenant_id = $1 AND occurrence_id = $2 AND revision = 1", [ward.wardId, eventId]))[0]!.at;
  expect(await count("SELECT count(*) AS n FROM domain_outbox WHERE tenant_id = $1 AND payload->>'occurrenceId' = $2 AND created_at < $3::timestamptz",
    [ward.wardId, eventId, createdAt]), "no outbox row for the event is dated before it was created").toBe(0);
  expect(await count(`SELECT count(*) AS n FROM pgboss.job WHERE data::text LIKE '%' || $1 || '%'
      AND (start_after < $2::timestamptz OR created_on < $2::timestamptz)`, [eventId, createdAt]),
    "no queued job for the event is dated before it was created").toBe(0);
  expect(await sundays(), "the ordinary Sunday schedule is unchanged").toEqual(sundaysBefore);
  expect(await count("SELECT count(*) AS n FROM occurrence WHERE tenant_id = $1 AND kind = 'one_off'", [ward.wardId])).toBe(1);

  expect(await rows(`SELECT count(DISTINCT p.plan_id)::int AS plans,count(DISTINCT n.outbox_id)::int AS notices,
    count(DISTINCT n.recipient_person_id)::int AS recipients FROM dispatch_plan p JOIN dispatch_publication_notice n
    USING(tenant_id,occurrence_id,plan_id) WHERE p.tenant_id=$1 AND p.occurrence_id=$2`,[ward.wardId,eventId]))
    .toEqual([{plans:1,notices:2,recipients:2}]);
  const attempts = await rows<{ audience: string; client_ref: string; state: string; attempt_state: string; plan_id: string }>(
    `SELECT n.recipient_audience AS audience, a.client_ref, i.state, a.state AS attempt_state, p.plan_id
       FROM dispatch_plan p JOIN dispatch_publication_notice n USING (tenant_id, occurrence_id, plan_id)
       JOIN domain_outbox b ON b.tenant_id=n.tenant_id AND b.outbox_id=n.outbox_id
       JOIN message_intent i ON i.tenant_id=b.tenant_id AND i.source_outbox_id=b.outbox_id
       JOIN delivery_attempt a ON a.tenant_id=i.tenant_id AND a.intent_id=i.intent_id
      WHERE p.tenant_id=$1 AND p.occurrence_id=$2 AND p.plan_revision=1 ORDER BY n.recipient_audience`,
    [ward.wardId, eventId]);
  if (scenario === "held-cancel") {
    expect(attempts).toEqual([]);
  } else {
    expect(attempts.map(row => row.audience)).toEqual(["driver", "requester"]);
    expect(new Set(attempts.map(row => row.client_ref)).size).toBe(2);
    for (const attempt of attempts) {
      expect(attempt.state).toBe("provider_accepted");
      expect(attempt.attempt_state).toBe("provider_accepted");
      const entries = await notices(attempt.audience === "driver" ? driver.phone : rider.phone);
      expect(entries).toMatchObject([{ delivery: "mock", message: { clientRef: attempt.client_ref } }]);
    }
    await testInfo.attach("published event", { contentType: "application/json",
      body: JSON.stringify({ occurrenceId: eventId, planId: attempts[0]!.plan_id, revision: 1, acceptedNotices: attempts.length }) });
  }
  for (const phone of [ward.leaderPhone,other.leaderPhone]) expect(await notices(phone)).toHaveLength(0);

  // The leader cancels through the calendar command after the accepted notices are witnessed.
  const cancel = await l.evaluate(async ({ wardId, occurrenceId }) => {
    const headers = { "x-seats-ward": wardId };
    const { csrfToken } = await (await fetch("/v1/auth/csrf", { headers, cache: "no-store" })).json();
    const commandId = crypto.randomUUID();
    const reply = await fetch("/v1/calendar/events", { method: "POST",
      headers: { ...headers, "content-type": "application/json", "x-seats-csrf": csrfToken },
      body: JSON.stringify({ command_id: commandId, tenant_context: wardId, expected_version: 1,
        payload: { action: "cancel", occurrenceId } }) });
    return { commandId, result: await reply.json() };
  }, { wardId: ward.wardId, occurrenceId: eventId });
  expect(cancel.result).toMatchObject({ family: "committed", occurrenceId: eventId, committedVersion: 2 });
  expect(await rows(`SELECT o.status, f.previous_revision, f.revision, c.result->>'family' AS receipt
    FROM occurrence o JOIN event_revision_fence f USING (tenant_id, occurrence_id, revision)
    JOIN command_receipt c ON c.tenant_id=f.tenant_id AND c.actor_id=f.actor_id AND c.command_id=$3
    WHERE o.tenant_id=$1 AND o.occurrence_id=$2 AND f.input_version=o.input_version`,
    [ward.wardId, eventId, cancel.commandId])).toEqual([{ status: "cancelled", previous_revision: 1, revision: 2, receipt: "committed" }]);
  expect(await count(`SELECT count(*) AS n FROM event_revision_notice_hold h JOIN dispatch_publication_notice n
    USING (tenant_id, occurrence_id, outbox_id) WHERE h.tenant_id=$1 AND h.occurrence_id=$2 AND h.revision=2
    AND NOT seats_publication_revision_open(h.tenant_id,h.outbox_id)`, [ward.wardId,eventId])).toBe(2);

  if (scenario === "held-cancel") {
    expect(await intentStates()).toEqual([{ state: "superseded" }, { state: "superseded" }]);
    expect(await count(`SELECT count(*) AS n FROM dispatch_publication_notice n
      JOIN message_intent i ON i.tenant_id=n.tenant_id AND i.source_outbox_id=n.outbox_id
      JOIN delivery_attempt a ON a.tenant_id=i.tenant_id AND a.intent_id=i.intent_id
      WHERE n.tenant_id=$1 AND n.occurrence_id=$2`, [ward.wardId,eventId])).toBe(0);
    for (const phone of [driver.phone, rider.phone]) expect(await notices(phone)).toHaveLength(0);
  }
  for (const seat of [leader, r, d]) await seat.context.close();
});

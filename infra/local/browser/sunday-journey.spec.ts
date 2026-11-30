// RD-6 joined Sunday (Definition of Done item 1), in one run on a running stack with a fresh database:
// a ward's first leader, a first-time driver and two first-time riders sign up and are approved; both
// riders ask for both legs of next Sunday; one cancels before anything is published; the driver
// offers the outbound leg only; the leader publishes; the worker sends the rider and the driver one
// mock text each through the sink; the driver acknowledges; after a reload rider, driver and leader
// each see the same plan, with the return honestly unmet; a member of another ward is refused and
// texted nothing.
//
// The only seeded state is the ward and its first leader (infra/local/src/seed-ward.ts). Everything
// else goes through the web UI; the database is only read back, and one-time codes and notices are
// read from the stack's mock sink, the way a person reads a text.
//
// Stack needs: the compose worker with LOCAL_PUBLICATION_WITNESS_KEY (compose.yaml default) and the
// stack env file's LOCAL_PUBLICATION_PROFILE=local-compose, as offer-publish-ack.spec.ts needs.
// Quiet hours (21:00-07:30 ward time) would hold the notices, so the ward's zone is one where it is
// daytime now; the zone is real, nothing about time is faked.
//
// Each viewport uses a distinct range of fictional 202-555-01xx numbers on the fresh stack.
import { test } from "@playwright/test";
import {
  SLOW, planCommand, daytimeZone, notices, agreeToTexts, confirmRequestedRide, saveRideFacts, acceptMembership, approve, chooseRideDate, count, expect, expectLegWords, open, phoneCode, reloadAndRecheck,
  requestBothLegs, rows, seedWard, setJoinCode, signIn, signUp, sinkMessages, wardDates, type Seat,
} from "./journey-helpers.ts";

test.use(SLOW);

test("joined Sunday: sign-up, approval, request, cancel, outbound-only offer, publish, notices, acknowledgment, reloads, outsider refused", async ({ browser }, testInfo) => {
  test.setTimeout(600_000);
  const n = testInfo.project.name === "narrow-360" ? 1 : testInfo.project.name === "desktop-wide" ? 2 : 3;
  const phone = (slot: number) => `+120255501${(n === 1 ? 23 : 33) + slot}`;
  const tag = String(n);
  const timezone = daytimeZone();
  const joinCode = `SUNDAY-${tag}-2026`;
  const rider = { name: "Rosa", birthDate: "1990-05-17", phone: phone(1) };
  const quitter = { name: "Carla", birthDate: "1994-02-11", phone: phone(2) };
  const driver = { name: "Dario", birthDate: "1985-09-03", phone: phone(3) };
  const vehicleName = `Blue wagon ${tag}`;

  // --- The only seed: the ward and its first leader. Nothing else exists for this ward yet.
  const ward = seedWard({ "ward-name": `Sunday Ward ${tag}`, timezone, "leader-name": "Lena", "leader-phone": phone(0) });
  expect(await count("SELECT count(*) AS n FROM membership WHERE tenant_id = $1", [ward.wardId])).toBe(1);
  for (const table of ["join_code", "join_request", "ride_request", "supply_offer", "dispatch_plan", "text_consent"]) {
    expect(await count(`SELECT count(*) AS n FROM ${table} WHERE tenant_id = $1`, [ward.wardId]), `${table} starts empty`).toBe(0);
  }
  // A cold API answers its first request slowly; ask once before the first screen.
  await fetch(new URL("/v1/auth/csrf", ward.invitationUrl)).catch(() => undefined);

  // --- Sign-up and approval, all in the UI.
  const leader = await signIn(browser, ward.invitationUrl, ward.leaderPhone);
  await setJoinCode(leader.page, joinCode);
  await leader.page.getByRole("button", { name: "Accept ride matching policy" }).click();
  await expect(leader.page.getByText("Ride matching policy accepted.")).toBeVisible();
  const riderSeat = await signUp(browser, ward.invitationUrl, rider, joinCode);
  const quitterSeat = await signUp(browser, ward.invitationUrl, quitter, joinCode);
  const driverSeat = await signUp(browser, ward.invitationUrl, driver, joinCode);
  expect(await count("SELECT count(*) AS n FROM membership WHERE tenant_id = $1", [ward.wardId]), "asking to join grants nothing").toBe(1);
  for (const person of [rider, quitter, driver]) await approve(leader.page, person.name);
  await acceptMembership(riderSeat.page, "Rider");
  await acceptMembership(quitterSeat.page, "Rider");
  await acceptMembership(driverSeat.page, "Driver");
  await saveRideFacts(riderSeat.page);
  await saveRideFacts(driverSeat.page);
  // All three agree to texts, so a missing text below is the product withholding it, not missing consent.
  for (const seat of [riderSeat, quitterSeat, driverSeat]) await agreeToTexts(seat, ward.wardId);

  // --- Both riders ask for both legs of next Sunday; the second cancels before anything is published.
  const { today, nextSunday } = wardDates(timezone);
  const occurrenceId = await chooseRideDate(riderSeat.page, today, nextSunday);
  const requestId = await requestBothLegs(riderSeat.page, `${n}2 Fictional Lane`);
  // Only the requester can affirm this seat; session-bound CSRF is required as well.
  for (const [page, sendCsrf] of [[driverSeat.page, true], [riderSeat.page, false]] as const) {
    const denial = await page.evaluate(async ({ ward, request, sendCsrf }) => {
      const headers: Record<string,string> = { "x-seats-ward":ward, "content-type":"application/json" };
      if (sendCsrf) {
        const csrf = await fetch("/v1/auth/csrf", {headers,credentials:"same-origin"});
        headers["x-seats-csrf"] = (await csrf.json()).csrfToken;
      }
      const response = await fetch(`/v1/demand/requests/${request}/confirm`, {method:"POST",headers,credentials:"same-origin",
        body:JSON.stringify({command_id:crypto.randomUUID(),tenant_context:ward,expected_version:1,payload:{request_id:request}})});
      return response.status;
    }, {ward:ward.wardId,request:requestId,sendCsrf});
    expect(denial).toBe(403);
  }
  await confirmRequestedRide(riderSeat.page, ward.wardId, requestId);
  expect(await chooseRideDate(quitterSeat.page, today, nextSunday)).toBe(occurrenceId);
  const cancelledId = await requestBothLegs(quitterSeat.page, `${n}4 Fictional Lane`);
  await quitterSeat.page.getByRole("button", { name: "Cancel this ride request" }).click();
  await quitterSeat.page.getByRole("button", { name: "Yes, cancel my request" }).click();
  await expect(quitterSeat.page.getByText("Your ride request is cancelled.")).toBeVisible();
  await expectLegWords(quitterSeat.page, "cancelled", "cancelled");
  expect(await rows("SELECT leg, state FROM request_leg WHERE tenant_id = $1 AND request_id = $2 ORDER BY leg", [ward.wardId, cancelledId]))
    .toEqual([{ leg: "outbound", state: "cancelled" }, { leg: "return", state: "cancelled" }]);

  // --- The driver declares a vehicle and offers outbound only.
  const d = driverSeat.page;
  expect(await chooseRideDate(d, today, nextSunday)).toBe(occurrenceId);
  await d.getByRole("button", { name: "Offer to drive" }).click();
  const status = d.getByRole("group", { name: "Are you currently a full-time missionary?" });
  const vehicle = d.getByRole("group", { name: "Declare your first vehicle" });
  const offer = d.getByRole("region", { name: "Offer a ride" });
  await expect(status.or(vehicle).first()).toBeVisible();
  if (await status.count()) {
    await status.getByLabel("No").check();
    await d.getByRole("button", { name: "Save driver status" }).click();
  }
  await expect(vehicle).toBeVisible();
  const language = d.getByLabel("Preferred message language");
  if (await language.count()) await language.selectOption("en");
  const household = d.getByLabel(/Create my household in this community/);
  if (await household.count()) await household.check();
  await d.getByLabel("Vehicle name").fill(vehicleName);
  await d.getByLabel("Usable seats including the driver").fill("5");
  await d.getByLabel("Usable child-restraint positions").fill("0");
  await d.getByLabel("Volunteer preference").selectOption("every_week");
  await d.getByLabel("I have a current driver's license.").check();
  await d.getByLabel("I volunteer to drive.").check();
  await d.getByRole("button", { name: "Save vehicle" }).click();
  await expect(offer).toBeVisible();
  await offer.getByRole("group", { name: "Offer outbound" }).getByLabel("Yes").check();
  await offer.getByRole("group", { name: "Offer return" }).getByLabel("No").check();
  await offer.getByLabel("Start point").fill(`${n}0 Fictional Garage`);
  await offer.getByLabel("Earliest leave (local time)").fill("08:00");
  await offer.getByLabel("I confirm this is the complete outbound ride-along list, including nobody if empty.").check();
  await offer.getByRole("button", { name: "Save offer" }).click();
  const saved = d.getByRole("region", { name: "Your saved offers" });
  await expect(saved.getByRole("heading", { name: "Saved availability offer" })).toBeVisible();
  await expect(saved.getByText("Return: Not offered.")).toBeVisible();

  // --- The leader publishes. Nothing was texted before this.
  for (const person of [rider, quitter, driver]) expect(await notices(person.phone), `no notice to ${person.name} before publication`).toEqual([]);
  const l = leader.page;
  expect(await chooseRideDate(l, today, nextSunday)).toBe(occurrenceId);
  await l.getByRole("button", { name: "Leader coordination" }).click();
  const board = l.getByRole("region", { name: "Leader ride plan" });
  await expect(board.getByText("No published plan yet.", { exact: true })).toBeVisible();
  const refused = l.waitForResponse(response => response.url().endsWith("/prepare") && response.request().method() === "POST");
  await board.getByRole("button", { name: "Prepare validated plan" }).click();
  expect([409,503]).toContain((await refused).status());
  expect(await count("SELECT count(*) AS n FROM dispatch_plan WHERE tenant_id=$1", [ward.wardId])).toBe(0);
  await l.getByRole("button", { name: "Join requests", exact: true }).click();
  await leader.page.getByRole("button", { name: "Accept assignment contact policy" }).click();
  await expect(leader.page.getByText("Assignment contact policy accepted.")).toBeVisible();
  expect(await count(`SELECT count(*) AS n FROM dispatch_policy_acceptance a JOIN person_auth_link l ON l.auth_user_id=a.accepted_by
    JOIN membership m ON m.person_id=l.person_id AND m.tenant_id=a.tenant_id
    WHERE a.tenant_id=$1 AND a.acceptance_authority_ref='leader-web-policy-v1' AND 'super-leader'=ANY(m.capabilities)`, [ward.wardId])).toBe(2);
  await l.getByRole("button", { name: "Leader coordination" }).click();
  expect(await planCommand(l, board.getByRole("button", { name: "Prepare validated plan" }), "prepare")).toBe(200);
  await expect(board.getByText("1 legs covered; 1 legs with leaders.")).toBeVisible();
  const publishing = l.waitForRequest(req => req.method() === "POST" && new URL(req.url()).pathname.endsWith("/publish"));
  expect(await planCommand(l, board.getByRole("button", { name: "Publish this validated plan" }), "publish")).toBe(200);
  const sent = await publishing;
  const replay = await l.evaluate(async ({ward, path, body}) => {
    const headers = { "x-seats-ward": ward };
    const csrf = await (await fetch("/v1/auth/csrf", {headers, cache:"no-store"})).json();
    const response = await fetch(path, {method:"POST", headers:{...headers, "content-type":"application/json",
      "x-seats-csrf":csrf.csrfToken}, body:JSON.stringify(body)});
    return {status:response.status, family:(await response.json()).family};
  }, {ward:ward.wardId,path:new URL(sent.url()).pathname,body:sent.postDataJSON()});
  expect(replay).toEqual({status:200,family:"already_applied"});
  await board.getByRole("button", { name: "Reload current plan" }).click();
  await expect(board.getByText("Assignment 1: Outbound — Assigned; driver not acknowledged.")).toBeVisible();
  await expect(board.getByText(/Request leg 1: Return — With leaders\./)).toBeVisible();
  const assignments = () => rows<{ direction: string; request_id: string }>(
    "SELECT direction, request_id::text FROM dispatch_assignment_leg WHERE tenant_id = $1 AND occurrence_id = $2 AND active ORDER BY direction",
    [ward.wardId, occurrenceId]);
  const published = await assignments();
  expect(published, "one outbound assignment for the live request; none for return or the cancelled request").toEqual([{ direction: "outbound", request_id: requestId }]);

  // --- The worker texts the rider and the driver once each, rendered and labelled mock.
  await expect.poll(async () => (await notices(rider.phone)).length + (await notices(driver.phone)).length,
    { message: "rider and driver notices reach the sink", timeout: 90_000 }).toBe(2);
  await new Promise((resolve) => setTimeout(resolve, 8000)); // a late duplicate would land here
  const riderNotices = await notices(rider.phone), driverNotices = await notices(driver.phone);
  expect(riderNotices).toHaveLength(1);
  expect(driverNotices).toHaveLength(1);
  for (const record of [...riderNotices, ...driverNotices]) {
    expect(record.delivery).toBe("mock");
    expect(record.message.delivery).toBe("mock");
    expect(record.message.body ?? "").not.toMatch(/\{\{|undefined|\[object|null/);
  }
  expect(riderNotices[0]!.message.body, "the rider's notice names the driver").toContain(driver.name);
  expect(riderNotices[0]!.message.body).toContain(vehicleName);
  expect(driverNotices[0]!.message.body, "the driver's notice names the rider").toContain(rider.name);
  expect(await notices(quitter.phone), "the rider who cancelled is texted nothing").toEqual([]);
  expect(await notices(ward.leaderPhone), "the leader gets no assignment notice").toEqual([]);

  // --- The driver acknowledges.
  await d.getByRole("button", { name: "Reload my published plan" }).click();
  await d.getByRole("button", { name: "Acknowledge this outbound plan" }).click();
  await expect(d.getByText("Acknowledgment recorded")).toBeVisible();
  await expect(d.getByRole("button", { name: "Acknowledge this return plan" })).toHaveCount(0);
  expect(await count("SELECT count(*) AS n FROM dispatch_driver_ack a JOIN dispatch_plan p USING (tenant_id,plan_id) JOIN occurrence o USING (tenant_id,occurrence_id) WHERE a.tenant_id=$1 AND p.occurrence_id=$2 AND p.plan_revision=o.publication_revision AND p.plan_revision=1", [ward.wardId, occurrenceId])).toBe(1);

  // --- Three reloaded views agree: outbound assigned and acknowledged, return unmet.
  await reloadAndRecheck(d);
  await chooseRideDate(d, today, nextSunday);
  await d.getByRole("button", { name: "Offer to drive" }).click();
  await expect(d.getByText("Acknowledgment recorded")).toBeVisible();
  await reloadAndRecheck(l);
  await chooseRideDate(l, today, nextSunday);
  await l.getByRole("button", { name: "Leader coordination" }).click();
  await expect(board.getByText("Assignment 1: Outbound — Assigned; driver acknowledged.")).toBeVisible();
  await expect(board.getByText(/Request leg 1: Return — With leaders\./)).toBeVisible();
  await reloadAndRecheck(riderSeat.page);
  await chooseRideDate(riderSeat.page, today, nextSunday);
  await riderSeat.page.getByRole("button", { name: "Request or check a ride" }).click();
  const rideStatus = riderSeat.page.getByRole("region", { name: "Your ride status" });
  await expect(rideStatus.getByRole("region", { name: "Outbound status" }).getByText(/assigned|confirmed ride|driver/i).first()).toBeVisible();
  await expect(rideStatus.getByRole("region", { name: "Return status" }).getByText("not arranged yet", {exact:true})).toBeVisible();
  // The cancelled rider, reloaded, still has no ride and may ask again.
  await reloadAndRecheck(quitterSeat.page);
  await chooseRideDate(quitterSeat.page, today, nextSunday);
  await quitterSeat.page.getByRole("button", { name: "Request or check a ride" }).click();
  await expect(quitterSeat.page.getByText("You cancelled your earlier request for this date. You can ask for a ride again.")).toBeVisible();

  // --- A member of another ward is refused and texted nothing.
  const other = seedWard({ "ward-name": `Lakeside Ward S${tag}`, timezone, "leader-name": "Omar", "leader-phone": phone(4) });
  const outsider = await open(browser, other.invitationUrl);
  await outsider.page.getByRole("button", { name: "Sign in to an existing account" }).click();
  await phoneCode(outsider.page, other.leaderPhone);
  await expect(outsider.page.getByRole("button", { name: "Sign out" })).toBeVisible();
  const asked = await outsider.page.evaluate(async ({ occurrence, request, wards }) => {
    const answers: { path: string; ward: string; status: number; body: string }[] = [];
    for (const ward of wards) {
      const csrf = (await (await fetch("/v1/auth/csrf", { credentials: "same-origin", cache: "no-store", headers: { "x-seats-ward": ward } })).json()
        .catch(() => ({}))) as { csrfToken?: string };
      for (const [method, path] of [["GET", `/v1/dispatch/occurrences/${occurrence}`], ["POST", `/v1/dispatch/occurrences/${occurrence}/publish`],
        ["GET", `/v1/demand/requests/${request}`], ["GET", `/v1/supply/self?occurrenceId=${occurrence}`]] as const) {
        const response = await fetch(path, { method, credentials: "same-origin", cache: "no-store",
          headers: { accept: "application/json", "x-seats-ward": ward,
            ...(method === "POST" ? { "content-type": "application/json", "x-seats-csrf": csrf.csrfToken ?? "" } : {}) },
          ...(method === "POST" ? { body: "{}" } : {}) });
        answers.push({ path, ward, status: response.status, body: await response.text() });
      }
    }
    return answers;
  }, { occurrence: occurrenceId, request: requestId, wards: [other.wardId, ward.wardId] });
  expect(asked).toHaveLength(8);
  for (const answer of asked) {
    // Under their own ward's header the outsider is a member asking about an id that ward does not
    // have; under this ward's header they are no member. Either way nothing of this ward is shown.
    if (answer.path.startsWith("/v1/supply/self") && answer.ward === other.wardId && answer.status === 200) {
      expect(answer.body).not.toContain(vehicleName);
    } else {
      expect([400, 401, 403, 404, 409, 422], `${answer.path} as ward ${answer.ward}`).toContain(answer.status);
    }
    for (const secret of [requestId, rider.name, driver.name, "Fictional Lane", vehicleName]) expect(answer.body).not.toContain(secret);
  }
  await outsider.page.goto(ward.invitationUrl);
  await outsider.page.getByRole("button", { name: "Recheck community access" }).click();
  await expect(outsider.page.getByText("Community access could not be confirmed.")).toBeVisible();
  expect(await assignments(), "the outsider changed nothing").toEqual(published);
  expect(await notices(other.leaderPhone), "the outsider is texted nothing").toEqual([]);

  // --- Final count: across this run the sink holds exactly the two notices, both to this ride's people.
  const everyone = [ward.leaderPhone, rider.phone, quitter.phone, driver.phone, other.leaderPhone];
  const all = (await Promise.all(everyone.map(notices))).flat();
  expect(all.map((record) => record.message.to).sort()).toEqual([rider.phone, driver.phone].sort());

  for (const seat of [leader, riderSeat, quitterSeat, driverSeat, outsider]) await seat.context.close();
});

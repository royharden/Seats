// RD-2d journey on a running stack with a fresh database: a join applicant who closes the page
// before a leader has approved can come back. The page keeps the status token only in memory, so
// the way back is the phone itself: they prove the same number again and the server finds their own
// open request. Everything goes through the web UI; the database is only read back.
import { test } from "@playwright/test";
import {
  SLOW, approve, count, expect, open, phoneCode, rows, seedWard, setJoinCode, signIn, signUp,
} from "./journey-helpers.ts";

test.use(SLOW);

test("a join applicant who lost the page returns with their phone, sees the request and joins", async ({ browser }, testInfo) => {
  test.setTimeout(420_000);
  // Own ward and people per viewport project, different from the other journeys, so all specs and
  // both projects can share one fresh database.
  const n = testInfo.project.name === "narrow-360" ? 1 : testInfo.project.name === "desktop-wide" ? 2 : 3;
  const joinCode = `VALE-${n}-2026`;
  const applicant = { name: "Nora", birthDate: "1988-11-02", phone: `+1202555019${n}` };
  const stranger = { phone: `+1202555019${n + 4}` };
  const ward = seedWard({ "ward-name": `Valley Ward ${n}`, timezone: "America/New_York", "leader-name": "Lyle", "leader-phone": `+1202555018${n}` });
  const requests = () => rows<{ state: string; person: boolean }>(
    "SELECT state, person_id IS NOT NULL AS person FROM join_request WHERE tenant_id = $1 AND phone = $2 ORDER BY created_at", [ward.wardId, applicant.phone]);

  const leader = await signIn(browser, ward.invitationUrl, ward.leaderPhone);
  await setJoinCode(leader.page, joinCode);

  // Leave the second ward's form open before either ward has a request for this number.
  const secondCode = `BROOK-${n}-2026`;
  const brook = seedWard({ "ward-name": `Brook Ward ${n}`, timezone: "America/New_York",
    "leader-name": "Alma", "leader-phone": `+1202555018${n + 4}` });
  const brookLeader = await signIn(browser, brook.invitationUrl, brook.leaderPhone);
  await setJoinCode(brookLeader.page, secondCode);
  await brookLeader.context.close();
  const brookApplicant = await open(browser, brook.invitationUrl);
  await brookApplicant.page.getByRole("button", { name: "Sign up", exact: true }).click();
  await phoneCode(brookApplicant.page, applicant.phone);
  await brookApplicant.page.getByLabel("Community join code").fill(secondCode);
  await brookApplicant.page.getByLabel("Given name").fill(applicant.name);
  await brookApplicant.page.getByLabel("Birth date").fill(applicant.birthDate);
  await brookApplicant.page.getByLabel("Phone number for this request").fill(applicant.phone);

  // --- The applicant asks to join, then loses the page (the browser context is closed).
  const first = await signUp(browser, ward.invitationUrl, applicant, joinCode);
  await first.context.close();
  expect(await requests()).toEqual([{ state: "waiting", person: false }]);

  // --- Back in a new browser: "Sign up" again with the same number shows the waiting request,
  // not an empty join form, and no second request is made.
  const second = await open(browser, ward.invitationUrl);
  await second.page.getByRole("button", { name: "Sign up", exact: true }).click();
  await phoneCode(second.page, applicant.phone);
  await expect(second.page.getByText("Waiting for approval").first()).toBeVisible();
  await expect(second.page.getByRole("button", { name: "Check approval" })).toBeVisible();
  await expect(second.page.getByLabel("Community join code")).toHaveCount(0);
  await second.page.getByRole("button", { name: "Check approval" }).click();
  await expect(second.page.getByText("Waiting for approval").first()).toBeVisible();
  await expect(second.page.getByRole("button", { name: "Accept community membership" })).toHaveCount(0);
  await second.context.close();
  expect(await requests()).toEqual([{ state: "waiting", person: false }]);

  // --- Someone else's number learns nothing: a different person signing up gets the plain join form.
  const other = await open(browser, ward.invitationUrl);
  await other.page.getByRole("button", { name: "Sign up", exact: true }).click();
  await phoneCode(other.page, stranger.phone);
  await expect(other.page.getByLabel("Community join code")).toBeVisible();
  await expect(other.page.getByRole("button", { name: "Check approval" })).toHaveCount(0);
  await other.context.close();

  // --- The leader approves while the applicant is away.
  await approve(leader.page, applicant.name);
  expect(await requests()).toEqual([{ state: "approved", person: false }]);

  await brookApplicant.page.getByRole("button", { name: "Request approval" }).click();
  await expect(brookApplicant.page.getByText("Waiting for approval").first()).toBeVisible();
  await brookApplicant.context.close();

  // --- Back again, this time through "Sign in": not yet a member, so the approved request is shown,
  // and the applicant accepts membership without the status token.
  const third = await open(browser, ward.invitationUrl);
  await third.page.getByRole("button", { name: "Sign in to an existing account" }).click();
  await phoneCode(third.page, applicant.phone);
  await expect(third.page.getByText("Approved. Sign in with the number you gave to finish joining.")).toBeVisible();
  await third.page.getByLabel("Rider", { exact: true }).check();
  await third.page.getByRole("button", { name: "Accept community membership" }).click();
  await expect(third.page.getByRole("button", { name: "Sign out" })).toBeVisible();

  // --- Stored state: one request, accepted, bound to one member of this ward with the rider role.
  expect(await requests()).toEqual([{ state: "accepted", person: true }]);
  expect(await rows(
    `SELECT p.given_name, m.capabilities, c.rider, c.driver
     FROM join_request r
     JOIN people_profile p ON p.tenant_id = r.tenant_id AND p.person_id = r.person_id
     JOIN membership m ON m.tenant_id = r.tenant_id AND m.person_id = r.person_id
     JOIN role_choice c ON c.tenant_id = r.tenant_id AND c.person_id = r.person_id
     WHERE r.tenant_id = $1 AND r.phone = $2`, [ward.wardId, applicant.phone])).toEqual([
    { given_name: applicant.name, capabilities: ["member"], rider: true, driver: false },
  ]);
  expect(await count("SELECT count(*) AS n FROM join_request WHERE tenant_id = $1", [ward.wardId]), "nobody else has a join request in this ward").toBe(1);

  expect(await rows("SELECT state FROM join_request WHERE tenant_id = $1 AND phone = $2",
    [brook.wardId, applicant.phone])).toEqual([{ state: "waiting" }]);

  // --- A member now: signing in again in a fresh browser goes straight in, with no join screen.
  await third.context.close();
  const fourth = await signIn(browser, ward.invitationUrl, applicant.phone);
  await expect(fourth.page.getByRole("button", { name: "Check approval" })).toHaveCount(0);
  for (const seat of [leader, fourth]) await seat.context.close();
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PLACEHOLDER_LEADER_CAPABILITY, PLACEHOLDER_LEG_WINDOW_MINUTES, PLACEHOLDER_SCHEDULER_CAPABILITY,
  PLACEHOLDER_SERVICE_FEED_CAPABILITY, PlaceholderConsentDirectory, PlaceholderOccurrenceCalendar,
  PlaceholderPeopleDirectory, PlaceholderWardCalendar, PlaceholderWardPeople, type Occurrence, type PersonFacts,
} from "../src/placeholders.ts";

const person = (personId: string): PersonFacts => ({
  personId, householdId: "h1", birthDate: "2010-01-01", fullTimeMissionary: false,
  messageLanguage: null, restraintNeed: null,
});
const meeting = (occurrenceId: string, sunday: string): Occurrence => ({
  occurrenceId, sunday, meetingStart: `${sunday}T14:00:00Z`, meetingEnd: `${sunday}T16:00:00Z`,
  timeZone: "America/New_York",
});

test("item 1: a people directory copies the person and bumps a household only when someone is added", async () => {
  const directory = new PlaceholderPeopleDirectory("ward", [person("p1")]);
  const copy = await directory.person("ward", "p1");
  assert.deepEqual(copy, person("p1"));
  copy!.birthDate = "1990-01-01";
  assert.equal((await directory.person("ward", "p1"))?.birthDate, "2010-01-01");
  assert.equal(await directory.person("other", "p1"), null);
  assert.equal(await directory.person("ward", "missing"), null);
  assert.equal(await directory.householdRevision("ward", "h1"), 1);
  assert.equal(await directory.householdRevision("other", "h1"), 0);
  const shared = new PlaceholderPeopleDirectory("ward", [person("p1"), person("p2")]);
  assert.equal(await shared.householdRevision("ward", "h1"), 1);
  shared.addToHousehold(person("p3"));
  assert.equal(await shared.householdRevision("ward", "h1"), 2);
});

test("item 2: a calendar copies upcoming Sundays from the requested date forward", async () => {
  const calendar = new PlaceholderOccurrenceCalendar("ward", [
    meeting("later", "2026-10-25"), meeting("day", "2026-10-18"), meeting("earlier", "2026-10-11"),
  ]);
  assert.equal(await calendar.occurrence("other", "day"), null);
  assert.deepEqual(await calendar.upcoming("other", "2026-10-18"), []);
  const upcoming = await calendar.upcoming("ward", "2026-10-18");
  assert.deepEqual(upcoming.map((row) => row.sunday), ["2026-10-18", "2026-10-25"]);
  upcoming[0]!.sunday = "changed";
  assert.equal((await calendar.upcoming("ward", "2026-10-18"))[0]?.sunday, "2026-10-18");
  const found = await calendar.occurrence("ward", "day");
  found!.timeZone = "UTC";
  assert.equal((await calendar.occurrence("ward", "day"))?.timeZone, "America/New_York");
});

test("item 3: an absent ward is empty, and consent follows stop and start for that ward only", async () => {
  const people = new PlaceholderWardPeople(new Map());
  const calendar = new PlaceholderWardCalendar(new Map());
  assert.equal(await people.person("ward", "p1"), null);
  assert.equal(await people.householdRevision("ward", "h1"), 0);
  assert.equal(await calendar.occurrence("ward", "day"), null);
  assert.deepEqual(await calendar.upcoming("ward", "2026-10-18"), []);
  const consent = new PlaceholderConsentDirectory("ward");
  assert.equal(await consent.textsStopped("ward", "p1"), false);
  consent.stop("p1");
  assert.equal(await consent.textsStopped("ward", "p1"), true);
  consent.start("p1");
  assert.equal(await consent.textsStopped("ward", "p1"), false);
  consent.stop("p1");
  assert.equal(await consent.textsStopped("other", "p1"), false);
  assert.equal(PLACEHOLDER_SCHEDULER_CAPABILITY, "scheduler");
  assert.equal(PLACEHOLDER_LEG_WINDOW_MINUTES, 90);
  assert.equal(PLACEHOLDER_LEADER_CAPABILITY, "leader");
  assert.equal(PLACEHOLDER_SERVICE_FEED_CAPABILITY, "service_feed");
});

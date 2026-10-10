import assert from "node:assert/strict";
import { it } from "node:test";
import { publishHouseholdNotices } from "../src/consent.ts";
import { postPublish, postStop } from "../../../../apps/api/src/routes/consent/index.ts";
import { postGuardianRemoval, postTeenRequest } from "../../../../apps/api/src/routes/people/index.ts";
import { accountScreen } from "../../../../apps/web/src/features/account/index.ts";
import { householdScreen, noPhoneEntry } from "../../../../apps/web/src/features/household/index.ts";
import { Directory } from "../../people/src/directory.ts";

it("BL-005 A3 sends no cold consent text, and verbal OK is refused after STOP", () => {
  const directory = new Directory({ today: "2026-10-08" });
  const carla = directory.addPerson({ name: "Carla Mendes", bornOn: "1987-01-09", phone: "+15550001002", claimed: true });
  const sam = directory.addPerson({ name: "Sam Park", bornOn: "1979-09-09", claimed: true });
  const before = directory.textsTo("+15550001002");
  assert.equal(before.length, 0);
  directory.stopTexts(carla);
  const verbal = directory.recordVerbalOk(sam, carla, "+15550001002");
  assert.equal(verbal.ok, false);
  assert.equal(directory.textsTo("+15550001002", "consent-prompt").length, 0);
});

it("BL-005 A2 sends no ride text to an unconsented spouse", () => {
  const directory = new Directory({ today: "2026-10-10" });
  const rafael = directory.addPerson({ name: "Rafael Souza", bornOn: "1985-04-02", phone: "+15550001001", claimed: true });
  const carla = directory.addPerson({ name: "Carla Mendes", bornOn: "1987-01-09", phone: "+15550001002", claimed: true });
  directory.giveConsent(rafael, "web", "+15550001001");
  const plan = postPublish(directory, [rafael, carla], "Sunday assignment");
  assert.equal(plan.sent.length, 1);
  assert.equal(plan.sent[0]?.toPersonId, rafael);
  assert.match(plan.pending[0] ?? "", /Carla Mendes/);
  assert.equal(directory.textsTo("+15550001002", "ride-notice").length, 0);
  postStop(directory, rafael);
  const afterStop = publishHouseholdNotices(directory, [rafael], "later");
  assert.equal(afterStop.sent.length, 0);
});

it("BL-009 and BL-003 screens stay honest without a coordinator or a driver profile", () => {
  const directory = new Directory({ today: "2026-10-11" });
  assert.equal(noPhoneEntry(directory, false), "Needs coordinator");
  const mateo = directory.addPerson({ name: "Mateo Salazar", bornOn: "2012-10-07", claimed: true });
  const requested = postTeenRequest(directory, mateo, "2026-10-11");
  assert.equal(requested.ok, true);
  const screen = accountScreen(directory, mateo, "2012-10-07");
  assert.deepEqual(screen.mayNot, ["Drive"]);
  const child = directory.addPerson({ name: "Nico Reyes", bornOn: "2011-01-01" });
  const beatriz = directory.addPerson({ name: "Beatriz Reyes", bornOn: "1982-01-01", claimed: true });
  directory.attestParent(beatriz, child);
  postGuardianRemoval(directory, beatriz, child);
  const rows = householdScreen(directory, beatriz, [beatriz], child);
  assert.equal(rows[0]?.parentRecord, "missing fact");
});

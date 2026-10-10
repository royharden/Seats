import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Directory } from "../src/directory.ts";

const thursday = { today: "2026-10-08" };
const sundayWeek = { today: "2026-10-11" };
const afterBirthday = { today: "2026-10-20" };

describe("WP-02 people", () => {
  it("BL-002 A1 claims the spouse Rafael added and sends no ride text before consent", () => {
    const directory = new Directory(thursday);
    const rafael = directory.addPerson({ name: "Rafael Souza", bornOn: "1985-04-02", phone: "+15550001001", claimed: true });
    const added = directory.addSpouse(rafael, { name: "Carla Mendes", phone: "+15550001002", bornOn: "1987-01-09" });
    assert.equal(added.ok, true);
    if (!added.ok) return;
    const code = directory.requestSignInCode("+15550001002");
    assert.equal(code.ok && code.value.personId, null);
    assert.equal(code.ok && code.value.account, "neutral");
    const sent = directory.textsTo("+15550001002", "sign-in-code");
    assert.equal(sent.length, 1);
    const claim = directory.claimWithCode(sent[0]?.body.split(" ")[2] ?? "");
    assert.equal(claim.ok && claim.value, added.value);
    assert.equal(directory.textsTo("+15550001002", "ride-notice").length, 0);
  });

  it("BL-002 A3 refuses a takeover of a claimed adult and still allows a household request", () => {
    const directory = new Directory(thursday);
    const rafael = directory.addPerson({ name: "Rafael Souza", bornOn: "1985-04-02", phone: "+15550001001", claimed: true });
    const carla = directory.addPerson({ name: "Carla Mendes", bornOn: "1987-01-09", phone: "+15550001002", claimed: true });
    const refused = directory.changeOtherAdult(rafael, carla, "phone");
    assert.equal(refused.ok, false);
    if (refused.ok) return;
    assert.match(refused.message, /Carla Mendes/);
    const link = directory.proposeHousehold(rafael, carla, "2026-10-10");
    assert.equal(link.ok, true);
    if (!link.ok) return;
    directory.acceptHousehold(link.value, "2026-10-10");
    const ride = directory.requestForHousehold(rafael, "2026-10-11");
    assert.equal(ride.ok, true);
  });

  it("BL-002 A4 and A5 hide a self-block and do not invent a parent record", () => {
    const directory = new Directory({ today: "2026-10-10" });
    const rafael = directory.addPerson({ name: "Rafael Souza", bornOn: "1985-04-02", claimed: true });
    const carla = directory.addPerson({ name: "Carla Mendes", bornOn: "1987-01-09", claimed: true });
    const lia = directory.addPerson({ name: "Lia Souza", bornOn: "2015-03-01" });
    directory.setSelfBlock(carla, true);
    const link = directory.proposeHousehold(rafael, carla, "2026-10-10");
    if (!link.ok) return;
    directory.acceptHousehold(link.value, "2026-10-10");
    assert.equal(directory.selfBlockVisibleTo(carla, rafael), false);
    assert.equal(directory.selfBlockVisibleTo(carla, carla), true);
    assert.equal(directory.isOwnChild(carla, lia), false);
    assert.equal(directory.snapshot(rafael).texts, "absent");
    assert.equal(directory.snapshot(carla).texts, "absent");
  });

  it("BL-003 A2 accepts an independent teen request and A4 refuses driving", () => {
    const directory = new Directory(sundayWeek);
    const daniela = directory.addPerson({ name: "Daniela Reyes", bornOn: "2011-06-01", claimed: true });
    const requested = directory.requestAsTeen(daniela, "2026-10-11");
    assert.equal(requested.ok, true);
    if (!requested.ok) return;
    assert.equal(requested.value.held, false);
    assert.equal(requested.value.guardianInvitationOffered, true);
    const drive = directory.offerToDrive(daniela);
    assert.equal(drive.ok, false);
    if (drive.ok) return;
    assert.equal(drive.code, "drivers-18");
    assert.equal(directory.hasDriverProfile(daniela), false);
  });

  it("BL-003 G1 ends guardian notices after the 18th birthday", () => {
    const directory = new Directory(afterBirthday);
    const sofia = directory.addPerson({ name: "Sofia Barros", bornOn: "2008-10-20" });
    const lucia = directory.addPerson({ name: "Lucia Barros", bornOn: "1980-02-02", phone: "+15550001008", claimed: true });
    directory.attestParent(lucia, sofia);
    directory.giveConsent(lucia, "web", "+15550001008");
    assert.equal(directory.age(sofia), 18);
    assert.equal(directory.guardianNoticesDue(lucia, sofia), false);
    assert.equal(directory.driverAskAllowed(sofia), false);
  });

  it("BL-004 A3 denies a recycled number and A1 keeps history while dropping old sign-in", () => {
    const directory = new Directory(thursday);
    const helena = directory.addPerson({
      name: "Helena Pinto",
      bornOn: "1990-05-05",
      phone: "+15550002001",
      email: "helena@example.test",
      claimed: true,
    });
    const begun = directory.beginPhoneChange(helena, "+15550002002");
    assert.equal(begun.ok, true);
    if (!begun.ok) return;
    directory.confirmPhoneChange(helena, begun.value);
    assert.equal(directory.snapshot(helena).signInPhone, "+15550002002");
    assert.equal(directory.snapshot(helena).texts, "absent");
    assert.deepEqual(directory.ridesOf(helena), []);
    const recycled = directory.requestSignInCode("+15550002001");
    assert.equal(recycled.ok && recycled.value.personId, null);
    assert.equal(directory.textsTo("+15550002001").length, 0);
  });

  it("BL-006 keeps join-code approval separate from membership and consent", () => {
    const directory = new Directory({ today: "2026-10-07" });
    const ana = directory.addPerson({ name: "Ana Lopez", bornOn: "1994-08-08", phone: "+15550003001", claimed: true });
    const invite = directory.invite(ana, ana);
    const joined = directory.acceptInvitation(invite.token, ana, ["rider"]);
    assert.equal(joined.ok && joined.value.roles.includes("driver"), false);
    assert.equal(directory.snapshot(ana).texts, "absent");
    const marisol = directory.addPerson({ name: "Marisol Vega", bornOn: "1992-02-02", phone: "+15550003002", claimed: true });
    const waiting = directory.submitJoinCode(marisol, "RIVER-JOIN");
    assert.equal(waiting.ok && waiting.value.status, "waiting");
    if (!waiting.ok) return;
    const editor = directory.approveJoin(ana, "assignment-editor", waiting.value.id);
    assert.equal(editor.ok, false);
    const leader = directory.addPerson({ name: "Sam Park", bornOn: "1979-09-09", claimed: true });
    const approved = directory.approveJoin(leader, "super-leader", waiting.value.id);
    assert.equal(approved.ok, true);
    assert.equal(directory.membershipOf(marisol), null);
    const member = directory.confirmJoinConsent(marisol, waiting.value.id);
    assert.equal(member.ok, true);
    assert.equal(directory.snapshot(marisol).texts, "given");
  });

  it("BL-007 keeps a prepared entry pending and refuses an assignment editor", () => {
    const directory = new Directory(thursday);
    const clerk = directory.addPerson({ name: "Brother Alvarez", bornOn: "1975-01-01", claimed: true });
    const priya = directory.addPerson({ name: "Priya", bornOn: "1998-04-04" });
    const editor = directory.addPerson({ name: "Assignment Editor", bornOn: "1970-01-01", claimed: true });
    const refused = directory.prepareEntry(editor, "assignment-editor", priya);
    assert.equal(refused.ok, false);
    const pending = directory.prepareEntry(clerk, "enrollment-coordinator", priya);
    assert.equal(pending.ok && pending.value.status, "pending");
    assert.equal(directory.snapshot(priya).account, "none");
    assert.equal(directory.snapshot(priya).texts, "absent");
    assert.equal(directory.sink.length, 0);
    const accepted = directory.acceptPrepared(priya, false);
    assert.equal(accepted.ok && accepted.value.status, "active");
    assert.equal(directory.snapshot(priya).texts, "absent");
  });

  it("BL-010 stores spoken languages without changing eligibility", () => {
    const directory = new Directory({ today: "2026-10-07" });
    const ana = directory.addPerson({ name: "Ana Lopez", bornOn: "1994-08-08", claimed: true });
    const other = directory.addPerson({ name: "Rosa", bornOn: "1994-08-08", claimed: true });
    directory.saveLanguages(ana, "es", [{ language: "en", level: "fluent" }, { language: "pt", level: "little" }]);
    directory.saveLanguages(other, "es", [{ language: "en", level: "fluent" }]);
    assert.equal(directory.eligibilityKey(ana), directory.eligibilityKey(other));
    assert.equal(directory.messageLanguageChoices("fr"), "pick-one");
    const rosa = directory.addPerson({ name: "No Language", bornOn: "1991-01-01", claimed: true });
    directory.saveLanguages(rosa, null, []);
    const noText = directory.queueRecap(rosa, "2026-10-11");
    assert.equal(noText.ok, false);
    assert.equal(directory.textsTo("+15550000000", "ride-notice").length, 0);
  });

  it("BL-006 G1 gives a revoked invitation one neutral answer", () => {
    const directory = new Directory({ today: "2026-10-07" });
    const inviter = directory.addPerson({ name: "Sam Park", bornOn: "1979-09-09", claimed: true });
    const invite = directory.invite(inviter, null);
    directory.revokeInvitation(invite.token, inviter);
    const opened = directory.openInvitation(invite.token);
    assert.equal(opened.ok, false);
    if (opened.ok) return;
    assert.equal(opened.message, "This link is no longer usable.");
    assert.equal(opened.message.includes("Sam"), false);
  });

  it("BL-001 A4 uses one reply for an existing number, a new signup, and a recycled number", () => {
    const directory = new Directory({ today: "2026-10-09" });
    const irene = directory.addPerson({ name: "Irene Castillo", bornOn: "1988-01-01", phone: "+15550004001", claimed: true });
    directory.beginPhoneChange(irene, "+15550004002");
    const change = directory.sink.find((event) => event.toPhone === "+15550004002");
    assert.ok(change);
    directory.confirmPhoneChange(irene, change.body.split(" ")[1] ?? "");
    const existing = directory.requestSignInCode("+15550004002");
    const stranger = directory.requestSignInCode("+15550004999");
    const recycled = directory.requestSignInCode("+15550004001");
    assert.deepEqual(existing, stranger);
    assert.deepEqual(stranger, recycled);
    const signInBodies = (phone: string) => directory.textsTo(phone, "sign-in-code").filter((event) => event.body.startsWith("Sign-in code"));
    assert.equal(signInBodies("+15550004002").length, 1);
    assert.equal(signInBodies("+15550004999").length, 0);
    assert.equal(signInBodies("+15550004001").length, 0);
    const started = directory.beginSignUp({ name: "New Member", bornOn: "1999-02-02", phone: "+15550004008" });
    const taken = directory.beginSignUp({ name: "Other Name", bornOn: "1991-02-02", phone: "+15550004002" });
    assert.deepEqual(started, taken);
    const sent = directory.textsTo("+15550004008", "sign-in-code");
    assert.equal(sent.length, 1);
    const claim = directory.claimWithCode(sent[0]?.body.split(" ")[2] ?? "");
    assert.equal(claim.ok, true);
    if (!claim.ok) return;
    assert.notEqual(claim.value, irene);
    assert.equal(directory.snapshot(irene).signInPhone, "+15550004002");
  });

  it("rule.own_answer keeps an adult's own answer and the first requesting adult for a child", () => {
    const directory = new Directory({ today: "2026-10-10" });
    const rafael = directory.addPerson({ name: "Rafael Souza", bornOn: "1985-04-02", claimed: true });
    const carla = directory.addPerson({ name: "Carla Mendes", bornOn: "1987-01-09", claimed: true });
    const lia = directory.addPerson({ name: "Lia Souza", bornOn: "2015-03-01" });
    const sam = directory.addPerson({ name: "Sam Park", bornOn: "1979-09-09", claimed: true });
    const link = directory.proposeHousehold(rafael, carla, "2026-10-10");
    if (!link.ok) return;
    directory.acceptHousehold(link.value, "2026-10-10");
    directory.attestParent(rafael, lia);
    const aboutCarla = directory.answerForSeat(rafael, carla, "2026-10-11", true);
    assert.equal(aboutCarla.ok && aboutCarla.value.coming, true);
    const carlaOwn = directory.answerForSeat(carla, carla, "2026-10-11", false);
    assert.equal(carlaOwn.ok && carlaOwn.value.basis, "own");
    assert.equal(carlaOwn.ok && carlaOwn.value.coming, false);
    const again = directory.answerForSeat(rafael, carla, "2026-10-11", true);
    assert.equal(again.ok && again.value.by, carla);
    assert.equal(again.ok && again.value.coming, false);
    const liaRide = directory.answerForSeat(rafael, lia, "2026-10-11", true);
    assert.equal(liaRide.ok && liaRide.value.by, rafael);
    const carlaLia = directory.answerForSeat(carla, lia, "2026-10-11", false);
    assert.equal(carlaLia.ok && carlaLia.value.by, rafael);
    assert.equal(carlaLia.ok && carlaLia.value.coming, true);
    assert.equal(directory.isOwnChild(carla, lia), false);
    const stranger = directory.answerForSeat(sam, carla, "2026-10-11", true);
    assert.equal(stranger.ok, false);
  });

  it("BL-009 lets only the enrollment coordinator record a named contact", () => {
    const directory = new Directory(thursday);
    const neighbor = directory.addPerson({ name: "Neighbor", bornOn: "1980-01-01", phone: "+15550005001", claimed: true });
    const nolan = directory.addPerson({ name: "Sister Nolan", bornOn: "1978-01-01", claimed: true });
    const hale = directory.addPerson({ name: "Dorothy Hale", bornOn: "1948-01-01" });
    const refused = directory.recordNoPhoneArrangement(neighbor, "neighbor", hale, "Sunday meeting", "her daughter");
    assert.equal(refused.ok, false);
    directory.coordinatorSeat = nolan;
    const recorded = directory.recordNoPhoneArrangement(nolan, "enrollment-coordinator", hale, "Sunday meeting", "her daughter");
    assert.equal(recorded.ok, true);
    if (!recorded.ok) return;
    assert.equal(recorded.value.contactName, "her daughter");
    assert.equal(recorded.value.active, true);
    assert.equal(directory.snapshot(hale).signInPhone, null);
    assert.equal(directory.snapshot(hale).texts, "absent");
    assert.equal(directory.textsTo(directory.snapshot(neighbor).signInPhone ?? "", "ride-notice").length, 0);
    assert.equal(directory.sink.some((event) => event.toPersonId === hale), false);
  });

  it("BL-002 G1 and BL-011 G2 end access when a household or guardian link is removed", () => {
    const directory = new Directory(sundayWeek);
    const dana = directory.addPerson({ name: "Dana", bornOn: "1986-01-01", claimed: true });
    const ella = directory.addPerson({ name: "Ella", bornOn: "2016-01-01" });
    directory.attestParent(dana, ella);
    assert.equal(directory.isOwnChild(dana, ella), true);
    directory.removeGuardian(dana, ella);
    assert.equal(directory.isOwnChild(dana, ella), false);
    assert.equal(directory.guardianNoticesDue(dana, ella), false);
    const paul = directory.addPerson({ name: "Paul", bornOn: "1984-01-01", claimed: true });
    const link = directory.proposeHousehold(dana, paul, "2026-10-11");
    if (!link.ok) return;
    directory.acceptHousehold(link.value, "2026-10-11");
    directory.leaveHousehold(paul);
    assert.equal(directory.canAccessFormerPartner(paul, dana), false);
  });
});

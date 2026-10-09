/**
 * WP-02 people, contact, and consent decisions.
 * Schema, lockfile, and app bootstrap stay with the shared-file owner (D1).
 * This module is the in-memory rule set those surfaces call.
 */

export type IsoDate = string;
export type PersonId = string;
export type MessageLanguage = "en" | "es" | "pt-BR";
export type SpokenLevel = "fluent" | "little";
export type Seat =
  | "member"
  | "super-leader"
  | "enrollment-coordinator"
  | "assignment-editor"
  | "neighbor"
  | "companionship";

export interface Clock {
  today: IsoDate;
}

export interface SinkEvent {
  kind: "sign-in-code" | "ride-notice" | "consent-prompt" | "opt-out-notice" | "session-notice";
  toPhone: string | null;
  toPersonId: PersonId | null;
  recipientName: string | null;
  body: string;
}

export type Failure = { ok: false; code: string; message: string };
export type Success<T> = { ok: true; value: T };
export type Result<T> = Success<T> | Failure;

/** BL-001 A4. The caller sees the same reply for an existing account, a new signup, and an unknown number. */
export interface NeutralReply {
  account: "neutral";
  personId: null;
  message: "If this number can sign in, the code is on its way.";
}

export function fail(code: string, message: string): Failure {
  return { ok: false, code, message };
}

export function ageOn(bornOn: IsoDate, today: IsoDate): number {
  const born = new Date(`${bornOn}T00:00:00Z`);
  const on = new Date(`${today}T00:00:00Z`);
  let years = on.getUTCFullYear() - born.getUTCFullYear();
  const monthDay = (on.getUTCMonth() - born.getUTCMonth()) * 32 + (on.getUTCDate() - born.getUTCDate());
  if (monthDay < 0) years -= 1;
  return years;
}

interface Person {
  id: PersonId;
  name: string;
  bornOn: IsoDate;
  sex: "female" | "male" | "unspecified";
  account: "none" | "claimed";
  email: string | null;
  signInPhone: string | null;
  pendingPhone: string | null;
  retiredPhones: string[];
  messageLanguage: MessageLanguage | null;
  spoken: { language: string; level: SpokenLevel }[];
  texts: "absent" | "given" | "stopped";
  consentNumber: string | null;
  consentRoute: "web" | "reply-yes" | "verbal" | null;
  consentRecorderId: PersonId | null;
  householdNotices: boolean;
  guardianNotices: boolean;
  selfBlock: boolean;
  driverProfile: boolean;
  licenseAttested: boolean;
  vehicleDeclared: boolean;
}

interface Household {
  id: string;
  startedOn: IsoDate;
  adultIds: PersonId[];
}

interface GuardianLink {
  adultId: PersonId;
  minorId: PersonId;
  status: "accepted" | "removed";
  endedOn: IsoDate | null;
}

interface Membership {
  personId: PersonId;
  tenantId: string;
  status: "active" | "pending" | "set-aside";
  roles: Array<"rider" | "driver">;
  preparerId: PersonId | null;
}

interface Invitation {
  token: string;
  tenantId: string;
  inviterId: PersonId;
  personId: PersonId | null;
  status: "open" | "revoked" | "consumed";
  expiresOn: IsoDate;
}

interface JoinRequest {
  id: string;
  personId: PersonId;
  tenantId: string;
  status: "waiting" | "approved";
}

interface RideRequest {
  id: string;
  personId: PersonId;
  occurrence: IsoDate;
  status: "accepted" | "held";
  requesterId: PersonId;
}

interface Arrangement {
  id: string;
  personId: PersonId;
  recorderId: PersonId;
  legs: string;
  contactName: string;
  active: boolean;
}

interface Commitment {
  id: string;
  occurrence: IsoDate;
  personId: PersonId;
  language: MessageLanguage;
  state: "queued" | "delivered";
}

interface SeatAnswer {
  occurrence: IsoDate;
  subjectId: PersonId;
  coming: boolean;
  by: PersonId;
  basis: "own" | "requesting-adult";
}

const NEUTRAL_LINK = "This link is no longer usable.";
const COORDINATION_NOTICE =
  "This attestation is your own statement. Seats only coordinates rides. It does not verify, screen, or call anyone a safe driver.";

export class Directory {
  private seq = 1;
  private people = new Map<PersonId, Person>();
  private households: Household[] = [];
  private guardians: GuardianLink[] = [];
  private memberships: Membership[] = [];
  private invitations: Invitation[] = [];
  private joins: JoinRequest[] = [];
  private rides: RideRequest[] = [];
  private arrangements: Arrangement[] = [];
  private commitments: Commitment[] = [];
  private answers: SeatAnswer[] = [];
  private codes = new Map<string, { personId: PersonId | null; phone: string }>();
  private sessions = new Map<string, PersonId | null>();
  private joinAttempts = new Map<string, number>();
  readonly sink: SinkEvent[] = [];
  coordinatorSeat: PersonId | null = null;
  readonly leaderItems: string[] = [];

  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  private next(prefix: string): string {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }

  private person(id: PersonId): Person {
    const found = this.people.get(id);
    if (!found) throw new Error(`missing person ${id}`);
    return found;
  }

  today(): IsoDate {
    return this.clock.today;
  }

  age(id: PersonId): number {
    return ageOn(this.person(id).bornOn, this.clock.today);
  }

  addPerson(input: {
    name: string;
    bornOn: IsoDate;
    sex?: Person["sex"];
    phone?: string | null;
    email?: string | null;
    claimed?: boolean;
  }): PersonId {
    const id = this.next("person");
    this.people.set(id, {
      id,
      name: input.name,
      bornOn: input.bornOn,
      sex: input.sex ?? "unspecified",
      account: input.claimed ? "claimed" : "none",
      email: input.email ?? null,
      signInPhone: input.phone ?? null,
      pendingPhone: null,
      retiredPhones: [],
      messageLanguage: null,
      spoken: [],
      texts: "absent",
      consentNumber: null,
      consentRoute: null,
      consentRecorderId: null,
      householdNotices: true,
      guardianNotices: true,
      selfBlock: false,
      driverProfile: false,
      licenseAttested: false,
      vehicleDeclared: false,
    });
    return id;
  }

  snapshot(id: PersonId): Readonly<Person> {
    return { ...this.person(id), retiredPhones: [...this.person(id).retiredPhones], spoken: [...this.person(id).spoken] };
  }

  textsTo(phone: string, kind?: SinkEvent["kind"]): SinkEvent[] {
    return this.sink.filter((event) => event.toPhone === phone && (kind === undefined || event.kind === kind));
  }

  private push(event: SinkEvent): void {
    this.sink.push(event);
  }

  /** BL-002 A1. Adding a spouse creates that person and copies no consent. */
  addSpouse(actorId: PersonId, input: { name: string; phone: string; bornOn: IsoDate }): Result<PersonId> {
    const existing = this.findLivePhone(input.phone);
    if (existing) return fail("phone-in-use", "That sign-in number already belongs to an account.");
    const id = this.addPerson({ name: input.name, bornOn: input.bornOn, phone: input.phone });
    return { ok: true, value: id };
  }

  /** BL-001 A4 / BL-004 A3. The reply never says whether the number has an account. A code is texted only to a live sign-in number. */
  requestSignInCode(phone: string): Result<NeutralReply> {
    const live = this.findLivePhone(phone);
    if (live) this.issueSignInCode(live, phone);
    return this.neutralReply();
  }

  /** A number the person is signing up with can receive a code. An existing or retired number does not open the old account or change the reply. */
  beginSignUp(input: { name: string; bornOn: IsoDate; phone: string }): Result<NeutralReply> {
    if (!this.findLivePhone(input.phone) && !this.retiredOwner(input.phone)) {
      const id = this.addPerson({ name: input.name, bornOn: input.bornOn, phone: input.phone });
      this.issueSignInCode(this.person(id), input.phone);
    }
    return this.neutralReply();
  }

  claimWithCode(code: string): Result<PersonId> {
    const pending = this.codes.get(code);
    if (!pending?.personId) return fail("neutral", "No account is available for that code.");
    const person = this.person(pending.personId);
    person.account = "claimed";
    person.signInPhone = pending.phone;
    this.codes.delete(code);
    return { ok: true, value: person.id };
  }

  /** BL-002 A3. A claimed adult's phone, consent, and preferences are their own. */
  changeOtherAdult(actorId: PersonId, targetId: PersonId, field: "phone" | "consent" | "preferences"): Result<never> {
    const target = this.person(targetId);
    if (target.account === "claimed" && actorId !== targetId) {
      return fail("refused", `${target.name}'s ${field} can only be changed by ${target.name}.`);
    }
    return fail("refused", "That change is refused.");
  }

  /**
   * rule.own_answer. An adult's own answer wins. A child under 14 follows the first adult who requested.
   * A 14-to-17-year-old can answer for their own seat.
   */
  answerForSeat(
    actorId: PersonId,
    subjectId: PersonId,
    occurrence: IsoDate,
    coming: boolean,
  ): Result<{ coming: boolean; by: PersonId; basis: SeatAnswer["basis"] }> {
    if (!this.mayAnswerFor(actorId, subjectId)) {
      return fail("refused", "That seat follows the person's own answer, or the adult who requested.");
    }
    const current = this.answers.find((item) => item.subjectId === subjectId && item.occurrence === occurrence);
    if (actorId === subjectId) {
      const stored = this.upsertAnswer({ occurrence, subjectId, coming, by: actorId, basis: "own" });
      return { ok: true, value: { coming: stored.coming, by: stored.by, basis: stored.basis } };
    }
    if (current?.basis === "own") {
      return { ok: true, value: { coming: current.coming, by: current.by, basis: "own" } };
    }
    if (this.age(subjectId) < 14 && current && current.by !== actorId) {
      return { ok: true, value: { coming: current.coming, by: current.by, basis: "requesting-adult" } };
    }
    const stored = this.upsertAnswer({ occurrence, subjectId, coming, by: actorId, basis: "requesting-adult" });
    return { ok: true, value: { coming: stored.coming, by: stored.by, basis: stored.basis } };
  }

  requestForHousehold(actorId: PersonId, occurrence: IsoDate): Result<RideRequest> {
    const household = this.householdOf(actorId);
    if (!household) return fail("no-household", "No household is linked.");
    const ride: RideRequest = {
      id: this.next("ride"),
      personId: actorId,
      occurrence,
      status: "accepted",
      requesterId: actorId,
    };
    this.rides.push(ride);
    return { ok: true, value: ride };
  }

  proposeHousehold(a: PersonId, b: PersonId, startedOn: IsoDate): Result<string> {
    const id = this.next("link");
    this.invitations.push({
      token: id,
      tenantId: "riverside",
      inviterId: a,
      personId: b,
      status: "open",
      expiresOn: "2026-12-31",
    });
    return { ok: true, value: id };
  }

  /** BL-002 A4. Household formation keeps logins, consent, Sunday confirmations, and hidden self-blocks. */
  acceptHousehold(token: string, startedOn: IsoDate): Result<Household> {
    const link = this.invitations.find((item) => item.token === token && item.status === "open");
    if (!link?.personId) return fail("unusable", NEUTRAL_LINK);
    link.status = "consumed";
    const household: Household = {
      id: this.next("household"),
      startedOn,
      adultIds: [link.inviterId, link.personId],
    };
    this.households.push(household);
    return { ok: true, value: household };
  }

  setSelfBlock(id: PersonId, on: boolean): void {
    this.person(id).selfBlock = on;
  }

  selfBlockVisibleTo(ownerId: PersonId, viewerId: PersonId): boolean {
    return ownerId === viewerId && this.person(ownerId).selfBlock;
  }

  /** BL-002 G1. Separation keeps accounts and drops the former partner's access. */
  leaveHousehold(leaverId: PersonId): Result<{ reconfirm: PersonId[] }> {
    const household = this.householdOf(leaverId);
    if (!household) return fail("no-household", "No household is linked.");
    household.adultIds = household.adultIds.filter((id) => id !== leaverId);
    const shared = this.rides.filter((ride) => household.adultIds.includes(ride.personId) || ride.personId === leaverId);
    for (const ride of shared) ride.status = "held";
    return { ok: true, value: { reconfirm: [leaverId, ...household.adultIds] } };
  }

  canAccessFormerPartner(viewerId: PersonId, otherId: PersonId): boolean {
    const household = this.households.find((item) => item.adultIds.includes(viewerId) && item.adultIds.includes(otherId));
    return Boolean(household);
  }

  /** BL-011 A3/A5. A parent record exists only when the holder and the other adult both accept. */
  proposeGuardian(holderId: PersonId, adultId: PersonId, minorId: PersonId): Result<string> {
    if (holderId !== adultId && !this.guardians.some((link) => link.adultId === holderId && link.minorId === minorId && link.status === "accepted")) {
      return fail("missing-fact", "parent record");
    }
    const token = this.next("guardian");
    this.invitations.push({
      token,
      tenantId: "riverside",
      inviterId: holderId,
      personId: adultId,
      status: "open",
      expiresOn: "2026-12-31",
    });
    return { ok: true, value: token };
  }

  acceptGuardian(token: string, minorId: PersonId): Result<GuardianLink> {
    const invite = this.invitations.find((item) => item.token === token && item.status === "open");
    if (!invite?.personId) return fail("unusable", NEUTRAL_LINK);
    invite.status = "consumed";
    const link: GuardianLink = { adultId: invite.personId, minorId, status: "accepted", endedOn: null };
    this.guardians.push(link);
    return { ok: true, value: link };
  }

  attestParent(adultId: PersonId, minorId: PersonId): GuardianLink {
    const link: GuardianLink = { adultId, minorId, status: "accepted", endedOn: null };
    this.guardians.push(link);
    return link;
  }

  isOwnChild(adultId: PersonId, minorId: PersonId): boolean {
    if (this.age(minorId) >= 18) return false;
    return this.guardians.some((link) => link.adultId === adultId && link.minorId === minorId && link.status === "accepted" && link.endedOn === null);
  }

  /** BL-011 G2 / BL-003 G1. Removal and an 18th birthday end access immediately. */
  removeGuardian(adultId: PersonId, minorId: PersonId): void {
    for (const link of this.guardians) {
      if (link.adultId === adultId && link.minorId === minorId && link.status === "accepted") {
        link.status = "removed";
        link.endedOn = this.clock.today;
      }
    }
    this.person(adultId).guardianNotices = false;
  }

  guardianNoticesDue(adultId: PersonId, minorId: PersonId): boolean {
    if (this.age(minorId) >= 18) return false;
    const link = this.guardians.find((item) => item.adultId === adultId && item.minorId === minorId && item.status === "accepted");
    return Boolean(link) && this.person(adultId).guardianNotices && this.person(adultId).texts === "given";
  }

  /** BL-003 A2. A 14-to-17-year-old request is not held for a guardian link. */
  requestAsTeen(personId: PersonId, occurrence: IsoDate): Result<{ held: false; guardianInvitationOffered: boolean }> {
    const age = this.age(personId);
    if (age < 14 || age > 17) return fail("age", "That account path is not open.");
    this.rides.push({
      id: this.next("ride"),
      personId,
      occurrence,
      status: "accepted",
      requesterId: personId,
    });
    const linked = this.guardians.some((link) => link.minorId === personId && link.status === "accepted");
    return { ok: true, value: { held: false, guardianInvitationOffered: !linked } };
  }

  offerToDrive(personId: PersonId): Result<never> {
    if (this.age(personId) < 18) {
      return fail("drivers-18", "Drivers must be 18 or older.");
    }
    this.person(personId).driverProfile = true;
    return fail("vehicle-details", "A driver ask waits for a license attestation and vehicle details.");
  }

  attestLicense(personId: PersonId): void {
    this.person(personId).licenseAttested = true;
  }

  driverAskAllowed(personId: PersonId): boolean {
    const person = this.person(personId);
    return this.age(personId) >= 18 && person.licenseAttested && person.vehicleDeclared;
  }

  hasDriverProfile(personId: PersonId): boolean {
    return this.person(personId).driverProfile;
  }

  /** BL-003 A6. Under 14 sees an invite path and no login. */
  signInOptions(bornOn: IsoDate): { login: boolean; invite: boolean } {
    const years = ageOn(bornOn, this.clock.today);
    if (years < 14) return { login: false, invite: true };
    return { login: true, invite: true };
  }

  teenHome(personId: PersonId): { may: string[]; mayNot: string[] } {
    return {
      may: ["Request rides under the policy rows"],
      mayNot: this.age(personId) < 18 ? ["Drive"] : [],
    };
  }

  /** BL-004 A1/A2. The old number stays until the new one is verified. Consent does not carry. */
  beginPhoneChange(personId: PersonId, phone: string): Result<string> {
    if (this.findLivePhone(phone)) return fail("phone-in-use", "That sign-in number already belongs to an account.");
    const person = this.person(personId);
    person.pendingPhone = phone;
    const code = this.next("code");
    this.codes.set(code, { personId, phone });
    this.push({
      kind: "sign-in-code",
      toPhone: phone,
      toPersonId: personId,
      recipientName: person.name,
      body: `Verify ${code} for ${person.name}`,
    });
    return { ok: true, value: code };
  }

  confirmPhoneChange(personId: PersonId, code: string): Result<PersonId> {
    const pending = this.codes.get(code);
    const person = this.person(personId);
    if (!pending || pending.personId !== personId || pending.phone !== person.pendingPhone) {
      return fail("not-verified", "The new number is not verified.");
    }
    if (person.signInPhone) person.retiredPhones.push(person.signInPhone);
    person.signInPhone = pending.phone;
    person.pendingPhone = null;
    person.texts = "absent";
    person.consentNumber = null;
    person.consentRoute = null;
    this.codes.delete(code);
    this.push({
      kind: "session-notice",
      toPhone: person.signInPhone,
      toPersonId: personId,
      recipientName: person.name,
      body: "Your other sessions were signed out after a number change.",
    });
    return { ok: true, value: personId };
  }

  abandonPhoneChange(personId: PersonId): void {
    this.person(personId).pendingPhone = null;
  }

  /** BL-005. Ride notices require consent on the current number. */
  giveConsent(personId: PersonId, route: Person["consentRoute"], number: string | null = null): Result<PersonId> {
    const person = this.person(personId);
    if (person.texts === "stopped" && route === "verbal") {
      return fail("stopped", "A person who texted STOP cannot have verbal consent recorded.");
    }
    const bound = number ?? person.signInPhone;
    if (!bound) return fail("no-number", "Consent needs the number it applies to.");
    person.texts = "given";
    person.consentRoute = route;
    person.consentNumber = bound;
    person.consentRecorderId = route === "verbal" ? person.consentRecorderId : personId;
    return { ok: true, value: personId };
  }

  recordVerbalOk(recorderId: PersonId, personId: PersonId, number: string): Result<"opt-out-notice"> {
    const person = this.person(personId);
    if (person.texts === "stopped") return fail("stopped", "Recording is refused after STOP.");
    person.consentRecorderId = recorderId;
    person.consentRoute = "verbal";
    person.texts = "given";
    person.consentNumber = number;
    this.push({
      kind: "opt-out-notice",
      toPhone: number,
      toPersonId: personId,
      recipientName: person.name,
      body: `Opt-out notice only, recorded by ${this.person(recorderId).name}.`,
    });
    return { ok: true, value: "opt-out-notice" };
  }

  disputeVerbal(personId: PersonId): void {
    const person = this.person(personId);
    person.texts = "stopped";
  }

  stopTexts(personId: PersonId): void {
    this.person(personId).texts = "stopped";
  }

  muteHouseholdNotices(personId: PersonId): void {
    this.person(personId).householdNotices = false;
  }

  muteGuardianNotices(personId: PersonId): void {
    this.person(personId).guardianNotices = false;
  }

  publishAssignment(personIds: PersonId[], body: string, channel: "own" | "household" = "own"): SinkEvent[] {
    const sent: SinkEvent[] = [];
    for (const id of personIds) {
      const person = this.person(id);
      if (channel === "household" && !person.householdNotices) continue;
      if (person.texts !== "given" || !person.signInPhone || person.consentNumber !== person.signInPhone) {
        continue;
      }
      const event: SinkEvent = {
        kind: "ride-notice",
        toPhone: person.signInPhone,
        toPersonId: id,
        recipientName: person.name,
        body: `${body} (${person.messageLanguage ?? "language-needed"})`,
      };
      this.push(event);
      sent.push(event);
    }
    return sent;
  }

  /** BL-005 A3. No consent text until the person texts first or opens the link. */
  inboundYes(personId: PersonId, phone: string): Result<PersonId> {
    this.push({
      kind: "consent-prompt",
      toPhone: phone,
      toPersonId: personId,
      recipientName: this.person(personId).name,
      body: "Reply YES to agree to ride texts.",
    });
    return this.giveConsent(personId, "reply-yes", phone);
  }

  /** BL-006. Invitation acceptance creates only the chosen roles. */
  invite(inviterId: PersonId, personId: PersonId | null, tenantId = "riverside"): Invitation {
    const invite: Invitation = {
      token: this.next("invite"),
      tenantId,
      inviterId,
      personId,
      status: "open",
      expiresOn: "2026-12-31",
    };
    this.invitations.push(invite);
    return invite;
  }

  openInvitation(token: string): Result<Invitation> {
    const invite = this.invitations.find((item) => item.token === token);
    if (!invite || invite.status !== "open" || invite.expiresOn < this.clock.today) return fail("unusable", NEUTRAL_LINK);
    return { ok: true, value: invite };
  }

  acceptInvitation(token: string, personId: PersonId, roles: Array<"rider" | "driver">): Result<Membership> {
    const opened = this.openInvitation(token);
    if (!opened.ok) return opened;
    opened.value.status = "consumed";
    const membership: Membership = {
      personId,
      tenantId: opened.value.tenantId,
      status: "active",
      roles: [...roles],
      preparerId: null,
    };
    this.memberships.push(membership);
    if (roles.includes("driver")) this.person(personId).licenseAttested = false;
    return { ok: true, value: membership };
  }

  revokeInvitation(token: string, inviterId: PersonId): Result<string> {
    const invite = this.invitations.find((item) => item.token === token);
    if (!invite || invite.inviterId !== inviterId) return fail("unusable", NEUTRAL_LINK);
    invite.status = "revoked";
    for (const membership of this.memberships) {
      if (membership.status === "pending" && membership.tenantId === invite.tenantId) membership.status = "set-aside";
    }
    return { ok: true, value: NEUTRAL_LINK };
  }

  submitJoinCode(personId: PersonId, code: string, tenantId = "riverside"): Result<JoinRequest> {
    const attempts = (this.joinAttempts.get(code) ?? 0) + 1;
    this.joinAttempts.set(code, attempts);
    if (attempts > 30) return fail("rate-limited", "That join code is receiving too many requests.");
    const request: JoinRequest = { id: this.next("join"), personId, tenantId, status: "waiting" };
    this.joins.push(request);
    return { ok: true, value: request };
  }

  approveJoin(actorId: PersonId, seat: Seat, requestId: string): Result<JoinRequest> {
    if (seat !== "super-leader") return fail("refused", "Only a super-leader can approve a join code.");
    const request = this.joins.find((item) => item.id === requestId);
    if (!request) return fail("missing", "That join request does not exist.");
    request.status = "approved";
    return { ok: true, value: request };
  }

  /** Membership starts only after the person consents. Approval alone does not join them. */
  confirmJoinConsent(personId: PersonId, requestId: string): Result<Membership> {
    const request = this.joins.find((item) => item.id === requestId && item.personId === personId);
    if (!request || request.status !== "approved") return fail("waiting", "Waiting for approval");
    const consent = this.giveConsent(personId, "web", this.person(personId).signInPhone);
    if (!consent.ok) return consent;
    const membership: Membership = {
      personId,
      tenantId: request.tenantId,
      status: "active",
      roles: ["rider"],
      preparerId: null,
    };
    this.memberships.push(membership);
    return { ok: true, value: membership };
  }

  coordinationNotice(): string {
    return COORDINATION_NOTICE;
  }

  /** BL-007. A prepared entry is not an account, consent, or request. */
  prepareEntry(preparerId: PersonId, seat: Seat, personId: PersonId, tenantId = "riverside"): Result<Membership> {
    if (seat !== "enrollment-coordinator") {
      return fail("refused", "Ask an enrollment coordinator. An assignment editor cannot create membership or consent.");
    }
    const membership: Membership = { personId, tenantId, status: "pending", roles: [], preparerId };
    this.memberships.push(membership);
    return { ok: true, value: membership };
  }

  acceptPrepared(personId: PersonId, consent: boolean): Result<Membership> {
    const membership = this.memberships.find((item) => item.personId === personId && item.status === "pending");
    if (!membership) return fail("missing", "No pending entry exists.");
    membership.status = "active";
    membership.preparerId = membership.preparerId;
    if (consent && this.person(personId).signInPhone) {
      this.giveConsent(personId, "web", this.person(personId).signInPhone);
    }
    return { ok: true, value: membership };
  }

  /** BL-009. No-phone enrollment never invents a sign-in code or text consent. */
  noPhoneHelp(): { signInCode: false; text: string } {
    return {
      signInCode: false,
      text: "An enrollment coordinator can set up a standing ride. Seats has no call center.",
    };
  }

  recordNoPhoneArrangement(actorId: PersonId, seat: Seat, personId: PersonId, legs: string, contactName: string): Result<Arrangement> {
    if (seat === "neighbor") return fail("refused", "A shared phone or a neighbor's help does not grant this record.");
    if (seat !== "enrollment-coordinator" || this.coordinatorSeat !== actorId) {
      this.leaderItems.push("Needs coordinator");
      return fail("needs-coordinator", "Needs coordinator");
    }
    const arrangement: Arrangement = {
      id: this.next("arrangement"),
      personId,
      recorderId: actorId,
      legs,
      contactName,
      active: true,
    };
    this.arrangements.push(arrangement);
    return { ok: true, value: arrangement };
  }

  /** BL-010. Spoken languages are stored and do not change eligibility. */
  saveLanguages(personId: PersonId, message: MessageLanguage | null, spoken: Person["spoken"]): Result<PersonId> {
    const person = this.person(personId);
    person.messageLanguage = message;
    person.spoken = spoken;
    return { ok: true, value: personId };
  }

  messageLanguageChoices(preferred: string): MessageLanguage[] | "pick-one" {
    if (preferred === "en" || preferred === "es" || preferred === "pt-BR") return [preferred];
    return "pick-one";
  }

  eligibilityKey(personId: PersonId): string {
    const person = this.person(personId);
    return `${person.licenseAttested ? "license" : "no-license"}`;
  }

  queueRecap(personId: PersonId, occurrence: IsoDate): Result<Commitment> {
    const person = this.person(personId);
    if (!person.messageLanguage) return fail("language-needed", "Pick English, Spanish, or Brazilian Portuguese.");
    const commitment: Commitment = {
      id: this.next("commitment"),
      occurrence,
      personId,
      language: person.messageLanguage,
      state: "queued",
    };
    this.commitments.push(commitment);
    return { ok: true, value: commitment };
  }

  changeQueuedLanguage(personId: PersonId, language: MessageLanguage): Commitment[] {
    this.person(personId).messageLanguage = language;
    return this.commitments.filter((item) => item.personId === personId && item.state === "queued").map((item) => {
      item.language = language;
      return item;
    });
  }

  markDelivered(commitmentId: string): void {
    const commitment = this.commitments.find((item) => item.id === commitmentId);
    if (commitment) commitment.state = "delivered";
  }

  private neutralReply(): Result<NeutralReply> {
    return {
      ok: true,
      value: { account: "neutral", personId: null, message: "If this number can sign in, the code is on its way." },
    };
  }

  private issueSignInCode(person: Person, phone: string): void {
    const code = this.next("code");
    this.codes.set(code, { personId: person.id, phone });
    this.push({
      kind: "sign-in-code",
      toPhone: phone,
      toPersonId: person.id,
      recipientName: person.name,
      body: `Sign-in code ${code} for ${person.name}`,
    });
  }

  private retiredOwner(phone: string): Person | null {
    for (const person of this.people.values()) {
      if (person.retiredPhones.includes(phone)) return person;
    }
    return null;
  }

  private mayAnswerFor(actorId: PersonId, subjectId: PersonId): boolean {
    if (actorId === subjectId) return this.age(subjectId) >= 14;
    if (this.age(subjectId) >= 18) {
      const household = this.householdOf(actorId);
      return Boolean(household && household.adultIds.includes(subjectId));
    }
    if (this.isOwnChild(actorId, subjectId)) return true;
    const household = this.householdOf(actorId);
    if (!household) return false;
    return household.adultIds.some((adultId) => this.isOwnChild(adultId, subjectId));
  }

  private upsertAnswer(next: SeatAnswer): SeatAnswer {
    const index = this.answers.findIndex((item) => item.subjectId === next.subjectId && item.occurrence === next.occurrence);
    if (index >= 0) this.answers[index] = next;
    else this.answers.push(next);
    return next;
  }

  private findLivePhone(phone: string): Person | null {
    for (const person of this.people.values()) {
      if (person.signInPhone === phone) return person;
    }
    return null;
  }

  private householdOf(personId: PersonId): Household | null {
    return this.households.find((item) => item.adultIds.includes(personId)) ?? null;
  }

  membershipOf(personId: PersonId): Membership | null {
    return this.memberships.find((item) => item.personId === personId) ?? null;
  }

  ridesOf(personId: PersonId): RideRequest[] {
    return this.rides.filter((ride) => ride.personId === personId);
  }
}

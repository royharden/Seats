/**
 * Named placeholder interfaces (standing-orders addition 002, restated in 005).
 *
 * Supply needs facts owned by packages that are not integrated into this branch yet.
 * Each interface below is the contract supply calls; each implementation here is a
 * PLACEHOLDER backed by fixture data. A placeholder never satisfies a required check.
 */

export type Language = "en" | "es" | "pt-BR";
export type RestraintNeed = "none" | "booster" | "car_seat" | "infant_seat";

/** What supply reads about a person. Owned by WP-02 (people, households, guardians). */
export interface PersonFacts {
  personId: string;
  householdId: string;
  /** ISO date. Age is computed on the occurrence's Sunday. */
  birthDate: string;
  /** Set from a record or roster; no override exists (BL-012 G3). */
  fullTimeMissionary: boolean;
  /** null until the person picks one (BL-014 A1). */
  messageLanguage: Language | null;
  /** null is a missing fact, never assumed (policy.unknown_facts). Adults are "none". */
  restraintNeed: RestraintNeed | null;
}

/** PLACEHOLDER(WP-02 people store). Replace with D14's real store once integrated. */
export interface PeopleDirectory {
  person(tenantId: string, personId: string): Promise<PersonFacts | null>;
  /** Increases whenever the household's members or their travel facts change. */
  householdRevision(tenantId: string, householdId: string): Promise<number>;
}

/** PLACEHOLDER(WP-02 people store): fixture-backed, in memory. Never a product store. */
export class PlaceholderPeopleDirectory implements PeopleDirectory {
  readonly placeholder = "PLACEHOLDER(WP-02 people store)";
  private readonly people = new Map<string, PersonFacts>();
  private readonly revisions = new Map<string, number>();

  constructor(private readonly tenantId: string, people: readonly PersonFacts[]) {
    for (const facts of people) {
      this.people.set(facts.personId, { ...facts });
      if (!this.revisions.has(facts.householdId)) {
        this.revisions.set(facts.householdId, 1);
      }
    }
  }

  async person(tenantId: string, personId: string): Promise<PersonFacts | null> {
    if (tenantId !== this.tenantId) return null;
    const found = this.people.get(personId);
    return found ? { ...found } : null;
  }

  async householdRevision(tenantId: string, householdId: string): Promise<number> {
    if (tenantId !== this.tenantId) return 0;
    return this.revisions.get(householdId) ?? 0;
  }

  /** Fixture helper standing in for a WP-02 household change (e.g. a baby added). */
  addToHousehold(facts: PersonFacts): void {
    this.people.set(facts.personId, { ...facts });
    this.revisions.set(facts.householdId, (this.revisions.get(facts.householdId) ?? 0) + 1);
  }
}

/** One meeting occurrence. Owned by WP-04 (requests, calendar, special Sundays). */
export interface Occurrence {
  occurrenceId: string;
  /** Local calendar date of the Sunday, ISO. */
  sunday: string;
  /** UTC instants of the meeting start and end. */
  meetingStart: string;
  meetingEnd: string;
  /** IANA zone of the ward; Friday/Saturday ask times are local wall-clock (A10). */
  timeZone: string;
  /** Occurrence revision (WP-04); a placeholder occurrence without one is revision 1. */
  revision?: number;
  /** Direct application adapter's canonical stored input stamp/kind, when known. */
  inputVersion?: string;
  kind?: "sunday" | "one_off";
}

/** PLACEHOLDER(WP-04 calendar). Replace with the calendar package once integrated. */
export interface OccurrenceCalendar {
  occurrence(tenantId: string, occurrenceId: string): Promise<Occurrence | null>;
  /** Occurrences on or after the local date, earliest first. */
  upcoming(tenantId: string, fromSunday: string): Promise<Occurrence[]>;
}

/** PLACEHOLDER(WP-04 calendar): fixture-backed, in memory. */
export class PlaceholderOccurrenceCalendar implements OccurrenceCalendar {
  readonly placeholder = "PLACEHOLDER(WP-04 calendar)";
  constructor(private readonly tenantId: string, private readonly rows: readonly Occurrence[]) {}

  async occurrence(tenantId: string, occurrenceId: string): Promise<Occurrence | null> {
    if (tenantId !== this.tenantId) return null;
    const found = this.rows.find((row) => row.occurrenceId === occurrenceId);
    return found ? { ...found } : null;
  }

  async upcoming(tenantId: string, fromSunday: string): Promise<Occurrence[]> {
    if (tenantId !== this.tenantId) return [];
    return this.rows
      .filter((row) => row.sunday >= fromSunday)
      .sort((a, b) => a.sunday.localeCompare(b.sunday))
      .map((row) => ({ ...row }));
  }
}

/**
 * PLACEHOLDER(WP-06 scheduler): the capability of the system actor that runs the weekly ask
 * steps at their local times. WP-06 owns the scheduler, rendering and sending.
 */
export const PLACEHOLDER_SCHEDULER_CAPABILITY = "scheduler";

/**
 * PLACEHOLDER(WP-05 routing): the window a leg occupies a driver and a car, until routed
 * pickup times exist. Outbound: the 90 minutes before the meeting. Return: the 90 minutes
 * after it. Used only to reject overlapping commitments, never shown as a pickup time.
 */
export const PLACEHOLDER_LEG_WINDOW_MINUTES = 90;

/**
 * PLACEHOLDER(WP-10 governance): the membership capability that marks a ward leader.
 * WP-10 owns roles and seats; supply only asks "is this actor a leader here".
 */
export const PLACEHOLDER_LEADER_CAPABILITY = "leader";

/**
 * PLACEHOLDER(WP-07/WP-08 service feed): the capability of the system actor that reports how a
 * Sunday ended for a driver (assignment active at its planned time, rider assigned, release,
 * upheld no-show). WP-07 owns assignments and WP-08 owns no-show decisions; until they call it,
 * fixtures act as the feed. No person, driver or leader holds this capability.
 */
export const PLACEHOLDER_SERVICE_FEED_CAPABILITY = "service_feed";

/** Whether a person's ride texts are stopped (STOP until START). Owned by WP-06. */
/**
 * PLACEHOLDER(WP-02 people store / WP-04 calendar): one fixture directory per ward, chosen by the
 * ward each call names, so one set of route deps serves every ward until those packages exist.
 */
export class PlaceholderWardPeople implements PeopleDirectory {
  readonly placeholder = "PLACEHOLDER(WP-02 people store)";
  constructor(private readonly wards: ReadonlyMap<string, PeopleDirectory>) {}

  async person(tenantId: string, personId: string): Promise<PersonFacts | null> {
    return (await this.wards.get(tenantId)?.person(tenantId, personId)) ?? null;
  }

  async householdRevision(tenantId: string, householdId: string): Promise<number> {
    return (await this.wards.get(tenantId)?.householdRevision(tenantId, householdId)) ?? 0;
  }
}

/** PLACEHOLDER(WP-04 calendar): see PlaceholderWardPeople. */
export class PlaceholderWardCalendar implements OccurrenceCalendar {
  readonly placeholder = "PLACEHOLDER(WP-04 calendar)";
  constructor(private readonly wards: ReadonlyMap<string, OccurrenceCalendar>) {}

  async occurrence(tenantId: string, occurrenceId: string): Promise<Occurrence | null> {
    return (await this.wards.get(tenantId)?.occurrence(tenantId, occurrenceId)) ?? null;
  }

  async upcoming(tenantId: string, fromSunday: string): Promise<Occurrence[]> {
    return (await this.wards.get(tenantId)?.upcoming(tenantId, fromSunday)) ?? [];
  }
}

export interface ConsentDirectory {
  textsStopped(tenantId: string, personId: string): Promise<boolean>;
}

/** PLACEHOLDER(WP-06 consent): fixture-backed set of people who sent STOP. */
export class PlaceholderConsentDirectory implements ConsentDirectory {
  readonly placeholder = "PLACEHOLDER(WP-06 consent)";
  private readonly stopped = new Set<string>();
  constructor(private readonly tenantId: string) {}
  async textsStopped(tenantId: string, personId: string): Promise<boolean> {
    return tenantId === this.tenantId && this.stopped.has(personId);
  }
  stop(personId: string): void {
    this.stopped.add(personId);
  }
  start(personId: string): void {
    this.stopped.delete(personId);
  }
}

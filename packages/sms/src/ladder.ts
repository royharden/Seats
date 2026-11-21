import { addCalendarDays, partsInZone, zonedToUtc, type CalendarDate } from './time.ts'

export type Meeting = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  timeZone: string
}

export type ActionDisposition = 'execute_late' | 'supersede' | 'expire_and_escalate'

export type ScheduledAction = {
  key: string
  dueAt: string
  local: string
  disposition: ActionDisposition
  /** Friday ask must not be repeated once the plan is published. */
  skipAfterPublication: boolean
  audience: string
}

export type Ladder = {
  meetingAt: string
  actions: ScheduledAction[]
  boundaries: {
    ordinaryClosesAt: string
    fullSolveClosesAt: string
    insertionClosesAt: string
    intakeClosesAt: string
    quietReleaseAt: string
  }
}

function at(date: CalendarDate, hour: number, minute: number, timeZone: string): Date {
  return zonedToUtc({ ...date, hour, minute, second: 0 }, timeZone)
}

function localLabel(date: CalendarDate, hour: number, minute: number): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${date.year}-${p(date.month)}-${p(date.day)} ${p(hour)}:${p(minute)}`
}

function action(
  key: string,
  when: Date,
  date: CalendarDate,
  hour: number,
  minute: number,
  disposition: ActionDisposition,
  audience: string,
  skipAfterPublication = false,
): ScheduledAction {
  return {
    key,
    dueAt: when.toISOString(),
    local: localLabel(date, hour, minute),
    disposition,
    skipAfterPublication,
    audience,
  }
}

/** Friday/Saturday wall times, Sunday offsets from the meeting instant. */
export function buildLadder(meeting: Meeting): Ladder {
  const sunday: CalendarDate = { year: meeting.year, month: meeting.month, day: meeting.day }
  const friday = addCalendarDays(sunday, -2)
  const saturday = addCalendarDays(sunday, -1)
  const zone = meeting.timeZone
  const meetingAt = at(sunday, meeting.hour, meeting.minute, zone)
  const shift = (minutes: number) => new Date(meetingAt.getTime() - minutes * 60_000)

  const fridayAsk = at(friday, 18, 0, zone)
  const driverReminder = at(saturday, 9, 0, zone)
  const chase = at(saturday, 10, 0, zone)
  const riderReminder = at(saturday, 13, 0, zone)
  const close = at(saturday, 16, 0, zone)
  const publish = at(saturday, 18, 0, zone)
  const unacked = at(saturday, 20, 0, zone)
  const recap = at(sunday, 7, 30, zone)
  const fullSolveCloses = shift(150)
  const earliestPickup = shift(75)
  const insertionCloses = shift(45)
  const intakeCloses = shift(30)
  const arriveBy = shift(10)
  const history = at(addCalendarDays(sunday, 1), 0, 0, zone)
  const offsetAction = (key: string, when: Date, disposition: ActionDisposition, audience: string) => {
    const local = partsInZone(when, zone)
    return action(key, when, local, local.hour, local.minute, disposition, audience)
  }

  return {
    meetingAt: meetingAt.toISOString(),
    boundaries: {
      ordinaryClosesAt: close.toISOString(),
      fullSolveClosesAt: fullSolveCloses.toISOString(),
      insertionClosesAt: insertionCloses.toISOString(),
      intakeClosesAt: intakeCloses.toISOString(),
      quietReleaseAt: recap.toISOString(),
    },
    actions: [
      action('friday_driver_ask', fridayAsk, friday, 18, 0, 'supersede', 'weekly and non-resting needs_breaks drivers', true),
      action('saturday_driver_reminder', driverReminder, saturday, 9, 0, 'execute_late', 'silent drivers'),
      action('saturday_rider_ask', driverReminder, saturday, 9, 0, 'execute_late', 'open requests, standing rides and recent-four-week riders, excluding this week decline'),
      action('saturday_chase', chase, saturday, 10, 0, 'execute_late', 'super-leaders and EQ/RS presidency chase seats'),
      action('saturday_rider_reminder', riderReminder, saturday, 13, 0, 'execute_late', 'unconfirmed riders, excluding this week decline'),
      action('saturday_close', close, saturday, 16, 0, 'expire_and_escalate', 'silent riders off plan; silent drivers absent; shortage asks ask_others_first'),
      action('saturday_publish', publish, saturday, 18, 0, 'execute_late', 'validated known plan; then emergency/resting only for real shortage'),
      action('saturday_unacknowledged', unacked, saturday, 20, 0, 'expire_and_escalate', 'unacknowledged drivers become leader exceptions'),
      action('sunday_recap', recap, sunday, 7, 30, 'expire_and_escalate', 'useful recap and one recheck of quiet-held messages'),
      offsetAction('full_solve_closes', fullSolveCloses, 'supersede', 'automatic full solve closes; consented insertion begins'),
      offsetAction('earliest_pickup', earliestPickup, 'execute_late', 'earliest ordinary pickup default'),
      offsetAction('insertion_closes', insertionCloses, 'expire_and_escalate', 'remaining late cases to leaders'),
      offsetAction('intake_closes', intakeCloses, 'expire_and_escalate', 'new requests refused; cancellations and help continue'),
      offsetAction('arrive_by', arriveBy, 'execute_late', 'ordinary arrive-by target'),
      action('meeting_begins', meetingAt, sunday, meeting.hour, meeting.minute, 'supersede', 'return changes become leaders-only'),
      action('history_opens', history, addCalendarDays(sunday, 1), 0, 0, 'execute_late', 'history projection and served-Sunday fact'),
    ],
  }
}

export type TickResult = {
  enqueue: string[]
  supersede: string[]
  escalate: string[]
}

export function tickDue(now: Date, ladder: Ladder, executed: ReadonlySet<string>, publicationExecuted: boolean, recapUseful: boolean): TickResult {
  const enqueue: string[] = []
  const supersede: string[] = []
  const escalate: string[] = []
  for (const item of ladder.actions) {
    if (executed.has(item.key) || now.getTime() < Date.parse(item.dueAt)) continue
    if (item.skipAfterPublication && publicationExecuted) {
      supersede.push(item.key)
      continue
    }
    if (item.key === 'sunday_recap' && !recapUseful) {
      supersede.push(item.key)
      continue
    }
    if (item.disposition === 'expire_and_escalate') escalate.push(item.key)
    enqueue.push(item.key)
  }
  return { enqueue, supersede, escalate }
}

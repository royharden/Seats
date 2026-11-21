// Recovered pure cases from saved D6/d06 messaging.test.ts; mixed dispatch/phase cases excluded.
// Expected UTC instants below follow accepted New York walltimes (EST=UTC-5, EDT=UTC-4).
// This suite proves pure scheduling/classification only, never permission or actual sending.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildLadder, tickDue, type Meeting, type Ladder } from '../src/ladder.ts'
import { isQuiet, nextQuietOpening, quietHolds, type QuietClass } from '../src/quiet.ts'
import { zonedToUtc } from '../src/time.ts'

const spring: Meeting = { year: 2026, month: 3, day: 8, hour: 11, minute: 0, timeZone: 'America/New_York' }
const fall: Meeting = { year: 2026, month: 11, day: 1, hour: 11, minute: 0, timeZone: 'America/New_York' }

test('spring-forward Friday and Sunday instants stay on the correct offset [what_bug_this_catches: DST weekend stored as a single fixed offset]', () => {
  const ladder = buildLadder(spring)
  const friday = ladder.actions.find((item) => item.key === 'friday_driver_ask')
  assert.equal(friday?.dueAt, '2026-03-06T23:00:00.000Z')
  assert.equal(ladder.meetingAt, '2026-03-08T15:00:00.000Z')
  assert.equal(ladder.boundaries.fullSolveClosesAt, '2026-03-08T12:30:00.000Z')
})

test('fall-back Friday and Sunday instants stay on the correct offset [what_bug_this_catches: November meeting shifted the wrong way]', () => {
  const ladder = buildLadder(fall)
  const friday = ladder.actions.find((item) => item.key === 'friday_driver_ask')
  assert.equal(friday?.dueAt, '2026-10-30T22:00:00.000Z')
  assert.equal(ladder.meetingAt, '2026-11-01T16:00:00.000Z')
})

test('Sunday offsets follow the meeting clock [what_bug_this_catches: T-150 hardcoded to 08:30 when the meeting is not 11:00]', () => {
  const early = buildLadder({ ...spring, hour: 10 })
  assert.equal(early.boundaries.fullSolveClosesAt, '2026-03-08T11:30:00.000Z')
})

test('catch-up does not repeat a Friday ask after publication [what_bug_this_catches: downtime re-asks drivers after the plan exists]', () => {
  const ladder = buildLadder(spring)
  const after = new Date('2026-03-07T23:00:00.000Z')
  const result = tickDue(after, ladder, new Set(), true, true)
  assert.equal(result.supersede.includes('friday_driver_ask'), true)
  assert.equal(result.enqueue.includes('friday_driver_ask'), false)
  assert.equal(result.enqueue.includes('saturday_publish'), true)
})

test('a useless morning recap expires instead of sending [what_bug_this_catches: empty recap still goes out at 07:30]', () => {
  const ladder = buildLadder(spring)
  const result = tickDue(new Date(ladder.boundaries.quietReleaseAt), ladder, new Set(['friday_driver_ask', 'saturday_driver_reminder', 'saturday_chase', 'saturday_rider_reminder', 'saturday_close', 'saturday_publish', 'saturday_unacknowledged']), true, false)
  assert.equal(result.supersede.includes('sunday_recap'), true)
  assert.equal(result.enqueue.includes('sunday_recap'), false)
})

test('07:30 is outside quiet hours and 21:00 is inside [what_bug_this_catches: the release instant still holds messages]', () => {
  const open = zonedToUtc({ year: 2026, month: 3, day: 8, hour: 7, minute: 30, second: 0 }, spring.timeZone)
  const start = zonedToUtc({ year: 2026, month: 3, day: 7, hour: 21, minute: 0, second: 0 }, spring.timeZone)
  assert.equal(isQuiet(open, spring.timeZone), false)
  assert.equal(isQuiet(start, spring.timeZone), true)
})

const weekends = [
  {
    name: 'spring', meeting: spring, friday: '2026-03-06', saturday: '2026-03-07',
    sunday: '2026-03-08', monday: '2026-03-09',
    expected: {
      friday_driver_ask: '2026-03-06T23:00:00.000Z',
      saturday_driver_reminder: '2026-03-07T14:00:00.000Z',
      saturday_rider_ask: '2026-03-07T14:00:00.000Z',
      saturday_chase: '2026-03-07T15:00:00.000Z',
      saturday_rider_reminder: '2026-03-07T18:00:00.000Z',
      saturday_close: '2026-03-07T21:00:00.000Z',
      saturday_publish: '2026-03-07T23:00:00.000Z',
      saturday_unacknowledged: '2026-03-08T01:00:00.000Z',
      sunday_recap: '2026-03-08T11:30:00.000Z',
      full_solve_closes: '2026-03-08T12:30:00.000Z',
      earliest_pickup: '2026-03-08T13:45:00.000Z',
      insertion_closes: '2026-03-08T14:15:00.000Z',
      intake_closes: '2026-03-08T14:30:00.000Z',
      arrive_by: '2026-03-08T14:50:00.000Z',
      meeting_begins: '2026-03-08T15:00:00.000Z',
      history_opens: '2026-03-09T04:00:00.000Z',
    },
    early: {
      fullSolveClosesAt: '2026-03-08T11:30:00.000Z',
      insertionClosesAt: '2026-03-08T13:15:00.000Z',
      intakeClosesAt: '2026-03-08T13:30:00.000Z',
    },
    earlyPickup: '2026-03-08T12:45:00.000Z',
    earlyArrival: '2026-03-08T13:50:00.000Z',
    earlyMeeting: '2026-03-08T14:00:00.000Z',
    quiet: ['2026-03-08T01:59:59.999Z', '2026-03-08T02:00:00.000Z',
      '2026-03-08T11:29:59.999Z', '2026-03-08T11:30:00.000Z'],
    earlyMorning: '2026-03-08T07:30:00.000Z',
  },
  {
    name: 'fall', meeting: fall, friday: '2026-10-30', saturday: '2026-10-31',
    sunday: '2026-11-01', monday: '2026-11-02',
    expected: {
      friday_driver_ask: '2026-10-30T22:00:00.000Z',
      saturday_driver_reminder: '2026-10-31T13:00:00.000Z',
      saturday_rider_ask: '2026-10-31T13:00:00.000Z',
      saturday_chase: '2026-10-31T14:00:00.000Z',
      saturday_rider_reminder: '2026-10-31T17:00:00.000Z',
      saturday_close: '2026-10-31T20:00:00.000Z',
      saturday_publish: '2026-10-31T22:00:00.000Z',
      saturday_unacknowledged: '2026-11-01T00:00:00.000Z',
      sunday_recap: '2026-11-01T12:30:00.000Z',
      full_solve_closes: '2026-11-01T13:30:00.000Z',
      earliest_pickup: '2026-11-01T14:45:00.000Z',
      insertion_closes: '2026-11-01T15:15:00.000Z',
      intake_closes: '2026-11-01T15:30:00.000Z',
      arrive_by: '2026-11-01T15:50:00.000Z',
      meeting_begins: '2026-11-01T16:00:00.000Z',
      history_opens: '2026-11-02T05:00:00.000Z',
    },
    early: {
      fullSolveClosesAt: '2026-11-01T12:30:00.000Z',
      insertionClosesAt: '2026-11-01T14:15:00.000Z',
      intakeClosesAt: '2026-11-01T14:30:00.000Z',
    },
    earlyPickup: '2026-11-01T13:45:00.000Z',
    earlyArrival: '2026-11-01T14:50:00.000Z',
    earlyMeeting: '2026-11-01T15:00:00.000Z',
    quiet: ['2026-11-01T00:59:59.999Z', '2026-11-01T01:00:00.000Z',
      '2026-11-01T12:29:59.999Z', '2026-11-01T12:30:00.000Z'],
    earlyMorning: '2026-11-01T08:30:00.000Z',
  },
] as const

const localWeekdayTimes = {
  friday_driver_ask: '18:00',
  saturday_driver_reminder: '09:00', saturday_rider_ask: '09:00',
  saturday_chase: '10:00', saturday_rider_reminder: '13:00',
  saturday_close: '16:00', saturday_publish: '18:00', saturday_unacknowledged: '20:00',
} as const

for (const weekend of weekends) {
  test(weekend.name + ' complete accepted ladder uses independent UTC expectations', () => {
    // what_bug_this_catches: missing/duplicate actions or using the Sunday offset for weekday clocks.
    const ladder = buildLadder(weekend.meeting)
    assert.deepEqual(Object.fromEntries(ladder.actions.map((a) => [a.key, a.dueAt])), weekend.expected)
    assert.equal(ladder.actions.length, 16)
    assert.equal(new Set(ladder.actions.map((a) => a.key)).size, 16)
    assert.equal(ladder.meetingAt, weekend.expected.meeting_begins)
    assert.deepEqual(ladder.boundaries, {
      ordinaryClosesAt: weekend.expected.saturday_close,
      fullSolveClosesAt: weekend.expected.full_solve_closes,
      insertionClosesAt: weekend.expected.insertion_closes,
      intakeClosesAt: weekend.expected.intake_closes,
      quietReleaseAt: weekend.expected.sunday_recap,
    })
    for (const [key, walltime] of Object.entries(localWeekdayTimes)) {
      const date = key === 'friday_driver_ask' ? weekend.friday : weekend.saturday
      assert.equal(ladder.actions.find((a) => a.key === key)?.local, date + ' ' + walltime)
    }
    assert.equal(ladder.actions.find((a) => a.key === 'history_opens')?.local, weekend.monday + ' 00:00')
  })

  test(weekend.name + ' meeting move changes relative Sunday windows and preserves weekday walltimes', () => {
    // what_bug_this_catches: hardcoded 11:00 offsets or moving fixed weekday/recap actions with the meeting.
    const early = buildLadder({ ...weekend.meeting, hour: 10 })
    const byKey = Object.fromEntries(early.actions.map((a) => [a.key, a]))
    for (const key of Object.keys(localWeekdayTimes)) {
      assert.equal(byKey[key]?.dueAt, weekend.expected[key as keyof typeof localWeekdayTimes])
    }
    assert.equal(early.meetingAt, weekend.earlyMeeting)
    assert.equal(byKey.earliest_pickup?.dueAt, weekend.earlyPickup)
    assert.equal(byKey.arrive_by?.dueAt, weekend.earlyArrival)
    assert.equal(byKey.sunday_recap?.dueAt, weekend.expected.sunday_recap)
    assert.equal(byKey.history_opens?.dueAt, weekend.expected.history_opens)
    assert.deepEqual(early.boundaries, {
      ordinaryClosesAt: weekend.expected.saturday_close,
      ...weekend.early, quietReleaseAt: weekend.expected.sunday_recap,
    })
  })

  test(weekend.name + ' quiet interval is half-open at millisecond boundaries', () => {
    // what_bug_this_catches: inclusive07:30, late21:00, or a fixed-offset DST release.
    assert.deepEqual(weekend.quiet.map((instant) => isQuiet(new Date(instant), weekend.meeting.timeZone)),
      [false, true, true, false])
  })

  test(weekend.name + ' evening and early-morning quiet openings reach the correct local07:30', () => {
    // what_bug_this_catches: adding a fixed overnight duration across DST instead of the next walltime.
    for (const instant of [weekend.quiet[1], weekend.earlyMorning]) {
      assert.equal(nextQuietOpening(new Date(instant), weekend.meeting.timeZone).toISOString(),
        weekend.expected.sunday_recap)
    }
    // Inputs intentionally avoid nonexistent/ambiguous walltimes; this defines no gap/fold policy.
  })
}

test('tick due equality and supplied execution keys isolate each action', () => {
  // what_bug_this_catches: enqueueing before a due instant, skipping equality, or ignoring executed keys.
  const ladder = buildLadder(spring)
  for (const action of ladder.actions) {
    const otherKeys = new Set(ladder.actions.filter((a) => a.key !== action.key).map((a) => a.key))
    const due = Date.parse(action.dueAt)
    assert.deepEqual(tickDue(new Date(due - 1), ladder, otherKeys, false, true),
      { enqueue: [], supersede: [], escalate: [] }, action.key + ' before')
    const expectedEscalation = action.disposition === 'expire_and_escalate' ? [action.key] : []
    assert.deepEqual(tickDue(new Date(due), ladder, otherKeys, false, true),
      { enqueue: [action.key], supersede: [], escalate: expectedEscalation }, action.key + ' equality')
    assert.deepEqual(tickDue(new Date(due), ladder, new Set([...otherKeys, action.key]), false, true),
      { enqueue: [], supersede: [], escalate: [] }, action.key + ' executed')
  }
  // An executed set is a pure input, not proof of database dedupe, a lease or persistent currentness.
})

test('useful recap is eligible at07:30 and omitted after its supplied executed key', () => {
  // what_bug_this_catches: dropping useful recap or enqueuing again despite the recorded key.
  const ladder: Ladder = buildLadder(spring)
  const keys = new Set(ladder.actions.filter((a) => a.key !== 'sunday_recap').map((a) => a.key))
  const atOpening = new Date('2026-03-08T11:30:00.000Z')
  assert.deepEqual(tickDue(atOpening, ladder, keys, true, true),
    { enqueue: ['sunday_recap'], supersede: [], escalate: ['sunday_recap'] })
  keys.add('sunday_recap')
  assert.deepEqual(tickDue(atOpening, ladder, keys, true, true),
    { enqueue: [], supersede: [], escalate: [] })
})

test('quiet classification distinguishes each accepted class without granting send authority', () => {
  // what_bug_this_catches: first assignment slipping through at night or all urgent classes held.
  const cases: readonly [QuietClass, boolean][] = [
    ['routine', true], ['other_plan_change', true], ['first_assignment', true],
    ['cancellation', false], ['changed_pickup', false], ['carrier_opt_out_confirmation', false],
  ]
  for (const [kind, heldAtNight] of cases) {
    assert.equal(quietHolds(kind, true), heldAtNight, kind + ' at night')
    assert.equal(quietHolds(kind, false), false, kind + ' by day')
  }
  // false means only no quiet-class hold: stop-all, consent, recipient and provider checks remain required.
})

/** Local wall-clock conversions. Sunday offsets and Friday/Saturday times stay in the occurrence zone. */

export type ZonedParts = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

export type CalendarDate = {
  year: number
  month: number
  day: number
}

export function partsInZone(instant: Date, timeZone: string): ZonedParts {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  const bag: Record<string, string> = {}
  for (const part of dtf.formatToParts(instant)) {
    if (part.type !== 'literal') bag[part.type] = part.value
  }
  const hour = bag.hour === '24' ? 0 : Number(bag.hour)
  return {
    year: Number(bag.year),
    month: Number(bag.month),
    day: Number(bag.day),
    hour,
    minute: Number(bag.minute),
    second: Number(bag.second),
  }
}

function offsetMs(instant: Date, timeZone: string): number {
  const parts = partsInZone(instant, timeZone)
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  return asUtc - instant.getTime()
}

/** Convert a zone wall time to UTC. Tested times are outside the DST gap. */
export function zonedToUtc(parts: ZonedParts, timeZone: string): Date {
  const utcGuess = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  const first = offsetMs(new Date(utcGuess), timeZone)
  let utc = utcGuess - first
  const second = offsetMs(new Date(utc), timeZone)
  if (second !== first) utc = utcGuess - second
  return new Date(utc)
}

export function addCalendarDays(date: CalendarDate, days: number): CalendarDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days))
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  }
}

export function sameLocalMinute(instant: Date, timeZone: string, hour: number, minute: number): boolean {
  const parts = partsInZone(instant, timeZone)
  return parts.hour === hour && parts.minute === minute && parts.second === 0
}

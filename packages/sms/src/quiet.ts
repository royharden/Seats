import { partsInZone, zonedToUtc } from './time.ts'

/** Quiet hours are [21:00, 07:30) in the occurrence zone. 07:30 is the release instant. */
export function isQuiet(instant: Date, timeZone: string): boolean {
  const parts = partsInZone(instant, timeZone)
  const minutes = parts.hour * 60 + parts.minute
  return minutes >= 21 * 60 || minutes < 7 * 60 + 30
}

export function nextQuietOpening(instant: Date, timeZone: string): Date {
  const parts = partsInZone(instant, timeZone)
  const minutes = parts.hour * 60 + parts.minute
  const openingDay = minutes >= 21 * 60
    ? { year: parts.year, month: parts.month, day: parts.day + 1 }
    : { year: parts.year, month: parts.month, day: parts.day }
  const normalized = new Date(Date.UTC(openingDay.year, openingDay.month - 1, openingDay.day))
  return zonedToUtc({
    year: normalized.getUTCFullYear(),
    month: normalized.getUTCMonth() + 1,
    day: normalized.getUTCDate(),
    hour: 7,
    minute: 30,
    second: 0,
  }, timeZone)
}

export type QuietClass = 'routine' | 'cancellation' | 'changed_pickup' | 'other_plan_change' | 'first_assignment' | 'carrier_opt_out_confirmation'

export function quietHolds(quietClass: QuietClass, quiet: boolean): boolean {
  if (!quiet) return false
  return quietClass === 'routine' || quietClass === 'other_plan_change' || quietClass === 'first_assignment'
}

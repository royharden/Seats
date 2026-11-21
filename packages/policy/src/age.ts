const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parts(value: string, what: string): [number, number, number] {
  const match = DATE.exec(value);
  if (!match) {
    throw new Error(`${what} must be YYYY-MM-DD`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

// Whole years on a local calendar date. A birthday on the occurrence date counts that day, so a
// rider turning 13 on the Sunday is 13 for that Sunday (BL-028.G1). A 29 February birthday turns
// over on 1 March in common years.
export function ageOn(birthDate: string, occurrenceDate: string): number {
  const [by, bm, bd] = parts(birthDate, "birthDate");
  const [oy, om, od] = parts(occurrenceDate, "occurrenceDate");
  let age = oy - by;
  if (om < bm || (om === bm && od < bd)) {
    age -= 1;
  }
  return age;
}

// Ages per occurrence date, then birth date: no key string is built on the hot path.
const agesByDate = new Map<string, Map<string, number>>();

export function knownAge(birthDate: string | null, occurrenceDate: string): number | null {
  if (birthDate === null) return null;
  let ages = agesByDate.get(occurrenceDate);
  if (ages === undefined) {
    if (agesByDate.size > 64) agesByDate.clear();
    ages = new Map();
    agesByDate.set(occurrenceDate, ages);
  }
  let age = ages.get(birthDate);
  if (age === undefined) {
    age = ageOn(birthDate, occurrenceDate);
    ages.set(birthDate, age);
  }
  return age;
}

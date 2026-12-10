/** The one rule for a first name that may appear in a text message (driver notice names and
 * stop labels, and the driver's name in a rider notice). Publish and the worker's render both
 * use it, so a name that passes at publish cannot be refused later at send.
 *
 * Starts with a letter; then letters, combining marks, digits, apostrophes, space or hyphen;
 * at most 60 characters; no line breaks. At most four digits in total, however they are
 * spaced, so a phone number cannot travel in a name field. "Ann 2" is a name. A period stays
 * out: it would let a web address ride in a name and be made tappable by the phone. */
const SHAPE = /^\p{L}[\p{L}\p{M}\p{N}'’ -]{0,59}$/u;
const MAX_DIGITS = 4;

export function sendableFirstName(value: unknown): value is string {
  return typeof value === "string" && SHAPE.test(value) && (value.match(/\p{N}/gu)?.length ?? 0) <= MAX_DIGITS;
}

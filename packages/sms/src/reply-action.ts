/** What a member's reply text does to their text consent. One rule for both ways a reply reaches
 * Seats: the Twilio webhook route and the worker's catch-up reader (R1). STOP wins over everything
 * else in the same text (lexicon order, as in the interpreter); 'none' changes nothing. The value
 * is the p_action argument of seats_twilio_reply_consent (migration 0078). */
import { hasStopLanguage, isOwnOptIn } from "../../i18n/src/index.ts";

export type ReplyConsentAction = "stop" | "start" | "none";

export function replyConsentAction(text: string): ReplyConsentAction {
  return hasStopLanguage(text) ? "stop" : isOwnOptIn(text) ? "start" : "none";
}

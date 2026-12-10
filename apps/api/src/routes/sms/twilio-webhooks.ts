/**
 * P4: the two Twilio webhooks. Twilio calls them from the internet, with no session and no ward:
 *   POST /v1/sms/twilio/inbound  a member's reply (STOP, START, HELP, or anything else)
 *   POST /v1/sms/twilio/status   the delivery status of a text Seats sent
 * Every request must carry a valid X-Twilio-Signature: HMAC-SHA1, keyed with the account's auth
 * token, over the public URL Twilio called followed by each form field name and value in sorted
 * order. The URL is SMS_WEBHOOK_PUBLIC_URL plus the route path, never the local request URL, because
 * behind a tunnel the two differ. A missing or wrong signature is 403 before anything is read or
 * written; with no webhook configuration every request is 403.
 *
 * Classification is the existing lexicon (@seats/i18n). The stored effects are the two fixed
 * functions of migration 0078. YES/NO answers, release words and free-text interpretation stay
 * parked: such a text changes nothing and gets the standing help line.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { withTransaction } from "@seats/db";
import type { TwilioWebhookConfig } from "@seats/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { NEUTRAL_REPLY, isHelp, render, type Locale } from "../../../../../packages/i18n/src/index.ts";
import { replyConsentAction } from "../../../../../packages/sms/src/reply-action.ts";
import { INVALID } from "../../platform/http.ts";
import { REFUSED } from "../../platform/session.ts";

export const TWILIO_INBOUND_PATH = "/v1/sms/twilio/inbound";
export const TWILIO_STATUS_PATH = "/v1/sms/twilio/status";

export interface TwilioWebhookDeps {
  pool: Pool;
  /** Null: webhooks are not configured and both routes refuse. */
  config: TwilioWebhookConfig | null;
}

const MESSAGE_SID = /^(SM|MM)[0-9a-f]{32}$/;
const E164 = /^\+[1-9][0-9]{6,14}$/;
const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response/>';

/** Twilio's request signature for a form POST to `url` (their published algorithm). */
export function twilioSignature(authToken: string, url: string, form: URLSearchParams): string {
  const values = new Map<string, Set<string>>();
  for (const [name, value] of form) {
    const seen = values.get(name);
    if (seen) seen.add(value);
    else values.set(name, new Set([value]));
  }
  let signed = url;
  for (const name of [...values.keys()].sort()) {
    for (const value of [...values.get(name)!].sort()) signed += name + value;
  }
  return createHmac("sha1", authToken).update(signed, "utf8").digest("base64");
}

/** The verified form fields, or null when the request is not a correctly signed Twilio form POST. */
function verifiedForm(config: TwilioWebhookConfig | null, request: FastifyRequest): URLSearchParams | null {
  const supplied = request.headers["x-twilio-signature"];
  if (!config || typeof supplied !== "string" || typeof request.body !== "string") return null;
  const form = new URLSearchParams(request.body);
  const expected = Buffer.from(twilioSignature(config.authToken, `${config.publicUrl}${request.url}`, form));
  const given = Buffer.from(supplied);
  return given.length === expected.length && timingSafeEqual(given, expected) ? form : null;
}

function twiml(reply: FastifyReply, message: string | null): FastifyReply {
  const escaped = message?.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const body = escaped ? `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escaped}</Message></Response>` : EMPTY_TWIML;
  return reply.code(200).type("text/xml; charset=utf-8").send(body);
}

export function registerTwilioWebhookRoutes(app: FastifyInstance, deps: TwilioWebhookDeps): void {
  void app.register(async (scope) => {
    // Twilio posts a form. The raw text is kept as the handler's body; nothing is parsed before
    // the signature check.
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => done(null, body));

    scope.post(TWILIO_INBOUND_PATH, async (request, reply) => {
      const form = verifiedForm(deps.config, request);
      if (!form) return reply.code(403).send(REFUSED);
      const from = form.get("From") ?? "";
      const sid = form.get("MessageSid") ?? form.get("SmsSid") ?? "";
      const text = form.get("Body") ?? "";
      if (!E164.test(from) || !MESSAGE_SID.test(sid) || text.length > 4096) return reply.code(422).send(INVALID);
      // STOP wins over everything else in the same text; the worker's catch-up reader uses the same rule.
      const action = replyConsentAction(text);
      const rows = await withTransaction(deps.pool, (tx) =>
        tx.query<{ known: boolean; stopped: boolean; language: string | null }>(
          "SELECT known, stopped, language FROM seats_twilio_reply_consent($1, $2, $3)",
          [from, action, sid],
        ),
      );
      const sender = rows[0] ?? { known: false, stopped: false, language: null };
      const help = () => render("help_reply", (sender.language ?? "en") as Locale, {})?.text ?? null;
      // The carrier confirms STOP and START itself; a second confirmation from Seats would be noise
      // (and a reply to a stopped number is refused by Twilio anyway).
      if (action === "stop") return twiml(reply, null);
      if (isHelp(text)) return twiml(reply, help());
      if (!sender.known) return twiml(reply, NEUTRAL_REPLY);
      if (action === "start" || sender.stopped) return twiml(reply, null);
      return twiml(reply, help());
    });

    scope.post(TWILIO_STATUS_PATH, async (request, reply) => {
      const form = verifiedForm(deps.config, request);
      if (!form) return reply.code(403).send(REFUSED);
      const sid = form.get("MessageSid") ?? form.get("SmsSid") ?? "";
      const status = form.get("MessageStatus") ?? form.get("SmsStatus") ?? "";
      if (!MESSAGE_SID.test(sid) || status === "" || status.length > 32) return reply.code(422).send(INVALID);
      await withTransaction(deps.pool, (tx) => tx.query("SELECT seats_twilio_delivery_status($1, $2)", [sid, status]));
      // The same answer whether or not the SID is one of ours.
      return reply.code(200).send({ ok: true });
    });
  });
}

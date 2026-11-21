/**
 * Small shared pieces for WP-06 messaging: ward-local time and quiet hours (contract 03: quiet hours
 * are 21:00-07:30 in the ward's zone, 07:30 is the opening), contact hashing, the recipient source
 * and the provider interface with its mock sink.
 */
import { createHash } from "node:crypto";
import type { Tx } from "@seats/db";
import type { Locale } from "@seats/i18n";

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

export function partsInZone(instant: Date, timeZone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const bag: Record<string, string> = {};
  for (const part of formatter.formatToParts(instant)) {
    if (part.type !== "literal") {
      bag[part.type] = part.value;
    }
  }
  return { year: Number(bag.year), month: Number(bag.month), day: Number(bag.day), hour: Number(bag.hour) % 24, minute: Number(bag.minute) };
}

function offsetMs(instant: Date, timeZone: string): number {
  const p = partsInZone(instant, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(instant.getTime() / 60_000) * 60_000;
}

export function zonedToUtc(local: ZonedParts, timeZone: string): Date {
  const guess = new Date(Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute));
  const once = new Date(guess.getTime() - offsetMs(guess, timeZone));
  return new Date(guess.getTime() - offsetMs(once, timeZone));
}

/** Quiet hours are [21:00, 07:30) in the ward's zone. */
export function isQuiet(instant: Date, timeZone: string): boolean {
  const p = partsInZone(instant, timeZone);
  const minutes = p.hour * 60 + p.minute;
  return minutes >= 21 * 60 || minutes < 7 * 60 + 30;
}

/** The next 07:30 opening at or after `instant`. */
export function nextQuietOpening(instant: Date, timeZone: string): Date {
  const p = partsInZone(instant, timeZone);
  const minutes = p.hour * 60 + p.minute;
  const day = new Date(Date.UTC(p.year, p.month - 1, p.day + (minutes >= 21 * 60 ? 1 : 0)));
  return zonedToUtc({ year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate(), hour: 7, minute: 30 }, timeZone);
}

/**
 * Hash of a contact number within a ward. PLACEHOLDER: a plain SHA-256 until WP-11's keyed hashing;
 * the number itself is never stored by messaging.
 */
export function contactHash(tenantId: string, phone: string): string {
  return createHash("sha256").update(`${tenantId}:${phone.replace(/[^+0-9]/g, "")}`).digest("hex");
}

export type RecipientStatus = "receiving" | "consent absent" | "opted out" | "consent disputed" | "language needed";

export interface Recipient {
  personId: string;
  phone: string | null;
  status: RecipientStatus;
  locale: Locale | null;
  companionshipRouted: boolean;
  /** Current contact revision supplied by the real recipient adapter; absent on legacy placeholders. */
  contactRevision?: number;
}

/**
 * PLACEHOLDER for WP-02's `recipientStatus` / `usableContact` (D14 note D14-wp02-read-interface-001.md
 * (c)/(d), in review). Same shape, so the swap is one change once INT2 announces it integrated.
 */
export interface RecipientSource {
  forPerson(tx: Tx, tenantId: string, personId: string): Promise<Recipient>;
  byPhone(tx: Tx, tenantId: string, phone: string): Promise<Recipient[]>;
}

interface RecipientRow extends Record<string, unknown> {
  person_id: string;
  phone: string | null;
  status: RecipientStatus;
  locale: Locale | null;
  companionship_routed: boolean;
}

const toRecipient = (row: RecipientRow): Recipient => ({
  personId: row.person_id,
  phone: row.phone,
  status: row.status,
  locale: row.locale,
  companionshipRouted: row.companionship_routed,
});

export const recipientPlaceholder: RecipientSource = {
  async forPerson(tx, tenantId, personId) {
    const rows = await tx.query<RecipientRow>(
      `SELECT person_id::text, phone, status, locale, companionship_routed FROM recipient_placeholder
       WHERE tenant_id = $1::uuid AND person_id = $2::uuid`,
      [tenantId, personId],
    );
    const row = rows[0];
    return row ? toRecipient(row) : { personId, phone: null, status: "consent absent", locale: null, companionshipRouted: false };
  },
  async byPhone(tx, tenantId, phone) {
    const rows = await tx.query<RecipientRow>(
      `SELECT person_id::text, phone, status, locale, companionship_routed FROM recipient_placeholder
       WHERE tenant_id = $1::uuid AND phone = $2 ORDER BY person_id`,
      [tenantId, phone],
    );
    return rows.map(toRecipient);
  },
};

export interface ProviderSubmit {
  clientRef: string;
  to: string;
  body: string;
  /** Committed with the attempt before a real provider POST, not permission. */
  witness?: ProviderSubmissionWitness;
}

export interface ProviderSubmissionWitness { version: "v1"; keyId: string; mac: string }

/** Provider state evidence; unknown retains a known-created SID without claiming
 * acceptance/delivery/failure. It never permits another submission. */
export type ProviderResourceStatus = "accepted" | "delivered" | "undelivered" | "failed" | "unknown";
export interface ProviderResourceReceipt {
  sid: string;
  status: ProviderResourceStatus;
  /** Only a timestamp actually supplied by the provider, never a local now. */
  providerTime: Date | null;
}
export interface KnownProviderSubmission {
  /** Taken from the actual saved attempt, not a queue/caller-selected SID. */
  sid: string;
  clientRef: string;
  /** Stored immutable keyed witness; no current/raw phone or body substitution. */
  witness: ProviderSubmissionWitness;
}
export type SubmitOutcome = { kind: "accepted"; sid: string }
  | ({ kind: "created" } & ProviderResourceReceipt)
  | { kind: "rejected"; reason: "opted_out" | "invalid_number" | "provider_rejected"; httpStatus?: number; providerCode?: number }
  | { kind: "lost_response" };

/** SMS protocol boundary. Construction alone does not configure/mount a real account. */
export interface SmsProvider {
  /** Pure preparation. A supported provider returning null denies POST; the
   * authenticated claim transaction must commit the result before submit. */
  prepareSubmission?(message: ProviderSubmit): ProviderSubmissionWitness | null;
  submit(message: ProviderSubmit): Promise<SubmitOutcome>;
  /** Provider-side lookup by our client reference, used to reconcile a lost response. */
  lookup(clientRef: string): Promise<{ sid: string; status: "accepted" | "delivered" | "undelivered" | "failed" } | null>;
  /** Optional read-only SID fetch. Its input must be bound to the saved attempt
   * and original submission witnesses by the authenticated domain reader. */
  fetchKnown?(submission: KnownProviderSubmission): Promise<ProviderResourceReceipt | null>;
}

export interface SinkRecord {
  clientRef: string;
  to: string;
  body: string;
  sid: string;
}

/**
 * MOCK DELIVERY. An in-memory provider sink for local proof: it records what would have been submitted,
 * and can be told to reject a number, lose the response after accepting, or forget a message. It
 * asserts nothing about carriers, delivery, reading or native-language review.
 */
export class MockSmsSink implements SmsProvider {
  readonly label = "mock delivery";
  readonly sent: SinkRecord[] = [];
  private readonly behaviour = new Map<string, "reject_opted_out" | "lose_response" | "drop">();
  private counter = 0;

  failNext(to: string, behaviour: "reject_opted_out" | "lose_response" | "drop"): void {
    this.behaviour.set(to, behaviour);
  }

  async submit(message: ProviderSubmit): Promise<SubmitOutcome> {
    const behaviour = this.behaviour.get(message.to);
    this.behaviour.delete(message.to);
    if (behaviour === "reject_opted_out") {
      return { kind: "rejected", reason: "opted_out" };
    }
    if (behaviour === "drop") {
      return { kind: "lost_response" };
    }
    this.counter += 1;
    const sid = `MOCK${String(this.counter).padStart(6, "0")}`;
    this.sent.push({ ...message, sid });
    return behaviour === "lose_response" ? { kind: "lost_response" } : { kind: "accepted", sid };
  }

  async lookup(clientRef: string) {
    const found = this.sent.find((record) => record.clientRef === clientRef);
    return found ? { sid: found.sid, status: "accepted" as const } : null;
  }
}

/** WP-02 authority and occurrence-date age; remaining contact/assisted facts are explicit seams. */
import type { Tx } from "@seats/db";
import { mayRequestFor, shareHousehold, travelerFacts } from "@seats/people";
import { recipientStatus, usableContact } from "@seats/consent";
import { unavailableAssistance, type AssistanceStatusSource } from "./residual-providers.ts";
import type { RiderAgeFactsSource } from "./person-facts.ts";
import type { HouseholdScope } from "./household-placeholder.ts";
import { type MemberFactSource, type MemberFacts } from "./member-facts-placeholder.ts";

export const peopleHouseholdScope: HouseholdScope = {
  mayName: (tx, tenantId, requesterId, riderId, on) =>
    mayRequestFor(tx, { tenantId, actorId: requesterId, capabilities: [] }, riderId, on),
  sameHousehold: (tx, _tenantId, left, right) => shareHousehold(tx, left, right),
};

/** Supply remaining facts from their owning packages; an absent fact never becomes consent. */
export function peopleMemberFacts(remaining: MemberFactSource): MemberFactSource {
  return {
    async read(tx: Tx, tenantId: string, personIds: readonly string[], on?: string): Promise<Map<string, MemberFacts>> {
      if (!on) throw new Error("occurrence-local date required for traveler age");
      const ages = await travelerFacts(tx, personIds, on);
      const other = await remaining.read(tx, tenantId, personIds, on);
      const result = new Map<string, MemberFacts>();
      for (const age of ages) {
        const facts = other.get(age.personId);
        if (age.age !== null && facts) result.set(age.personId, { ...facts, isChild: age.age < 18 });
      }
      return result;
    },
  };
}

/** Complete action facts require explicit assistance plus canonical age/contact/consent. */
export function canonicalMemberFacts(assistance: AssistanceStatusSource): MemberFactSource {
  return {
    async read(tx, tenantId, personIds, on) {
      if (!on || !on.trim()) throw new Error("occurrence-local date required for traveler age");
      const batch = await assistance.read(tx, tenantId, personIds, on);
      const result = new Map<string, MemberFacts>();
      if (batch.kind === "unavailable") return result;
      for (const age of await travelerFacts(tx, personIds, on)) {
        const assisted = batch.byPerson.get(age.personId);
        if (age.age === null || typeof assisted !== "boolean") continue;
        const contact = await usableContact(tx, age.personId);
        const status = await recipientStatus(tx, age.personId);
        // Only booleans leave this adapter; phone digits and send-time gates stay with WP06.
        result.set(age.personId, { isChild: age.age < 18, assisted, hasPhone: contact !== null, textConsent: status.status === "receiving" });
      }
      return result;
    },
  };
}
export const integratedAgeFacts = canonicalMemberFacts(unavailableAssistance);

/** Contextual canonical age alone: missing assistance/contact facts cannot suppress a read. */
export const peopleRiderAgeFacts: RiderAgeFactsSource = {
  async read(tx, _tenantId, personIds, on) {
    if (!on) throw new Error("occurrence-local date required for traveler age");
    const result = new Map<string, { isChild: boolean }>();
    for (const facts of await travelerFacts(tx, personIds, on)) {
      if (facts.age !== null) result.set(facts.personId, { isChild: facts.age < 18 });
    }
    return result;
  },
};

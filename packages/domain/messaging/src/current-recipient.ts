/** Bootstrap adapter to D29's canonical SQL current-recipient exports. This stores no directory.
 * The required `read` implementation must call requireMessagingPurpose + readCurrentMessagingRecipient
 * in this SAME Tx, with current about-person IDs resolved from the actual publication/notice.
 */
import type { Tx } from "@seats/db";
import type { Locale } from "@seats/i18n";
import type { RecipientSource } from "./support.ts";
export interface CurrentMessagingRecipient {
  personId: string; phone: string; locale: Locale;
  contactRevision: string; consentRevision: string; recipientAuthorityRevision: string;
}
export interface CurrentRecipientReader {
  read(tx: Tx, personId: string): Promise<CurrentMessagingRecipient | null>;
}
export function safeRevision(value: string): number {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Unsupported current revision");
  return Number(value);
}
export function createCurrentRecipientSource(tenantId: string, current: CurrentRecipientReader): RecipientSource {
  return {
    async forPerson(tx,tenant,personId) {
      if (tenant !== tenantId) throw new Error("Foreign recipient scope");
      const row=await current.read(tx,personId);
      if (!row) return {personId,phone:null,locale:null,status:"consent absent",companionshipRouted:false};
      if (row.personId!==personId || !/^\+[1-9]\d{6,14}$/.test(row.phone) || !["en","es","pt-BR"].includes(row.locale)) {
        throw new Error("Invalid current canonical recipient");
      }
      // Legacy numeric intent pins fail closed on unsupported bigint, never truncate/round epochs.
      safeRevision(row.consentRevision); safeRevision(row.recipientAuthorityRevision);
      return {personId,phone:row.phone,locale:row.locale,status:"receiving",companionshipRouted:false,
        contactRevision:safeRevision(row.contactRevision)};
    },
    async byPhone() { throw new Error("Use verified SQL ingress; no recipient-directory phone inference"); },
  };
}

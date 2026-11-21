/** Audience/display binding shared by enqueue and final claim. Source SQL owns provenance. */
import type { CanonicalPublicationOrigin } from "./publication-notice.ts";
import { publicationParamsValid, publicationTemplateVersion, renderPublicationMessage } from "./publication-render.ts";

export function publicationDisclosureValid(origin: CanonicalPublicationOrigin, publicBaseUrl?: string): boolean {
  if (!origin || !publicationParamsValid(origin.params)) return false;
  const proof = origin.disclosure;
  if (!proof || !Array.isArray(proof.aboutPersonIds) || proof.aboutPersonIds.length === 0
    || new Set(proof.aboutPersonIds).size !== proof.aboutPersonIds.length
    || !Array.isArray(proof.subjectFirstNames) || proof.subjectFirstNames.length !== proof.aboutPersonIds.length
    || !Array.isArray(proof.driverFirstNames) || proof.driverFirstNames.length === 0) return false;
  if (origin.purpose === "cancellation") {
    // Publication v2 is a closed neutral invalidation; legacy dated event v1 is not this contract.
    return origin.template === "cancellation" && origin.templateVersion === String(publicationTemplateVersion(origin.template))
      && Object.keys(origin.params).length === 0
      && renderPublicationMessage(origin.template, origin.locale, { ...origin.params }, publicBaseUrl, Number(origin.templateVersion)) !== null;
  }
  if (origin.purpose !== "assignment" && origin.purpose !== "changed_assignment") return false;
  const expected = proof.recipientAudience === "driver" ? "driver-assignment.v1"
    : proof.recipientAudience === "requester" ? "rider-assignment.v1" : null;
  if (!expected || origin.template !== expected || origin.templateVersion !== String(publicationTemplateVersion(expected))
    || !renderPublicationMessage(origin.template, origin.locale, { ...origin.params }, publicBaseUrl, Number(origin.templateVersion))) return false;
  if (proof.recipientAudience === "requester") {
    return proof.driverFirstNames.every(name => name === origin.params.driverFirstName);
  }
  try {
    const names: unknown = JSON.parse(origin.params.firstNames!);
    if (!Array.isArray(names) || names.length !== proof.subjectFirstNames.length) return false;
    const actual = [...names].sort(), current = [...proof.subjectFirstNames].sort();
    return actual.every((name, index) => name === current[index]);
  } catch { return false; }
}

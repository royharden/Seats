/** Disclosure binding only. No network, database, or provider. */
import assert from "node:assert/strict";
import test from "node:test";
import type { Locale } from "@seats/i18n";
import { publicationDisclosureValid } from "../src/publication-disclosure.ts";
import { renderPublicationMessage } from "../src/publication-render.ts";
import type { CanonicalPublicationOrigin } from "../src/publication-notice.ts";

const publicBaseUrl = "https://synthetic.seats.example";
const rider = { driverFirstName: "Sam", vehicle: "Blue Ford F-150", readyWindow: "09:10–09:20", leg: "outbound" };
const driver = {
  firstNames: JSON.stringify(["Ana", "Lee"]),
  stops: JSON.stringify([{ label: "Ana", time: "09:10" }, { label: "Lee", time: "09:20" }]),
  signInUrl: `${publicBaseUrl}/app`,
  leg: "outbound",
};

function origin(patch: Partial<CanonicalPublicationOrigin> = {}): CanonicalPublicationOrigin {
  const disclosure = {
    recipientAudience: "requester" as const,
    aboutPersonIds: ["person-ana"],
    subjectFirstNames: ["Ana"],
    driverFirstNames: ["Ana"],
    ...patch.disclosure,
  };
  return {
    sourceOutboxId: "outbox",
    planId: "plan",
    assignmentIds: ["assignment"],
    tenantId: "tenant",
    occurrenceId: "occurrence",
    occurrenceRevision: "1",
    planRevision: "1",
    recipientPersonId: "recipient",
    contactRevision: "1",
    template: "cancellation",
    templateVersion: "2",
    params: {},
    logicalKey: "key",
    purpose: "cancellation",
    expiresAt: null,
    locale: "en",
    consentRevision: "1",
    recipientAuthorityRevision: "1",
    ...patch,
    disclosure,
  };
}

test("missing origin, invalid params, and a broken disclosure are false", () => {
  // what_bug_this_catches: a notice with no people, repeated people, or a mismatched name list still counts as disclosed.
  assert.equal(publicationDisclosureValid(undefined as unknown as CanonicalPublicationOrigin), false);
  assert.equal(publicationDisclosureValid(origin({ params: null as unknown as CanonicalPublicationOrigin["params"] })), false);
  assert.equal(publicationDisclosureValid(origin({ disclosure: { ...origin().disclosure, aboutPersonIds: [] } })), false);
  assert.equal(publicationDisclosureValid(origin({ disclosure: { ...origin().disclosure, aboutPersonIds: ["person-ana", "person-ana"], subjectFirstNames: ["Ana", "Ana"] } })), false);
  assert.equal(publicationDisclosureValid(origin({ disclosure: { ...origin().disclosure, aboutPersonIds: ["person-ana", "person-lee"], subjectFirstNames: ["Ana"] } })), false);
  assert.equal(publicationDisclosureValid(origin({ disclosure: { ...origin().disclosure, driverFirstNames: [] } })), false);
});

test("a purpose outside cancellation and assignment is false", () => {
  // what_bug_this_catches: an unrelated purpose inherits the cancellation disclosure.
  assert.equal(publicationDisclosureValid(origin({ purpose: "reminder" as CanonicalPublicationOrigin["purpose"] })), false);
});

test("cancellation is true only for the current empty-params render", () => {
  // what_bug_this_catches: a dated or non-rendering cancellation is treated as the neutral publication v2 notice.
  const accepted = origin();
  const rendered = renderPublicationMessage(accepted.template, accepted.locale, { ...accepted.params }, undefined, Number(accepted.templateVersion));
  assert.notEqual(rendered, null);
  assert.equal(publicationDisclosureValid(accepted), true);
  assert.equal(publicationDisclosureValid(origin({ params: { sunday: "2026-10-18" } })), false);
  const french = origin({ locale: "fr" as Locale });
  assert.equal(renderPublicationMessage(french.template, french.locale, {}, undefined, 2), null);
  assert.equal(publicationDisclosureValid(french), false);
});

test("requester names must all equal params.driverFirstName", () => {
  // what_bug_this_catches: a requester disclosure names a driver the rendered assignment does not.
  const base = {
    template: "rider-assignment.v1",
    templateVersion: "1",
    params: rider,
    disclosure: {
      recipientAudience: "requester" as const,
      aboutPersonIds: ["person-ana"],
      subjectFirstNames: ["Ana"],
      driverFirstNames: ["Sam", "Sam"],
    },
  };
  for (const purpose of ["assignment", "changed_assignment"] as const) {
    assert.equal(publicationDisclosureValid(origin({ ...base, purpose }), publicBaseUrl), true);
  }
  assert.equal(publicationDisclosureValid(origin({
    ...base,
    purpose: "assignment",
    disclosure: { ...base.disclosure, driverFirstNames: ["Sam", "Lee"] },
  }), publicBaseUrl), false);
});

test("driver names must match params.firstNames and invalid JSON is false", () => {
  // what_bug_this_catches: a driver text lists different riders than the disclosure, or a broken name list is accepted.
  const matched = origin({
    purpose: "assignment",
    template: "driver-assignment.v1",
    templateVersion: "1",
    params: driver,
    disclosure: {
      recipientAudience: "driver",
      aboutPersonIds: ["person-ana", "person-lee"],
      subjectFirstNames: ["Lee", "Ana"],
      driverFirstNames: ["Sam"],
    },
  });
  assert.notEqual(renderPublicationMessage(matched.template, matched.locale, { ...matched.params }, publicBaseUrl, 1), null);
  assert.equal(publicationDisclosureValid(matched, publicBaseUrl), true);
  assert.equal(publicationDisclosureValid(origin({
    ...matched,
    disclosure: { ...matched.disclosure, subjectFirstNames: ["Ana", "Noah"] },
  }), publicBaseUrl), false);
  assert.equal(publicationDisclosureValid(origin({
    ...matched,
    params: { ...driver, firstNames: "not-json" },
  }), publicBaseUrl), false);
});

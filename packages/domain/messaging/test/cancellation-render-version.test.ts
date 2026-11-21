/** Actual renderers only. Locale copy is UNREVIEWED for es/pt-BR; no target/send acceptance. */
import test from "node:test";
import assert from "node:assert/strict";
import { CATALOGUE_REVIEW, PUBLICATION_CANCELLATION_VERSION, render, renderPublicationCancellation, segmentCount, templateVersion, type Locale } from "@seats/i18n";
import { assignmentTemplate, publicationTemplateVersion, renderPublicationMessage } from "../src/publication-render.ts";

const expected:Record<Locale,string>={en:"Seats: the 2026-10-18 meeting is cancelled. This replaces any earlier text.",
  es:"Seats: la reunión del 2026-10-18 se canceló. Esto reemplaza cualquier mensaje anterior.",
  "pt-BR":"Seats: a reunião de 2026-10-18 foi cancelada. Isto substitui qualquer mensagem anterior."};
for(const locale of ["en","es","pt-BR"] as Locale[]) {
  test(`legacy event1 ${locale} keeps date/meeting/version and rejects missing dates`,()=>{
    // what_bug_this_catches: shared cancellation id silently changes the meaning of old event queues.
    const result=renderPublicationMessage("cancellation",locale,{sunday:"2026-10-18"},undefined,1);
    assert.ok(result);assert.equal(result.text,expected[locale]);assert.equal(result.version,1);
    const invalidDates: Record<string, string | number>[] = [{},{sunday:""},{sunday:"   "},{sunday:20261018}];
    for(const params of invalidDates) {
      assert.equal(render("cancellation",locale,params),null);
      assert.equal(renderPublicationMessage("cancellation",locale,params,undefined,1),null);
    }
  });
  test(`publication2 ${locale} is an exact closed neutral invalidation`,()=>{
    const result=renderPublicationMessage("cancellation",locale,{},undefined,2);assert.ok(result);
    assert.equal(result.version,2);assert.equal(result.segmentCount,segmentCount(result.text));
    assert.doesNotMatch(result.text,/undefined|2026|Sam|meeting|reunión|reunião|https:|not arranged yet|under way/);
    if(locale==="en")assert.equal(result.text,"Seats: an earlier ride arrangement no longer applies. Check your current ride details with your community leaders.");
    const extraParams: Record<string, string | number>[] = [{sunday:"2026-10-18"},{leg:"return"},{address:"private"},{phone:"private"},{entryCode:"private"},{link:"https://private.invalid"},{firstNames:"Sam"}];
    for(const params of extraParams) {
      assert.equal(renderPublicationCancellation(locale,params),null);
      assert.equal(renderPublicationMessage("cancellation",locale,params,undefined,2),null);
    }
    for(const version of [undefined,0,3,1.5,NaN,Infinity])assert.equal(renderPublicationMessage("cancellation",locale,{},undefined,version),null);
  });
  test(`publication2 ${locale} rejects non-record and hidden-key params at runtime`,()=>{
    // what_bug_this_catches: Object.keys-only validation accepts arrays/primitives and non-JSON empty shapes.
    const hidden = Object.defineProperty({}, "phone", { value: "private", enumerable: false });
    const symbolKey = { [Symbol("private")]: "private" };
    const invalidParams: unknown[] = [null, undefined, [], true, false, 1, "", new Date("2026-10-18T00:00:00Z"),
      new Map(), Object.create({ phone: "private" }), hidden, symbolKey];
    for (const value of invalidParams) {
      // Deliberately bypass the static record type to exercise malformed runtime input.
      const params = value as Record<string, string | number>;
      assert.equal(renderPublicationCancellation(locale, params), null);
      assert.equal(renderPublicationMessage("cancellation", locale, params, undefined, 2), null);
    }
    assert.equal(renderPublicationCancellation(locale, Object.create(null))?.version, 2);
  });
}
test("explicit publication version contract stays distinct from legacy catalogue and rich assignment classification",()=>{
  assert.equal(templateVersion("cancellation"),1);assert.equal(PUBLICATION_CANCELLATION_VERSION,2);
  assert.equal(publicationTemplateVersion("cancellation"),2);assert.equal(assignmentTemplate("cancellation"),false);
  for(const id of ["driver-assignment.v1","rider-assignment.v1"])assert.equal(publicationTemplateVersion(id),1);
  for(const id of ["assignment","event_reminder","unknown"])assert.equal(publicationTemplateVersion(id),null);
  assert.equal(CATALOGUE_REVIEW.es,"unreviewed placeholder");assert.equal(CATALOGUE_REVIEW["pt-BR"],"unreviewed placeholder");
});
test("missing locales and unsupported versions fail closed without a fallback language",()=>{
  // Deliberately bypass the static locale union to exercise untrusted runtime input.
  for(const locale of ["fr","__proto__",""] as unknown as Locale[])assert.equal(renderPublicationMessage("cancellation",locale,{},undefined,2),null);
  assert.equal(renderPublicationMessage("cancellation","fr" as Locale,{sunday:"2026-10-18"},undefined,1),null);
  assert.equal(renderPublicationMessage("event_reminder","en",{},undefined,2),null);
  assert.equal(renderPublicationMessage("rider-assignment.v1","en",{},undefined,2),null);
});
test("legacy and publication renderers reject prototype or non-string locales without coercion",()=>{
  // what_bug_this_catches: prototype properties are called as catalogue templates, or ['en'] coerces to a locale.
  for (const invalid of ["__proto__", "toString", "constructor", ["en"], new String("en"), null, 7]) {
    const locale = invalid as unknown as Locale;
    assert.equal(render("cancellation", locale, { sunday: "2026-10-18" }), null);
    assert.equal(renderPublicationMessage("cancellation", locale, { sunday: "2026-10-18" }, undefined, 1), null);
    assert.equal(renderPublicationCancellation(locale, {}), null);
    assert.equal(renderPublicationMessage("cancellation", locale, {}, undefined, 2), null);
  }
  for (const id of ["__proto__", "toString", "constructor"]) {
    assert.equal(render(id, "en", {}), null); assert.equal(templateVersion(id), null);
  }
});

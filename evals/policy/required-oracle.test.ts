// Delta to the recovered D13 oracle.test.ts + support.ts, not a second oracle.
// Accepted basis: 02-policy-matching.md P02/P03/P05/P07-P09/P12-P17 and D13;
// BL-028 A1-A4/G2/G4. Expected findings below are literal requirement outcomes.
import assert from "node:assert/strict";
import test from "node:test";
import { evaluateRoute, withoutPerson,
  type Decision, type RouteInput, type SegmentContext } from "../../packages/policy/src/index.ts";
import { DANIEL, GRACE, context, labelVariants, legRoute, mirrorSpecs,
  runDanielAndGrace, type Links, type Spec } from "./support.ts";

const boy = (id: string, age: number): Spec => ({ id, sex: "male", age });
const girl = (id: string, age: number): Spec => ({ id, sex: "female", age });
const woman = (id: string): Spec => girl(id, 40);
const man = (id: string): Spec => boy(id, 40);
const allow: Decision = "allow";
const deny: Decision = "deny";

// Recovered P13 already has own8+girl10 and own10+girl11. These are the
// other two explicitly required boundary combinations, not duplicate row IDs.
for (const [ownAge, unrelatedAge] of [[8, 11], [10, 10]] as const) {
  test(`P13-own${ownAge}-girl${unrelatedAge}: what_bug_this_catches=own under13 is personally accompanied but supervises nobody`, () => {
    const variants = runDanielAndGrace([[girl("mia", ownAge), girl("lily", unrelatedAge)]], { ownChildren: ["mia"] });
    assert.equal(variants.length, 16); // 2^2 roles x 2 legs x 2 mirrored drivers.
    for (const variant of variants) assert.equal(variant.decision, deny, variant.label);
  });
}

interface SupportCase {
  id: string;
  people: readonly Spec[];
  support: string | readonly string[];
  links?: Links;
  remaining: Decision;
  findings: Readonly<Record<string, Decision>>;
  what_bug_this_catches: string;
}
const SUPPORT: readonly SupportCase[] = [
  { id: "P02-wife-absent", people: [woman("a"), woman("wife")], support: "wife", links: { spouse: "wife" }, remaining: deny,
    findings: { a: deny }, what_bug_this_catches: "A recorded spouse who is not aboard cannot accompany an unrelated adult." },
  { id: "P02-wife-alone", people: [woman("a"), woman("wife")], support: "a", links: { spouse: "wife" }, remaining: allow,
    findings: { wife: allow }, what_bug_this_catches: "The recorded adult spouse's personal exemption survives the other adult's absence." },
  { id: "P03", people: [woman("a"), woman("b")], support: "b", remaining: deny, findings: { a: deny },
    what_bug_this_catches: "An adult cannot use a companion not actually aboard." },
  { id: "P05-boy13-alone", people: [boy("a", 13), boy("b", 15)], support: "b", remaining: deny,
    findings: { a: deny }, what_bug_this_catches: "The eventual pair of boys cannot legalize a segment with only the13-year-old." },
  { id: "P05-boy15-alone", people: [boy("a", 13), boy("b", 15)], support: "a", remaining: deny,
    findings: { b: deny }, what_bug_this_catches: "The eventual pair of boys cannot legalize a segment with only the15-year-old." },
  { id: "P07", people: [girl("a", 13), girl("b", 11), girl("c", 10)], support: "a", remaining: deny,
    findings: { b: deny, c: deny }, what_bug_this_catches: "The young girls lose 13+ support when their supporter leaves." },
  { id: "P08-boy-alone", people: [boy("a", 13), girl("b", 13)], support: "b", remaining: deny,
    findings: { a: deny }, what_bug_this_catches: "An absent girl cannot preserve mixed-pair permission for a lone boy." },
  { id: "P08-girl-alone", people: [boy("a", 13), girl("b", 13)], support: "a", remaining: deny,
    findings: { b: deny }, what_bug_this_catches: "An absent boy cannot preserve mixed-pair permission for a lone girl." },
  { id: "P09", people: [boy("a", 13), girl("b", 10)], support: "a", remaining: deny, findings: { b: deny },
    what_bug_this_catches: "Mixed-sex composition does not survive the actual absence of one person." },
  { id: "P12-man", people: [girl("a", 10), girl("b", 11), man("c")], support: "c", remaining: deny,
    findings: { a: deny, b: deny }, what_bug_this_catches: "A planned adult is not supervision on a later child-only segment." },
  { id: "P12-wife-absent", people: [girl("a", 13), girl("b", 15), woman("wife")], support: "wife", links: { spouse: "wife" }, remaining: deny,
    findings: { a: deny, b: deny }, what_bug_this_catches: "The driver's recorded wife cannot supply supervision to two girls while absent." },
  { id: "P12-wife-girl13", people: [girl("a", 13), girl("b", 15), woman("wife")], support: "b", links: { spouse: "wife" }, remaining: allow,
    findings: { a: allow, wife: allow }, what_bug_this_catches: "The wife and girl13 remain legal after girl15 leaves or before she boards." },
  { id: "P12-wife-girl15", people: [girl("a", 13), girl("b", 15), woman("wife")], support: "a", links: { spouse: "wife" }, remaining: allow,
    findings: { b: allow, wife: allow }, what_bug_this_catches: "The wife and girl15 remain legal after girl13 leaves or before she boards." },
  { id: "P12-wife-alone", people: [girl("a", 13), girl("b", 15), woman("wife")], support: ["a", "b"], links: { spouse: "wife" }, remaining: allow,
    findings: { wife: allow }, what_bug_this_catches: "The recorded wife's personal exemption does not depend on either girl remaining aboard." },
  { id: "P12-wife-girl13-alone", people: [girl("a", 13), girl("b", 15), woman("wife")], support: ["b", "wife"], links: { spouse: "wife" }, remaining: deny,
    findings: { a: deny }, what_bug_this_catches: "A lone girl13 cannot inherit the eventual wife's accompaniment or the full group's permission." },
  { id: "P12-wife-girl15-alone", people: [girl("a", 13), girl("b", 15), woman("wife")], support: ["a", "wife"], links: { spouse: "wife" }, remaining: deny,
    findings: { b: deny }, what_bug_this_catches: "A lone girl15 cannot inherit the eventual wife's accompaniment or the full group's permission." },
  { id: "P12-woman", people: [girl("a", 13), girl("b", 10), woman("c")], support: "a", remaining: deny,
    findings: { b: allow, c: deny }, what_bug_this_catches: "The adult may support the younger girl while separately failing her own 13+ requirement." },
  { id: "P13", people: [girl("a", 13), girl("b", 10)], support: "a", links: { ownChildren: ["a"] }, remaining: deny,
    findings: { b: deny }, what_bug_this_catches: "A recorded own child's exemption does not extend to an unrelated child after departure." },
  { id: "P14-son", people: [boy("a", 13), woman("b")], support: "a", links: { ownChildren: ["a"] }, remaining: deny,
    findings: { b: deny }, what_bug_this_catches: "An adult woman's 13+ own-son support must remain aboard." },
  { id: "P14-daughter", people: [girl("a", 13), woman("b")], support: "a", links: { ownChildren: ["a"] }, remaining: deny,
    findings: { b: deny }, what_bug_this_catches: "An own daughter supplies adult accompaniment by presence, not a permanent route flag." },
  { id: "P15", people: [woman("a"), boy("b", 13)], support: "b", links: { parents: [["a", "b"]] }, remaining: deny,
    findings: { a: deny }, what_bug_this_catches: "A woman's parent link cannot accompany her after her child alights." },
  { id: "P16", people: [woman("a"), girl("b", 13)], support: "b", remaining: deny, findings: { a: deny },
    what_bug_this_catches: "An unrelated13-year-old must actually accompany the adult." },
  { id: "P17", people: [boy("a", 13), girl("b", 13), boy("c", 10)], support: "a", remaining: allow,
    findings: { b: allow, c: allow }, what_bug_this_catches: "Losing one supporter must not falsely deny a still-valid mixed pair with another13-year-old." },
];

function supportIds(row: SupportCase): readonly string[] {
  return typeof row.support === "string" ? [row.support] : row.support;
}

function checkSegments(route: RouteInput, ctx: SegmentContext,
  expected: readonly { aboard: readonly string[]; decision: Decision }[], row: SupportCase): void {
  const actual = evaluateRoute(route, ctx);
  assert.equal(actual.segments.length, expected.length, "A driven segment cannot disappear.");
  for (const [index, segment] of actual.segments.entries()) {
    const oracle = expected[index]!;
    assert.deepEqual([...segment.aboard].sort(), [...oracle.aboard].sort());
    assert.equal(segment.from, index === 0 ? "origin" : route.stops[index - 1]!.stopId);
    assert.equal(segment.to, route.stops[index]!.stopId);
    assert.equal(segment.decision.overall, oracle.decision);
    assert.equal(segment.decision.dimensions.accompaniment.decision, oracle.decision);
    if (supportIds(row).every((id) => !segment.aboard.includes(id)) && segment.aboard.length > 0) {
      assert.deepEqual(Object.fromEntries(segment.decision.occupants.map((p) => [p.id, p.decision])), row.findings);
    }
  }
  assert.equal(actual.overall, expected.some((s) => s.decision === deny) ? deny : allow);
  const first = expected.findIndex((s) => s.decision !== allow);
  assert.equal(actual.firstNonAllowing, first === -1 ? null : first);
}

for (const row of SUPPORT) {
  for (const mirrored of [false, true]) {
    const driver = mirrored ? GRACE : DANIEL;
    const people = mirrored ? mirrorSpecs(row.people) : row.people;
    for (const [labelIndex, labelled] of labelVariants(people).entries()) {
      for (const direction of ["outbound", "return"] as const) {
        test(`${row.id}/${driver.id}/${direction}/roles${labelIndex}: what_bug_this_catches=${row.what_bug_this_catches}`, () => {
          const ctx = context(driver, row.links);
          const base = legRoute([labelled], direction);
          const ids = labelled.map((p) => p.id);
          const support = supportIds(row);
          const remaining = ids.filter((id) => !support.includes(id));
          const full = { aboard: ids, decision: allow };
          const absent = { aboard: remaining, decision: row.remaining };
          const empty = { aboard: [], decision: allow };
          checkSegments(base, ctx, direction === "outbound" ? [empty, full] : [full], row);
          // No-show/withdrawal: the scheduled person never becomes actual support.
          checkSegments(support.reduce((route, id) => withoutPerson(route, id), base), ctx,
            direction === "outbound" ? [empty, absent] : [absent], row);
          // Early alighting: full composition first, then a separately judged suffix.
          const early: RouteInput = { ...base, stops: [
            ...(direction === "outbound" ? [base.stops[0]!] : []),
            { stopId: "support-dropped-first", board: [], alight: support },
            { stopId: "remaining-destination", board: [], alight: remaining },
          ] };
          checkSegments(early, ctx, direction === "outbound" ? [empty, full, absent] : [full, absent], row);
          if (direction === "outbound") {
            // Support is scheduled later: deny/allow the earlier actual subset,
            // rather than validating the union of eventual passengers.
            const notYetBoarded: RouteInput = { ...base, stops: [
              { stopId: "remaining-pickup", board: remaining, alight: [] },
              { stopId: "support-later-pickup", board: support, alight: [] },
              { stopId: "all-destination", board: [], alight: ids },
            ] };
            checkSegments(notYetBoarded, ctx, [empty, absent, full], row);
          }
        });
      }
    }
  }
}

for (const driver of [DANIEL, GRACE]) {
  const girlSpecs = driver === DANIEL ? [girl("mia", 13)] : mirrorSpecs([girl("mia", 13)]);
  test(`D13/${driver.id}/active-vs-inactive: what_bug_this_catches=only an active per-adult guardian link creates own-child status`, () => {
    const route = legRoute([[{ ...girlSpecs[0]!, household: true }]], "outbound");
    const active = context(driver, { ownChildren: ["mia"] });
    assert.equal(evaluateRoute(route, active).overall, allow);
    const inactive = { ...active, relationships: { ...active.relationships,
      guardianLinks: active.relationships.guardianLinks.map((link) => ({ ...link, active: false })) } };
    assert.equal(evaluateRoute(route, inactive).overall, "missing_fact");
    assert.equal(evaluateRoute(route, context(driver)).overall, "missing_fact");
  });
  test(`P14/${driver.id}/own-daughter12: what_bug_this_catches=own daughter12 does not accompany an opposite-sex adult`, () => {
    const specs = [girl("mia", 12), woman("carla")];
    const groups = [driver === DANIEL ? specs : mirrorSpecs(specs)];
    const variants = labelVariants(groups.flat());
    for (const labelled of variants) {
      for (const direction of ["outbound", "return"] as const) {
        assert.equal(evaluateRoute(legRoute([labelled], direction), context(driver, { ownChildren: ["mia"] })).overall, deny);
      }
    }
  });
  test(`G4/${driver.id}/independent-legs: what_bug_this_catches=outbound support never certifies the return car`, () => {
    const specs = [girl("a", 13), girl("b", 11), girl("c", 10)];
    const people = driver === DANIEL ? specs : mirrorSpecs(specs);
    const outbound = legRoute([people], "outbound");
    const returning = withoutPerson(legRoute([people], "return"), "a");
    assert.equal(evaluateRoute(outbound, context(driver)).overall, allow);
    assert.equal(evaluateRoute(returning, context(driver)).overall, deny);
  });
  test(`P17/${driver.id}/both-supporters-withdrawn: what_bug_this_catches=removing the last13-plus person differs from losing only one`, () => {
    const specs = [boy("a", 13), girl("b", 13), boy("c", 10)];
    const people = driver === DANIEL ? specs : mirrorSpecs(specs);
    const route = legRoute([people], "outbound");
    const ctx = context(driver);
    assert.equal(evaluateRoute(withoutPerson(route, "a"), ctx).overall, allow);
    assert.equal(evaluateRoute(withoutPerson(withoutPerson(route, "a"), "b"), ctx).overall, deny);
  });
}

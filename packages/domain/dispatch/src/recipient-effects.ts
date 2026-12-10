/** Publication produces intended notices from canonical CURRENT consent routing.
 * Route display/disclosure are required current server ports; no guessed pickup
 * window, expiry, contact authority or provider text enters this producer. */
import { planNotices } from "../../consent/src/text-consent.ts";
import type { IsoDate } from "../../people/src/dates.ts";
import { sendableFirstName } from "../../../shared/src/first-name.ts";
import type { DisclosureGrant, PersistedAssignment, PublicationSqlDependencies, PublicationTx, RecipientEffects } from "./publication-sql.ts";
import type { PlanWrite, PublicationNotice } from "./sunday-publication.ts";
import { PublicationUnavailable } from "./sunday-publication.ts";

export interface PublicationDisplaySource {
  /** Data already scoped to these exact subject IDs/assignments. No another party
   * name in requester text. Driver stop labels are permitted FIRST names only.
   * Missing actual ready times hold; from_time includes buffers, not a ready time. */
  read(tx: PublicationTx, input: { plan: PlanWrite; recipientPersonId: string; audience: "driver" | "requester";
    direction: "outbound" | "return"; aboutPersonIds: readonly string[]; assignments: readonly PersistedAssignment[] }): Promise<{
      template: string; templateVersion: string; params: Readonly<Record<string, string>>;
      displayedSubjectIds: readonly string[];
    } | null>;
  /** Must derive current contact scope and policy-qualified expiry, same Tx.
   * This source module invents no three-hour retention/consent value. */
  disclosure(tx: PublicationTx, plan: PlanWrite, assignments: readonly PersistedAssignment[]): Promise<readonly DisclosureGrant[] | null>;
}
const epoch = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v));
const safeKeys = new Set(["firstNames", "stops", "signInUrl", "driverFirstName", "vehicle", "readyWindow", "leg"]);
function safeParams(params: Readonly<Record<string, string>>, audience: "driver" | "requester", direction: "outbound" | "return", trustedOrigin: string): boolean {
  if (!params || Object.entries(params).some(([k, v]) => !safeKeys.has(k) || typeof v !== "string" || v.length > 1000 || /[\r\n]/.test(v))) return false;
  const keys = audience === "driver" ? ["firstNames", "stops", "signInUrl", "leg"] : ["driverFirstName", "vehicle", "readyWindow", "leg"];
  if (Object.keys(params).length !== keys.length || keys.some(k => !params[k])) return false;
  if (params.leg !== direction) return false;
  if (audience === "driver") {
    try {
      const names: unknown = JSON.parse(params.firstNames!), stops: unknown = JSON.parse(params.stops!);
      if (!Array.isArray(names) || names.length === 0 || names.some(n => !sendableFirstName(n))
        || !Array.isArray(stops) || stops.length === 0 || stops.some(s => !s || typeof s !== "object"
          || Object.keys(s).length !== 2 || !names.includes(s.label) || typeof s.time !== "string" || !/^\d{2}:\d{2}(–\d{2}:\d{2})?$/.test(s.time))) return false;
    } catch { return false; }
  }
  // Same rule the render applies later (publication-render.ts), so publish and send agree.
  if (audience === "requester" && !sendableFirstName(params.driverFirstName)) return false;
  if (params.signInUrl) {
    try { const url = new URL(params.signInUrl); if (url.origin !== trustedOrigin || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/app") return false; }
    catch { return false; }
  }
  return true;
}

export function createSqlInitialPublicationRecipientEffects(display: PublicationDisplaySource, publicBaseUrl: string): PublicationSqlDependencies["recipientEffects"] {
  const base = new URL(publicBaseUrl);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash || base.pathname !== "/") throw new PublicationUnavailable();
  const trustedOrigin = base.origin;
  return async (tx, plan, _planId, planRevision, assignments): Promise<RecipientEffects | null> => {
    plan = structuredClone(plan); assignments = structuredClone(assignments);
    // Successor/diff notices require actual previously-announced subject and
    // timing comparisons. Never silently treat a changed pickup as first notice.
    // The main repository supports an explicitly reconciled successor producer;
    // this initial-Sunday factory cannot certify that still-unbuilt adapter.
    if (plan.revisions.plan !== "0") throw new PublicationUnavailable();
    const dates = await tx.query<{ occurrence_date: string }>("SELECT local_date::text AS occurrence_date FROM occurrence WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid", [plan.tenantId, plan.occurrenceId]);
    if (dates.length !== 1 || !/^\d{4}-\d{2}-\d{2}$/.test(dates[0]!.occurrence_date)) throw new PublicationUnavailable();
    const on = dates[0]!.occurrence_date as IsoDate;
    const subjects = [...new Set(assignments.flatMap(a => [...a.personIds]))];
    const drivers = [...new Set(assignments.map(a => a.driverId))];
    const riderRecipients = await planNotices(tx, subjects, on);
    const driverRecipients = (await planNotices(tx, drivers, on)).filter(p => p.channel === "own" && p.personId === p.about && drivers.includes(p.personId));
    const groups = new Map<string, { recipient: string; audience: "driver" | "requester"; direction: "outbound" | "return"; locale: "en" | "es" | "pt-BR"; phone: string; subjects: Set<string> }>();
    for (const [audience, rows] of [["requester", riderRecipients], ["driver", driverRecipients]] as const) for (const row of rows) {
      // An opted-out/unknown recipient never becomes a send permission. The
      // future call-list reconciliation must preserve its owned reachability gap.
      if (row.status !== "receiving" || !row.phone || !row.language) continue;
      for (const direction of ["outbound", "return"] as const) {
        const relevant = assignments.filter(a => a.direction === direction && (audience === "driver" ? a.driverId === row.personId : a.personIds.includes(row.about)));
        if (relevant.length === 0) continue;
        const key = `${row.personId}/${audience}/${direction}`;
        let group = groups.get(key);
        if (!group) { group = { recipient: row.personId, audience, direction, locale: row.language, phone: row.phone, subjects: new Set() }; groups.set(key, group); }
        if (group.locale !== row.language || group.phone !== row.phone) throw new PublicationUnavailable();
        for (const person of audience === "driver" ? relevant.flatMap(a => [...a.personIds]) : [row.about]) group.subjects.add(person);
      }
    }
    const notices: PublicationNotice[] = [];
    for (const group of groups.values()) {
      const aboutPersonIds = [...group.subjects].sort();
      const linked = assignments.filter(a => a.direction === group.direction && a.personIds.some(p => group.subjects.has(p)) && (group.audience !== "driver" || a.driverId === group.recipient));
      if (aboutPersonIds.length === 0 || linked.length === 0) throw new PublicationUnavailable();
      const epochs = await tx.query<{ contact_revision: string; consent_revision: string; authority_revision: string }>(`SELECT c.revision::text AS contact_revision,t.revision::text AS consent_revision,m.revision::text AS authority_revision
        FROM contact_point c JOIN text_consent t ON t.tenant_id=c.tenant_id AND t.person_id=c.person_id AND t.phone=c.value AND t.state='given'
        JOIN membership m ON m.tenant_id=c.tenant_id AND m.person_id=c.person_id AND 'member'=ANY(m.capabilities)
        WHERE c.tenant_id=$1::uuid AND c.person_id=$2::uuid AND c.kind='phone' AND c.value=$3 AND c.state IN('verified','unverified')`, [plan.tenantId, group.recipient, group.phone]);
      const pins = epochs[0]; if (epochs.length !== 1 || !pins || !epoch(pins.contact_revision) || !epoch(pins.consent_revision) || !epoch(pins.authority_revision)) throw new PublicationUnavailable();
      const rendered = await display.read(tx, { plan, recipientPersonId: group.recipient, audience: group.audience, direction: group.direction, aboutPersonIds, assignments: linked });
      if (!rendered || rendered.template !== `${group.audience === "driver" ? "driver" : "rider"}-assignment.v1` || rendered.templateVersion !== "1"
        || !Array.isArray(rendered.displayedSubjectIds)||JSON.stringify([...rendered.displayedSubjectIds].sort())!==JSON.stringify(aboutPersonIds)
        || !safeParams(rendered.params, group.audience, group.direction, trustedOrigin)) throw new PublicationUnavailable();
      notices.push({ tenantId: plan.tenantId, occurrenceId: plan.occurrenceId, occurrenceRevision: plan.revisions.occurrence, planRevision,
        recipientPersonId: group.recipient, recipientAudience: group.audience, aboutPersonIds, displayedSubjectIds:[...rendered.displayedSubjectIds],assignmentIds: linked.map(a => a.assignmentId),
        contactRevision: pins.contact_revision, consentRevision: pins.consent_revision, recipientAuthorityRevision: pins.authority_revision,
        locale: group.locale, purpose: "assignment", expiresAt: null, template: rendered.template, templateVersion: rendered.templateVersion,
        params: { ...rendered.params }, logicalKey: [plan.tenantId, plan.occurrenceId, planRevision, group.recipient, "assignment", rendered.template, rendered.templateVersion, group.direction].join("/") });
    }
    const grants = await display.disclosure(tx, plan, assignments);
    if (!grants) throw new PublicationUnavailable();
    return { grants: structuredClone(grants), notices: notices.map(n => ({ ...n, recipientKind: "member" as const })) };
  };
}

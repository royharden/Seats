import { matchesEventCutoff, readMatchingEventEdition } from "./one-off-matching-edition.ts";
import { allowsLocalSyntheticSource, type SyntheticSourceScope, type VerifiedLocalSyntheticRuntime } from "../../../../packages/db/src/local-synthetic-runtime.ts";
import { createStoredPlanningPorts } from "../../../../packages/domain/dispatch/src/planning-sql.ts";
import { authorizeCurrentPurpose } from "../../../../packages/domain/auth/src/current-purpose.ts";
import { canonicalDigest } from "../../../../packages/shared/src/digest.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import { createSqlInitialPublicationRecipientEffects } from "../../../../packages/domain/dispatch/src/recipient-effects.ts";
import { PublicationUnavailable } from "../../../../packages/domain/dispatch/src/sunday-publication.ts";
import { supersedeAssignmentNotices } from "../../../../packages/domain/messaging/src/outbound.ts";
import { renderPublicationMessage } from "../../../../packages/domain/messaging/src/publication-render.ts";
import { createHeldPublicationSqlSupplyReader, type HeldSupplySqlDependencies } from "../../../../packages/domain/supply/src/matching-held-publication-sql.ts";
import { createStoredSupplySupplement } from "../../../../packages/domain/supply/src/stored-supplement.ts";
import type { RouteDeps } from "../platform/session.ts";
import type { PublicationPorts, PublicationRequestContext } from "../routes/dispatch/index.ts";
import { createInitialSundayDisposition, initialSundayNotified } from "./initial-sunday-facts.ts";
import { readFirstSundayCoverage, type FirstSundayCoverage } from "./first-sunday-coverage.ts";
import { createFirstSundayDisclosure } from "./first-sunday-disclosure.ts";
import { createOriginalRequestPlanningDemandSource, type PlanningDemandSourceOptions } from "./planning-demand-source.ts";
import { createSqlPreparationSupplyReader } from "./preparation-supply.ts";
import { createInitialPublicationDisplay } from "./publication-display.ts";
import { createOriginalRequestProducerAuthority } from "./producer-authority.ts";
import { createTransactionAssignmentTiming, type TransactionAssignmentTimingOptions } from "./publication-timing-runtime.ts";
import { createCanonicalStoredSourceOptions, type QualifiedProducerConfigurationSelection } from "./stored-source-config.ts";

/** Bootstrap supplies these server-owned readers only for a fully provisioned
 * first-Sunday source. A source usable for the driver's own offer is insufficient. */
export interface SundayPublicationSource {
  seal: VerifiedLocalSyntheticRuntime;
  scope: Readonly<SyntheticSourceScope>;
  policy: TransactionAssignmentTimingOptions["policy"];
  demand: Pick<PlanningDemandSourceOptions, "personSources" | "requestSources">;
  coverage: Readonly<FirstSundayCoverage>;
  configuration: Readonly<QualifiedProducerConfigurationSelection>;
  acceptedSmsIntake?: NonNullable<HeldSupplySqlDependencies["acceptedSmsIntake"]>;
  candidateFingerprint: string;
  publicBaseUrl: string;
}

export function createSundayPublicationForRequest(deps: Pick<RouteDeps, "auth">, source: SundayPublicationSource) {
  const { seal, candidateFingerprint, publicBaseUrl } = source;
  const scope = Object.freeze({ ...source.scope });
  const policy = Object.freeze({ ...source.policy });
  const coverage = Object.freeze({ ...source.coverage });
  const configuration = structuredClone(source.configuration);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  if (policy.tenantId !== scope.tenantId || !candidateFingerprint?.trim()
    || ![coverage.coverageId,coverage.riderId,coverage.driverId,coverage.requestId,coverage.offerId].every(id=>uuid.test(id))
    || !/^[1-9]\d*$/.test(coverage.inputVersion) || !Number.isSafeInteger(Number(coverage.inputVersion))
    || coverage.driverId===coverage.riderId || !configuration || configuration.qualification!=="synthetic-fixture"
    || configuration.tenantId!==scope.tenantId || configuration.occurrenceId!==policy.occurrenceId
    || configuration.fixtureRef!==scope.fixtureRef || configuration.authorityRef!==scope.authorityRef
    || configuration.sourceRevision!==scope.sourceRevision || configuration.matrixRevision!==policy.matrixRevision
    || configuration.matrixAuthorityRef!==policy.matrixAuthorityRef || configuration.configSourceRevision!==policy.configSourceRevision
    || configuration.configAuthorityRef!==policy.configAuthorityRef) {
    throw new PublicationUnavailable();
  }
  const demandOptions: PlanningDemandSourceOptions = {
    qualification: "synthetic-fixture", localSyntheticContext: seal, syntheticScope: scope,
    personSources: structuredClone(new Map(source.demand.personSources)),
    requestSources: structuredClone(new Map(source.demand.requestSources)),
  };
  const display = createInitialPublicationDisplay(publicBaseUrl);
  const timing = createTransactionAssignmentTiming({ source: scope, policy });
  const supplement = createStoredSupplySupplement(createCanonicalStoredSourceOptions(scope));
  // The canonical held reader treats missing historical SMS evidence as unknown.
  const acceptedSmsIntake = source.acceptedSmsIntake?.bind(source);
  return (context: Readonly<PublicationRequestContext>): PublicationPorts => {
    const { actorId, key, request, mode } = context;
    if (key.tenantId !== scope.tenantId || key.occurrenceId !== policy.occurrenceId || mode !== (coverage.event ? "leader_event" : "weekly_automatic")) {
      throw new PublicationUnavailable();
    }
    const authority = createOriginalRequestProducerAuthority(deps, request, key);
    async function authorize(tx: PublicationTx) {
      if (!(await allowsLocalSyntheticSource(seal, { query: async sql => ({ rows: await tx.query(sql) }) }, scope))) {
        throw new PublicationUnavailable();
      }
      if ((await authority(tx, key))?.actorId !== actorId) throw new PublicationUnavailable();
    }
    const planning = createStoredPlanningPorts({
      async relationships(tx, actual) {
        if (actual.tenantId!==key.tenantId || actual.occurrenceId!==key.occurrenceId) return null;
        await authorize(tx);
        const result = await readFirstSundayCoverage(tx,actual,actorId,coverage,scope,0);
        await authorize(tx);
        return result?.relationships ?? null;
      },
      notified: initialSundayNotified,
    });
    const disposition = createInitialSundayDisposition(planning.controls);
    const finalDisclosureCheck = new WeakMap<PublicationTx, () => Promise<void>>();
    async function currentGrant(tx: PublicationTx) {
      await authorize(tx);
      const identity = await deps.auth.currentSession(tx,request);
      if (!identity) return null;
      const admission = await authorizeCurrentPurpose(tx,identity,{...key,purpose:"publish-plan"});
      return admission.ok && admission.actor.actorId===actorId ? admission.grant : null;
    }
    const held: HeldSupplySqlDependencies = {
      async authorize(actual, tx) {
        if (actual.tenantId !== key.tenantId || actual.occurrenceId !== key.occurrenceId) return false;
        await authorize(tx);
        return true;
      },
      disposition, supplement, ...(acceptedSmsIntake ? { acceptedSmsIntake } : {}),
    };
    const demands = new WeakMap<PublicationTx, ReturnType<typeof createOriginalRequestPlanningDemandSource>>();
    return {
      candidateFingerprint,
      recheckProposalSource: true,
      async controls(tx, actual) {
        await authorize(tx);
        if (actual.tenantId!==key.tenantId || actual.occurrenceId!==key.occurrenceId
          || !await readFirstSundayCoverage(tx,{...key,inputVersion:coverage.inputVersion},actorId,coverage,scope,0)) return null;
        const controls = await planning.controls(tx, actual);
        if (coverage.event) {
          const event = await readMatchingEventEdition(tx, { ...key, inputVersion: Number(coverage.inputVersion),
            occurrenceRevision: coverage.event.revision, previewDigest: coverage.event.digest });
          if (!event || controls?.mode !== "leader_event" || !matchesEventCutoff(controls.publishBefore, event.publishAt)) return null;
        }
        return controls;
      },
      context: planning.context,
      readers: {
        demand: {
          confirmedLegsForMatching(actual, tx) {
            let reader = demands.get(tx);
            if (!reader) {
              reader = createOriginalRequestPlanningDemandSource(tx, deps, request, key, demandOptions);
              demands.set(tx, reader);
            }
            return reader.confirmedLegsForMatching(actual, tx);
          },
        },
        // This mount admits the locked prepare and publish operations only.
        supply: { async yesOffersForMatching() { throw new PublicationUnavailable(); } },
      },
      heldSupply: createHeldPublicationSqlSupplyReader(held),
      preparationSupply: createSqlPreparationSupplyReader(held),
      async assignmentTiming(tx, ...args) {
        await authorize(tx);
        const result = await timing(tx, ...args);
        await finalDisclosureCheck.get(tx)?.();
        await authorize(tx);
        return result;
      },
      recipientEffects: async (tx, plan, planId, revision, assignments) => {
        await authorize(tx);
        const disclosure = createFirstSundayDisclosure(planId,scope,coverage,configuration,seal,timing,currentGrant);
        const recipientEffects = createSqlInitialPublicationRecipientEffects({read:display,disclosure},publicBaseUrl);
        const effects = await recipientEffects(tx,plan,planId,revision,assignments);
        if (effects) {
          const digest = canonicalDigest(effects.grants);
          finalDisclosureCheck.set(tx,async () => {
            const current = await disclosure(tx,plan,assignments);
            if (!current || canonicalDigest(current)!==digest) throw new PublicationUnavailable();
          });
        }
        if (effects?.notices.some(notice => !renderPublicationMessage(notice.template, notice.locale,
          { ...notice.params }, publicBaseUrl, Number(notice.templateVersion)))) throw new PublicationUnavailable();
        await authorize(tx);
        return effects;
      },
      async supersedeAssignmentNotices(tx, tenantId, { assignmentId, olderThanPlanRevision }) {
        await authorize(tx);
        await supersedeAssignmentNotices(tx, tenantId, assignmentId, Number(olderThanPlanRevision));
      },
    };
  };
}

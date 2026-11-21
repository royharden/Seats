import type { FastifyRequest } from "fastify";
import type { RouteDeps } from "../platform/session.ts";
import type { SundayKey } from "../../../../packages/domain/dispatch/src/sunday-publication.ts";
import { createSelectedSupplyLegParser } from "../../../../packages/domain/supply/src/selected-supply-leg.ts";
import { createSelectedRequestDataParser } from "../../../../packages/domain/demand/src/selected-request-data.ts";
import { SUPPLY_PEOPLE_SQL } from "../../../../packages/domain/supply/src/matching-supply-sql.ts";
import { SUPPLEMENT_EQUIPMENT_SQL, SUPPLEMENT_INVENTORY_SQL, SUPPLEMENT_PEOPLE_SQL } from "../../../../packages/domain/supply/src/stored-supplement.ts";
import { STORED_FIXTURE_TIMING_SQL } from "../../../../packages/domain/supply/src/stored-fixture-ports.ts";
import { createOriginalRequestProducerAuthority } from "./producer-authority.ts";
import { createSqlCurrentPublishedRouteFacts, type CurrentRouteCompositionOptions } from "./current-route-composition.ts";
import { createSqlProducerSelectedSupplyRows } from "./selected-supply-source.ts";
import { createCanonicalStoredSourceOptions, type QualifiedFixtureSource } from "./stored-source-config.ts";

export type OriginalRequestRouteFactsOptions = Omit<CurrentRouteCompositionOptions,
  "currentAuthority" | "publicationRows" | "supplyRows" | "parseSupply" | "context" | "riders" | "relationships" | "requests"> & {
  timingSource: Readonly<QualifiedFixtureSource>;
  context: Omit<CurrentRouteCompositionOptions["context"], "sourceRows">;
  riders: Omit<CurrentRouteCompositionOptions["riders"], "sourceRows">;
  relationships: Omit<CurrentRouteCompositionOptions["relationships"], "sourceRows">;
  requests: Omit<CurrentRouteCompositionOptions["requests"], "sourceRows" | "parsers"> & {
    sourceBindings: ReadonlyMap<string, Parameters<typeof createSelectedRequestDataParser>[0]>;
  };
};

/** Concrete producer composition, created per ORIGINAL authenticated request.
 * Exact canonical SQL/parser exports and one current-purpose closure feed every
 * reader on the caller's actual Tx. No pool, nested transaction, DTO authority,
 * arbitrary SQL callback, worker transport or insertion/progress proof is added.
 * Foundation still binds its genuine private source seal, qualified stored
 * catalogs and held canonical authority/all-writer protocol before mounting.
 */
export function createOriginalRequestPublishedRouteFacts(deps: Pick<RouteDeps, "auth">,
  originalRequest: FastifyRequest, expected: SundayKey, options: OriginalRequestRouteFactsOptions) {
  const currentAuthority = createOriginalRequestProducerAuthority(deps, originalRequest, expected);
  const timingSource = createCanonicalStoredSourceOptions(options.timingSource);
  const requestParsers = new Map([...options.requests.sourceBindings].map(([requestId, binding]) =>
    [requestId, createSelectedRequestDataParser(structuredClone(binding))]));
  const supplyRows = createSqlProducerSelectedSupplyRows({ currentAuthority, timingSource,
    canonicalSql: { people: SUPPLY_PEOPLE_SQL, equipment: SUPPLEMENT_EQUIPMENT_SQL,
      inventory: SUPPLEMENT_INVENTORY_SQL, travel: SUPPLEMENT_PEOPLE_SQL, timing: STORED_FIXTURE_TIMING_SQL } });
  return createSqlCurrentPublishedRouteFacts({ ...options,
    context: { ...options.context, sourceRows: undefined },
    riders: { ...options.riders, sourceRows: undefined },
    relationships: { ...options.relationships, sourceRows: undefined },
    requests: { ...options.requests, sourceRows: undefined, parsers: requestParsers },
    currentAuthority, publicationRows: undefined, supplyRows,
    parseSupply: createSelectedSupplyLegParser(timingSource) });
}

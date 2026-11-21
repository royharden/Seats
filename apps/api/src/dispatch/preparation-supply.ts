/** Explicit locked-current preparation consumer. Reuses D50's guarded SQL read
 * algorithm, never its strict RR snapshot reader. Repository access proves
 * prepare purpose + original Tx/scope/authority/occurrence/input guards. */
import type { Tx } from "@seats/db";
import type { HeldPreparationSupplyReader } from "../../../../packages/domain/dispatch/src/producer-bindings.ts";
import { createHeldPublicationSqlSupplyReader, type HeldSupplySqlDependencies } from "../../../../packages/domain/supply/src/matching-held-publication-sql.ts";
export function createSqlPreparationSupplyReader(deps: HeldSupplySqlDependencies): HeldPreparationSupplyReader<Tx> {
  const currentSql=createHeldPublicationSqlSupplyReader(deps);
  return {yesOffersForHeldPreparation(scope,tx,access){return currentSql.yesOffersForHeldPublication(scope,tx,access);}};
}

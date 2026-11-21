/** Structural composition, not copied producer implementation. D30's actual
 * creator returns yesOffersForMatching(scope, tx) with this discriminated result.
 * D31's equivalent confirmed-demand creator remains PROVISIONAL until frozen.
 * The authenticated caller owns Tx and injects actual SQL reader instances. */
import type { ConfirmedDemandSnapshot, YesSupplySnapshot, SundayMatchScope } from "../../../matching/src/sunday-input.ts";

export type ReadResult<T> = { ok: true; snapshot: T } | { ok: false; reason: string };
export interface SundayProducerReaders<Tx> {
  demand: { confirmedLegsForMatching(scope: SundayMatchScope, tx: Tx): Promise<ReadResult<ConfirmedDemandSnapshot>> };
  supply: { yesOffersForMatching(scope: SundayMatchScope, tx: Tx): Promise<ReadResult<YesSupplySnapshot>> };
}

export function bindSundayProducers<Tx>(readers: SundayProducerReaders<Tx>) {
  return {
    async readDemand(tx: Tx, scope: SundayMatchScope): Promise<ConfirmedDemandSnapshot | null> {
      const result = await readers.demand.confirmedLegsForMatching(scope, tx);
      return result.ok ? result.snapshot : null;
    },
    async readSupply(tx: Tx, scope: SundayMatchScope): Promise<YesSupplySnapshot | null> {
      const result = await readers.supply.yesOffersForMatching(scope, tx);
      return result.ok ? result.snapshot : null;
    },
  };
}

// This token is minted only inside the repository's private transaction runtime.
// A caller-selected mode or a structurally similar DTO is not a held read grant.
declare const heldPublicationSupplyAccess: unique symbol;
export interface HeldPublicationSupplyAccess<Tx> {
  readonly [heldPublicationSupplyAccess]: true;
  readonly scope: Readonly<SundayMatchScope>;
  /** Real adapter must invoke this before/after its current SQL reads. It checks
   * the original Tx, exact scope/version, live locks, DB isolation and revisions.
   * The repository also brackets the adapter and revokes access on return. */
  assertCurrent(tx: Tx, scope: SundayMatchScope): Promise<void>;
}
export interface HeldPublicationSupplyReader<Tx> {
  // DISTINCT port: never adapt yesOffersForMatching by changing a mode flag.
  // Actual implementation must use same-Tx current facts under the canonical
  // authority/input/resource protocol. This interface supplies no SQL fallback.
  yesOffersForHeldPublication(scope: SundayMatchScope, tx: Tx,
    access: HeldPublicationSupplyAccess<Tx>): Promise<ReadResult<YesSupplySnapshot>>;
}

/** Same guarded SQL algorithm, separate preparation entrypoint. Repository mints
 * this access only under current prepare purpose + occurrence/input guards in
 * READ COMMITTED. It cannot be borrowed by a publish or legacy RR read. */
export interface HeldPreparationSupplyReader<Tx> {
  yesOffersForHeldPreparation(scope: SundayMatchScope, tx: Tx,
    access: HeldPublicationSupplyAccess<Tx>): Promise<ReadResult<YesSupplySnapshot>>;
}

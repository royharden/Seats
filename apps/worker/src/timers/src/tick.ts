import { noteOfferReply, type InsertionOffer } from "../../../../../packages/domain/late/src/insertion.ts";
import type { QuietInterval } from "../../../../../packages/domain/late/src/phase.ts";
import { suggestedWaitElapsed, type DayCommandResult } from "../../../../../packages/domain/travel/src/day-of.ts";

export interface TimerTick {
  offers: InsertionOffer[];
  farmOutOfferIds: string[];
  deferredOfferIds: string[];
  dayEffects: DayCommandResult[];
  notBoardedCreated: false;
}

function duringQuiet(now: string, quiet: QuietInterval | null): boolean {
  if (!quiet) return false;
  const time = Date.parse(now);
  return time >= Date.parse(quiet.start) && time < Date.parse(quiet.end);
}

/** A one-minute tick expires silent offers and ended waits. It never marks a rider not boarded. */
export function tick(
  now: string,
  offers: readonly InsertionOffer[],
  waitsEnded: number,
  quiet: QuietInterval | null = null,
): TimerTick {
  const nextOffers: InsertionOffer[] = [];
  const farmOutOfferIds: string[] = [];
  const deferredOfferIds: string[] = [];
  for (const offer of offers) {
    if ((offer.status === "targeted" || offer.status === "farm_out") && offer.waitUntil !== null) {
      const effect = noteOfferReply(offer, "silence", now);
      if (effect.farmOutNow && duringQuiet(now, quiet)) {
        nextOffers.push(offer);
        deferredOfferIds.push(offer.offerId);
        continue;
      }
      nextOffers.push(effect.offer);
      if (effect.farmOutNow) farmOutOfferIds.push(offer.offerId);
    } else {
      nextOffers.push(offer);
    }
  }
  const dayEffects: DayCommandResult[] = [];
  for (let index = 0; index < waitsEnded; index += 1) {
    dayEffects.push(suggestedWaitElapsed());
  }
  return {
    offers: nextOffers,
    farmOutOfferIds,
    deferredOfferIds,
    dayEffects,
    notBoardedCreated: false,
  };
}

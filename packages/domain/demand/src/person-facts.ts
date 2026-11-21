/** Age classification for answer projection only; no placement or action authority. */
import type { Tx } from "@seats/db";

export interface RiderAgeFactsSource {
  read(tx: Tx, tenantId: string, personIds: readonly string[], on: string): Promise<ReadonlyMap<string, { isChild: boolean }>>;
}

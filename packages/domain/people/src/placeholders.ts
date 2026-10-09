/**
 * PLACEHOLDER seats-d02-account-store
 * The shared schema, lockfile, and workspace bootstrap are still owned by D1.
 * This in-memory store stands in for account and household persistence.
 * A later hardening pass replaces it with the committed database package.
 * Do not import another lead's uncommitted tree.
 */
import { Directory, type Clock } from "./directory.ts";

export const PLACEHOLDER_ACCOUNT_HOUSEHOLD = "seats-d02-account-store";

export class PlaceholderAccountHouseholdStore extends Directory {
  readonly placeholderId = PLACEHOLDER_ACCOUNT_HOUSEHOLD;

  constructor(clock: Clock) {
    super(clock);
  }
}

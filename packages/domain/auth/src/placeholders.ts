/**
 * PLACEHOLDER seats-d02-session
 * Device session state until the shared schema and workspace bootstrap exist.
 * In-memory only. A later hardening pass replaces it.
 * Do not import another lead's uncommitted tree.
 */
import type { PersonId } from "../../people/src/directory.ts";

export const PLACEHOLDER_SESSION = "seats-d02-session";

const NEUTRAL_SWITCH = "Sign in or switch account to continue.";

interface Draft {
  ownerId: PersonId;
  body: string;
}

export class PlaceholderSession {
  readonly placeholderId = PLACEHOLDER_SESSION;
  private holder: PersonId | null = null;
  private drafts = new Map<string, Draft>();
  private pending = new Map<string, PersonId>();

  signIn(personId: PersonId): void {
    if (this.holder !== null && this.holder !== personId) this.discardFor(this.holder);
    this.holder = personId;
  }

  signOut(): void {
    if (this.holder) this.discardFor(this.holder);
    this.holder = null;
  }

  saveDraft(ownerId: PersonId, draftId: string, body: string): void {
    if (this.holder !== ownerId) return;
    this.drafts.set(draftId, { ownerId, body });
  }

  queuePending(ownerId: PersonId, actionId: string): void {
    if (this.holder !== ownerId) return;
    this.pending.set(actionId, ownerId);
  }

  visibleDrafts(viewerId: PersonId): string[] {
    if (this.holder !== viewerId) return [];
    return [...this.drafts.values()].filter((draft) => draft.ownerId === viewerId).map((draft) => draft.body);
  }

  /** BL-004 G2. A late response for the previous adult is discarded. */
  lateResponse(ownerId: PersonId, actionId: string): { applied: boolean; discarded: boolean } {
    const owner = this.pending.get(actionId);
    if (owner !== ownerId || this.holder !== ownerId) {
      this.pending.delete(actionId);
      return { applied: false, discarded: true };
    }
    this.pending.delete(actionId);
    return { applied: true, discarded: false };
  }

  /** BL-004 G1. The wrong signed-in account sees no name, address, or phone. */
  openLink(signedInAs: PersonId | null, intendedId: PersonId): {
    established: boolean;
    name: null;
    address: null;
    phone: null;
    message: string;
  } {
    if (signedInAs !== null && signedInAs === intendedId && this.holder === intendedId) {
      return { established: true, name: null, address: null, phone: null, message: "Identity established." };
    }
    return { established: false, name: null, address: null, phone: null, message: NEUTRAL_SWITCH };
  }

  private discardFor(ownerId: PersonId): void {
    for (const [id, draft] of this.drafts) {
      if (draft.ownerId === ownerId) this.drafts.delete(id);
    }
    for (const [id, owner] of this.pending) {
      if (owner === ownerId) this.pending.delete(id);
    }
  }
}

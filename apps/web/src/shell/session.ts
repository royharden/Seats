/**
 * Browser session state (shared web shell, standing-orders addition 009).
 *
 * The session itself is Better Auth's httpOnly, SameSite cookie, set by the server on phone
 * verification (WP-01, ADR-0003, contract 04). Script never sees or stores it. This module holds
 * only whether the page believes it is signed in and which ward it is asking about, in memory:
 * never localStorage, sessionStorage, IndexedDB or a service worker. The ward is a question for
 * the server (authorizeActor), not authority. PLACEHOLDER(WP-02 sign-in and ward choice): the
 * sign-in screen calls signIn with the ward once /v1/auth verification succeeds.
 *
 * Signing out, a 401 from any route, or revocation clears this state and notifies listeners, so
 * every screen drops its in-memory views (contract 04: "Clear in-memory views on logout,
 * revocation and failed reauthorization").
 */

export type SessionState = { signedIn: false } | { signedIn: true; tenantId: string };

type Listener = (state: SessionState) => void;

let tenantId: string | null = null;
/** Increases on every sign-in, ward switch and sign-out: a request belongs to one generation. */
let generation = 0;
const listeners = new Set<Listener>();

function notify(): void {
  const state = currentSession();
  for (const listener of listeners) listener(state);
}

export function currentSession(): SessionState {
  return tenantId ? { signedIn: true, tenantId } : { signedIn: false };
}

/** The current session generation (review F2): an answer to an older one is stale. */
export function sessionGeneration(): number {
  return generation;
}

/**
 * After the server has set the session cookie: remember which ward this page asks about. Called
 * again with another ward, it is a ward switch, a new generation like any other session change.
 */
export function signIn(newTenantId: string): void {
  if (!newTenantId) throw new Error("signIn needs the ward the page asks about");
  tenantId = newTenantId;
  generation += 1;
  notify();
}

/** Sign-out, a 401, or a revoked session: forget the page's state and tell every view to clear. */
export function signOut(): void {
  const had = tenantId !== null;
  tenantId = null;
  if (had) {
    generation += 1;
    notify();
  }
}

/** Subscribe to session changes; returns the unsubscribe function. */
export function onSessionChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * API client (shared web shell).
 *
 * - Authentication is the Better Auth session cookie (httpOnly, SameSite), sent by the browser
 *   with `credentials: "same-origin"`: the API is served from the page's own origin (contract 04;
 *   infra/local web-serve proxies /v1). No Authorization header and no session token in script,
 *   and no configurable API origin (design decision T2-008 item 3).
 * - CSRF (design decision T2-008 item 2, addition 013): every state change carries the browser's Origin
 *   and the per-session `x-seats-csrf` token from `GET /v1/auth/csrf`, both checked by the server.
 * - Every request names the ward it asks about (the x-seats-ward header, addition 011, and the envelope's
 *   tenant_context on commands). The server answers through authorizeActor; the page's ward is
 *   never authority.
 * - Every request uses the fetch cache mode `no-store` and the API answers `Cache-Control:
 *   no-store`: nothing it returns is put in the HTTP cache. The client sets no Cache-Control
 *   request header of its own (design decision T2-008 item 3). Nothing is written to localStorage,
 *   sessionStorage, IndexedDB, CacheStorage, a cookie or a service worker (contract 04).
 * - A 401 signs the person out (session.ts), which clears every in-memory view.
 * - A network failure is the "unavailable" state, never cached authorization (contract 04).
 *
 * Commands use the contract-01 envelope. The client keeps the last tenant stream version it
 * saw; on version_conflict it retries the same command id once with the server's current
 * version (a conflict writes no receipt, so the retry is safe) and otherwise returns the
 * conflict for the screen's conflict/reload state. PLACEHOLDER(WP-01 version source): no route
 * returns the tenant version on reads yet, so the first command of a session may take one retry.
 */
import { currentSession, onSessionChange, sessionGeneration, signOut } from "./session.ts";

export interface ApiResponse {
  status: number;
  body: unknown;
}

/** The network failure state, distinct from any server answer. */
export const UNAVAILABLE: ApiResponse = { status: 503, body: { family: "temporarily_unavailable" } };

/**
 * Review F2: the answer to a request sent under an earlier session (before a sign-out, sign-in or
 * ward switch). Its body is dropped, never shown in the current session, and a 401 in it does not
 * sign the current session out.
 */
export const STALE: ApiResponse = { status: 0, body: { family: "stale_session" } };

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

let fetchImpl: Fetch = (input, init) => fetch(input, init);

/** The header naming the ward every request asks about (addition 011); equal to the envelope on commands. */
export const WARD_HEADER = "x-seats-ward";
let lastVersion = 0;

/** The per-session CSRF token header on state changes (design decision T2-008 item 2, addition 013). */
export const CSRF_HEADER = "x-seats-csrf";
let csrf: string | null = null;

/**
 * Test seam: the fetch function only. The API is always the page's own origin (`/v1/...`), so
 * there is no base URL to configure; asking for one is an error, not a silent cross-origin call.
 */
export function configureApi(options: { fetch?: Fetch }): void {
  if ("base" in options) throw new Error("configureApi takes no API origin: the API is same-origin (ruling T2-008 item 3)");
  if (options.fetch) fetchImpl = options.fetch;
}

/**
 * PLACEHOLDER(ruling-008 csrf): the token comes from the foundation's `GET /v1/auth/csrf` (a no-store JSON
 * body, never a cookie the page can read), once per session. Until that endpoint is integrated it
 * answers nothing, and a command goes without the header: the server's Origin check still runs,
 * and the foundation's verifier will refuse such a command once it is integrated (the server fails closed).
 */
export async function csrfToken(signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return null;
  if (csrf) return csrf;
  // Review G1: a token that arrives after a session change belongs to the old session.
  const askedIn = sessionGeneration();
  try {
    const response = await fetchImpl("/v1/auth/csrf", {
      method: "GET",
      headers: { accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });
    if (!response.ok || signal?.aborted) {
      if (!signal?.aborted && sessionGeneration() === askedIn && (response.status === 401 || response.status === 403)) signOut();
      return null;
    }
    const body = (await response.json()) as { csrfToken?: unknown } | null;
    if (sessionGeneration() !== askedIn || signal?.aborted) return null;
    csrf = typeof body?.csrfToken === "string" && body.csrfToken !== "" ? body.csrfToken : null;
  } catch {
    return null;
  }
  return csrf;
}

async function send(method: "GET" | "POST" | "PATCH", path: string, body?: unknown, sentIn = sessionGeneration()): Promise<ApiResponse> {
  if (!path.startsWith("/v1/")) throw new Error(`API paths start with /v1/: ${path}`);
  if (sessionGeneration() !== sentIn) return STALE;
  const headers: Record<string, string> = { accept: "application/json" };
  const session = currentSession();
  if (session.signedIn) headers[WARD_HEADER] = session.tenantId;
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET") {
    const token = await csrfToken();
    if (method === "PATCH" && !token) {
      return sessionGeneration() === sentIn ? { status: 403, body: { family: "forbidden" } } : STALE;
    }
    if (token) headers[CSRF_HEADER] = token;
  }
  // A command belongs to the session that built its envelope, including across CSRF waits.
  if (sessionGeneration() !== sentIn) return STALE;
  let response: Response;
  try {
    response = await fetchImpl(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
    });
  } catch {
    return sessionGeneration() === sentIn ? UNAVAILABLE : STALE;
  }
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (sessionGeneration() !== sentIn) return STALE;
  if (response.status === 401) signOut();
  // A refused state change may mean the token is no longer the session's: fetch a fresh one next time.
  if (response.status === 403 && method !== "GET") csrf = null;
  return { status: response.status, body: parsed };
}

export function apiGet(path: string): Promise<ApiResponse> {
  return send("GET", path);
}

/** Raw revision-guarded mutation. Never replay against a different profile revision. */
export function apiPatch(path: string, body: Record<string, unknown>): Promise<ApiResponse> {
  const askedIn = sessionGeneration();
  if (!currentSession().signedIn) return Promise.resolve({ status: 401, body: { family: "forbidden" } });
  // Capture input before the CSRF wait; later form edits cannot alter this submission.
  const payload: unknown = JSON.parse(JSON.stringify(body));
  return send("PATCH", path, payload, askedIn);
}

/**
 * A version-4 UUID for a command id. crypto.randomUUID exists only in secure contexts; on a
 * plain-http LAN or phone test origin it is missing, so fall back to getRandomValues, which every
 * browser has (review F8).
 */
export function newCommandId(): string {
  const crypto = globalThis.crypto;
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Send one command with the contract-01 envelope. tenant_context is the page's ward: a question
 * the server answers from the session cookie's person link and membership, never authority.
 */
export async function apiCommand(path: string, payload: Record<string, unknown>, options: { commandId?: string } = {}): Promise<ApiResponse> {
  const askedIn = sessionGeneration();
  const session = currentSession();
  if (!session.signedIn) return { status: 401, body: { family: "forbidden" } };
  const commandId = options.commandId ?? newCommandId();
  const envelope = (version: number) => ({ command_id: commandId, expected_version: version, tenant_context: session.tenantId, payload });
  let response = await send("POST", path, envelope(lastVersion), askedIn);
  if (sessionGeneration() !== askedIn) return STALE;
  const body = response.body as { family?: string; currentVersion?: number } | null;
  if (body?.family === "version_conflict" && typeof body.currentVersion === "number") {
    lastVersion = body.currentVersion;
    response = await send("POST", path, envelope(lastVersion), askedIn);
  }
  if (sessionGeneration() !== askedIn) return STALE;
  const after = response.body as { committedVersion?: number } | null;
  if (typeof after?.committedVersion === "number") lastVersion = after.committedVersion;
  return response;
}

/**
 * Sign out of this session: revoke its server record, then clear the
 * page. The page is cleared even when the network fails, so no view outlives the person's choice.
 */
export type EndSessionResult = { status: "signed-out" | "unavailable" | "stale" };
export async function endSession(): Promise<EndSessionResult> {
  const askedIn=sessionGeneration();
  let result:EndSessionResult={status:"unavailable"};
  try {
    const token = await csrfToken();
    if(sessionGeneration()!==askedIn)return {status:"stale"};
    if(!token)return result;
    const response=await fetchImpl("/v1/auth/sign-out", {
      method: "POST", headers: {accept:"application/json","content-type":"application/json",[CSRF_HEADER]:token},
      body:"{}",credentials:"same-origin",cache:"no-store",redirect:"error",
    });
    if(sessionGeneration()!==askedIn)return {status:"stale"};
    if(response.ok){const body:unknown=await response.json();
      if(sessionGeneration()!==askedIn)return {status:"stale"};
      if(body&&typeof body==="object"&&"signedOut" in body&&body.signedOut===true)result={status:"signed-out"};
    }
    return result;
  } catch {return sessionGeneration()===askedIn?result:{status:"stale"};}
  finally {
    // Always erase this page's private view on the person's choice. A failed or
    // uncertain response remains unavailable; it does not claim server revocation.
    if(sessionGeneration()===askedIn){signOut();resetApiState();}
  }
}

/** Forget the version and the CSRF token so a new session starts clean. */
export function resetApiState(): void {
  lastVersion = 0;
  csrf = null;
}

// Review F3: every session change (sign-in, ward switch, sign-out, a 401) starts the API state
// over, so one ward's stream version or token never reaches another session.
onSessionChange(() => resetApiState());

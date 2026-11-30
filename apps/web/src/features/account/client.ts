/** Cookie-session client. Private values live only in caller memory; no bearer/session storage. */
export const ENTRY_UNAVAILABLE = "That is not available. Try again or ask your community coordinator.";
export class EntryError extends Error {
  constructor(public readonly status: number) { super(ENTRY_UNAVAILABLE); }
}
export type EntryFlow = "signup" | "signin";
export type JoinState = "waiting" | "approved" | "declined" | "accepted";
export type OwnProfile = { personId: string; givenName?: string; state?: "profile-needed" };
export type PersonFacts = {
  personId: string; birthDate: string | null; sex: "female" | "male" | "unspecified";
  carSeatNeed: "none" | "needed" | "unknown"; revision: number;
};

/** Project only the requested person's known facts; wire values confer no authority. */
export function parsePersonFacts(value: unknown, requestedPersonId: string): PersonFacts {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new EntryError(502);
  const { personId, birthDate, sex, carSeatNeed, revision } = value as Record<string, unknown>;
  if (typeof personId !== "string" || !personId || personId !== requestedPersonId
    || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0
    || (sex !== "female" && sex !== "male" && sex !== "unspecified")
    || (carSeatNeed !== "none" && carSeatNeed !== "needed" && carSeatNeed !== "unknown")) throw new EntryError(502);
  if (birthDate !== null) {
    if (typeof birthDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) throw new EntryError(502);
    const date = new Date(`${birthDate}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== birthDate) throw new EntryError(502);
  }
  // All projected values are scalars. Freeze the detached snapshot so observers
  // cannot mutate the controller's current facts through a published reference.
  return Object.freeze({ personId, birthDate, sex, carSeatNeed, revision });
}
export type FactPatch = { birthDate: string | null; sex: "female" | "male" | null; carSeatNeed: "none" | "needed" | "not-sure" };
export interface AccountClient {
  start(input: { flow: EntryFlow; phone: string }): Promise<{ status: "code-requested"; challengeId: string }>;
  verify(input: { challengeId: string; code: string }): Promise<unknown>;
  submitJoin(input: { code: string; givenName: string; birthDate: string; phone: string }): Promise<{ statusToken: string; message: string }>;
  joinStatus(statusToken: string): Promise<{ state: JoinState; message: string }>;
  /** The signed-in person's own open join request, found by the server from their verified number. */
  ownJoin(): Promise<{ state: "waiting" | "approved" | "none"; message: string }>;
  /** `null` accepts the signed-in person's own approved request (they came back without the token). */
  acceptJoin(statusToken: string | null, roles: { rider: boolean; driver: boolean }): Promise<unknown>;
  me(): Promise<OwnProfile>;
  facts(personId: string): Promise<PersonFacts>;
  updateFacts(personId: string, expectedRevision: number, patch: FactPatch): Promise<{ revision: number }>;
}

export function createAccountClient(options: { wardId: string; fetch?: typeof fetch }): AccountClient {
  const send = options.fetch ?? globalThis.fetch.bind(globalThis);
  async function request<T>(path: string, method = "GET", body?: unknown, csrf: "none" | "optional" | "required" = "none", enveloped = true): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json", "x-seats-ward": options.wardId };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (csrf !== "none") {
      try {
        const token = await request<{ csrfToken: string }>("/v1/auth/csrf", "GET", undefined, "none", false);
        if (typeof token.csrfToken !== "string" || !token.csrfToken) throw new EntryError(403);
        headers["x-seats-csrf"] = token.csrfToken;
      } catch (error) {
        // Only an explicit no-session answer permits public entry without a token. Network,
        // malformed-token and forbidden answers never become a fallback for a cookie session.
        if (!(csrf === "optional" && error instanceof EntryError && error.status === 401)) throw error;
      }
    }
    try {
      const response = await send(path, { method, headers, credentials: "same-origin", cache: "no-store", redirect: "error", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (!response.ok) throw new EntryError(response.status);
      const json: unknown = await response.json();
      if (!json || typeof json !== "object") throw new EntryError(502);
      if (enveloped) {
        if (!("value" in json)) throw new EntryError(502);
        return json.value as T;
      }
      return json as T;
    } catch (error) {
      throw error instanceof EntryError ? error : new EntryError(0);
    }
  }
  return {
    start: (input) => request("/v1/account-entry/start", "POST", input, "optional", false),
    verify: (input) => request("/v1/account-entry/verify", "POST", input, "optional", false),
    submitJoin: (input) => request("/v1/join-requests", "POST", input, "optional"),
    joinStatus: (statusToken) => request("/v1/join-requests/status", "POST", { statusToken }, "optional"),
    ownJoin: () => request("/v1/account-entry/own-join", "POST", {}, "required"),
    acceptJoin: (statusToken, roles) => request("/v1/account-entry/accept-join", "POST", statusToken === null ? { roles } : { statusToken, roles }, "required"),
    me: () => request("/v1/me"),
    facts: async (personId) => parsePersonFacts(await request<unknown>(`/v1/people/${encodeURIComponent(personId)}/facts`), personId),
    updateFacts: (personId, expectedRevision, patch) => {
      // Capture scalar intent before request awaits CSRF. Undefined stays omitted
      // in JSON; caller extensions and toJSON cannot rewrite the captured patch.
      const capturedPatch = Object.freeze({ birthDate: patch.birthDate, sex: patch.sex, carSeatNeed: patch.carSeatNeed });
      return request(`/v1/people/${encodeURIComponent(personId)}/facts`, "PATCH", { expectedRevision, patch: capturedPatch }, "required");
    },
  };
}

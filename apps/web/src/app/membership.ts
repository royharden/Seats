import type { OwnProfile } from "../features/account/client.ts";
const uuid = (value: unknown): value is string => typeof value === "string"
  && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
/** A phone-code response/local ward choice never establishes membership.
 * The only successful input is a fresh authenticated /v1/me response. */
export function createMembershipGate(deps: {
  sessionGeneration(): number;
  contextCurrent(): boolean;
  verified(profile: OwnProfile): void;
  unavailable(): void;
}) {
  let sequence = 0, live = true;
  return {
    async check(me: () => Promise<OwnProfile>) {
      const asked = ++sequence, generation = deps.sessionGeneration();
      try {
        const profile = await me();
        if (!live || sequence !== asked || generation !== deps.sessionGeneration() || !deps.contextCurrent()) return;
        if (!profile || !uuid(profile.personId) || (profile.state !== undefined && profile.state !== "profile-needed")) {
          deps.unavailable(); return;
        }
        deps.verified({ ...profile });
      } catch {
        if (live && sequence === asked && generation === deps.sessionGeneration() && deps.contextCurrent()) deps.unavailable();
      }
    },
    invalidate() { ++sequence; },
    dispose() { live = false; ++sequence; },
  };
}

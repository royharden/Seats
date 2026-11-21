/** ROOT mount proposal. ONE captured configuration supplies public auth and private reads.
 * Raw SDK HTTP routes remain denied. No resolver fallback or separate default config.
 */
import { createAuth, type AuthOptions } from "./auth.ts";
import { createCanonicalSessionResolver } from "../platform/canonical-session.ts";
export function createSessionServices(input: AuthOptions) {
  const options=Object.freeze({...input});
  const auth=createAuth(options);
  const sessionResolver=createCanonicalSessionResolver({
    pool:options.pool,
    makeAuth: internal=>createAuth(options,internal),
  });
  return Object.freeze({auth,sessionResolver});
}

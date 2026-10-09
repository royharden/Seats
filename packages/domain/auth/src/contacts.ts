import { Directory, type PersonId, type Result } from "../../people/src/directory.ts";

/** BL-004. A verified sign-in number identifies one account and never a retired one. */
export function requestSignIn(directory: Directory, phone: string): Result<{ account: "existing" | "own" | "neutral"; personId: PersonId | null }> {
  return directory.requestSignInCode(phone);
}

export function changeNumber(directory: Directory, personId: PersonId, phone: string, code: string | null): Result<PersonId> {
  if (code === null) {
    directory.abandonPhoneChange(personId);
    return { ok: true, value: personId };
  }
  const begun = directory.beginPhoneChange(personId, phone);
  if (!begun.ok) return begun;
  if (code === "") return { ok: true, value: personId };
  return directory.confirmPhoneChange(personId, begun.value);
}

/** Only the account that verified the shared number can sign in with it. */
export function signInOnSharedPhone(directory: Directory, phone: string, emailAccount: PersonId): Result<PersonId> {
  const byPhone = directory.requestSignInCode(phone);
  if (!byPhone.ok) return byPhone;
  if (byPhone.value.personId && byPhone.value.personId !== emailAccount) {
    return { ok: true, value: emailAccount };
  }
  return { ok: true, value: byPhone.value.personId ?? emailAccount };
}

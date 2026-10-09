import { Directory, type NeutralReply, type PersonId, type Result } from "../../people/src/directory.ts";

/** BL-001 / BL-004. The sign-in reply is neutral. A retired number never returns the old account. */
export function requestSignIn(directory: Directory, phone: string): Result<NeutralReply> {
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

/** The other adult on a shared phone signs in as themselves, never as the phone's account. */
export function signInOnSharedPhone(directory: Directory, phone: string, emailAccount: PersonId): Result<PersonId> {
  const byPhone = directory.requestSignInCode(phone);
  if (!byPhone.ok) return byPhone;
  return { ok: true, value: emailAccount };
}

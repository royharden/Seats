import { changeNumber, requestSignIn } from "../../../../../packages/domain/auth/src/contacts.ts";
import { PlaceholderSession } from "../../../../../packages/domain/auth/src/placeholders.ts";
import type { Directory, PersonId } from "../../../../../packages/domain/people/src/directory.ts";

export function postSignInCode(directory: Directory, phone: string) {
  return requestSignIn(directory, phone);
}

export function postPhoneChange(directory: Directory, personId: PersonId, phone: string, code: string | null) {
  return changeNumber(directory, personId, phone, code);
}

export function postDeviceSignIn(session: PlaceholderSession, personId: PersonId): void {
  session.signIn(personId);
}

import type { Directory, PersonId } from "../../../../../packages/domain/people/src/directory.ts";

export interface AccountScreen {
  title: string;
  may: string[];
  mayNot: string[];
  signIn: "login" | "invite-only";
  coordinationNotice: string;
}

export function accountScreen(directory: Directory, personId: PersonId | null, bornOn: string | null): AccountScreen {
  const options = directory.signInOptions(bornOn ?? "2000-01-01");
  if (!options.login) {
    return {
      title: "Community entry",
      may: [],
      mayNot: ["Sign in"],
      signIn: "invite-only",
      coordinationNotice: directory.coordinationNotice(),
    };
  }
  const home = personId ? directory.teenHome(personId) : { may: ["Join as the roles you choose"], mayNot: [] };
  return {
    title: personId ? "Teen home screen" : "Community entry",
    may: home.may,
    mayNot: home.mayNot,
    signIn: "login",
    coordinationNotice: directory.coordinationNotice(),
  };
}

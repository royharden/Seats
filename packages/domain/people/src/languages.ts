/**
 * Message language and spoken languages (BL-010). The message language picks the template when a text
 * is rendered; an unsupported choice fails closed. Spoken languages are stored but never read by matching.
 */
import type { Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import { mayManage } from "./household.ts";
import { loadProfile, wardToday, type MessageLanguage } from "./records.ts";
import { ok, refuse, type Result } from "./result.ts";

export const MESSAGE_LANGUAGES: ReadonlyArray<{ code: MessageLanguage; name: string }> = [
  { code: "en", name: "English" },
  { code: "es", name: "Spanish" },
  { code: "pt-BR", name: "Brazilian Portuguese" },
];

export const SPOKEN_LEVELS = ["fluent", "conversational", "little"] as const;
export type SpokenLevel = (typeof SPOKEN_LEVELS)[number];

/** BL-010 A2. Shown on the language profile. */
export const SPOKEN_LANGUAGE_NOTE =
  "Spoken languages are stored for later. They are not used for matching, and no driver who speaks a language is promised.";

/** BL-010 A4. Shown when a preferred language is not one of the three. */
export const PICK_MESSAGE_LANGUAGE = "Texts can be sent in English, Spanish or Brazilian Portuguese. Pick one.";

export function isMessageLanguage(value: string): value is MessageLanguage {
  return MESSAGE_LANGUAGES.some((language) => language.code === value);
}

export interface LanguageProfile {
  messageLanguage: MessageLanguage | null;
  spoken: Array<{ language: string; level: SpokenLevel }>;
}

export async function readLanguages(tx: Tx, personId: string): Promise<LanguageProfile | null> {
  const profile = await loadProfile(tx, personId);
  if (!profile) return null;
  const spoken = await tx.query<{ language: string; level: SpokenLevel }>(
    `SELECT language, level FROM spoken_language
     WHERE tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid AND person_id = $1::uuid
     ORDER BY language`,
    [personId],
  );
  return { messageLanguage: profile.messageLanguage, spoken };
}

/**
 * BL-010 A1/A3/A4. Saves the message language (or none: texts stay off) and the optional spoken list.
 * "pt" and "pt-PT" are refused rather than mapped: Brazilian Portuguese never falls back to European.
 */
export async function saveLanguages(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  personId: string,
  input: { messageLanguage: string | null; spoken: Array<{ language: string; level: string }> },
): Promise<Result<LanguageProfile>> {
  const target = await loadProfile(tx, personId, true);
  if (!target) return refuse("not_found", "person", "That person is not available.");
  if (!(await mayManage(tx, actor, target, await wardToday(tx, actor.tenantId, clock.now())))) {
    return refuse("forbidden", "own-details", `Only ${target.givenName} can change ${target.givenName}'s languages.`);
  }
  if (input.messageLanguage !== null && !isMessageLanguage(input.messageLanguage)) {
    return refuse("invalid", "message-language", PICK_MESSAGE_LANGUAGE);
  }
  const seen = new Set<string>();
  const spoken: LanguageProfile["spoken"] = [];
  for (const entry of input.spoken) {
    const language = entry.language.trim();
    if (!language) return refuse("invalid", "spoken-language", "Name each spoken language.");
    if (!(SPOKEN_LEVELS as readonly string[]).includes(entry.level)) {
      return refuse("invalid", "spoken-level", "Pick a level: fluent, conversational or a little.");
    }
    if (seen.has(language.toLowerCase())) continue;
    seen.add(language.toLowerCase());
    spoken.push({ language, level: entry.level as SpokenLevel });
  }
  await tx.query(
    `UPDATE people_profile SET message_language = $2, revision = revision + 1
     WHERE tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid AND person_id = $1::uuid`,
    [personId, input.messageLanguage],
  );
  await tx.query(
    `DELETE FROM spoken_language
     WHERE tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid AND person_id = $1::uuid`,
    [personId],
  );
  for (const entry of spoken) {
    await tx.query(
      `INSERT INTO spoken_language (tenant_id, person_id, language, level)
       VALUES (NULLIF(current_setting('seats.tenant_id', true), '')::uuid, $1::uuid, $2, $3)`,
      [personId, entry.language, entry.level],
    );
  }
  return ok({ messageLanguage: input.messageLanguage as MessageLanguage | null, spoken });
}

/**
 * Message catalogue for WP-06 sends. English renders wording the target stories quote where they quote
 * it; Spanish and Brazilian Portuguese are UNREVIEWED placeholders pending named native review
 * (`launch.templates`; addition 009 note on es/pt-BR strings). A template missing for a locale fails
 * closed: render returns null and the send is held for the language choice (BL-042 A3). Texts never
 * carry an address, phone or entry code (`access.driver_text`): params are checked before rendering.
 */
import type { Locale } from "./lexicon.ts";

export const CATALOGUE_REVIEW = { en: "target wording", es: "unreviewed placeholder", "pt-BR": "unreviewed placeholder" } as const;

type Params = Record<string, string | number>;
type Template = Partial<Record<Locale, (params: Params) => string>>;

const TEMPLATES: Record<string, { version: number; text: Template }> = {
  assignment: {
    version: 1, text: {
      en: () => "Seats: your ride plan is ready. Sign in to see your current assignment.",
      es: () => "Seats: su plan de viaje está listo. Inicie sesión para ver su asignación actual.",
      "pt-BR": () => "Seats: seu plano de carona está pronto. Entre para ver sua atribuição atual.",
    },
  },
  event_reminder: {
    version: 1, text: {
      en: () => "Seats: you have an upcoming community event. Sign in to check your ride and its current deadlines.",
      es: () => "Seats: tiene un próximo evento de la comunidad. Inicie sesión para consultar su viaje y los plazos actuales.",
      "pt-BR": () => "Seats: você tem um evento da comunidade em breve. Entre para conferir sua carona e os prazos atuais.",
    },
  },
  assisted_notice: {
    version: 1, text: {
      en: () => "Seats: a ride you help coordinate needs attention. Sign in to review the current details.",
      es: () => "Seats: un viaje que ayuda a coordinar necesita atención. Inicie sesión para revisar los detalles actuales.",
      "pt-BR": () => "Seats: uma carona que você ajuda a coordenar precisa de atenção. Entre para revisar os detalhes atuais.",
    },
  },
  rider_ask: {
    version: 1,
    text: {
      en: (p) => `Seats: still coming to church on ${p.sunday}? Reply YES or NO.`,
      es: (p) => `Seats: ¿sigue viniendo a la iglesia el ${p.sunday}? Responda SÍ o NO.`,
      "pt-BR": (p) => `Seats: ainda vem à igreja no ${p.sunday}? Responda SIM ou NÃO.`,
    },
  },
  rider_reminder: {
    version: 1,
    text: {
      en: (p) => `Seats reminder: reply YES or NO by ${p.close} for ${p.sunday}.`,
      es: (p) => `Recordatorio de Seats: responda SÍ o NO antes de ${p.close} para el ${p.sunday}.`,
      "pt-BR": (p) => `Lembrete do Seats: responda SIM ou NÃO até ${p.close} para ${p.sunday}.`,
    },
  },
  cancellation: {
    version: 1,
    text: {
      en: (p) => `Seats: the ${p.sunday} meeting is cancelled. This replaces any earlier text.`,
      es: (p) => `Seats: la reunión del ${p.sunday} se canceló. Esto reemplaza cualquier mensaje anterior.`,
      "pt-BR": (p) => `Seats: a reunião de ${p.sunday} foi cancelada. Isto substitui qualquer mensagem anterior.`,
    },
  },
  changed_pickup: {
    version: 1,
    text: {
      en: (p) => `Seats: new time for ${p.sunday}: be ready ${p.window}. This replaces the earlier text. Details: ${p.link}`,
      es: (p) => `Seats: nueva hora para el ${p.sunday}: esté listo ${p.window}. Reemplaza el mensaje anterior. Detalles: ${p.link}`,
      "pt-BR": (p) => `Seats: novo horário para ${p.sunday}: esteja pronto ${p.window}. Substitui a mensagem anterior. Detalhes: ${p.link}`,
    },
  },
  plan_change: {
    version: 1,
    text: {
      en: (p) => `Seats: your ride for ${p.sunday} changed. Details: ${p.link}`,
      es: (p) => `Seats: su viaje del ${p.sunday} cambió. Detalles: ${p.link}`,
      "pt-BR": (p) => `Seats: sua carona de ${p.sunday} mudou. Detalhes: ${p.link}`,
    },
  },
  help_reply: {
    version: 1,
    text: {
      en: () => "Seats ride coordination. Reply STOP to end texts. Sign in to see your rides.",
      es: () => "Seats, coordinación de viajes. Responda STOP para dejar de recibir mensajes. Inicie sesión para ver sus viajes.",
      "pt-BR": () => "Seats, coordenação de caronas. Responda STOP para parar as mensagens. Entre para ver suas caronas.",
    },
  },
  opt_in_summary: {
    version: 1,
    text: {
      en: (p) => `Seats texts are back on. ${p.summary}`,
      es: (p) => `Los mensajes de Seats están activos de nuevo. ${p.summary}`,
      "pt-BR": (p) => `As mensagens do Seats voltaram. ${p.summary}`,
    },
  },
  yes_or_no_check: {
    version: 1,
    text: {
      en: () => "Seats: please reply YES or NO.",
      es: () => "Seats: responda SÍ o NO, por favor.",
      "pt-BR": () => "Seats: responda SIM ou NÃO, por favor.",
    },
  },
  fallback: {
    version: 1,
    text: {
      en: () => "Seats didn't understand. A leader will follow up, or sign in to update your ride.",
      es: () => "Seats no entendió. Un líder le contactará, o inicie sesión para actualizar su viaje.",
      "pt-BR": () => "O Seats não entendeu. Um líder vai entrar em contato, ou entre para atualizar sua carona.",
    },
  },
};

/**
 * The one fixed reply to an unknown or wrong-number sender (BL-044 G1 default: one fixed three-language
 * reply). It names no one and is identical whether or not the number has a record.
 */
export const NEUTRAL_REPLY =
  "Seats: this number is not linked to a ride here. / Este número no está vinculado. / Este número não está vinculado.";

const FORBIDDEN_PARAM = /(address|phone|entry|code)/i;

export function templateVersion(templateId: string): number | null {
  return typeof templateId === "string" && Object.hasOwn(TEMPLATES, templateId) ? TEMPLATES[templateId]?.version ?? null : null;
}

export function segmentCount(text: string): number {
  const unicode = /[^\u0000-\u007f]/.test(text);
  const single = unicode ? 70 : 160;
  const multi = unicode ? 67 : 153;
  return text.length <= single ? 1 : Math.ceil(text.length / multi);
}

/** Renders a template, or null when it does not exist for that locale (fail closed). */
export function render(templateId: string, locale: Locale, params: Params): { text: string; segmentCount: number; version: number } | null {
  if (typeof locale !== "string" || !["en", "es", "pt-BR"].includes(locale)
    || !params || typeof params !== "object" || Array.isArray(params)) return null;
  const entry = typeof templateId === "string" && Object.hasOwn(TEMPLATES, templateId) ? TEMPLATES[templateId] : undefined;
  const fn = entry && Object.hasOwn(entry.text, locale) ? entry.text[locale] : undefined;
  if (!entry || typeof fn !== "function") {
    return null;
  }
  for (const key of Object.keys(params)) {
    if (FORBIDDEN_PARAM.test(key)) {
      throw new Error(`message params cannot carry ${key}`);
    }
  }
  // Legacy v1 is a dated meeting cancellation, never a publication correction.
  if (templateId === "cancellation" && (typeof params.sunday !== "string" || !params.sunday.trim())) return null;
  const text = fn(params);
  return { text, segmentCount: segmentCount(text), version: entry.version };
}

/** Test seam: a catalogue copy without one locale, to prove the fail-closed path. */
export function withoutLocale(templateId: string, locale: Locale): () => void {
  const entry = TEMPLATES[templateId];
  const saved = entry?.text[locale];
  if (entry) {
    delete entry.text[locale];
  }
  return () => {
    if (entry && saved) {
      entry.text[locale] = saved;
    }
  };
}

/** Separate semantic version; generic dated event cancellation remains v1.
 * es/pt-BR wording remains an UNREVIEWED placeholder per CATALOGUE_REVIEW.
 * This neutral invalidation does not assert meeting/whole-ride/under-way state.
 */
export const PUBLICATION_CANCELLATION_VERSION = 2;
const publicationCancellationText: Partial<Record<Locale, string>> = {
  en: "Seats: an earlier ride arrangement no longer applies. Check your current ride details with your community leaders.",
  es: "Seats: un acuerdo de viaje anterior ya no es válido. Consulta los detalles actuales de tu viaje con los líderes de tu comunidad.",
  "pt-BR": "Seats: uma combinação anterior de transporte não é mais válida. Confira os detalhes atuais do transporte com os líderes da sua comunidade.",
};
export function renderPublicationCancellation(locale: Locale, params: Params): { text: string; segmentCount: number; version: number } | null {
  if (typeof locale !== "string" || !["en", "es", "pt-BR"].includes(locale)) return null;
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  const prototype = Object.getPrototypeOf(params);
  if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(params).length !== 0) return null;
  const text = publicationCancellationText[locale];
  return typeof text === "string" ? { text, segmentCount: segmentCount(text), version: PUBLICATION_CANCELLATION_VERSION } : null;
}

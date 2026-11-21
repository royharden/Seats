/**
 * consent.stop_words and consent.release_words from the accepted decision register.
 * Spanish and Portuguese stop words are pending native review (launch.templates).
 */

export const NATIVE_REVIEW = 'pending'

export const STOP_TOKENS = [
  'STOP', 'STOPALL', 'UNSUBSCRIBE', 'END', 'QUIT', 'CANCEL', 'REVOKE', 'OPTOUT',
  'ALTO', 'PARAR', 'PARE', 'SAIR', 'CANCELAR', 'SALIR', 'BAJA', 'BASTA',
] as const

export const RELEASE_TOKENS = {
  en: ['RELEASE'],
  es: ['LIBERAR'],
  'pt-BR': ['PULAR', 'LIBERAR'],
} as const

export const OPT_IN_TOKENS = ['START', 'UNSTOP'] as const
export const HELP_TOKENS = ['HELP', 'INFO'] as const

const STOP = new Set<string>(STOP_TOKENS)
const OPT_IN = new Set<string>(OPT_IN_TOKENS)
const HELP = new Set<string>(HELP_TOKENS)

export type Locale = 'en' | 'es' | 'pt-BR'

export function tokens(body: string): string[] {
  return body.toUpperCase().split(/[^A-Z0-9]+/).filter((token) => token.length > 0)
}

/** A reaction that is only a quotation is not an opt-out. */
export function isQuotedReactionAlone(body: string): boolean {
  const trimmed = body.trim()
  if (/^["“«][\s\S]+["”»]$/.test(trimmed)) return true
  return /^(loved|liked|laughed at|emphasized|questioned|disliked)\s+["“«][\s\S]+["”»]$/i.test(trimmed)
}

export function hasStopLanguage(body: string): boolean {
  if (isQuotedReactionAlone(body)) return false
  return tokens(body).some((token) => STOP.has(token))
}

export function isOwnOptIn(body: string): boolean {
  const found = tokens(body)
  return found.length > 0 && found.every((token) => OPT_IN.has(token))
}

export function isHelp(body: string): boolean {
  const found = tokens(body)
  return found.length > 0 && found.every((token) => HELP.has(token))
}

export function isRelease(body: string, locale: Locale): boolean {
  if (hasStopLanguage(body)) return false
  const found = new Set(tokens(body))
  if (locale === 'en') return found.has('RELEASE')
  if (locale === 'es') return found.has('LIBERAR')
  return found.has('PULAR') || found.has('LIBERAR')
}

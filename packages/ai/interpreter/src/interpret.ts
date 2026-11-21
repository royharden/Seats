import { hasStopLanguage, isHelp, isOwnOptIn, isQuotedReactionAlone, isRelease, type Locale } from '../../../i18n/src/lexicon.ts'

export type PromptKind = 'saturday_confirmation' | 'late_offer'

export type OpenPrompt = {
  id: string
  kind: PromptKind
  bareYesJoinsResolve: boolean
}

export type ModelGuess = {
  intent: 'yes' | 'no' | 'release' | 'other'
  confidence: number
  material: boolean
}

export type InboundEffect =
  | { kind: 'opt_out' }
  | { kind: 'opt_in' }
  | { kind: 'help' }
  | { kind: 'carrier_blocked' }
  | { kind: 'confirm' }
  | { kind: 'decline' }
  | { kind: 'join_resolve'; promptId: string }
  | { kind: 'accept_offer'; promptId: string }
  | { kind: 'release'; locale: Locale }
  | { kind: 'disambiguate'; choices: { n: number; id: string }[] }
  | { kind: 'needs_confirmation'; proposal: ModelGuess }
  | { kind: 'propose'; proposal: ModelGuess }
  | { kind: 'clarify' }
  | { kind: 'leader_route' }
  | { kind: 'fallback' }
  | { kind: 'neutral' }

export type InboundContext = {
  body: string
  locale: Locale
  ownMessage: boolean
  carrierBlocked: boolean
  prompts: OpenPrompt[]
  failedClarifications: number
  model: ((body: string) => ModelGuess) | null
}

function bareYes(body: string): boolean {
  return tokensOnly(body, 'YES')
}

function bareNo(body: string): boolean {
  return tokensOnly(body, 'NO')
}

function tokensOnly(body: string, word: string): boolean {
  const found = body.toUpperCase().split(/[^A-Z0-9]+/).filter((token) => token.length > 0)
  return found.length === 1 && found[0] === word
}

function numberedChoice(body: string, prompts: OpenPrompt[]): OpenPrompt | null {
  const found = body.trim()
  if (!/^[1-9]$/.test(found)) return null
  return prompts[Number(found) - 1] ?? null
}

/**
 * Grammar runs before any model. Stop language never becomes a release.
 * Thresholds 0.80 / 0.50 do not authorize an unconfirmed material change.
 */
export function interpretInbound(ctx: InboundContext): InboundEffect {
  if (hasStopLanguage(ctx.body)) return { kind: 'opt_out' }
  if (ctx.carrierBlocked) {
    if (ctx.ownMessage && isOwnOptIn(ctx.body)) return { kind: 'opt_in' }
    if (isHelp(ctx.body)) return { kind: 'help' }
    return { kind: 'carrier_blocked' }
  }
  if (ctx.ownMessage && isOwnOptIn(ctx.body)) return { kind: 'opt_in' }
  if (isHelp(ctx.body)) return { kind: 'help' }
  if (isQuotedReactionAlone(ctx.body)) {
    if (ctx.failedClarifications >= 2) return { kind: 'leader_route' }
    return { kind: ctx.prompts.length > 0 ? 'clarify' : 'neutral' }
  }
  if (isRelease(ctx.body, ctx.locale)) return { kind: 'release', locale: ctx.locale }

  const choice = numberedChoice(ctx.body, ctx.prompts)
  if (choice) return effectForPrompt(choice)

  if (bareYes(ctx.body)) {
    if (ctx.prompts.length > 1) {
      return { kind: 'disambiguate', choices: ctx.prompts.map((prompt, index) => ({ n: index + 1, id: prompt.id })) }
    }
    const firstPrompt = ctx.prompts[0]
    if (ctx.prompts.length === 1 && firstPrompt) return effectForPrompt(firstPrompt)
    return { kind: 'neutral' }
  }
  if (bareNo(ctx.body) && ctx.prompts.length === 1) return { kind: 'decline' }
  if (ctx.failedClarifications >= 2) return { kind: 'leader_route' }
  if (!ctx.model) return { kind: ctx.prompts.length > 0 && ctx.body.trim().length > 0 ? 'fallback' : 'neutral' }

  const guess = ctx.model(ctx.body)
  const material = guess.material || guess.intent === 'release'
  if (guess.confidence < 0.5) return { kind: 'fallback' }
  if (guess.confidence < 0.8) return { kind: 'clarify' }
  if (material) return { kind: 'needs_confirmation', proposal: { ...guess, material: true } }
  return { kind: 'propose', proposal: guess }
}

function effectForPrompt(prompt: OpenPrompt): InboundEffect {
  if (prompt.kind === 'late_offer') return { kind: 'accept_offer', promptId: prompt.id }
  if (prompt.kind === 'saturday_confirmation' && prompt.bareYesJoinsResolve) return { kind: 'join_resolve', promptId: prompt.id }
  return { kind: 'neutral' }
}

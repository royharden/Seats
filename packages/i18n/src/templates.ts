import { NATIVE_REVIEW, type Locale } from './lexicon.ts'

export type RenderedTemplate = {
  templateId: string
  locale: Locale
  text: string
  segmentCount: number
  nativeReview: typeof NATIVE_REVIEW
}

export type DriverAssignment = {
  locale: Locale
  firstNames: string[]
  stops: { label: string; time: string }[]
  signInUrl: string
  address?: string
  phone?: string
  entryCode?: string
}

export type RiderAssignment = {
  locale: Locale
  driverFirstName: string
  vehicle: string
  readyWindow: string
  leg: string
  address?: string
  phone?: string
  entryCode?: string
}

function assertNoSecrets(value: { address?: string; phone?: string; entryCode?: string }): void {
  if (value.address || value.phone || value.entryCode) {
    throw new Error('assignment SMS cannot include an address, phone, or entry code')
  }
}

function segments(text: string): number {
  const unicode = /[^\u0000-\u007f]/.test(text)
  const size = unicode ? 70 : 160
  return Math.max(1, Math.ceil(text.length / size))
}

function finish(templateId: string, locale: Locale, text: string): RenderedTemplate {
  return { templateId, locale, text, segmentCount: segments(text), nativeReview: NATIVE_REVIEW }
}

const DRIVER = {
  en: (stops: string, url: string) => `Sunday ride. Stops: ${stops}. Sign in: ${url}`,
  es: (stops: string, url: string) => `Viaje del domingo. Paradas: ${stops}. Entrar: ${url}`,
  'pt-BR': (stops: string, url: string) => `Corrida de domingo. Paradas: ${stops}. Entrar: ${url}`,
} as const

const RIDER = {
  en: (name: string, vehicle: string, window: string, leg: string) => `Driver ${name}, ${vehicle}. Your ${leg} window: ${window}.`,
  es: (name: string, vehicle: string, window: string, leg: string) => `Conductor ${name}, ${vehicle}. Su horario de ${leg}: ${window}.`,
  'pt-BR': (name: string, vehicle: string, window: string, leg: string) => `Motorista ${name}, ${vehicle}. Seu horario de ${leg}: ${window}.`,
} as const

export function renderDriverAssignment(input: DriverAssignment): RenderedTemplate {
  assertNoSecrets(input)
  const stops = input.stops.map((stop) => `${stop.label} ${stop.time}`).join(', ')
  return finish('driver-assignment.v1', input.locale, DRIVER[input.locale](stops, input.signInUrl))
}

export function renderRiderAssignment(input: RiderAssignment): RenderedTemplate {
  assertNoSecrets(input)
  return finish('rider-assignment.v1', input.locale, RIDER[input.locale](input.driverFirstName, input.vehicle, input.readyWindow, input.leg))
}

/** Receipt logs keep the template id and segment count. The body is not a log field. */
export function logProjection(rendered: RenderedTemplate): { templateId: string; locale: Locale; segmentCount: number; nativeReview: typeof NATIVE_REVIEW } {
  return {
    templateId: rendered.templateId,
    locale: rendered.locale,
    segmentCount: rendered.segmentCount,
    nativeReview: rendered.nativeReview,
  }
}

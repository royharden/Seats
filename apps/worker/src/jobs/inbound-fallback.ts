import { createHash } from 'node:crypto'
import { runInbound } from './inbound.ts'
import type { InboundContext, InboundEffect } from '../../../../packages/ai/interpreter/src/interpret.ts'

/** Internal intent identity only; no approved SMS wording or installed catalog. */
export const FALLBACK_TEMPLATE_KEY = 'inbound.low-confidence-fallback.v1' as const

/** Caller-supplied identifiers, not verified authorization or ingress lineage. */
export interface FallbackBinding {
  readonly tenantId: string
  readonly eventId: string
  readonly personId: string
  readonly promptId: string
  readonly promptRevision: number
  readonly bodyDigest: string
}
export interface FallbackBundle {
  readonly templateKey: typeof FALLBACK_TEMPLATE_KEY
  readonly locale: InboundContext['locale']
  readonly needsHuman: true
}
export interface FallbackReceipt {
  readonly status: 'recorded' | 'replayed'
  readonly key: string
}
/** Adapter contract: atomic intent recording, replay and conflict detection.
 * This consumer cannot roll back a partially writing third-party adapter.
 */
export interface FallbackIntentPort {
  recordFallbackOnce(binding: FallbackBinding, bundle: FallbackBundle): Promise<FallbackReceipt>
}
export interface FallbackResult {
  effect: InboundEffect
  fallbackReceipt: FallbackReceipt | null
}

export async function consumeInboundFallback(
  context: InboundContext,
  binding: FallbackBinding | null | undefined,
  port?: FallbackIntentPort | null,
): Promise<FallbackResult> {
  const effect = runInbound(context)
  if (effect.kind !== 'fallback') return { effect, fallbackReceipt: null }

  if (!binding || ['tenantId', 'eventId', 'personId', 'promptId', 'bodyDigest'].some((field) => {
    const value = binding[field as keyof FallbackBinding]
    return typeof value !== 'string' || value.trim().length === 0
  }) || !Number.isFinite(binding.promptRevision) || !Number.isInteger(binding.promptRevision) || binding.promptRevision < 0) {
    throw new Error('Invalid fallback binding')
  }
  const bodyDigest = createHash('sha256').update(context.body, 'utf8').digest('hex')
  if (binding.bodyDigest !== bodyDigest) throw new Error('Fallback body digest mismatch')
  const bindingSnapshot: FallbackBinding = Object.freeze({
    tenantId: binding.tenantId, eventId: binding.eventId, personId: binding.personId,
    promptId: binding.promptId, promptRevision: binding.promptRevision, bodyDigest,
  })
  const bundleSnapshot: FallbackBundle = Object.freeze({ templateKey: FALLBACK_TEMPLATE_KEY, locale: context.locale, needsHuman: true })
  const key = JSON.stringify(['Seats/inbound-fallback/v1', bindingSnapshot.tenantId, bindingSnapshot.eventId,
    bindingSnapshot.personId, bindingSnapshot.promptId, bindingSnapshot.promptRevision, bodyDigest,
    bundleSnapshot.templateKey, bundleSnapshot.locale])
  if (!port || typeof port.recordFallbackOnce !== 'function') throw new Error('Fallback port unavailable')
  const receipt = await port.recordFallbackOnce(bindingSnapshot, bundleSnapshot)
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)
    || Object.keys(receipt).length !== 2 || receipt.key !== key
    || (receipt.status !== 'recorded' && receipt.status !== 'replayed')) {
    throw new Error('Invalid fallback receipt')
  }
  return { effect, fallbackReceipt: { status: receipt.status, key: receipt.key } }
}

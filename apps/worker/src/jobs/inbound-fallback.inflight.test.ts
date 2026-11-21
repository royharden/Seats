/** Caller mutations below are deliberate external actions, not consumer mutation.
 * what_bug_this_catches: receipt validation recomputes a caller tuple after await
 * instead of retaining the original binding/bundle/key. No timers or real port.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { consumeInboundFallback, type FallbackBinding, type FallbackBundle, type FallbackIntentPort, type FallbackReceipt } from './inbound-fallback.ts'
import type { InboundContext } from '../../../../packages/ai/interpreter/src/interpret.ts'

const originalBody = 'synthetic original café text'
const mutatedBody = 'synthetic changed text'
const originalDigest = createHash('sha256').update(originalBody, 'utf8').digest('hex')
const mutatedDigest = createHash('sha256').update(mutatedBody, 'utf8').digest('hex')
// Literal protocol tuples independent of the production key construction.
const originalKey = JSON.stringify(['Seats/inbound-fallback/v1', 'tenant-before', 'event-before', 'person-before', 'prompt-before', 2, originalDigest, 'inbound.low-confidence-fallback.v1', 'en'])
const mutatedKey = JSON.stringify(['Seats/inbound-fallback/v1', 'tenant-after', 'event-after', 'person-after', 'prompt-after', 9, mutatedDigest, 'inbound.low-confidence-fallback.v1', 'es'])

async function exercise(mode: 'original' | 'mutated') {
  const ctx: InboundContext = { body: originalBody, locale: 'en', ownMessage: true, carrierBlocked: false,
    prompts: [{ id: 'prompt-before', kind: 'saturday_confirmation', bareYesJoinsResolve: true }], failedClarifications: 0, model: null }
  const binding = { tenantId: 'tenant-before', eventId: 'event-before', personId: 'person-before', promptId: 'prompt-before', promptRevision: 2, bodyDigest: originalDigest }
  const originalBinding = structuredClone(binding)
  const originalBundle: FallbackBundle = { templateKey: 'inbound.low-confidence-fallback.v1', locale: 'en', needsHuman: true }
  let resolve!: (receipt: FallbackReceipt) => void
  const deferred = new Promise<FallbackReceipt>(accept => { resolve = accept })
  let resolved = false
  const settle = (receipt: FallbackReceipt) => { if (!resolved) { resolved = true; resolve(receipt) } }
  const calls: { binding: FallbackBinding; bundle: FallbackBundle }[] = []
  const order: string[] = []
  const port: FallbackIntentPort = { recordFallbackOnce(b, bundle) {
    calls.push({ binding: b, bundle }); order.push('port entered')
    return deferred
  } }
  // Async consumer executes synchronously through port entry before suspending.
  const operation = consumeInboundFallback(ctx, binding, port)
  try {
    assert.deepEqual(order, ['port entered'], 'port entered before caller mutation')
    assert.equal(calls.length, 1); const captured = calls[0]!
    assert.notStrictEqual(captured.binding, binding)
    assert.ok(Object.isFrozen(captured.binding)); assert.ok(Object.isFrozen(captured.bundle))
    assert.deepEqual(captured.binding, originalBinding); assert.deepEqual(captured.bundle, originalBundle)
    ctx.body = mutatedBody; ctx.locale = 'es'; ctx.prompts[0]!.id = 'prompt-after'; ctx.prompts.push({ id: 'extra-after', kind: 'late_offer', bareYesJoinsResolve: false })
    Object.assign(binding, { tenantId: 'tenant-after', eventId: 'event-after', personId: 'person-after', promptId: 'prompt-after', promptRevision: 9, bodyDigest: mutatedDigest })
    order.push('caller mutated')
    assert.deepEqual(captured.binding, originalBinding); assert.deepEqual(captured.bundle, originalBundle)
    assert.notEqual(originalKey, mutatedKey)
    const receipt: FallbackReceipt = { status: 'recorded', key: mode === 'original' ? originalKey : mutatedKey }
    order.push('port resolved'); settle(receipt)
    if (mode === 'original') {
      await assert.doesNotReject(operation, 'original bound receipt remains valid after external caller mutation')
      assert.deepEqual(await operation, { effect: { kind: 'fallback' }, fallbackReceipt: { status: 'recorded', key: originalKey } })
    } else {
      await assert.rejects(operation, { message: 'Invalid fallback receipt' }, 'mutated caller tuple receipt must reject without success')
    }
    order.push('consumer settled')
    assert.deepEqual(order, ['port entered', 'caller mutated', 'port resolved', 'consumer settled'])
    assert.equal(calls.length, 1); assert.equal(ctx.model, null)
    assert.deepEqual(captured.binding, originalBinding); assert.deepEqual(captured.bundle, originalBundle)
    assert.ok(Object.isFrozen(captured.binding)); assert.ok(Object.isFrozen(captured.bundle))
    assert.equal(ctx.body, mutatedBody); assert.equal(ctx.locale, 'es'); assert.equal(ctx.prompts.length, 2)
    assert.deepEqual(binding, { tenantId: 'tenant-after', eventId: 'event-after', personId: 'person-after', promptId: 'prompt-after', promptRevision: 9, bodyDigest: mutatedDigest })
    console.log('INFLIGHT_ORACLE ' + JSON.stringify({ mode, originalBody, mutatedBody, originalDigest, mutatedDigest, originalKey, mutatedKey, suppliedReceipt: receipt, expected: mode === 'original' ? { effect: { kind: 'fallback' }, fallbackReceipt: { status: 'recorded', key: originalKey } } : { rejection: 'Invalid fallback receipt' }, order, calls: calls.length, captured, snapshotsFrozen: true, model: null, mutationActor: 'test caller after port entry' }))
  } finally {
    // Always settle and await even if an earlier assertion fails. No timer/hang oracle.
    settle({ status: 'recorded', key: originalKey })
    await Promise.allSettled([operation])
  }
}

test('original bound receipt survives caller mutation during pending port', async () => { await exercise('original') })
test('mutated caller tuple receipt is rejected after pending port', async () => { await exercise('mutated') })

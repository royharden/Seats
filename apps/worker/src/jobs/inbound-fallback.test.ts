/** Pure synthetic intent protocol. No durable atomicity, delivery or authorization claim.
 * what_bug_this_catches: lost/duplicate port calls, wrong receipt binding, false
 * success on adapter faults, and fallback effects leaking from other classifications.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { consumeInboundFallback, type FallbackBinding, type FallbackBundle, type FallbackIntentPort, type FallbackReceipt } from './inbound-fallback.ts'
import type { InboundContext, ModelGuess } from '../../../../packages/ai/interpreter/src/interpret.ts'

const templateKey = 'inbound.low-confidence-fallback.v1' as const
function context(body = 'perhaps the usual arrangement', guess: ModelGuess | null = null, noPrompt = false) {
  const bodies: string[] = []
  const ctx: InboundContext = { body, locale: 'en', ownMessage: true, carrierBlocked: false,
    prompts: noPrompt ? [] : [{ id: 'synthetic-saturday', kind: 'saturday_confirmation', bareYesJoinsResolve: true }],
    failedClarifications: 0, model: guess ? (input) => { bodies.push(input); return { ...guess } } : null }
  return { ctx, bodies }
}
function binding(body: string): FallbackBinding {
  return { tenantId: 'tenant-a', eventId: 'event-a', personId: 'person-a', promptId: 'synthetic-saturday', promptRevision: 3,
    bodyDigest: createHash('sha256').update(body, 'utf8').digest('hex') }
}
function key(b: FallbackBinding, locale = 'en') {
  return JSON.stringify(['Seats/inbound-fallback/v1', b.tenantId, b.eventId, b.personId, b.promptId, b.promptRevision, b.bodyDigest, templateKey, locale])
}
const bundle: FallbackBundle = { templateKey, locale: 'en', needsHuman: true }
function fake() {
  const calls: { binding: FallbackBinding; bundle: FallbackBundle }[] = []
  const records = new Map<string, string>()
  const port: FallbackIntentPort = { async recordFallbackOnce(b, intent) {
    assert.ok(Object.isFrozen(b) && Object.isFrozen(intent), 'port receives fixed snapshots')
    calls.push({ binding: structuredClone(b), bundle: structuredClone(intent) })
    const event = JSON.stringify([b.tenantId, b.eventId])
    const receiptKey = key(b, intent.locale)
    const prior = records.get(event)
    if (prior !== undefined && prior !== receiptKey) throw new Error('binding conflict')
    if (prior !== undefined) return { status: 'replayed', key: receiptKey }
    // Synthetic contract fake only: no state change until validation above.
    records.set(event, receiptKey)
    return { status: 'recorded', key: receiptKey }
  } }
  return { port, calls, records }
}
function snapshot(ctx: InboundContext) { return { ...ctx, prompts: structuredClone(ctx.prompts) } }

test('null-model fallback records exactly one bound intent', async () => {
  const { ctx, bodies } = context(); const b = binding(ctx.body); const before = snapshot(ctx); const beforeB = structuredClone(b); const f = fake()
  const actual = await consumeInboundFallback(ctx, b, f.port)
  assert.deepEqual(actual, { effect: { kind: 'fallback' }, fallbackReceipt: { status: 'recorded', key: key(b) } })
  assert.equal(f.calls.length, 1, 'exactly one fallback port call')
  assert.deepEqual(f.calls, [{ binding: beforeB, bundle }]); assert.equal(f.records.size, 1)
  assert.deepEqual(bodies, []); assert.deepEqual(ctx, before); assert.deepEqual(b, beforeB)
  console.log('FALLBACK_ORACLE ' + JSON.stringify({ label: 'null model', actual, calls: f.calls, modelBodies: bodies, inputUnchanged: true }))
})

test('low-confidence callback forwards exact body once and records fallback', async () => {
  const guess: ModelGuess = { intent: 'other', confidence: 0.49, material: false }; const guessBefore = structuredClone(guess)
  const { ctx, bodies } = context('muddled synthetic café reply', guess); ctx.locale = 'pt-BR'
  const before = snapshot(ctx); const b = binding(ctx.body); const beforeB = structuredClone(b); const f = fake()
  const actual = await consumeInboundFallback(ctx, b, f.port)
  assert.deepEqual(actual, { effect: { kind: 'fallback' }, fallbackReceipt: { status: 'recorded', key: key(b, 'pt-BR') } })
  assert.deepEqual(f.calls, [{ binding: beforeB, bundle: { ...bundle, locale: 'pt-BR' } }]); assert.equal(f.calls.length, 1)
  assert.deepEqual(bodies, [ctx.body]); assert.deepEqual(ctx, before); assert.deepEqual(b, beforeB); assert.deepEqual(guess, guessBefore)
  console.log('FALLBACK_ORACLE ' + JSON.stringify({ label: 'low model', actual, calls: f.calls, modelBodies: bodies, inputUnchanged: true }))
})

test('quoted reaction clarifies without any fallback port or binding requirement', async () => {
  const { ctx, bodies } = context('Liked "STOP"', { intent: 'yes', confidence: 0.95, material: false }); const before = snapshot(ctx); const f = fake()
  assert.deepEqual(await consumeInboundFallback(ctx, undefined, f.port), { effect: { kind: 'clarify' }, fallbackReceipt: null })
  assert.deepEqual(f.calls, []); assert.equal(f.records.size, 0); assert.deepEqual(bodies, []); assert.deepEqual(ctx, before)
})

test('mixed STOP opts out without a port or binding', async () => {
  const { ctx, bodies } = context('ride RELEASE please STOP', { intent: 'yes', confidence: 0.95, material: false }); const before = snapshot(ctx)
  assert.deepEqual(await consumeInboundFallback(ctx, undefined), { effect: { kind: 'opt_out' }, fallbackReceipt: null })
  assert.deepEqual(bodies, []); assert.deepEqual(ctx, before)
})

test('no-prompt null model remains neutral with no fallback port', async () => {
  const { ctx, bodies } = context('unknown synthetic words', null, true); const before = snapshot(ctx); const f = fake()
  assert.deepEqual(await consumeInboundFallback(ctx, null, f.port), { effect: { kind: 'neutral' }, fallbackReceipt: null })
  assert.deepEqual(f.calls, []); assert.equal(f.records.size, 0); assert.deepEqual(bodies, []); assert.deepEqual(ctx, before)
})

test('identical replay records once; tenant and event namespaces remain distinct', async () => {
  const { ctx, bodies } = context(); const before = snapshot(ctx); const b = binding(ctx.body); const beforeB = structuredClone(b); const f = fake()
  const first = await consumeInboundFallback(ctx, b, f.port); const second = await consumeInboundFallback(ctx, b, f.port)
  assert.deepEqual(first, { effect: { kind: 'fallback' }, fallbackReceipt: { status: 'recorded', key: key(b) } })
  assert.deepEqual(second, { effect: { kind: 'fallback' }, fallbackReceipt: { status: 'replayed', key: key(b) } })
  assert.equal(f.calls.length, 2); assert.equal(f.records.size, 1)
  for (const other of [{ ...b, tenantId: 'tenant-b' }, { ...b, eventId: 'event-b' }]) {
    assert.deepEqual(await consumeInboundFallback(ctx, other, f.port), { effect: { kind: 'fallback' }, fallbackReceipt: { status: 'recorded', key: key(other) } })
    assert.notEqual(key(other), key(b))
  }
  assert.equal(f.calls.length, 4); assert.equal(f.records.size, 3)
  assert.deepEqual(f.calls, [b, b, { ...b, tenantId: 'tenant-b' }, { ...b, eventId: 'event-b' }].map(value => ({ binding: value, bundle })))
  assert.deepEqual(ctx, before); assert.deepEqual(b, beforeB); assert.deepEqual(bodies, [])
  console.log('FALLBACK_ORACLE ' + JSON.stringify({ label: 'replay namespaces', first, second, calls: f.calls.length, records: f.records.size }))
})

test('same event changed binding conflicts without another record or success', async () => {
  const { ctx, bodies } = context(); const before = snapshot(ctx); const b = binding(ctx.body); const f = fake()
  const first = await consumeInboundFallback(ctx, b, f.port); const stateBefore = [...f.records]
  const changed = { ...b, promptRevision: 4 }; const beforeChanged = structuredClone(changed)
  await assert.rejects(consumeInboundFallback(ctx, changed, f.port), /binding conflict/)
  assert.deepEqual([...f.records], stateBefore); assert.equal(f.calls.length, 2)
  assert.deepEqual(first, { effect: { kind: 'fallback' }, fallbackReceipt: { status: 'recorded', key: key(b) } })
  assert.deepEqual(f.calls, [{ binding: b, bundle }, { binding: changed, bundle }])
  assert.deepEqual(ctx, before); assert.deepEqual(changed, beforeChanged); assert.deepEqual(bodies, [])
})

test('small fault table rejects absent bad ports, receipts and invalid binding before success', async () => {
  const faults = ['missing', 'rejecting', 'undefined', 'malformed', 'wrong-key', 'bad-status', 'empty-id', 'fractional-revision', 'negative-revision', 'nonfinite-revision', 'bad-digest'] as const
  for (const fault of faults) {
    const { ctx, bodies } = context(); const before = snapshot(ctx); let b = binding(ctx.body)
    if (fault === 'empty-id') b = { ...b, tenantId: ' ' }
    if (fault === 'fractional-revision') b = { ...b, promptRevision: 1.5 }
    if (fault === 'negative-revision') b = { ...b, promptRevision: -1 }
    if (fault === 'nonfinite-revision') b = { ...b, promptRevision: Infinity }
    if (fault === 'bad-digest') b = { ...b, bodyDigest: 'wrong' }
    const beforeB = structuredClone(b); const state = { records: [] as string[], receipt: null }; const beforeState = structuredClone(state); let calls = 0
    const port: FallbackIntentPort | undefined = fault === 'missing' ? undefined : { async recordFallbackOnce(value, intent) {
      calls++; assert.deepEqual(value, beforeB); assert.deepEqual(intent, bundle)
      if (fault === 'rejecting') throw new Error('synthetic rejected before recording')
      const receipt: unknown = fault === 'undefined' ? undefined : fault === 'malformed' ? {} : fault === 'wrong-key' ? { status: 'recorded', key: 'wrong' } : { status: 'invalid', key: key(b) }
      return receipt as FallbackReceipt
    } }
    await assert.rejects(consumeInboundFallback(ctx, b, port), /Fallback port unavailable|synthetic rejected|Invalid fallback receipt|Invalid fallback binding|Fallback body digest mismatch/)
    assert.equal(calls, ['rejecting', 'undefined', 'malformed', 'wrong-key', 'bad-status'].includes(fault) ? 1 : 0)
    assert.deepEqual(state, beforeState, 'fault fake made no partial record or successful receipt')
    assert.deepEqual(ctx, before); assert.deepEqual(b, beforeB); assert.deepEqual(bodies, [])
    console.log('FALLBACK_FAULT ' + JSON.stringify({ fault, calls, rejected: true, fakeStateUnchanged: true, inputUnchanged: true }))
  }
})

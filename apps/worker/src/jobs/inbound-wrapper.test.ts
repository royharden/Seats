/** A0042-004: actual wrapper decisions and callback forwarding only.
 * what_bug_this_catches: runInbound drops its guarded model or changes effects.
 * No reply, chase item, leader case, assignment or consent persistence is claimed.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInbound } from './inbound.ts'
import type { InboundContext, InboundEffect, ModelGuess } from '../../../../packages/ai/interpreter/src/interpret.ts'

const high: ModelGuess = { intent: 'yes', confidence: 0.95, material: false }
const low: ModelGuess = { intent: 'other', confidence: 0.49, material: false }
const material: ModelGuess = { intent: 'yes', confidence: 0.9, material: true }
const cases: { label: string; body: string; guess: ModelGuess | null; noPrompt?: boolean; expected: InboundEffect; calls: number }[] = [
  { label: 'applicable null model', body: 'perhaps the usual arrangement', guess: null, expected: { kind: 'fallback' }, calls: 0 },
  { label: 'quoted STOP reaction', body: 'Liked "STOP, can you come Sunday?"', guess: high, expected: { kind: 'clarify' }, calls: 0 },
  { label: 'mixed unquoted STOP', body: 'ride RELEASE please STOP', guess: high, expected: { kind: 'opt_out' }, calls: 0 },
  { label: 'ordinary high forwarding', body: 'perhaps the usual arrangement', guess: high, expected: { kind: 'propose', proposal: high }, calls: 1 },
  { label: 'low confidence fallback', body: 'perhaps the usual arrangement', guess: low, expected: { kind: 'fallback' }, calls: 1 },
  { label: 'material confirmation', body: 'perhaps the usual arrangement', guess: material, expected: { kind: 'needs_confirmation', proposal: material }, calls: 1 },
  { label: 'no prompt null model', body: 'unrecognized synthetic text', guess: null, noPrompt: true, expected: { kind: 'neutral' }, calls: 0 },
]

for (const scenario of cases) test(`runInbound wrapper: ${scenario.label}`, () => {
  const bodies: string[] = []
  const ctx: InboundContext = {
    body: scenario.body, locale: 'en', ownMessage: true, carrierBlocked: false,
    prompts: scenario.noPrompt ? [] : [{ id: 'synthetic-saturday', kind: 'saturday_confirmation', bareYesJoinsResolve: true }],
    failedClarifications: 0,
    model: scenario.guess === null ? null : (body) => { bodies.push(body); return { ...scenario.guess! } },
  }
  const before = { ...ctx, prompts: structuredClone(ctx.prompts) }
  const actual = runInbound(ctx)
  const inputUnchanged = JSON.stringify(ctx) === JSON.stringify(before) && ctx.model === before.model
  console.log('WRAPPER_ORACLE ' + JSON.stringify({ label: scenario.label, input: { ...before, model: before.model === null ? 'null' : 'synthetic-counting-callback' }, guess: scenario.guess, expected: scenario.expected, actual, expectedCalls: scenario.calls, calls: bodies.length, bodies, inputUnchanged }))
  assert.deepEqual(ctx, before, `${scenario.label}: original context mutated`)
  assert.deepEqual(actual, scenario.expected, `${scenario.label}: full returned classification`)
  assert.equal(bodies.length, scenario.calls, `${scenario.label}: callback count`)
  assert.deepEqual(bodies, scenario.calls === 0 ? [] : [scenario.body], `${scenario.label}: exact callback body`)
})

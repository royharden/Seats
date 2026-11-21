/** Bounded A2357-N4 diagnostic. Synthetic contexts and counting callbacks only.
 * what_bug_this_catches: no-model free text silently returns neutral, or a
 * quoted reaction reaches a model and becomes a proposed ride answer.
 * Returned enums do not establish durable consent, assignments or leader items.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { interpretInbound, type InboundContext, type InboundEffect, type ModelGuess } from '../src/interpret.ts'

const saturday = { id: 'synthetic-saturday', kind: 'saturday_confirmation' as const, bareYesJoinsResolve: true }
const late = { id: 'synthetic-late', kind: 'late_offer' as const, bareYesJoinsResolve: false }
const high: ModelGuess = { intent: 'yes', confidence: 0.95, material: false }

function check(label: string, clause: string, changes: Partial<InboundContext>, expected: InboundEffect, expectedCalls: number, guess: ModelGuess | null = high) {
  let calls = 0
  const bodies: string[] = []
  const ctx: InboundContext = {
    body: 'perhaps the usual arrangement', locale: 'en', ownMessage: true,
    carrierBlocked: false, prompts: [{ ...saturday }], failedClarifications: 0,
    model: guess === null ? null : (body) => { calls++; bodies.push(body); return { ...guess } },
    ...changes,
  }
  const before = { ...ctx, prompts: structuredClone(ctx.prompts) }
  const actual = interpretInbound(ctx)
  const inputUnchanged = JSON.stringify(ctx) === JSON.stringify(before) && ctx.model === before.model
  console.log('INTERPRETER_ORACLE ' + JSON.stringify({ label, clause, input: { ...before, model: before.model === null ? 'null' : 'synthetic-counting-callback' }, guess, expected, actual, expectedCalls, calls, bodies, inputUnchanged }))
  assert.deepEqual(ctx, before, `${label}: input mutation`)
  assert.equal(calls, expectedCalls, `${label}: model invocation`)
  assert.deepEqual(bodies, expectedCalls === 0 ? [] : [ctx.body], `${label}: model body`)
  assert.deepEqual(actual, expected, `${label}: outcome`)
}

test('no AI with an applicable ask takes fallback [what_bug_this_catches: absent model silently neutral]', () => {
  check('no-model applicable free text', 'BL-043 A3; A2357-N4', {}, { kind: 'fallback' }, 0, null)
})

test('empty and unknown without applicable prompt remain neutral', () => {
  for (const body of ['', 'unrecognized synthetic text'])
    check(`no-prompt ${body || 'empty'}`, 'A2357-N4 neutral control', { body, prompts: [] }, { kind: 'neutral' }, 0, null)
})

test('bare YES without a prompt remains neutral', () => {
  check('bare YES no prompt', 'BL-043 G2; A2357-N4 neutral control', { body: 'YES', prompts: [] }, { kind: 'neutral' }, 0, null)
})

test('bare YES binds the applicable prompt before model', () => {
  check('single-prompt YES', 'BL-043 G2', { body: 'YES' }, { kind: 'join_resolve', promptId: saturday.id }, 0)
})

test('multiple prompts disambiguate before model', () => {
  check('multiple-prompt YES', 'BL-043 G2', { body: 'YES', prompts: [{ ...saturday }, { ...late }] }, { kind: 'disambiguate', choices: [{ n: 1, id: saturday.id }, { n: 2, id: late.id }] }, 0)
})

test('numbered choice binds its explicit prompt before model', () => {
  check('numbered late offer', 'BL-043 G2', { body: '2', prompts: [{ ...saturday }, { ...late }] }, { kind: 'accept_offer', promptId: late.id }, 0)
})

test('quoted STOP reaction is no answer and never invokes model [what_bug_this_catches: reaction becomes high confidence proposal]', () => {
  check('quoted reaction STOP', 'BL-043 G4; BL-044 A2', { body: 'Liked "STOP, can you come Sunday?"' }, { kind: 'clarify' }, 0)
})

// Literal words from the actual source lexicon, not invented translations.
// Spanish/Portuguese native review remains pending in that source.
test('English carrier terms in ordinary mixed text beat model and ride release', () => {
  for (const word of ['STOP', 'STOPALL', 'UNSUBSCRIBE', 'END', 'QUIT', 'CANCEL', 'REVOKE', 'OPTOUT'])
    check(`en ${word}`, 'BL-043 G3; BL-044 A1/A2/A3', { body: `ride RELEASE please ${word}`, locale: 'en' }, { kind: 'opt_out' }, 0)
})

test('declared Spanish stop terms in mixed text beat model and release', () => {
  for (const word of ['ALTO', 'SALIR', 'BAJA', 'BASTA', 'CANCELAR'])
    check(`es ${word}`, 'BL-043 G3; BL-044 A2', { body: `ride LIBERAR please ${word}`, locale: 'es' }, { kind: 'opt_out' }, 0)
})

test('declared Portuguese stop terms in mixed text beat model and release', () => {
  for (const word of ['PARAR', 'PARE', 'SAIR'])
    check(`pt-BR ${word}`, 'BL-043 G3; BL-044 A2', { body: `ride PULAR please ${word}`, locale: 'pt-BR' }, { kind: 'opt_out' }, 0)
})

test('own START can lift a carrier block before model', () => {
  check('own START', 'BL-044 A4 source default', { body: 'START', carrierBlocked: true }, { kind: 'opt_in' }, 0)
})

test('HELP remains available while carrier blocked before model', () => {
  check('blocked HELP', 'A2357-N4 carrier grammar control', { body: 'HELP', carrierBlocked: true }, { kind: 'help' }, 0)
})

test('ordinary text cannot bypass carrier block into model', () => {
  check('blocked free text', 'BL-044 G2; A2357-N4', { carrierBlocked: true }, { kind: 'carrier_blocked' }, 0)
})

test('low confidence model has the source-defined fallback outcome', () => {
  check('low .49', 'BL-043 A3; existing source threshold control', {}, { kind: 'fallback' }, 1, { intent: 'other', confidence: 0.49, material: false })
})

test('middle confidence asks instead of proposing', () => {
  for (const confidence of [0.5, 0.799])
    check(`middle ${confidence}`, 'BL-043 A2; existing source threshold control', {}, { kind: 'clarify' }, 1, { intent: 'yes', confidence, material: false })
})

test('high confidence proposal and material/release confirmation remain distinct', () => {
  const plain: ModelGuess = { intent: 'yes', confidence: 0.8, material: false }
  const material: ModelGuess = { intent: 'yes', confidence: 0.8, material: true }
  const release: ModelGuess = { intent: 'release', confidence: 0.95, material: false }
  check('high plain', 'BL-043 A1; existing source threshold control', {}, { kind: 'propose', proposal: plain }, 1, plain)
  check('high material', 'BL-043 A2; source material confirmation', {}, { kind: 'needs_confirmation', proposal: material }, 1, material)
  check('high release', 'BL-044 release distinction; source material confirmation', {}, { kind: 'needs_confirmation', proposal: { ...release, material: true } }, 1, release)
})

test('two failed clarifications escalate before fallback, model or reaction clarification', () => {
  check('escalate no model', 'A0016-004 preserve escalation', { failedClarifications: 2 }, { kind: 'leader_route' }, 0, null)
  check('escalate injected model', 'A0016-004 preserve escalation', { failedClarifications: 2 }, { kind: 'leader_route' }, 0)
  check('escalate reaction', 'A0016-004 preserve escalation', { body: 'Liked "STOP"', failedClarifications: 2 }, { kind: 'leader_route' }, 0)
})

test('bare NO and ordinary locale release still precede model and escalation', () => {
  check('bare NO', 'A0016-004 grammar priority', { body: 'NO', failedClarifications: 2 }, { kind: 'decline' }, 0)
  for (const [locale, body] of [['en', 'RELEASE'], ['es', 'LIBERAR'], ['pt-BR', 'PULAR']] as const)
    check(`release ${locale}`, 'BL-044 release locale; A0016-004', { body, locale, failedClarifications: 2 }, { kind: 'release', locale }, 0)
  check('not own START blocked', 'BL-044 own START default', { body: 'START', ownMessage: false, carrierBlocked: true }, { kind: 'carrier_blocked' }, 0)
})

test('reaction guard respects no prompt and excludes quoted release from ride grammar', () => {
  check('reaction no prompt', 'A0016-004 no-prompt neutral', { body: 'Liked "STOP"', prompts: [] }, { kind: 'neutral' }, 0)
  check('reaction quoted release', 'BL-043 G4; A0016-004', { body: 'Liked "STOP RELEASE"' }, { kind: 'clarify' }, 0)
  check('reaction quoted YES', 'BL-043 G4; A0016-004', { body: '"YES"' }, { kind: 'clarify' }, 0)
})

test('STOP carrier and empty controls keep priority around new guards', () => {
  check('STOP over escalation', 'BL-043 G3; BL-044 A1', { body: 'STOP please', failedClarifications: 2 }, { kind: 'opt_out' }, 0)
  check('blocked reaction', 'A0016-004 carrier priority', { body: 'Liked "STOP"', carrierBlocked: true }, { kind: 'carrier_blocked' }, 0)
  check('empty applicable no model', 'A0016-004 noncommand free-text scope', { body: '   ' }, { kind: 'neutral' }, 0, null)
  check('bare YES no prompt model', 'A0016-004 no-prompt grammar', { body: 'YES', prompts: [] }, { kind: 'neutral' }, 0)
})

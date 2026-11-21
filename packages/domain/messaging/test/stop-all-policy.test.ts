// SQL protocol doubles only: these checks do not prove PostgreSQL locking or RLS.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Tx } from '@seats/db'
import type { AuthorizedContext } from '@seats/shared'
import { changeStopAll, createSqlDeliverySafety, type PolicyOperator } from '../src/delivery-policy.ts'

const auth: AuthorizedContext = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  actorId: '22222222-2222-4222-8222-222222222222',
  capabilities: ['super_leader'],
}

function fixture(options: { denyCheck?: number; policyRows?: { revision?: unknown }[]; queryError?: 'lock' | 'policy' } = {}) {
  const calls: { sql: string; params: readonly unknown[] }[] = []
  const order: string[] = []
  let checks = 0
  const tx: Tx = {
    async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      calls.push({ sql, params })
      if (sql.includes('FOR UPDATE')) {
        order.push('lock')
        if (options.queryError === 'lock') throw new Error('lock-failed')
        return [{ revision: '6' }] as unknown as T[]
      }
      if (sql.includes('INSERT INTO ward_messaging_policy(')) {
        order.push('policy')
        if (options.queryError === 'policy') throw new Error('policy-failed')
        return (options.policyRows ?? [{ revision: '7' }]) as unknown as T[]
      }
      if (sql.includes('INSERT INTO ward_messaging_policy_event(')) {
        order.push('event')
        return []
      }
      throw new Error(`Unexpected SQL: ${sql}`)
    },
  }
  const operator: PolicyOperator = {
    async requireCurrentLeader(receivedTx, receivedAuth) {
      assert.equal(receivedTx, tx)
      assert.equal(receivedAuth, auth)
      const check = ++checks
      order.push(`leader-${check}-start`)
      await Promise.resolve()
      if (options.denyCheck === check) throw new Error(`leader-${check}-denied`)
      order.push(`leader-${check}-done`)
    },
  }
  return { tx, operator, calls, order }
}

test('what_bug_this_catches: first leader denial reaches a lock or policy write', async () => {
  const f = fixture({ denyCheck: 1 })
  await assert.rejects(changeStopAll(f.tx, auth, true, f.operator), /leader-1-denied/)
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.order, ['leader-1-start'])
})

test('what_bug_this_catches: leadership lost while waiting for the lock still writes policy or audit', async () => {
  const f = fixture({ denyCheck: 2 })
  await assert.rejects(changeStopAll(f.tx, auth, true, f.operator), /leader-2-denied/)
  assert.equal(f.calls.length, 1)
  assert.match(f.calls[0]!.sql, /FOR UPDATE/)
  assert.deepEqual(f.order, ['leader-1-start', 'leader-1-done', 'lock', 'leader-2-start'])
})

for (const stopAll of [true, false]) {
  test(`what_bug_this_catches: stopAll=${stopAll} bypasses awaited leader checks or loses returned revision binding`, async () => {
    const f = fixture()
    const result = await changeStopAll(f.tx, auth, stopAll, f.operator)
    assert.deepEqual(f.order, ['leader-1-start', 'leader-1-done', 'lock', 'leader-2-start', 'leader-2-done', 'policy', 'event'])
    assert.deepEqual(f.calls[0]!.params, [auth.tenantId])
    assert.deepEqual(f.calls[1]!.params, [auth.tenantId, stopAll, auth.actorId])
    assert.deepEqual(result, { revision: '7' })
    const event = f.calls[2]!
    assert.deepEqual([event.params[0], ...event.params.slice(2)], [auth.tenantId, '7', stopAll, auth.actorId])
    assert.match(String(event.params[1]), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })
}

for (const policyRows of [[], [{ revision: '7' }, { revision: '8' }]]) {
  test(`what_bug_this_catches: ${policyRows.length} returned policy rows emits a fabricated audit revision`, async () => {
    const f = fixture({ policyRows })
    await assert.rejects(changeStopAll(f.tx, auth, true, f.operator), { message: 'Current messaging policy unavailable' })
    assert.deepEqual(f.order, ['leader-1-start', 'leader-1-done', 'lock', 'leader-2-start', 'leader-2-done', 'policy'])
    assert.equal(f.calls.length, 2)
  })
}

for (const [name, revision] of [
  ['missing', undefined], ['null', null], ['empty', ''], ['nondecimal', '7x'],
  ['zero', '0'], ['negative', '-7'], ['number', 7], ['fraction', '7.5'],
  ['trailing newline', '7\n'],
] as const) {
  test(`what_bug_this_catches: ${name} policy revision reaches event insertion`, async () => {
    const f = fixture({ policyRows: [{ revision }] })
    await assert.rejects(changeStopAll(f.tx, auth, true, f.operator), { message: 'Current messaging policy unavailable' })
    assert.equal(f.calls.length, 2)
    assert.deepEqual(f.order, ['leader-1-start', 'leader-1-done', 'lock', 'leader-2-start', 'leader-2-done', 'policy'])
  })
}

test('what_bug_this_catches: a positive revision above Number precision is rounded before event binding', async () => {
  const revision = '9007199254740993'
  const f = fixture({ policyRows: [{ revision }] })
  assert.deepEqual(await changeStopAll(f.tx, auth, true, f.operator), { revision })
  assert.equal(f.calls[2]!.params[2], revision)
})

for (const queryError of ['lock', 'policy'] as const) {
  test(`what_bug_this_catches: ${queryError} SQL error still emits a policy event`, async () => {
    const f = fixture({ queryError })
    await assert.rejects(changeStopAll(f.tx, auth, true, f.operator), { message: `${queryError}-failed` })
    assert.equal(f.calls.some(call => call.sql.includes('INSERT INTO ward_messaging_policy_event(')), false)
    assert.equal(f.calls.length, queryError === 'lock' ? 1 : 2)
  })
}

for (const { name, rows, expected } of [
  { name: 'one false', rows: [{ stop_all: false }], expected: false },
  { name: 'one true', rows: [{ stop_all: true }], expected: true },
  { name: 'zero', rows: [], expected: true },
  { name: 'two false', rows: [{ stop_all: false }, { stop_all: false }], expected: true },
  { name: 'one missing value', rows: [{}], expected: true },
]) {
  test(`what_bug_this_catches: stop-all ${name} policy rows fail open or bypass the policy lock`, async () => {
    const calls: { sql: string; params: readonly unknown[] | undefined }[] = []
    const tx: Tx = {
      async query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> {
        calls.push({ sql, params })
        return rows as unknown as T[]
      },
    }
    const safety = createSqlDeliverySafety(() => 'offline-contact-double')
    assert.equal(await safety.stopAll(tx, auth), expected)
    assert.equal(calls.length, 1)
    assert.match(calls[0]!.sql, /seats_lock_messaging_policy\(\$1::uuid\)/)
    assert.deepEqual(calls[0]!.params, [auth.tenantId])
  })
}

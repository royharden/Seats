// Protocol doubles only: no real PostgreSQL, RLS, household authorization or placement proof.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Tx } from '@seats/db'
import { partyHold, travelerFacts } from '../src/household.ts'
import { canonicalMemberFacts, peopleMemberFacts, peopleRiderAgeFacts } from '../../demand/src/people-adapter.ts'
import type { MemberFactSource } from '../../demand/src/member-facts-placeholder.ts'
import type { AssistanceStatusSource } from '../../demand/src/residual-providers.ts'

const tenantId = '11111111-1111-4111-8111-111111111111'
const personId = '22222222-2222-4222-8222-222222222222'
const on = '2026-10-18'

function profileTx(birthDate: string | null): Tx {
  return {
    async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      if (sql.includes('FROM people_profile')) {
        assert.match(sql, /person_id = ANY\(\$1::uuid\[\]\)/)
        assert.deepEqual(params, [[personId]])
        return [{
          person_id: personId, given_name: 'Synthetic', birth_date: birthDate,
          sex: 'female', car_seat_need: 'none', account_state: 'claimed',
          message_language: 'en', household_notices: true, created_by: personId, revision: 1,
        }] as unknown as T[]
      }
      if (sql.includes('FROM contact_point')) {
        assert.equal(params[0], personId)
        return [] // Explicit no-contact fixture, not a real contact/consent provider.
      }
      throw new Error(`Unexpected SQL: ${sql}`)
    },
  }
}

const remaining: MemberFactSource = {
  async read(_tx, receivedTenant, ids, receivedOn) {
    assert.equal(receivedTenant, tenantId)
    assert.deepEqual(ids, [personId])
    assert.equal(receivedOn, on)
    // An explicit double supplying even a stale child flag must not override unknown canonical age.
    return new Map([[personId, { isChild: true, assisted: false, hasPhone: false, textConsent: false }]])
  },
}
const assistance: AssistanceStatusSource = {
  async read(_tx, receivedTenant, ids, receivedOn) {
    assert.equal(receivedTenant, tenantId)
    assert.deepEqual(ids, [personId])
    assert.equal(receivedOn, on)
    return { kind: 'known', byPerson: new Map([[personId, false]]) }
  },
}

for (const { name, birthDate, expectedAge } of [
  { name: 'null', birthDate: null, expectedAge: null },
  { name: 'future', birthDate: '2030-01-01', expectedAge: null },
  { name: 'impossible', birthDate: '2026-02-31', expectedAge: null },
  { name: 'valid eighteenth birthday', birthDate: '2008-10-18', expectedAge: 18 },
]) {
  test(`what_bug_this_catches: ${name} DOB invents a traveler age or incorrectly releases a party hold`, async () => {
    const tx = profileTx(birthDate)
    const facts = await travelerFacts(tx, [personId], on)
    assert.equal(facts.length, 1)
    assert.equal(facts[0]!.age, expectedAge)
    assert.deepEqual(facts[0]!.missing, expectedAge === null ? ['birth_date'] : [])
    assert.deepEqual(await partyHold(tx, [personId], on), expectedAge === null
      ? { held: true, missing: [{ personId, facts: ['birth_date'] }] }
      : { held: false, missing: [] })
  })

  test(`what_bug_this_catches: ${name} DOB becomes a fabricated child/adult fact in demand adapters`, async () => {
    const tx = profileTx(birthDate)
    const ages = await peopleRiderAgeFacts.read(tx, tenantId, [personId], on)
    const members = await peopleMemberFacts(remaining).read(tx, tenantId, [personId], on)
    const canonical = await canonicalMemberFacts(assistance).read(tx, tenantId, [personId], on)
    if (expectedAge === null) {
      assert.equal(ages.has(personId), false)
      assert.equal(members.has(personId), false)
      assert.equal(canonical.has(personId), false)
    } else {
      assert.deepEqual(ages.get(personId), { isChild: false })
      const adult = { isChild: false, assisted: false, hasPhone: false, textConsent: false }
      assert.deepEqual(members.get(personId), adult)
      assert.deepEqual(canonical.get(personId), adult)
    }
  })
}

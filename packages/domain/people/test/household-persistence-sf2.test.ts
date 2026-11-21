import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import pg from 'pg';
import { travelerFacts, partyHold } from '../src/household.ts';
import type { Tx } from '@seats/db';

// Real local PostgreSQL only. The parent prepares an identified fresh cluster and
// synthetic fixtures; this test never migrates, drops, loads .env or contacts auth/providers.
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const missing = '31111111-1111-4111-8111-111111111111';
const future = '32222222-2222-4222-8222-222222222222';
const adult = '33333333-3333-4333-8333-333333333333';
const foreign = '34444444-4444-4444-8444-444444444444';
const on = '2026-10-18';

test('persisted household age facts and tenant boundaries on an identified local app connection', async (t) => {
  const raw = process.env.SF_PROFILE_TARGET;
  assert.ok(raw, 'explicit SF_PROFILE_TARGET is required; no ambient database fallback');
  const target = JSON.parse(raw) as { container: string; containerId: string; imageId: string; network: string; volume: string; ip: string; port: number; database: string; oid: string };
  assert.equal(target.container, 'sf2-seats-0100-profile-db');
  assert.equal(target.database, 'sf2_0100_profile');
  assert.equal(target.network, 'sf2-seats-0100-profile-net');
  assert.equal(target.volume, 'sf2-seats-0100-profile-data');
  assert.ok(Number.isInteger(target.port) && target.port >= 20200 && target.port <= 20299);
  assert.match(target.oid, /^\d+$/);
  assert.match(target.containerId, /^[0-9a-f]{64}$/);
  assert.match(target.imageId, /^sha256:[0-9a-f]{64}$/);
  const info = JSON.parse(execFileSync('docker', ['inspect', target.container], { encoding: 'utf8', timeout: 15000 }))[0];
  assert.equal(info.Id, target.containerId);
  assert.equal(info.Image, target.imageId);
  assert.equal(info.State.Running, true);
  assert.equal(info.Config.Labels['agentports.project'], 'seats');
  assert.equal(info.Config.Labels['agentports.instance'], 'sf2-0100-profile');
  assert.equal(info.Config.Labels['agentports.owner'], '0100');
  assert.deepEqual(info.HostConfig.PortBindings['5432/tcp'], [{ HostIp: '127.0.0.1', HostPort: String(target.port) }]);
  assert.equal(info.NetworkSettings.Networks[target.network].IPAddress, target.ip);
  assert.ok(info.Mounts.some((m: { Name: string; Destination: string }) => m.Name === target.volume && m.Destination === '/var/lib/postgresql/data'));
  const password = process.env.SF_PROFILE_APP_PASSWORD;
  assert.ok(password, 'explicit synthetic app password required');
  const connect = async () => {
    const client = new pg.Client({ host: '127.0.0.1', port: target.port, database: target.database, user: 'seats_app', password, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
    await client.connect();
    try {
      const identity = await client.query(`SELECT current_database() AS db, (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS oid, session_user AS login, current_user AS role, host(inet_server_addr()) AS ip, inet_server_port() AS port, rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user`);
      assert.deepEqual(identity.rows, [{ db: target.database, oid: target.oid, login: 'seats_app', role: 'seats_app', ip: target.ip, port: 5432, rolsuper: false, rolbypassrls: false }]);
      return client;
    } catch (error) { await client.end(); throw error; }
  };
  const tx = (client: pg.Client): Tx => ({ async query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> { return (await client.query(sql, params ? [...params] : undefined)).rows as T[]; } });
  const inTenant = async <T>(client: pg.Client, tenant: string, fn: (q: Tx) => Promise<T>) => {
    await client.query('BEGIN');
    try {
      await client.query("SELECT set_config('seats.tenant_id',$1,true)", [tenant]);
      const result = await fn(tx(client));
      await client.query('COMMIT');
      return result;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
  };
  // Negative probes never commit, including unexpected SQL success and failed assertions.
  const inTenantRolledBack = async <T>(client: pg.Client, tenant: string, fn: (q: Tx) => Promise<T>) => {
    await client.query('BEGIN');
    try {
      await client.query("SELECT set_config('seats.tenant_id',$1,true)", [tenant]);
      return await fn(tx(client));
    } finally { await client.query('ROLLBACK'); }
  };
  let firstPid = 0;
  const first = await connect();
  try {
    firstPid = Number((await first.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    await t.test('what_bug_this_catches: owner or bypass-role test would hide missing FORCE RLS', async () => {
      const rows = (await first.query(`SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname IN ('people_profile','contact_point') ORDER BY c.relname`)).rows;
      assert.equal(rows.length, 2);
      for (const row of rows) { assert.equal(row.relrowsecurity, true); assert.equal(row.relforcerowsecurity, true); assert.notEqual(row.owner, 'seats_app'); }
    });
    await t.test('what_bug_this_catches: persisted null/future DOB invents age or releases a party hold', async () => {
      await inTenant(first, A, async (q) => {
        const facts = await travelerFacts(q, [missing, future, adult], on);
        assert.deepEqual(facts.map(f => f.age), [null, null, 18]);
        assert.deepEqual(facts.map(f => f.missing), [['birth_date'], ['birth_date'], []]);
        assert.deepEqual(await partyHold(q, [missing, future, adult], on), { held: true, missing: [{ personId: missing, facts: ['birth_date'] }, { personId: future, facts: ['birth_date'] }] });
        assert.deepEqual(await partyHold(q, [adult], on), { held: false, missing: [] });
      });
    });
    await t.test('what_bug_this_catches: missing context or another tenant context exposes stored profile/contact rows', async () => {
      assert.equal((await first.query('SELECT * FROM people_profile')).rowCount, 0);
      assert.equal((await first.query('SELECT * FROM contact_point')).rowCount, 0);
      await inTenant(first, B, async (q) => {
        assert.equal((await q.query('SELECT * FROM people_profile WHERE person_id=ANY($1::uuid[])', [[missing, future, adult]])).length, 0);
        assert.equal((await q.query('SELECT * FROM contact_point WHERE person_id=$1', [adult])).length, 0);
        const denied = await travelerFacts(q, [adult], on);
        assert.equal(denied[0]?.age, null);
        assert.deepEqual(await partyHold(q, [adult], on), { held: true, missing: [{ personId: adult, facts: ['sex','birth_date','car_seat_need'] }] });
        assert.equal((await q.query('SELECT * FROM people_profile WHERE person_id=$1', [foreign])).length, 1);
      });
    });
    const fixtureSnapshot = async () => {
      const rows = [];
      for (const tenant of [A, B]) {
        rows.push(await inTenant(first, tenant, async (q) => ({
          profiles: await q.query('SELECT * FROM people_profile ORDER BY tenant_id,person_id'),
          contacts: await q.query('SELECT * FROM contact_point ORDER BY tenant_id,contact_id'),
        })));
      }
      return rows;
    };
    const deniedWithoutChange = async (tenant: string, sql: string, params: readonly unknown[]) => {
      const before = await fixtureSnapshot();
      try {
        await inTenantRolledBack(first, tenant, async (q) => {
          await assert.rejects(q.query(sql, params), (error: unknown) => (error as { code?: string }).code === '42501');
        });
      } finally { assert.deepEqual(await fixtureSnapshot(), before, 'negative probe must preserve all fixture rows'); }
    };
    await t.test('what_bug_this_catches: forbidden tenant UPDATE commits before the denial assertion fails', async () => {
      await deniedWithoutChange(B, 'UPDATE people_profile SET tenant_id=$1 WHERE person_id=$2', [A, foreign]);
    });
    await t.test('what_bug_this_catches: denial assertion unexpectedly succeeds after a permitted write and corrupts the fixture', async () => {
      // Only the exact missing-rejection error from this verified successful write
      // may satisfy the canary. Rollback/fixture assertion errors must propagate.
      const before = await fixtureSnapshot();
      let expectedMissingDenial: unknown;
      try {
        await assert.rejects(inTenantRolledBack(first, A, async (q) => {
          let writeSucceeded = false;
          const write = q.query("UPDATE people_profile SET given_name='Rollback canary' WHERE person_id=$1 RETURNING person_id::text", [adult]).then(rows => {
            assert.deepEqual(rows, [{ person_id: adult }]);
            writeSucceeded = true;
            return rows;
          });
          try {
            await assert.rejects(write, (error: unknown) => (error as { code?: string }).code === '42501');
          } catch (error) {
            if (writeSucceeded && error instanceof assert.AssertionError
              && error.operator === 'rejects' && error.message === 'Missing expected rejection.') expectedMissingDenial = error;
            throw error;
          }
        }), (error: unknown) => expectedMissingDenial !== undefined && error === expectedMissingDenial);
      } finally {
        // Outside the outer assert.rejects: corruption can never become its expected error.
        assert.deepEqual(await fixtureSnapshot(), before, 'canary must preserve all fixture rows');
      }
    });
    await t.test('what_bug_this_catches: a zero-row SELECT masks a missing INSERT WITH CHECK policy', async () => {
      const insert = `INSERT INTO people_profile(tenant_id,person_id,given_name,birth_date,sex,car_seat_need,account_state,message_language,household_notices,created_by,created_at)
        VALUES($1,$2,'Synthetic insertion control','2000-01-01','female','none','record','en',true,$2,'2026-10-18T00:00:00Z') RETURNING person_id::text`;
      const before = await fixtureSnapshot();
      try {
        // Identical VALUES succeeds under A, proving no PK/FK/type failure can be
        // mistaken for the independent B-context RLS refusal below.
        await inTenantRolledBack(first, A, async (q) => {
          assert.deepEqual(await q.query(insert, [A, foreign]), [{ person_id: foreign }]);
        });
      } finally { assert.deepEqual(await fixtureSnapshot(), before, 'positive insertion control is rolled back'); }
      await deniedWithoutChange(B, insert, [A, foreign]);
    });
    await t.test('what_bug_this_catches: an impossible SQL date is accepted as valid persisted age input', async () => {
      await assert.rejects(first.query("SELECT '2026-02-31'::date"), (error: unknown) => (error as { code?: string }).code === '22008');
    });
  } finally { await first.end(); }
  const reopened = await connect();
  try {
    await t.test('what_bug_this_catches: protocol-only state disappears after the database connection is closed', async () => {
      assert.notEqual(Number((await reopened.query('SELECT pg_backend_pid() AS pid')).rows[0].pid), firstPid);
      await inTenant(reopened, A, async (q) => {
        assert.deepEqual((await travelerFacts(q, [missing, future, adult], on)).map(f => f.age), [null, null, 18]);
        assert.equal((await q.query('SELECT * FROM contact_point WHERE person_id=$1', [adult])).length, 1);
        assert.equal((await partyHold(q, [missing], on)).held, true);
      });
    });
  } finally { await reopened.end(); }
});


// WP-06 languages, first slice: publication notices reach the sink in the language pinned on
// each notice (en, es, pt-BR).
//
// Kind of check: the same as rd4-notices.journey.ts. Real PostgreSQL, the real worker and sink
// (host processes, or the stack's containers with RD4_COMPOSE=1), SEEDED publication. The seed
// sets the locale on each notice directly; choosing a member's language in the product and
// carrying it into a publication is not shown here.
//
// Run from Seats-Bts with the pinned node, on a FRESH migrated database:
//   $env:SEATS_STACK='seats-omni21-dl4'
//   node --import tsx --test infra/local/journeys/rd4c-languages.journey.ts
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { seedPublication, sinkMessages, skip, stackEnv, stackProcesses, to, until, zoneWhereQuiet, type SinkEntry } from "./rd4-stack.ts";

test("WP-06 languages: the driver's notice in Portuguese, one rider's in Spanish, two riders' in English", { skip, timeout: 120_000 }, async () => {
  const env = await stackEnv();
  const procs = stackProcesses(env);
  const db = new pg.Client({ connectionString: `postgres://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@127.0.0.1:${env.POSTGRES_PORT}/${env.POSTGRES_DB}` });
  await db.connect();
  try {
    assert.equal((await db.query("SELECT count(*)::int AS n FROM domain_outbox")).rows[0].n, 0, "run on a fresh database");
    await procs.killWorker(); // nothing may consume before the seed is committed
    await procs.startSink();
    const seed = await seedPublication(db, procs.publicBaseUrl, zoneWhereQuiet(false), { driver: "pt-BR", rider: "es" });
    await procs.startWorker();
    const everyone = [seed.driver, seed.rider, seed.stopped, seed.ended];
    let messages: SinkEntry[] = [];
    await until("four notices in the sink", async () => {
      messages = await sinkMessages(procs.sinkPort);
      return everyone.every(recipient => to(messages, recipient.phone).length > 0);
    }, 60_000, procs.workerLog);
    await delay(5000);
    messages = await sinkMessages(procs.sinkPort);
    assert.equal(messages.length, 4, "exactly four notices");
    const body = (phone: string) => String(to(messages, phone)[0]!.message.body);
    assert.equal(body(seed.driver.phone),
      `Corrida de domingo. Paradas: Rosa 9:10 AM, Stella 9:15 AM, Edgar 9:20 AM. Entrar: ${procs.publicBaseUrl}/app`);
    assert.equal(body(seed.rider.phone), "Conductor Dario, Blue Corolla. Su horario de outbound: 9:10 AM - 9:20 AM.");
    for (const english of [seed.stopped, seed.ended]) {
      assert.equal(body(english.phone), "Driver Dario, Blue Corolla. Your outbound window: 9:10 AM - 9:20 AM.");
    }
    const stored = await db.query("SELECT pinned_locale, count(*)::int AS n FROM message_intent WHERE state='provider_accepted' GROUP BY 1 ORDER BY 1");
    assert.deepEqual(stored.rows, [{ pinned_locale: "en", n: 2 }, { pinned_locale: "es", n: 1 }, { pinned_locale: "pt-BR", n: 1 }]);
  } finally {
    await db.end();
    await procs.stopAll();
  }
});

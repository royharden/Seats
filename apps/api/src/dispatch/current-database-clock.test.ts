import assert from "node:assert/strict";
import test from "node:test";
import type {PublicationTx} from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import {databaseTimestampMicros as micros,databaseTimestampISO,observeDatabaseClockBatch,readCurrentDatabaseClock,readCurrentDatabaseClockWithQuery} from "./current-database-clock.ts";
const tx=():PublicationTx=>({async query(){throw Error("pure history must not query");}});
test("final DB read preserves microseconds and refuses future evidence within one millisecond",async()=>{
 const actual:PublicationTx={async query<T extends Record<string,unknown>>(){return [{current_database_time:"2026-10-15 14:00:00.000100+00"}] as unknown as T[];}};
 assert.equal(await readCurrentDatabaseClock(actual,["2026-10-15T14:00:00.000090Z"]),"2026-10-15T14:00:00.000100Z");
 assert.equal(await readCurrentDatabaseClock(actual,["2026-10-15T14:00:00.000900Z"]),null);
});
test("captured query/receiver survives replacement and observations are snapshotted before await",async()=>{
 const observations=["2026-10-15T14:00:00Z"];
 const actual:PublicationTx={async query<T extends Record<string,unknown>>(){assert.equal(this,actual);await Promise.resolve();observations[0]="2099-01-01T00:00:00Z";return [{current_database_time:"2026-10-15T14:00:01Z"}] as unknown as T[];}};
 const query=actual.query.bind(actual);actual.query=async()=>{throw Error("replacement");};
 assert.equal(await readCurrentDatabaseClockWithQuery(query,observations,actual),"2026-10-15T14:00:01.000Z");
});

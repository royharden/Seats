import assert from "node:assert/strict";
import test from "node:test";
import {databaseTimestampMicros as micros,databaseTimestampISO,observeDatabaseClockBatch} from "../src/database-clock.ts";
const tx=()=>({});
test("PostgreSQL microseconds, ISO milliseconds and offsets retain exact order",()=>{
 assert.equal(micros("2026-10-15 14:00:00.000900+00")!-micros("2026-10-15T14:00:00.000100Z")!,800n);
 assert.equal(micros("2026-10-15 10:00:00.123456-04"),micros("2026-10-15T14:00:00.123456Z"));
 assert.equal(micros("2026-10-15T19:30:00.123456+05:30"),micros("2026-10-15T14:00:00.123456Z"));
 assert.equal(databaseTimestampISO("1969-12-31T23:59:59.999999Z"),"1969-12-31T23:59:59.999999Z");
 assert.equal(databaseTimestampISO("2026-10-15 14:00:00.123+00"),"2026-10-15T14:00:00.123Z");
});
for(const invalid of ["2026-02-30T00:00:00Z","2026-10-15T24:00:00Z","2026-10-15T00:60:00Z","2026-10-15T00:00:60Z","2026-10-15T00:00:00.000000001Z","2026-10-15T00:00:00+00:60","not a clock"])
 test(`unsupported actual clock refuses: ${invalid}`,()=>{assert.equal(micros(invalid),null);});
test("same-query row order is not time order; next query follows whole prior batch",()=>{
 const actual=tx();assert.equal(observeDatabaseClockBatch(actual,["2026-10-15T14:00:00.000900Z","2026-10-15T14:00:00.000100Z"]),true);
 assert.equal(observeDatabaseClockBatch(actual,["2026-10-15T14:00:00.000899Z"]),false);
 assert.equal(observeDatabaseClockBatch(actual,["2026-10-15T15:00:00Z"]),false,"bad history cannot reset in the same Tx");
 assert.equal(observeDatabaseClockBatch(tx(),["2026-10-15T13:00:00Z"]),true,"independent actual Tx has independent history");
});
test("malformed clock permanently holds its actual Tx, copied Tx cannot reset original",()=>{
 const actual=tx();assert.equal(observeDatabaseClockBatch(actual,["invalid"]),false);
 assert.equal(observeDatabaseClockBatch({...actual},["2026-10-15T14:00:00Z"]),true);
 assert.equal(observeDatabaseClockBatch(actual,["2026-10-15T14:00:00Z"]),false);
});

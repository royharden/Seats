import assert from "node:assert/strict";
import test from "node:test";
import {observeDatabaseClockBatch as legacy,observeActualDatabaseClockBatch as actual} from "../src/database-clock.ts";
const at=(fraction:string)=>`2026-10-15T14:00:00.${fraction}Z`;

// what_bug_this_catches: a renamed fresh-query API must not create a new history
// which accepts time older than already-observed policy/session/source samples.
test("fresh-query spelling follows the existing observer's entire prior batch",()=>{
 const tx={};
 assert.equal(legacy(tx,[at("000900"),at("000100")]),true);
 assert.equal(actual(tx,[at("000899")]),false);
 assert.equal(legacy(tx,[at("001000")]),false);
});

// what_bug_this_catches: old consumers must see the maximum and sticky failure
// created through the new spelling; swapping APIs cannot recover a poisoned Tx.
test("existing observer follows fresh-query history and shares sticky rejection",()=>{
 const tx={};
 assert.equal(actual(tx,[at("000900"),at("000100")]),true);
 assert.equal(legacy(tx,[at("000899")]),false);
 assert.equal(actual(tx,[at("001000")]),false);
});

// what_bug_this_catches: SQL row order still differs from observation order,
// equal successive instants remain valid, and microsecond precision is retained.
test("interleaved spellings preserve batch/equality/microsecond ordering",()=>{
 const tx={};
 assert.equal(actual(tx,[at("000900"),at("000100")]),true);
 assert.equal(legacy(tx,[at("000900")]),true);
 assert.equal(actual(tx,[at("000900")]),true);
 assert.equal(legacy(tx,[at("000899")]),false);
});

// what_bug_this_catches: malformed input poisons only its original object; a
// distinct Tx's valid sample cannot reset that object's shared clock history.
test("malformed fresh-query sample cannot be reset through the legacy API",()=>{
 const original={};
 assert.equal(actual(original,["invalid"]),false);
 assert.equal(legacy({...original},[at("000100")]),true);
 assert.equal(legacy(original,[at("000100")]),false);
 assert.equal(actual(original,[at("000100")]),false);
});

import assert from "node:assert/strict";import {test} from "node:test";
import type {Tx} from "@seats/db";
import {createRequesterEntryDependencies,type RequesterEntryAuthority} from "../src/requester-entry-dependencies.ts";
test("requester entry rejects another household/current principal instead of trusting named rider",async()=>{
 let principal="current",allowed=true;
 const authority:RequesterEntryAuthority={current:async(_tx,tenant,_actor,rider)=>({tenantId:tenant,principalId:principal,subjectId:rider,allowed,revision:"live-v1"})};
 const deps=createRequesterEntryDependencies({authority,homeAddress:{read:async()=>null},sameHousehold:async()=>false});
 const tx:Tx={query:async()=>[]};assert.equal(await deps.household.mayName(tx,"ward","current","self","2026-10-15"),true);
 principal="other-household";assert.equal(await deps.household.mayName(tx,"ward","current","self","2026-10-15"),false);
 principal="current";allowed=false;assert.equal(await deps.household.mayName(tx,"ward","current","child","2026-10-15"),false);
 assert.ok(deps.lockOccurrence,"entry installs event-aware occurrence reader");
});

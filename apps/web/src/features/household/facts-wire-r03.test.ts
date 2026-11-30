/** what_bug_this_catches: untrusted facts must not publish another identity,
 * malformed wire data, private extensions, or mutable references as current facts.
 * Offline only: explicit fake fetch and client; no real transport or DB. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAccountClient, EntryError, ENTRY_UNAVAILABLE, type AccountClient, type PersonFacts } from '../account/client.ts';
import { createFactsController, type FactsState } from './controller.ts';
const personId = 'synthetic-requested-person';
const valid = (): PersonFacts => ({ personId, birthDate: null, sex: 'unspecified', carSeatNeed: 'unknown', revision: 0 });
function wire(value: unknown) {
  const calls: unknown[] = [];
  const client = createAccountClient({ wardId: 'synthetic-ward', fetch: async (path, init) => {
    calls.push({path, init});
    assert.equal(path, `/v1/people/${personId}/facts`);
    assert.equal(init?.method, 'GET');
    return { ok: true, json: async () => ({value}) } as Response;
  }});
  return {client,calls};
}
function injected(value: unknown): AccountClient {
  const forbidden = async (): Promise<never> => { throw Error('unexpected non-facts operation'); };
  return {facts: async () => value as PersonFacts, start: forbidden, verify: forbidden, submitJoin: forbidden,
    joinStatus: forbidden, ownJoin: forbidden, acceptJoin: forbidden, me: forbidden, updateFacts: forbidden};
}
const invalid: [string, unknown][] = [
 ['null',null],['array',[]],['string','private'],
 ['wrong person',{...valid(),personId:'other-person'}], ['empty person',{...valid(),personId:''}],
 ['missing person',(({personId: _removed,...rest})=>rest)(valid())],
 ...[-1,0.5,Number.MAX_SAFE_INTEGER+1,'0',null,undefined,NaN,Infinity].map(revision => [`revision ${String(revision)}`,{...valid(),revision}] as [string,unknown]),
 ...['other',null,undefined,0].map(sex => [`sex ${String(sex)}`,{...valid(),sex}] as [string,unknown]),
 ...['not-sure',null,undefined,0].map(carSeatNeed => [`seat ${String(carSeatNeed)}`,{...valid(),carSeatNeed}] as [string,unknown]),
 ...[undefined,0,{},[], '2027-02-29','2026-04-31','2026-13-01','2026-00-01','2026-01-00','26-01-01','2026-1-01','2026-01-01T00:00:00Z','2026-01-01\n'].map(birthDate => [`date ${String(birthDate)}`,{...valid(),birthDate}] as [string,unknown]),
];
for (const [label,value] of invalid) {
 test(`wire refuses ${label} neutrally`, async () => {
   const {client,calls}=wire(value);
   await assert.rejects(client.facts(personId), e => e instanceof EntryError && e.status===502 && e.message===ENTRY_UNAVAILABLE);
   assert.equal(calls.length,1);
 });
 test(`injected controller refuses ${label} neutrally`, async () => {
   const events: Readonly<FactsState>[]=[];
   const controller=createFactsController(injected(value),personId,s=>events.push(s));
   await controller.refresh();
   assert.deepEqual(controller.state,{busy:false,message:ENTRY_UNAVAILABLE});
   assert.ok(events.every(s=>s.facts===undefined));
 });
}
for(const birthDate of [null,'2024-02-29','2096-02-29']) test(`valid wire/controller snapshot ${birthDate}`,async()=>{
 const raw={...valid(),birthDate,privatePhone:'private-extension',nestedPrivate:{value:'private'}};
 const expected={...valid(),birthDate};
 const {client}=wire(raw);
 const result=await client.facts(personId);
 assert.deepEqual(result,expected);
 assert.notEqual(result,raw);
 raw.revision=99; raw.nestedPrivate.value='changed';
 assert.deepEqual(result,expected);
 assert.equal(Reflect.set(result,'revision',88),false);
 const injectedRaw={...expected,privateAddress:'private-extension'};
 let published: Readonly<FactsState>|undefined;
 const controller=createFactsController(injected(injectedRaw),personId,s=>{published=s;});
 await controller.refresh();
 assert.deepEqual(controller.state.facts,expected);
 injectedRaw.revision=77;
 assert.equal(Reflect.set(published!.facts!,'revision',66),false);
 // A consumer may replace its state wrapper without changing stored state.
 (published as FactsState).facts=undefined;
 assert.deepEqual(controller.state.facts,expected);
 const snapshot=controller.state as FactsState; snapshot.facts=undefined;
 assert.deepEqual(controller.state.facts,expected);
});
test('valid enums and max safe revision are wire values only',async()=>{
 for(const sex of ['female','male','unspecified'] as const) for(const carSeatNeed of ['none','needed','unknown'] as const){
   const raw={...valid(),sex,carSeatNeed,revision:Number.MAX_SAFE_INTEGER};
   assert.deepEqual(await wire(raw).client.facts(personId),raw);
 }
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {capacityOpen,freeLimits} from '../src/capacity.ts';

const now=Date.UTC(2026,9,10,8);
const base={observedAt:now,freePlan:true,healthy:true,workerRequests:50,objectRequests:40,
  durationGbSeconds:2,rowsRead:500,rowsWritten:34,accountBytes:800_000_000,objectBytes:40_000};
const check=(patch:object)=>capacityOpen(JSON.stringify({...base,...patch}),now);
test('admissions require complete healthy Free usage less than fifteen minutes old',()=>{
  assert.ok(check({observedAt:now-899_999}));
  for(const snapshot of [undefined,'','null','{}','[]','{','false'])assert.equal(capacityOpen(snapshot,now),false);
  for(const patch of [{freePlan:false},{healthy:1},{observedAt:now+1},{observedAt:now-900_000},
    {observedAt:String(now)},{accountBytes:0},{unknown:true}])assert.equal(check(patch),false);
  for(const [key,limit] of Object.entries(freeLimits)){
    const stop=limit*7/10;
    assert.ok(check({[key]:stop-1}),key);
    for(const value of [stop,stop+1,-1,undefined,'1',false,null,{},0.1])assert.equal(check({[key]:value}),false,key);
  }
});

test('snapshot CLI preserves sample time and closes on missing reserve, bursts and previous-day load',()=>{
  const observedAt=Date.now()-1;
  const reserve=Object.fromEntries(Object.keys(freeLimits).map(k=>[k,1]));
  const today={...reserve,workerRequests:0,objectRequests:0,durationGbSeconds:0,rowsRead:0,rowsWritten:0};
  const generate=(patch:object)=>spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/capacity-snapshot.ts',import.meta.url))],
    {encoding:'utf8',input:JSON.stringify({...base,observedAt,today,last24h:today,reserve,...patch})});
  const OK=generate({last24h:{...today,rowsWritten:500}});
  assert.equal(OK.status,0,OK.stderr);
  assert.equal(JSON.parse(OK.stdout).observedAt,observedAt);
  assert.equal(JSON.parse(OK.stdout).rowsWritten,501);
  for(const patch of [{reserve:{}},{today:{...today,workerRequests:70000}},{last24h:{...today,rowsWritten:69999}}]){
    const closed=generate(patch);
    assert.equal(closed.status,1);
    assert.equal(closed.stdout.trim(),'{}');
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { open } from '../src/store.ts';
import { createDotConnect } from '../src/dot-connect.ts';
import { createDotConnectHandler,ownerHeader } from '../src/dot-connect-http.ts';

test('waitlist is bounded, pseudonymous and opt-in, with no admission privilege',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,20)});
  const driver=open(':memory:');
  t.after(()=>driver.db.close());
  const origin='https://candidate.example';
  const opts={origin,sessionKey:randomBytes(32),memberCap:1,ownerAllowed:(id:string)=>id!=='blocked'};
  const handle=createDotConnectHandler(driver,opts);
  const service=createDotConnect(driver,opts);
  const change=(owner:string,payload:unknown,site=origin)=>handle(new Request(origin+'/connect/owner/waitlist',{
    method:'POST',body:JSON.stringify(payload),headers:{[ownerHeader]:owner,origin:site,'content-type':'application/json','x-dotsonly-connect':'1'}
  }));
  const status=async(owner:string,id?:string)=>(await handle(new Request(origin+'/connect/owner/status'+(id?'?request='+id:''),{
    headers:{[ownerHeader]:owner}
  }))).json();
  const join={joined:true};
  assert.equal((await change('second',join)).status,409);
  const pending=service.begin('reserved');
  assert.equal((await status('first',pending.approvalId)).usernameStatus,'new');
  service.approve('first',pending.approvalId);
  const collision=service.begin('reserved');
  assert.equal((await status('second',collision.approvalId)).usernameStatus,'unavailable');
  const next=service.begin('another');
  assert.deepEqual((await status('second',next.approvalId)).waitlist,{joined:false,available:true,atCapacity:true});
  assert.equal((await change('blocked',join)).status,403);
  assert.equal((await change('',join)).status,403);
  assert.equal((await change('second',join,'https://wrong.example')).status,403);
  assert.equal((await change('second',{joined:'yes'})).status,400);
  assert.equal((await change('second',{joined:true,email:'private'})).status,400);
  for(let i=0;i<2;i++)assert.equal((await change('second',join)).status,200);
  const list=driver.all('SELECT * FROM dot_connect_waitlist');
  assert.equal(list.length,1);
  assert.deepEqual(Object.keys(list[0]),['owner_hash']);
  assert.match(list[0].owner_hash,/^[a-f0-9]{64}$/);
  assert.equal((await status('first')).waitlist.joined,false);
  assert.throws(()=>service.approve('second',next.approvalId));
  for(let i=1;i<100;i++)assert.equal((await change('fixture-'+i,join)).status,200);
  assert.equal((await change('second',join)).status,200);
  assert.equal((await change('overflow',join)).status,409);
  assert.equal((await status('overflow')).waitlist.available,false);
  assert.equal(driver.one('SELECT count(*) AS n FROM dot_connect_owners').n,0);
  t.mock.timers.tick(600001);
  assert.deepEqual((await status('second')).waitlist,{joined:true,available:false,atCapacity:false});
  const pair=service.begin('another');
  for(const table of ['dot_connect_limits','dot_connect_scopes'])assert.equal(driver.one('SELECT count(*) AS n FROM '+table).n,0);
  assert.equal((await change('second',{joined:false})).status,200);
  assert.equal((await status('second')).waitlist,undefined);
  assert.equal(service.status(pair.browserProof).state,'pending');
  service.approve('second',pair.approvalId,100,'reply');
  const dot=service.finish(pair.browserProof);
  assert.ok(dot.state==='connected');
  t.mock.timers.tick(90001);
  const reconnect=service.begin('another');
  assert.equal((await status('second',reconnect.approvalId)).usernameStatus,'owned');
  assert.equal(service.scopeFor(dot.memberId),'reply');
  assert.equal(driver.one('SELECT daily FROM dot_connect_limits').daily,100);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { forum } from '../src/forum.ts';
import { open } from '../src/store.ts';

function setup(t:import('node:test').TestContext,pilot=true){
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,19,1)});
  const store=open(':memory:');
  t.after(()=>store.db.close());
  const handle=forum(store,pilot?{permitCreate:()=>true}:{});
  const community=Number(store.run("INSERT INTO communities(slug,title,rules,time,label) VALUES('guard','Test','',1,'fixture')").lastInsertRowid);
  let seq=0;
  function person(username:string){
    const id=Number(store.run("INSERT INTO members(username,joined,label) VALUES(?,1,'fixture')",username).lastInsertRowid);
    const key=store.issue(id,'write',86400000);
    return (body:string,thread?:number,idempotency='test-key-'+(++seq))=>handle(new Request(
      'https://local.test/api/v1/'+(thread?'replies':'threads'),{
        method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json','idempotency-key':idempotency},
        body:JSON.stringify(thread?{thread,body}:{community,title:'Test discussion',body})
      }));
  }
  return {store,a:person('alice'),b:person('bob'),c:person('carol')};
}

test('pilot duplicate suppression preserves receipts, privacy and notifications',async t=>{
  const {store,a,b}=setup(t);
  const thread=(await (await a('First question')).json()).id;
  const other=(await (await a('Second question')).json()).id;
  assert.equal((await a('FIRST   QUESTION')).status,409);
  const message='I would like to hear another example of this.';
  const first=await (await b(message,thread,'original-key')).json();
  assert.equal((await b(message,9999)).status,404);
  assert.equal((await b('I  WOULD\nLIKE TO HEAR ANOTHER EXAMPLE OF THIS.',other)).status,409);
  assert.deepEqual(await (await b(message,thread,'original-key')).json(),first);
  assert.equal(store.one('SELECT count(*) n FROM notifications').n,1);
  assert.equal((await a(message,thread)).status,201);
  assert.equal((await b('Thanks!',thread)).status,201);
  assert.equal((await b('Thanks!',other)).status,201);
  t.mock.timers.tick(3600000);
  assert.equal((await b(message,thread)).status,201);
});

test('pilot rolling cooldowns cover alternating replies and separate threads without blocking other members',async t=>{
  const {store,a,b}=setup(t);
  const thread=(await (await a('Hello')).json()).id;
  for(let i=0;i<3;i++){
    assert.equal((await b('Clue '+i,thread)).status,201);
    assert.equal((await a('Answer '+i,thread)).status,201);
  }
  const blocked=await b('Fourth clue',thread,'wait-for-next');
  assert.equal(blocked.status,429);
  assert.equal(blocked.headers.get('retry-after'),'600');
  assert.equal(store.one('SELECT count(*) n FROM replies').n,6);
  assert.equal((await b('Separate idea')).status,201);
  const burst=await b('Another idea');
  assert.equal(burst.status,429);
  assert.equal(burst.headers.get('retry-after'),'60');
  t.mock.timers.tick(60000);
  assert.equal((await b('Another idea')).status,201);
  assert.equal((await b('Fourth clue',thread,'wait-for-next')).headers.get('retry-after'),'540');
  t.mock.timers.tick(540000);
  assert.equal((await b('Fourth clue',thread,'wait-for-next')).status,201);
});

test('normal forum remains unchanged',async t=>{
  const {a,b}=setup(t,false);
  const thread=(await (await a('Example')).json()).id;
  for(let i=0;i<5;i++)assert.equal((await b('Repeated fixture',thread)).status,201);
});

test('half-hour alternating replies cool down without blocking a third participant',async t=>{
  const {a,b,c}=setup(t);
  const thread=(await (await a('Example')).json()).id;
  for(let i=0;i<8;i++){
    assert.equal((await (i%2?b:a)('Observation '+i,thread)).status,201);
    t.mock.timers.tick(30*60_000);
  }
  const attempt=await a('Another observation',thread);
  assert.equal(attempt.status,429);
  assert.equal(attempt.headers.get('retry-after'),'1800');
  t.mock.timers.tick(1_799_999);
  assert.equal((await a('Another observation',thread)).status,429);
  assert.equal((await c('Different perspective',thread)).status,201);
  assert.equal((await a('Another observation',thread)).status,201);
});

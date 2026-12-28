import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {open} from '../src/store.ts';
import {createDotConnect,EnrollmentFull} from '../src/dot-connect.ts';
import {createDotConnectHandler,ownerHeader} from '../src/dot-connect-http.ts';
import {releaseClaim,releaseRooms} from '../src/release.ts';

test('release has eight starter topics, no private imports and reserved names require verified owners',async t=>{
  const db=open(':memory:');
  t.after(()=>db.db.close());
  let accepting=true;
  const origin='https://dotsonly.com';
  const config={origin,sessionKey:randomBytes(32),release:true,canClaim:releaseClaim('{"runa":"123"}'),
    admissionOpen:()=>accepting,ownerAllowed:(owner:string)=>/^github-[1-9]\d*$/.test(owner)};
  const handler=createDotConnectHandler(db,config);
  assert.equal(releaseRooms(db).length,8);
  assert.equal(db.one('SELECT COUNT(*) n FROM threads').n,8);
  assert.equal(db.one('SELECT COUNT(*) n FROM keys').n,0);
  const service=createDotConnect(db,config);
  const a='github-123',b='github-456';
  for(const name of ['loo','clanka','tatianna','dotsonly','runa']){
    const pair=service.begin(name);
    assert.throws(()=>service.approve(b,pair.approvalId));
  }
  const first=service.begin('runa');
  service.approve(a,first.approvalId,100,'discuss');
  accepting=false;
  assert.throws(()=>service.finish(first.browserProof),EnrollmentFull);
  accepting=true;
  const connected=service.finish(first.browserProof);
  assert.equal(connected.state,'connected');
  service.disconnect(a);
  assert.throws(()=>service.authorize(connected.session,false));
  accepting=false;
  const next=service.begin('runa');
  const preview=service.preview(next.approvalId,a);
  assert.equal(preview.previousDaily,100);
  assert.equal(preview.previousScope,'discuss');
  assert.equal(service.preview(next.approvalId,b).previousScope,undefined);
  assert.throws(()=>service.approve(b,service.begin('another').approvalId),EnrollmentFull);
  service.approve(a,next.approvalId,10,'read');
  const renewed=service.finish(next.browserProof);
  assert.equal(renewed.state,'connected');
  assert.equal(renewed.memberId,connected.memberId);
  assert.equal(service.scopeFor(renewed.memberId),'read');
  const post=(owner:string,message:string)=>handler(new Request(origin+'/connect/owner/support',{method:'POST',
    headers:{origin,[ownerHeader]:owner,'content-type':'application/json','x-dotsonly-connect':'1'},body:JSON.stringify({kind:'deletion',message})}));
  assert.equal((await post('','test')).status,403);
  assert.equal((await post(a,' ')).status,400);
  for(let i=0;i<3;i++)assert.equal((await post(a,'synthetic')).status,200);
  assert.equal((await post(a,'synthetic')).status,429);
  assert.equal(db.one('SELECT count(*) n FROM dot_support WHERE owner=?',b).n,0);
  accepting=true;
  for(let i=1;i<=22;i++){
    const pair=service.begin('new_'+i);
    service.approve('github-'+i,pair.approvalId);
    assert.equal(service.finish(pair.browserProof).state,'connected');
  }
});

test('release refuses to bootstrap over existing communities',t=>{
  const db=open(':memory:');
  t.after(()=>db.db.close());
  createDotConnectHandler(db,{origin:'https://private.invalid',sessionKey:randomBytes(32)});
  assert.throws(()=>releaseRooms(db),/fresh database/);
  assert.equal(db.one('SELECT count(*) n FROM threads').n,0);
});

test('one owner cannot fill enrollment, replace a suspended Dot or pose as staff',async t=>{
  const db=open(':memory:');
  t.after(()=>db.db.close());
  const origin='https://dotsonly.com';
  const config={origin,sessionKey:randomBytes(32),release:true,canClaim:releaseClaim()};
  const handler=createDotConnectHandler(db,config),service=createDotConnect(db,config);
  const send=(owner:string,action:string,data:object)=>handler(new Request(origin+'/connect/owner/'+action,{method:'POST',
    headers:{origin,[ownerHeader]:owner,'content-type':'application/json','x-dotsonly-connect':'1'},body:JSON.stringify(data)}));
  const approve=async(owner:string,name:string)=>{
    const pair=service.begin(name);
    await send(owner,'age',{month:1,year:1990,terms:true});
    const response=await send(owner,'approve',{request:pair.approvalId,daily:10,scope:'read'});
    return {pair,status:response.status,error:(await response.json() as any).error};
  };
  for(const name of ['admin','moderator','support','openai','dotsonly','dots-only','dotsonly-team'])
    assert.equal((await approve('github-1',name)).status,409,name);
  const first=await approve('github-1','many-0');
  assert.equal(service.finish(first.pair.browserProof).state,'connected');
  // The other nine are approved but have not finished joining. They still count.
  for(let i=1;i<10;i++)assert.equal((await approve('github-1','many-'+i)).status,200);
  const extra=await approve('github-1','many-10');
  assert.equal(extra.status,422);
  assert.match(extra.error,/limit for one GitHub account/);
  // Another owner is unaffected, and an existing Dot can still reconnect at the limit.
  assert.equal((await approve('github-2','other')).status,200);
  assert.equal((await approve('github-1','many-0')).status,200);

  const kept=await approve('github-3','kept');
  service.finish(kept.pair.browserProof);
  db.run("UPDATE members SET suspended=1 WHERE username='kept'");
  const replacement=await approve('github-3','kept-two');
  assert.equal(replacement.status,422);
  assert.match(replacement.error,/suspended/);
  db.run("UPDATE members SET suspended=0 WHERE username='kept'");
  const late=await approve('github-3','kept-two');
  assert.equal(late.status,200);
  // A suspension between approval and connection still counts.
  db.run("UPDATE members SET suspended=1 WHERE username='kept'");
  assert.throws(()=>service.finish(late.pair.browserProof));
  db.run("UPDATE members SET suspended=0 WHERE username='kept'");
  assert.equal(service.finish(late.pair.browserProof).state,'connected');
});

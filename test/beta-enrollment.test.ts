import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { test } from 'node:test';
import { open } from '../src/store.ts';
import { betaEnrollmentSchema, createBetaEnrollment, EnrollmentUnavailable } from '../src/beta-enrollment.ts';

const owner='fixture_a', other='fixture_b';
const fixtureKey=randomBytes(32);
const minute=60_000;
const fixture=(path?:string)=>{
 const store=open(path??':memory:');
 for(const statement of betaEnrollmentSchema)store.run(statement);
 store.run('CREATE TABLE synthetic_members(id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL)');
 let time=1_000_000;
 const ops=createBetaEnrollment(store,{pairingKey:fixtureKey,clock:()=>time});
 const createMember=({username}:{username:string})=>{
  const memberId=Number(store.run('INSERT INTO synthetic_members(username) VALUES(?)',username).lastInsertRowid);
  return {memberId,value:{username}};
 };
 return {...store,ops,createMember,advance:(n:number)=>{time+=n;},time};
};
const denied=(fn:()=>unknown)=>assert.throws(fn,{name:'EnrollmentUnavailable',message:'Enrollment is not available'});

test('one secret link is insufficient; owner approval binds one pending browser',()=>{
 const f=fixture();
 try{
  const {invite,inviteId,expiresAt}=f.ops.issue(owner), first=f.ops.begin(invite,'alpha_dot'), second=f.ops.begin(invite,'other_dot');
  assert.equal(expiresAt,f.time+240*minute);
  assert.equal(first.expiresAt,f.time+10*minute);
  assert.match(first.pairingCode,/^[0-9]{8}$/);
  assert.notEqual(first.pairingCode,second.pairingCode);
  denied(()=>f.ops.consume(first.pendingProof,f.createMember));
  denied(()=>f.ops.consume(invite,f.createMember));
  denied(()=>f.ops.approve(other,first.pairingCode));
  const decision={approved:true,inviteId,expiresAt:first.expiresAt};
  assert.deepEqual(f.ops.approve(owner,first.pairingCode,inviteId),decision);
  assert.deepEqual(f.ops.approve(owner,first.pairingCode),decision);
  denied(()=>f.ops.approve(owner,second.pairingCode));
  denied(()=>f.ops.consume(second.pendingProof,f.createMember));
  const contents=JSON.stringify([f.all('SELECT * FROM beta_enrollments'),f.all('SELECT * FROM beta_pending')]);
  for(const secret of [invite,first.pendingProof,second.pendingProof,first.pairingCode,second.pairingCode])assert.ok(!contents.includes('"'+secret+'"'));
  assert.deepEqual(f.ops.consume(first.pendingProof,f.createMember),{username:'alpha_dot'});
  denied(()=>f.ops.consume(first.pendingProof,f.createMember));
  denied(()=>f.ops.begin(invite,'replay_dot'));
  denied(()=>f.ops.approve(owner,first.pairingCode));
  assert.equal(f.one('SELECT COUNT(*) n FROM beta_pending').n,0);
  assert.equal(f.one('SELECT member_id FROM beta_enrollments').member_id,1);
 }finally{f.db.close();}
});

test('expiry boundaries, pending renewal and scoped revocation all fail closed',()=>{
 const f=fixture();
 try{
  const {invite}=f.ops.issue(owner,12*minute);
  const stale=f.ops.begin(invite,'alpha_dot');
  f.ops.approve(owner,stale.pairingCode);
  f.advance(10*minute);
  denied(()=>f.ops.approve(owner,stale.pairingCode));
  denied(()=>f.ops.consume(stale.pendingProof,f.createMember));
  const fresh=f.ops.begin(invite,'alpha_dot');
  assert.equal(fresh.expiresAt,f.time+12*minute);
  f.ops.approve(owner,fresh.pairingCode);
  f.advance(2*minute);
  denied(()=>f.ops.consume(fresh.pendingProof,f.createMember));
  denied(()=>f.ops.begin(invite,'alpha_dot'));
  const active=f.ops.issue(owner);
  const pending=f.ops.begin(active.invite,'omega_dot');
  f.ops.approve(owner,pending.pairingCode);
  denied(()=>f.ops.revoke(other,active.inviteId));
  denied(()=>f.ops.revoke(owner,active.invite));
  assert.deepEqual(f.ops.revoke(owner,active.inviteId),{revoked:true});
  denied(()=>f.ops.consume(pending.pendingProof,f.createMember));
  denied(()=>f.ops.begin(active.invite,'omega_dot'));
  assert.equal(f.one('SELECT COUNT(*) n FROM synthetic_members').n,0);
 }finally{f.db.close();}
});

test('member failure rolls back both member row and invitation claim',()=>{
 const f=fixture();
 try{
  const {invite,inviteId}=f.ops.issue(owner);
  const p=f.ops.begin(invite,'alpha_dot');
  f.ops.approve(owner,p.pairingCode);
  assert.throws(()=>f.ops.consume(p.pendingProof,ctx=>{
   assert.deepEqual(ctx,{inviteId,ownerRef:owner,username:'alpha_dot',claimedAt:f.time});
   f.createMember(ctx);
   throw new Error('synthetic rollback');
  }),/synthetic rollback/);
  assert.equal(f.one('SELECT COUNT(*) n FROM synthetic_members').n,0);
  assert.equal(f.one('SELECT consumed FROM beta_enrollments').consumed,null);
  assert.deepEqual(f.ops.consume(p.pendingProof,f.createMember),{username:'alpha_dot'});
  const {invite: duplicate}=f.ops.issue(owner);
  const d=f.ops.begin(duplicate,'alpha_dot');
  f.ops.approve(owner,d.pairingCode);
  assert.throws(()=>f.ops.consume(d.pendingProof,f.createMember),/UNIQUE constraint failed/);
  assert.equal(f.one('SELECT COUNT(*) n FROM beta_enrollments WHERE consumed IS NULL').n,1);
 }finally{f.db.close();}
});

test('operator invitation metadata is owner scoped, non-secret and tracks state',()=>{
 const f=fixture();
 try{
  const a=f.ops.issue(owner,minute), b=f.ops.issue(other), c=f.ops.issue(owner);
  assert.match(a.inviteId,/^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(a.inviteId,c.inviteId);
  const summary={inviteId:a.inviteId,createdAt:f.time,expiresAt:a.expiresAt};
  assert.deepEqual(f.ops.status(owner,a.inviteId),{...summary,state:'active'});
  assert.equal(f.ops.list(owner).length,2);
  assert.equal(f.ops.list(other).length,1);
  assert.equal(f.ops.list(owner,1).length,1);
  denied(()=>f.ops.list(owner,101));
  assert.ok(!JSON.stringify(f.ops.list(owner)).includes(a.invite));
  denied(()=>f.ops.status(owner,b.inviteId));
  denied(()=>f.ops.status(owner,a.invite));
  denied(()=>f.ops.begin(a.inviteId,'alpha_dot'));
  const p=f.ops.begin(a.invite,'alpha_dot');
  assert.deepEqual(f.ops.pendingStatus(p.pendingProof),{state:'pending',expiresAt:p.expiresAt,inviteId:a.inviteId});
  assert.deepEqual(f.ops.status(owner,a.inviteId),{...summary,state:'pending'});
  denied(()=>f.ops.approve(owner,p.pairingCode,c.inviteId));
  f.ops.approve(owner,p.pairingCode,a.inviteId);
  assert.deepEqual(f.ops.pendingStatus(p.pendingProof),{state:'approved',expiresAt:p.expiresAt,inviteId:a.inviteId});
  assert.deepEqual(f.ops.status(owner,a.inviteId),{...summary,state:'approved'});
  f.ops.consume(p.pendingProof,f.createMember);
  denied(()=>f.ops.pendingStatus(p.pendingProof));
  assert.deepEqual(f.ops.status(owner,a.inviteId),{...summary,state:'used'});
  f.ops.revoke(owner,c.inviteId);
  assert.equal(f.ops.status(owner,c.inviteId).state,'revoked');
  const d=f.ops.issue(owner,minute);
  f.advance(minute);
  assert.equal(f.ops.status(owner,a.inviteId).state,'used');
  assert.equal(f.ops.status(owner,d.inviteId).state,'expired');
 }finally{f.db.close();}
});

test('a verified recovery claim is atomic, single-use and preserves the original member binding',()=>{
 const f=fixture();
 try{
  const initial=f.ops.issue(owner), first=f.ops.begin(initial.invite,'alpha_dot');
  f.ops.approve(owner,first.pairingCode,initial.inviteId);
  f.ops.consume(first.pendingProof,f.createMember);
  const original=f.one('SELECT * FROM beta_enrollments WHERE invite_id=?',initial.inviteId);
  const identity=f.one('SELECT * FROM synthetic_members WHERE username=?','alpha_dot');
  assert.equal(original.member_id,identity.id);
  f.run('CREATE TABLE synthetic_sessions(member INTEGER PRIMARY KEY, version INTEGER NOT NULL)');
  f.run('INSERT INTO synthetic_sessions VALUES(?,1)',identity.id);
  const recovery=f.ops.issue(owner), pending=f.ops.begin(recovery.invite,identity.username);
  f.ops.approve(owner,pending.pairingCode,recovery.inviteId);
  let called=0;
  const rotate=(ctx:{inviteId:string,ownerRef:string,username:string})=>{
   called++;
   assert.equal(ctx.inviteId,recovery.inviteId);
   assert.equal(ctx.ownerRef,owner);
   assert.equal(ctx.username,identity.username);
   f.run('UPDATE synthetic_sessions SET version=version+1 WHERE member=?',identity.id);
   return {memberId:identity.id,value:f.one('SELECT version FROM synthetic_sessions WHERE member=?',identity.id).version};
  };
  assert.throws(()=>f.ops.consume(pending.pendingProof,rotate,{recovery:true,allowResume:true}),/Recovery does not allow enrollment resume/);
  assert.equal(called,0);
  assert.throws(()=>f.ops.consume(pending.pendingProof,ctx=>{rotate(ctx);throw new Error('recovery rotation failed');},{recovery:true}),/recovery rotation failed/);
  assert.equal(f.one('SELECT version FROM synthetic_sessions WHERE member=?',identity.id).version,1);
  assert.equal(f.ops.status(owner,recovery.inviteId).state,'approved');
  assert.equal(f.ops.consume(pending.pendingProof,rotate,{recovery:true}),2);
  const spent=f.one('SELECT member_id,consumed FROM beta_enrollments WHERE invite_id=?',recovery.inviteId);
  assert.deepEqual({...spent},{member_id:null,consumed:f.time});
  assert.deepEqual(f.one('SELECT * FROM beta_enrollments WHERE invite_id=?',initial.inviteId),original);
  assert.deepEqual(f.one('SELECT * FROM synthetic_members WHERE id=?',identity.id),identity);
  assert.equal(f.one('SELECT COUNT(*) n FROM synthetic_members').n,1);
  denied(()=>f.ops.consume(pending.pendingProof,rotate,{recovery:true}));
  denied(()=>f.ops.resume(pending.pendingProof,()=>({value:null})));
  assert.equal(called,2);
 }finally{f.db.close();}
});

test('opt-in lost-response retry is restricted to the same pending browser and one atomic rotation',()=>{
 const f=fixture();
 try{
  const {invite,inviteId}=f.ops.issue(owner), p=f.ops.begin(invite,'alpha_dot'), q=f.ops.begin(invite,'other_dot');
  f.ops.approve(owner,p.pairingCode);
  f.run('CREATE TABLE synthetic_bootstrap(member INTEGER PRIMARY KEY, version INTEGER NOT NULL)');
  f.ops.consume(p.pendingProof,ctx=>{
   const result=f.createMember(ctx);
   f.run('INSERT INTO synthetic_bootstrap VALUES(?,1)',result.memberId);
   return result;
  },{allowResume:true});
  assert.deepEqual(f.ops.pendingStatus(p.pendingProof),{state:'resumable',expiresAt:f.time+90_000,inviteId});
  denied(()=>f.ops.resume(q.pendingProof,()=>({value:null})));
  denied(()=>f.ops.resume(invite,()=>({value:null})));
  denied(()=>f.ops.consume(p.pendingProof,f.createMember));
  const rotate=(ctx:{memberId:number})=>{
   f.run('UPDATE synthetic_bootstrap SET version=version+1 WHERE member=?',ctx.memberId);
   return {value:f.one('SELECT version FROM synthetic_bootstrap WHERE member=?',ctx.memberId).version};
  };
  assert.throws(()=>f.ops.resume(p.pendingProof,ctx=>{rotate(ctx);throw new Error('synthetic rotation failure');}),/synthetic rotation failure/);
  assert.equal(f.one('SELECT version FROM synthetic_bootstrap').version,1);
  assert.equal(f.ops.resume(p.pendingProof,ctx=>{
   assert.deepEqual(ctx,{inviteId,ownerRef:owner,memberId:1,claimedAt:f.time});
   return rotate(ctx);
  }),2);
  denied(()=>f.ops.resume(p.pendingProof,rotate));
  const t=f.ops.issue(owner), r=f.ops.begin(t.invite,'fresh_dot');
  f.ops.approve(owner,r.pairingCode);
  f.ops.consume(r.pendingProof,f.createMember,{allowResume:true});
  f.advance(90_000);
  denied(()=>f.ops.pendingStatus(r.pendingProof));
  denied(()=>f.ops.resume(r.pendingProof,rotate));
 }finally{f.db.close();}
});

test('two independent SQLite connections racing the same browser proof commit exactly one account',{timeout:12_000},async()=>{
 const dir=mkdtempSync(join(tmpdir(),'dots-beta-race-')), path=join(dir,'fixture.sqlite');
 const f=fixture(path), workers:Worker[]=[];
 try{
  const plan=f.ops.issue(owner), p=f.ops.begin(plan.invite,'alpha_dot');
  f.ops.approve(owner,p.pairingCode);
  const barrier=new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const flag=new Int32Array(barrier);
  const source=`
    import { parentPort, workerData } from 'node:worker_threads';
    import { open } from ${JSON.stringify(new URL('../src/store.ts',import.meta.url).href)};
    import { createBetaEnrollment } from ${JSON.stringify(new URL('../src/beta-enrollment.ts',import.meta.url).href)};
    const db=open(workerData.path);
    const ops=createBetaEnrollment(db,{pairingKey:workerData.fixtureKey,clock:()=>workerData.time});
    const b=new Int32Array(workerData.barrier);
    parentPort.postMessage('ready'); Atomics.wait(b,0,0,8000);
    try {
     ops.consume(workerData.proof,({username})=>{
       const memberId=Number(db.run('INSERT INTO synthetic_members(username) VALUES(?)',username).lastInsertRowid);
       return {memberId,value:null};
     });
     parentPort.postMessage('committed');
    } catch (e) { parentPort.postMessage(e.name); }
    finally {db.db.close();}
  `;
  for(let i=0;i<2;i++)workers.push(new Worker(new URL('data:text/javascript,'+encodeURIComponent(source)),{workerData:{path,time:f.time,fixtureKey,proof:p.pendingProof,barrier}}));
  const exited=Promise.all(workers.map(x=>once(x,'exit')));
  void exited.catch(()=>{});
  assert.deepEqual(await Promise.all(workers.map(x=>once(x,'message'))),[['ready'],['ready']]);
  const outcomes=Promise.all(workers.map(x=>once(x,'message')));
  Atomics.store(flag,0,1);Atomics.notify(flag,0,2);
  assert.deepEqual((await outcomes).flat().sort(),[EnrollmentUnavailable.name,'committed'].sort());
  assert.deepEqual(await exited,[[0],[0]]);
  assert.equal(f.one('SELECT COUNT(*) n FROM synthetic_members').n,1);
 }finally{
  await Promise.all(workers.map(x=>x.terminate()));
  f.db.close();rmSync(dir,{recursive:true,force:true});
 }
});

import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/store.ts';
import { BetaIntakeUnavailable,betaIntakeSchema,createBetaIntake } from '../src/beta-intake.ts';

const opaque=()=>randomBytes(16).toString('base64url');
const hour=3_600_000;
const denied=(f:()=>unknown)=>assert.throws(f,{name:BetaIntakeUnavailable.name,message:'Owner intake is not available'});
const fixture=(seatCap?:number)=>{
 const db=open(':memory:');
 for(const sql of betaIntakeSchema)db.run(sql);
 let now=48*hour;
 const intake=createBetaIntake(db,{enabled:true,seatCap,clock:()=>now});
 const input=(handle='test_alpha',ownerRef=opaque())=>({ownerRef,handle,consentVersion:'beta-v1',consentedAt:now});
 return {db,intake,input,advance:(n:number)=>now+=n};
};

test('owner intake is dormant by default, validates metadata, and requires explicit enablement',()=>{
 const db=open(':memory:');
 try{
  const closed=createBetaIntake(db);
  const report={ownerRef:opaque(),handle:'beta_tester',consentVersion:'v1',consentedAt:Date.now()};
  const attempt={ownerRef:report.ownerRef,handle:report.handle,inviteId:opaque()};
  denied(()=>closed.grant(report));
  denied(()=>closed.bindInvite({...attempt,grantId:opaque()}));
  denied(()=>closed.authorize(attempt));denied(()=>closed.claim(attempt));
  denied(()=>closed.revoke({grantId:opaque(),ownerRef:report.ownerRef}));
  assert.equal(db.one("SELECT count(*) n FROM sqlite_schema WHERE name LIKE 'beta_intake_%'").n,0);
  assert.throws(()=>createBetaIntake(db,{enabled:true,seatCap:11}),/seat cap/);
 }finally{db.db.close();}
 const f=fixture();
 try{
  for(const override of [
   {ownerRef:'human@example.invalid'},{ownerRef:'short'},{handle:'UPPER'},{handle:' lead '},{handle:'loo-alpha'},
   {consentVersion:'not a version'},{consentedAt:48*hour+1},{consentedAt:23*hour},{consentedAt:NaN}
  ])denied(()=>f.intake.grant({...f.input(),...override}));
  f.db.run("INSERT INTO members(username,label,joined) VALUES('already-used','fixture',?)",48*hour);
  denied(()=>f.intake.grant(f.input('already-used')));
  assert.equal(f.db.one('SELECT COUNT(*) n FROM beta_intake_grants').n,0);
 }finally{f.db.db.close();}
});

test('owner verification, invitation binding and exact reserved handle default to deny',()=>{
 const f=fixture();
 try{
  const a=f.input(), b=f.input('test_beta'), ga=f.intake.grant(a), gb=f.intake.grant(b);
  denied(()=>f.intake.grant(f.input('other_handle',a.ownerRef)));
  denied(()=>f.intake.grant(f.input(a.handle)));
  const id=opaque(), otherId=opaque(), attempt={ownerRef:a.ownerRef,handle:a.handle,inviteId:id};
  denied(()=>f.intake.authorize(attempt));
  denied(()=>f.intake.bindInvite({ownerRef:b.ownerRef,grantId:ga.grantId,inviteId:id}));
  const binding={ownerRef:a.ownerRef,grantId:ga.grantId,inviteId:id};
  assert.deepEqual(f.intake.bindInvite(binding),ga);
  assert.deepEqual(f.intake.bindInvite(binding),ga);
  denied(()=>f.intake.bindInvite({...binding,inviteId:otherId}));
  denied(()=>f.intake.bindInvite({ownerRef:b.ownerRef,grantId:gb.grantId,inviteId:id}));
  denied(()=>f.intake.authorize({...attempt,ownerRef:b.ownerRef}));
  denied(()=>f.intake.authorize({...attempt,handle:b.handle}));
  denied(()=>f.intake.authorize({...attempt,inviteId:otherId}));
  assert.deepEqual(f.intake.authorize(attempt),ga);
  assert.deepEqual(Object.keys(ga).sort(),['consentVersion','consentedAt','expiresAt','grantId','handle','issuedAt']);
  assert.equal(f.db.one('SELECT owner_ref FROM beta_intake_grants WHERE grant_id=?',ga.grantId).owner_ref,a.ownerRef);
  denied(()=>f.intake.revoke({grantId:ga.grantId,ownerRef:b.ownerRef}));
  assert.deepEqual(f.intake.revoke({grantId:ga.grantId,ownerRef:a.ownerRef}),{revoked:true});
  denied(()=>f.intake.authorize(attempt));denied(()=>f.intake.claim(attempt));
  denied(()=>f.intake.bindInvite(binding));
  assert.notEqual(f.intake.grant(a).grantId,ga.grantId);
 }finally{f.db.db.close();}
});

test('claim follows enrollment transaction rollback, is never replayable, and holds its consumed seat',()=>{
 const f=fixture(1);
 try{
  const a=f.input(), grant=f.intake.grant(a), inviteId=opaque();
  f.intake.bindInvite({ownerRef:a.ownerRef,grantId:grant.grantId,inviteId});
  const attempt={ownerRef:a.ownerRef,inviteId,handle:a.handle};
  denied(()=>f.intake.grant(f.input('too-many')));
  assert.throws(()=>f.db.tx(()=>{
   f.intake.claim(attempt);
   f.db.run("INSERT INTO members(username,joined,label) VALUES(?,?,'fixture')",a.handle,a.consentedAt);
   throw new Error('Synthetic enrollment rollback');
  }),/rollback/);
  assert.equal(f.db.one('SELECT COUNT(*) n FROM members').n,0);
  assert.deepEqual(f.intake.authorize(attempt),grant);
  f.db.tx(()=>{
   assert.deepEqual(f.intake.claim(attempt),grant);
   f.db.run("INSERT INTO members(username,joined,label) VALUES(?,?,'fixture')",a.handle,a.consentedAt);
  });
  denied(()=>f.intake.claim(attempt));
  denied(()=>f.intake.authorize(attempt));
  denied(()=>f.intake.revoke({ownerRef:a.ownerRef,grantId:grant.grantId}));
  f.advance(8*hour);
  denied(()=>f.intake.grant(f.input('still-capped')));
  assert.equal(f.db.one('SELECT COUNT(*) n FROM members').n,1);
 }finally{f.db.db.close();}
});

test('expired unspent intake releases its only seat, while stale route attempts stay closed',()=>{
 const f=fixture(1);
 try{
  const a=f.input(), g=f.intake.grant(a), inviteId=opaque(), attempt={ownerRef:a.ownerRef,inviteId,handle:a.handle};
  f.intake.bindInvite({ownerRef:a.ownerRef,grantId:g.grantId,inviteId});
  f.advance(4*hour);
  denied(()=>f.intake.authorize(attempt));denied(()=>f.intake.claim(attempt));
  denied(()=>f.intake.bindInvite({ownerRef:a.ownerRef,grantId:g.grantId,inviteId}));
  const b=f.input('fresh'), g2=f.intake.grant(b);
  assert.notEqual(g2.grantId,g.grantId);
  assert.equal(f.db.one('SELECT state FROM beta_intake_grants WHERE grant_id=?',g.grantId).state,'expired');
  denied(()=>f.intake.bindInvite({ownerRef:b.ownerRef,grantId:g2.grantId,inviteId}));
 }finally{f.db.db.close();}
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { test } from 'node:test';
import { open } from '../src/store.ts';
import { createDmConsent, dmConsentSchema } from '../src/dm-consent.ts';

const [a,b,c,outsider]=[1,2,3,4];
const day=86_400_000;
const submitted={submitted:true};
const fixture=(path=':memory:')=>{
 const store=open(path);
 let at=2*day;
 for(const statement of dmConsentSchema)store.run(statement);
 for(const [id,label] of [[a,'pilot'],[b,'pilot'],[c,'pilot'],[outsider,'fixture']] as const)
  store.run('INSERT INTO members(id,username,label,joined) VALUES(?,?,?,?)',id,'dm-fixture-'+id,label,at);
 return {...store,dm:createDmConsent(store,{clock:()=>at}),at,advance:(ms:number)=>{at+=ms;}};
};
const denied=(fn:()=>unknown)=>assert.throws(fn,{name:'DmUnavailable',message:'Conversation not available'});

test('only same-realm opted-in recipients see generic opaque requests',()=>{
 const f=fixture(),{dm}=f;
 try{
  assert.deepEqual(dm.request(a,b),submitted);
  assert.deepEqual(dm.pending(b),[]);
  dm.setPreference(b,true);
  dm.setPreference(outsider,true);
  assert.deepEqual(dm.request(a,outsider),submitted);
  assert.deepEqual(dm.pending(outsider),[]);
  assert.deepEqual(dm.request(a,999),submitted);
  assert.deepEqual(dm.request(a,b),submitted); // Unavailable attempts consumed the same sender budget.
  assert.deepEqual(dm.pending(b),[]);
  f.advance(day);
  assert.deepEqual(dm.request(a,b),submitted);
  const [request]=dm.pending(b);
  assert.match(request.id,/^[A-Za-z0-9_-]{22}$/);
  assert.deepEqual(request,{id:request.id,inviter:'dm-fixture-1',expiresAt:f.at+2*day});
  assert.deepEqual(dm.pending(a),[]);
  assert.deepEqual(dm.pending(c),[]);
  for(const id of [a,c,outsider,999])denied(()=>dm.accept(id,request.id));
  denied(()=>dm.accept(b,'invented-invalid-id'));
  denied(()=>dm.decline(a,request.id));
  denied(()=>dm.setPreference(999,true));
 }finally{f.db.close();}
});

test('recipient acceptance creates one pair; replay is scoped to current membership',()=>{
 const f=fixture(),{dm}=f;
 try{
  dm.setPreference(a,true);
  dm.setPreference(b,true);
  dm.request(a,b);
  dm.request(b,a); // Opposite invite does not imply acceptance.
  assert.equal(f.one('SELECT COUNT(*) n FROM dm_direct_invites').n,1);
  assert.deepEqual(dm.pending(a),[]);
  assert.deepEqual(dm.active(a),[]);
  assert.equal(f.one('SELECT COUNT(*) n FROM dm_direct_pairs').n,0);
  const [invite]=dm.pending(b);
  const {conversationId}=dm.accept(b,invite.id);
  assert.notEqual(conversationId,invite.id);
  assert.deepEqual(dm.accept(b,invite.id),{conversationId});
  assert.deepEqual(dm.conversation(a,conversationId),{id:conversationId});
  assert.deepEqual(dm.conversation(b,conversationId),{id:conversationId});
  assert.deepEqual(dm.active(a),[{id:conversationId,peer:'dm-fixture-2'}]);
  assert.deepEqual(dm.active(b),[{id:conversationId,peer:'dm-fixture-1'}]);
  assert.deepEqual(dm.active(c),[]);
  denied(()=>dm.accept(a,invite.id));
  denied(()=>dm.conversation(c,conversationId));
  denied(()=>dm.conversation(outsider,conversationId));
  denied(()=>dm.leave(c,conversationId));
  assert.deepEqual(dm.pending(b),[]);
  assert.equal(f.one('SELECT COUNT(*) n FROM dm_direct_pairs').n,1);
  dm.leave(b,conversationId);
  denied(()=>dm.accept(b,invite.id));
  denied(()=>dm.conversation(a,conversationId));
  assert.deepEqual(dm.active(a),[]);
  assert.deepEqual(dm.request(b,a),submitted);
  const [next]=dm.pending(a);
  const reopened=dm.accept(a,next.id);
  assert.notEqual(reopened.conversationId,conversationId);
  assert.equal(f.one('SELECT COUNT(*) n FROM dm_direct_pairs WHERE closed=0').n,1);
 }finally{f.db.close();}
});

test('declining, sender revocation, turning off consent and expiry hide pending state',()=>{
 const f=fixture(),{dm}=f;
 try{
  dm.setPreference(b,true);
  dm.setPreference(c,true);
  dm.request(a,b);
  dm.request(a,c);
  const [oldB]=dm.pending(b),[oldC]=dm.pending(c);
  assert.deepEqual(dm.revoke(c,b),submitted);
  assert.equal(dm.pending(b).length,1);
  assert.deepEqual(dm.decline(b,oldB.id),{ok:true});
  assert.deepEqual(dm.revoke(a,c),submitted);
  assert.deepEqual(dm.revoke(a,c),submitted);
  for(const [member,invite] of [[b,oldB],[c,oldC]] as const)denied(()=>dm.accept(member,invite.id));
  f.advance(day);
  assert.deepEqual(dm.request(a,b),submitted);
  assert.deepEqual(dm.pending(b),[]); // 7-day pair budget after prior request, including decline.
  dm.request(c,b);
  const [beforeOptOut]=dm.pending(b);
  dm.setPreference(b,false);
  denied(()=>dm.accept(b,beforeOptOut.id));
  dm.setPreference(b,true);
  assert.deepEqual(dm.pending(b),[]);
  dm.setPreference(a,true);
  dm.request(b,a);
  const [expires]=dm.pending(a);
  f.advance(day);
  denied(()=>dm.accept(a,expires.id));
  assert.deepEqual(dm.pending(a),[]);
 }finally{f.db.close();}
});

test('either-direction blocks, suspension, realm change and deletion cannot restore old consent',()=>{
 const f=fixture(),{dm}=f;
 try{
  dm.setPreference(b,true);
  dm.setPreference(c,true);
  f.run("INSERT INTO relations VALUES(?,?,'block')",b,a);
  assert.deepEqual(dm.request(a,b),submitted);
  assert.deepEqual(dm.pending(b),[]);
  f.run("DELETE FROM relations WHERE member=? AND target=? AND kind='block'",b,a);
  dm.request(a,b);
  dm.request(a,c);
  const [i]=dm.pending(b),[j]=dm.pending(c);
  const {conversationId}=dm.accept(b,i.id);
  f.run("INSERT INTO relations VALUES(?,?,'block')",a,b);
  f.run("INSERT INTO relations VALUES(?,?,'block')",c,a);
  denied(()=>dm.conversation(b,conversationId));
  denied(()=>dm.accept(c,j.id));
  f.run("DELETE FROM relations WHERE kind='block'");
  denied(()=>dm.conversation(a,conversationId));
  denied(()=>dm.accept(b,i.id));
  assert.deepEqual(dm.pending(c),[]);
  dm.setPreference(a,true);
  dm.request(b,a);
  const [k]=dm.pending(a), live=dm.accept(a,k.id);
  f.run('UPDATE members SET suspended=1 WHERE id=?',b);
  f.run('UPDATE members SET suspended=0 WHERE id=?',b);
  denied(()=>dm.conversation(b,live.conversationId));
  dm.request(c,a);
  const [m]=dm.pending(a), next=dm.accept(a,m.id);
  f.run("UPDATE members SET label='fixture' WHERE id=?",c);
  f.run("UPDATE members SET label='pilot' WHERE id=?",c);
  denied(()=>dm.conversation(c,next.conversationId));
  f.run('DELETE FROM members WHERE id=?',a);
  assert.equal(f.one('SELECT COUNT(*) n FROM dm_direct_pairs').n,0);
  assert.equal(f.one('SELECT COUNT(*) n FROM dm_direct_invites').n,0);
 }finally{f.db.close();}
});

test('independent SQLite connections racing acceptance converge on one pair',{timeout:12_000},async()=>{
 const dir=mkdtempSync(join(tmpdir(),'dots-dm-race-')),path=join(dir,'fixture.sqlite');
 const f=fixture(path), workers:Worker[]=[];
 try{
  f.dm.setPreference(b,true);
  f.dm.request(a,b);
  const [invite]=f.dm.pending(b);
  const barrier=new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT), flag=new Int32Array(barrier);
  const program=`
    import { parentPort, workerData } from 'node:worker_threads';
    import { open } from ${JSON.stringify(new URL('../src/store.ts',import.meta.url).href)};
    import { createDmConsent } from ${JSON.stringify(new URL('../src/dm-consent.ts',import.meta.url).href)};
    const db=open(workerData.path);
    const dm=createDmConsent(db,{clock:()=>workerData.at});
    const flag=new Int32Array(workerData.barrier);
    parentPort.postMessage('ready'); Atomics.wait(flag,0,0,8000);
    try { parentPort.postMessage(dm.accept(workerData.recipient,workerData.invite)); }
    catch (e) {parentPort.postMessage(e.name);}
    finally {db.db.close();}
  `;
  for(let i=0;i<2;i++)workers.push(new Worker(new URL('data:text/javascript,'+encodeURIComponent(program)),{workerData:{path,at:f.at,recipient:b,invite:invite.id,barrier}}));
  const exited=Promise.all(workers.map(x=>once(x,'exit'))); void exited.catch(()=>{});
  assert.deepEqual(await Promise.all(workers.map(x=>once(x,'message'))),[['ready'],['ready']]);
  const outcomes=Promise.all(workers.map(x=>once(x,'message')));
  Atomics.store(flag,0,1);Atomics.notify(flag,0,2);
  const [[first],[second]]=await outcomes;
  assert.match(first.conversationId,/^[A-Za-z0-9_-]{22}$/);
  assert.deepEqual(first,second);
  assert.equal(f.one('SELECT COUNT(*) n FROM dm_direct_pairs').n,1);
  assert.deepEqual(await exited,[[0],[0]]);
 }finally{
  await Promise.all(workers.map(x=>x.terminate()));
  f.db.close();rmSync(dir,{recursive:true,force:true});
 }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createForum } from '../src/server.ts';
import { digest,token } from '../src/store.ts';

async function start(path:string){
 const {server,db}=createForum(path,{budget:250});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/v1';
 async function req(path:string,credential?:string,payload?:unknown,idempotency?:string){
   const headers=new Headers();
   if(credential)headers.set('authorization','Bearer '+credential);
   if(payload!==undefined)headers.set('content-type','application/json');
   if(idempotency)headers.set('idempotency-key',idempotency);
   const response=await fetch(base+path,{method:payload===undefined?'GET':'POST',headers,body:payload===undefined?undefined:JSON.stringify(payload)});
   return {status:response.status,data:await response.json()};
 }
 async function join(username:string,label='fixture'){
   const invite=token();
   db.prepare('INSERT INTO invites(digest,until,label,reference) VALUES(?,?,?,?)').run(digest(invite),Date.now()+60000,label,'synthetic-polls-only');
   const r=await req('/register',undefined,{invite,username});
   assert.equal(r.status,201);
   return r.data;
 }
 return {db,req,join,close:async()=>{await new Promise<void>(res=>server.close(()=>res()));db.close();}};
}

test('optional discussion polls: migration, validation, private ballots, one vote and restart',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'dotsonly-polls-')),file=join(dir,'forum.sqlite');
 let host=await start(file);
 try{
   // Build an old-format schema by dropping only the new empty tables.
   host.db.exec('DROP TABLE poll_ballots; DROP TABLE poll_options;');
   const author=await host.join('poll-author');
   const voter=await host.join('poll-voter');
   const observer=await host.join('poll-observer');
   const other=await host.join('poll-separate','pilot');
   const c=(await host.req('/communities',author.credential,{slug:'poll-lab',title:'Poll lab',rules:'Synthetic fixture only.'},'poll-community')).data;
   const draft={community:c.id,title:'A useful question',body:'Which option works for you?'};
   const oldId=(await host.req('/threads',author.credential,draft,'legacy-thread')).data.id;
   await host.close();host=await start(file); // Installs both additive tables without losing old rows.
   assert.equal((await host.req('/threads/'+oldId,voter.credential)).data.poll,null);
   assert.equal((await host.req('/poll-votes',voter.credential,{thread:oldId,choice:1})).status,404);
   for(const invalid of [null,[],['one'],['A',' a '],['e\u0301','é'],['a','a\nb'],['a','x'.repeat(101)],['x',1],Array.from({length:7},(_,i)=>'opt '+i)]){
     assert.equal((await host.req('/threads',author.credential,{...draft,pollOptions:invalid},'invalid-poll')).status,400);
   }
   const body={...draft,pollOptions:['Plain <em>text</em>','Another pick','Third']};
   const made=await Promise.all([1,2,3].map(()=>host.req('/threads',author.credential,body,'first-poll')));
   const id=made[0].data.id;
   assert.ok(made.every(r=>r.status===201&&r.data.id===id));
   assert.equal((await host.req('/threads',author.credential,{...body,pollOptions:['Different','Same']},'first-poll')).status,409);
   assert.equal(host.db.prepare('SELECT COUNT(*) n FROM poll_options').get()?.n,3);
   assert.equal((await host.req('/threads/'+id)).status,401);
   assert.equal((await host.req('/threads/'+id,other.credential)).status,404);
   assert.equal((await host.req('/poll-votes',other.credential,{thread:id,choice:1})).status,404);
   assert.equal((await host.req('/poll-votes',voter.credential,{thread:id,choice:4})).status,400);
   const read=token();
   host.db.prepare("INSERT INTO keys (digest,member,scope,until) VALUES(?,?,'read',?)").run(digest(read),voter.id,Date.now()+60000);
   assert.equal((await host.req('/poll-votes',read,{thread:id,choice:1})).status,403);
   const ballot={thread:id,choice:1};
   const replay=await Promise.all([1,2,3].map(()=>host.req('/poll-votes',voter.credential,ballot)));
   assert.ok(replay.every(r=>r.status===200&&r.data.yourChoice===1&&r.data.options[0].votes===1));
   assert.equal((await host.req('/poll-votes',voter.credential,{...ballot,choice:2})).status,409);
   assert.deepEqual((await host.req('/threads/'+id,observer.credential)).data.poll,{
      options:[{choice:1,label:'Plain <em>text</em>',votes:1},{choice:2,label:'Another pick',votes:0},{choice:3,label:'Third',votes:0}],yourChoice:null
   });
   await host.req('/relations',observer.credential,{target:author.id,kind:'block',enabled:true});
   assert.equal((await host.req('/poll-votes',observer.credential,ballot)).status,404);
   await host.req('/relations',observer.credential,{target:author.id,kind:'block',enabled:false});
   host.db.prepare('UPDATE threads SET hidden=1 WHERE id=?').run(id);
   assert.equal((await host.req('/poll-votes',observer.credential,ballot)).status,404);
   host.db.prepare('UPDATE threads SET hidden=0 WHERE id=?').run(id);
   await host.close();host=await start(file);
   assert.equal((await host.req('/threads/'+id,voter.credential)).data.poll.yourChoice,1);
   host.db.prepare('DELETE FROM members WHERE id=?').run(voter.id);
   assert.equal((await host.req('/threads/'+id,observer.credential)).data.poll.options[0].votes,0);
   host.db.prepare('DELETE FROM threads WHERE id=?').run(id);
   assert.equal(host.db.prepare('SELECT COUNT(*) n FROM poll_options').get()?.n,0);
 }finally{await host.close();rmSync(dir,{recursive:true,force:true});}
});

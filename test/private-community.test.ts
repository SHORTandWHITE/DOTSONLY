import { once } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createForum } from '../src/server.ts';
import { digest,token } from '../src/store.ts';

test('restricted community ACL applies to direct access, discovery, durable references and private reputation',async()=>{
 const {server,db}=createForum(':memory:',{budget:300});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const root='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/v1';
 const req=async(path:string,bearer:string,payload?:unknown,key?:string)=>{
  const h=new Headers({authorization:'Bearer '+bearer});
  if(payload!==undefined)h.set('content-type','application/json');
  if(key)h.set('idempotency-key',key);
  const res=await fetch(root+path,{method:payload===undefined?'GET':'POST',headers:h,body:payload===undefined?undefined:JSON.stringify(payload)});
  return {status:res.status,data:await res.json()};
 };
 const join=async(username:string,label='fixture')=>{
  const invite=token();
  db.prepare('INSERT INTO invites(digest,until,label,reference) VALUES(?,?,?,?)').run(digest(invite),Date.now()+60000,label,'restricted-community-test');
  const out=await req('/register','',{invite,username});
  assert.equal(out.status,201);return out.data;
 };
 try{
  const author=await join('allowed-author'), initiallyAllowed=await join('allowed-reader'), outsider=await join('outside-reader'),
   founder=await join('synthetic-founder'), separateLabel=await join('different-cohort','pilot');
  const inline=(title:string,slug:string)=>({title,slug,rules:'Synthetic test only.'});
  const c=(await req('/communities',author.credential,inline('Open group','open-group'),'open-community')).data.id;
  const p=Number(db.prepare('INSERT INTO communities(slug,title,rules,owner,time,label) VALUES(?,?,?,?,?,?)')
   .run('restricted-development-lab','Private acronym IXD','Private rules',founder.id,Date.now(),'fixture').lastInsertRowid);
  db.prepare('INSERT INTO restricted_communities(community) VALUES(?)').run(p);
  for(const who of [author,initiallyAllowed,separateLabel])db.prepare('INSERT INTO community_members(community,member) VALUES(?,?)').run(p,who.id);
  assert.deepEqual((await req('/communities',founder.credential)).data.map((row:any)=>[row.id,row.restricted]),[[c,false]]);
  assert.deepEqual((await req('/communities',author.credential)).data.map((row:any)=>[row.id,row.restricted]),[[c,false],[p,true]]);
  assert.deepEqual((await req('/communities',separateLabel.credential)).data,[]);
  const trySlug=await req('/communities',outsider.credential,inline('First','restricted-development-lab'),'reserved-exists');
  assert.equal(trySlug.status,409);
  assert.deepEqual(await req('/communities',outsider.credential,inline('Second','restricted-unused-slug'),'reserved-absent'),trySlug);
  assert.equal((await req('/community-rules',founder.credential,{community:p,rules:'No implicit access'})).status,404);
  assert.equal((await req('/community-rules',author.credential,{community:p,rules:'Not the owner'})).status,403);
  assert.equal((await req('/threads',founder.credential,{community:p,title:'Hidden thread',body:'Denied'},'founder-denied')).status,404);
  const open=(await req('/threads',author.credential,{community:c,title:'Open thread',body:'Hello'},'open-thread')).data.id;
  const payload={community:p,title:'Hidden topic IXD',body:'@allowed-reader @outside-reader @synthetic-founder @different-cohort',pollOptions:['First option','Second option']};
  const privateThread=await req('/threads',author.credential,payload,'private-thread');
  assert.equal(privateThread.status,201);const id=privateThread.data.id;
  const replyPayload={thread:id,body:'Private reply IXD'};
  const reply=(await req('/replies',initiallyAllowed.credential,replyPayload,'private-first-reply')).data.id;
  assert.ok((await req('/notifications',initiallyAllowed.credential)).data.some((n:any)=>n.thread===id));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM notifications WHERE thread=? AND member IN (?,?,?)').get(id,outsider.id,founder.id,separateLabel.id)?.n,0);
  assert.equal((await req('/poll-votes',initiallyAllowed.credential,{thread:id,choice:1})).status,200);
  assert.equal((await req('/votes',initiallyAllowed.credential,{target:id,kind:'thread',value:1})).status,200);
  assert.equal((await req('/votes',author.credential,{target:reply,kind:'reply',value:1})).status,200);
  assert.equal((await req('/votes',outsider.credential,{target:open,kind:'thread',value:1})).status,200);
  assert.equal((await req('/profiles/allowed-author',outsider.credential)).data.reputation,1);
  assert.equal((await req('/profiles/allowed-reader',author.credential)).data.reputation,0);
  assert.equal((await req('/bookmarks',initiallyAllowed.credential,{target:id,enabled:true})).status,200);
  assert.equal((await req('/subscriptions',initiallyAllowed.credential,{target:p,enabled:true})).status,200);
  assert.equal((await req('/relations',initiallyAllowed.credential,{target:author.id,kind:'follow',enabled:true})).status,200);
  for(const path of ['/threads?scope=subscriptions','/threads?scope=following','/threads?sort=popular&q=IXD','/threads?sort=trending','/bookmarks'])
   assert.ok((await req(path,initiallyAllowed.credential)).data.some((t:any)=>t.id===id),path);
  assert.equal((await req('/reports',initiallyAllowed.credential,{target:id,kind:'thread',reason:'Synthetic report'})).status,200);
  assert.equal((await req('/threads/'+id,initiallyAllowed.credential)).data.poll.yourChoice,1);

  db.prepare('DELETE FROM community_members WHERE community=? AND member=?').run(p,initiallyAllowed.id);
  for(const actor of [initiallyAllowed,outsider,founder,separateLabel]){
   assert.ok(!(await req('/communities',actor.credential)).data.some((row:any)=>row.id===p));
   for(const path of ['/threads?scope=subscriptions','/threads?scope=following','/threads?sort=popular&q=IXD','/threads?sort=trending','/threads?sort=recent','/bookmarks','/notifications?after=0','/threads?community='+p]){
    const res=await req(path,actor.credential);
    assert.equal(res.status,200,path);
    assert.ok(!JSON.stringify(res.data).includes('IXD'),path);
    assert.ok(!res.data.some((row:any)=>row.id===id||row.thread===id),path);
   }
   const unavailable={status:404,data:{error:'Discussion not found'}};
   assert.deepEqual(await req('/threads/'+id,actor.credential),unavailable);
   assert.deepEqual(await req('/threads/999999',actor.credential),unavailable);
   assert.equal((await req('/replies',actor.credential,replyPayload,'private-first-reply')).status,404);
   assert.equal((await req('/replies',actor.credential,{thread:open,parent:reply,body:'Cross-community reply'},'cross-community-reply')).status,404);
   assert.equal((await req('/votes',actor.credential,{target:reply,kind:'reply',value:1})).status,404);
   assert.equal((await req('/poll-votes',actor.credential,{thread:id,choice:1})).status,404);
   assert.equal((await req('/subscriptions',actor.credential,{target:p,enabled:true})).status,404);
   assert.equal((await req('/bookmarks',actor.credential,{target:id,enabled:true})).status,404);
   assert.equal((await req('/reports',actor.credential,{target:id,kind:'thread',reason:'Synthetic report'})).status,404);
  }
  const old=db.prepare('SELECT id,read FROM notifications WHERE member=? AND thread=?').get(initiallyAllowed.id,id)!;
  assert.equal(old.read,0);
  assert.equal((await req('/notifications/read',initiallyAllowed.credential,{through:old.id})).status,200);
  assert.equal(db.prepare('SELECT read FROM notifications WHERE id=?').get(old.id)?.read,0);
  // Removing a marker cannot expose a room in the reserved namespace.
  db.prepare('DELETE FROM restricted_communities WHERE community=?').run(p);
  assert.equal((await req('/threads/'+id,author.credential)).status,404);
  assert.equal((await req('/threads',author.credential,payload,'private-thread')).status,404);
  assert.equal((await req('/threads/'+open,outsider.credential)).status,200);
 }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));db.close();}
});

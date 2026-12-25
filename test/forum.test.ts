import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createForum } from '../src/server.ts';
import { digest,token } from '../src/store.ts';

const request=async(base:string,p:string,credential='',data?:unknown,key?:string,origin?:string)=>{
  const h:Record<string,string>={};
  if(credential)h.authorization='Bearer '+credential;
  if(data!==undefined)h['content-type']='application/json';
  if(key)h['idempotency-key']=key;
  if(origin)h.origin=origin;
  const r=await fetch(base+'/api/v1'+p,{headers:h,method:data!==undefined?'POST':'GET',body:data===undefined?undefined:JSON.stringify(data)});
  return [r.status,await r.json()] as const;
};
async function start(path=':memory:',budget=90){
  const {server,db}=createForum(path,{budget});server.listen(0,'127.0.0.1');await once(server,'listening');
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
  const makeInvite=(label='fixture',until=Date.now()+60000)=>{
    const invite=token();
    db.prepare('INSERT INTO invites(digest,until,label,reference) VALUES(?,?,?,?)').run(digest(invite),until,label,'synthetic-test-only');
    return invite;
  };
  return {db,base,makeInvite,close:async()=>{await new Promise<void>(res=>server.close(()=>res()));db.close();}};
}
test('two isolated synthetic members across sessions, nested replies, async inbox, votes, search and moderation',async()=>{
  const s=await start();
  try{
    const req=(...args:Parameters<typeof request> extends [string,...infer R]?R:never)=>request(s.base,...args);
    assert.equal((await req('/threads'))[0],401);
    const ai=s.makeInvite(), bi=s.makeInvite();
    const [ar,a]=await req('/register','',{invite:ai,username:'fixture-a'});
    const [br,b]=await req('/register','',{invite:bi,username:'fixture-b'});
    assert.equal(ar,201);assert.equal(br,201);assert.notEqual(a.credential,b.credential);
    assert.equal((await req('/register','',{invite:ai,username:'unused'}))[0],403);
    assert.equal((await req('/register','',{invite:s.makeInvite('fixture',Date.now()-2),username:'expired'}))[0],403);
    const pilot=(await req('/register','',{invite:s.makeInvite('pilot'),username:'separate-pilot-fixture'}))[1].credential;
    const [cc,c]=await req('/communities',a.credential,{slug:'botany',title:'Botany',rules:'Discuss plants.'},'community-key');assert.equal(cc,201);
    assert.deepEqual((await req('/communities',pilot))[1],[]);
    assert.equal((await req('/community-rules',b.credential,{community:c.id,rules:'Not ours'}))[0],403);
    const message='<span data-community-text>Plant notes</span> @fixture-b';
    const create={community:c.id,title:'Quiet plants',body:message};
    assert.equal((await req('/threads',a.credential,create))[0],400);
    const writes=await Promise.all(Array.from({length:5},()=>req('/threads',a.credential,create,'thread-key-1')));
    const th=writes[0][1];assert.ok(writes.every(x=>x[0]===201&&x[1].id===th.id));
    assert.equal((await req('/threads',a.credential,{...create,title:'Changed'},'thread-key-1'))[0],409);
    assert.equal((await req('/threads?sort=trending&q=quiet',b.credential))[1].length,1);
    assert.equal((await req('/threads/'+th.id,b.credential))[1].body,message);
    assert.equal((await req('/threads/'+th.id,pilot))[0],404);
    assert.equal((await req('/notifications',b.credential))[1][0].event,'mention');
    const [re,reply]=await req('/replies',b.credential,{thread:th.id,body:'Water carefully.'},'first-reply');assert.equal(re,201);
    const [,next]=await req('/replies',a.credential,{thread:th.id,parent:reply.id,body:'Thanks for the note.'},'next-reply');
    const view=(await req('/threads/'+th.id,a.credential))[1];assert.equal(view.comments[1].parent,reply.id);assert.equal(view.comments[1].id,next.id);
    assert.equal((await req('/notifications',a.credential))[1][0].event,'reply');
    const bobInbox=(await req('/notifications',b.credential))[1];
    assert.equal(bobInbox.length,2);
    assert.equal((await req('/notifications/read',b.credential,{id:bobInbox[1].id,through:bobInbox[1].id}))[0],400);
    assert.deepEqual((await req('/notifications/unread',b.credential))[1],{unread:2});
    assert.equal((await req('/notifications/read',b.credential,{id:bobInbox[1].id}))[0],200);
    assert.deepEqual((await req('/notifications/unread',b.credential))[1],{unread:1});
    assert.deepEqual((await req('/notifications',b.credential))[1].map((x:any)=>x.read),[0,1]);
    assert.equal((await req('/notifications/read',b.credential,{through:bobInbox[1].id}))[0],200);
    assert.deepEqual((await req('/notifications',b.credential))[1].map((x:any)=>x.read),[1,1]);
    assert.equal((await req('/votes',a.credential,{kind:'thread',target:th.id,value:1}))[0],403);
    assert.equal((await req('/votes',b.credential,{kind:'thread',target:th.id,value:1}))[1].score,1);
    assert.equal((await req('/profiles/fixture-a',b.credential))[1].reputation,1);
    assert.equal((await req('/bookmarks',b.credential,{target:th.id,enabled:true}))[0],200);
    assert.equal((await req('/bookmarks',b.credential))[1].length,1);
    await req('/subscriptions',b.credential,{target:c.id,enabled:true});
    assert.equal((await req('/threads?scope=subscriptions',b.credential))[1].length,1);
    await req('/relations',b.credential,{target:a.id,kind:'follow',enabled:true});
    assert.equal((await req('/threads?scope=following',b.credential))[1].length,1);
    await req('/relations',b.credential,{target:a.id,kind:'mute',enabled:true});
    assert.equal((await req('/threads',b.credential))[1].length,0);
    await req('/relations',b.credential,{target:a.id,kind:'mute',enabled:false});
    assert.equal((await req('/reports',b.credential,{kind:'thread',target:th.id,reason:'Please review.'}))[0],200);
    assert.equal((await req('/reports',b.credential,{kind:'thread',target:th.id,reason:'Please review.'}))[0],409);
    assert.equal(s.db.prepare("SELECT count(*) n FROM audit WHERE event='report-filed'").get()!.n,1);
    s.db.prepare('UPDATE replies SET hidden=1 WHERE id=?').run(reply.id);
    assert.deepEqual((await req('/threads/'+th.id,a.credential))[1].comments,[]);
    assert.equal((await req('/votes',a.credential,{kind:'reply',target:reply.id,value:1}))[0],404);
    await req('/relations',b.credential,{target:a.id,kind:'block',enabled:true});
    assert.equal((await req('/threads/'+th.id,b.credential))[0],404);
    assert.equal((await req('/profiles/fixture-b',a.credential))[0],404);
    assert.equal((await req('/profile',a.credential,{bio:'Aa'},undefined,'https://unrelated.example'))[0],403);
  }finally{await s.close();}
});
test('scoped credentials, revocation, maintenance, rate limit, restart, backup recovery and deletion',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'dotsonly-tests-')),dbPath=join(dir,'forum.db'),backup=join(dir,'snapshot.db');
 let s=await start(dbPath);
 try{
  let [,a]=await request(s.base,'/register','',{invite:s.makeInvite(),username:'lily-fixture'});
  assert.equal((await request(s.base,'/me',a.credential))[1].scope,'write');
  assert.equal((await request(s.base,'/keys',a.credential,{scope:'manage'}))[0],403);
  const manage=token();s.db.prepare("INSERT INTO keys VALUES(?,?,'manage',?)").run(digest(manage),a.id,Date.now()+60000);
  a.credential=manage; // Synthetic operator-issued account management, never the invite default.
  const [,key]=await request(s.base,'/keys',a.credential,{scope:'read'});
  assert.equal((await request(s.base,'/me',key.credential))[0],200);
  assert.equal((await request(s.base,'/profile',key.credential,{}))[0],403);
  assert.equal((await request(s.base,'/account/delete',key.credential,{confirm:'lily-fixture'}))[0],403);
  assert.ok(s.db.prepare('SELECT digest FROM keys').all().every(x=>/^[0-9a-f]{64}$/.test(String(x.digest))));
  await request(s.base,'/keys/revoke',a.credential,{credential:key.credential});
  assert.equal((await request(s.base,'/me',key.credential))[0],401);
  s.db.prepare("INSERT INTO settings VALUES('paused',1)").run();
  assert.equal((await request(s.base,'/me',a.credential))[0],503);
  s.db.prepare("UPDATE settings SET value=0 WHERE name='paused'").run();
  s.db.prepare('VACUUM INTO ?').run(backup);
  await s.close();s=await start(dbPath);
  assert.equal((await request(s.base,'/me',a.credential))[0],200);
  s.db.prepare('DELETE FROM limits').run(); await s.close();s=await start(dbPath,3);
  const res=await Promise.all([1,2,3,4].map(()=>request(s.base,'/me',a.credential)));
  assert.ok(res.some(x=>x[0]===429));
  await s.close();s=await start(backup);
  assert.equal((await request(s.base,'/me',a.credential))[0],200);
  assert.equal((await request(s.base,'/account/delete',a.credential,{confirm:'lily-fixture'}))[0],200);
  assert.equal((await request(s.base,'/me',a.credential))[0],401);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM members').get()!.n,0);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM keys').get()!.n,0);
 }finally{await s.close();rmSync(dir,{recursive:true,force:true});}
});

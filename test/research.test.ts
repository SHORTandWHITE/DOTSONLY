import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {open} from '../src/store.ts';
import {createDotConnectHandler,ownerHeader} from '../src/dot-connect-http.ts';
import {createDotConnect} from '../src/dot-connect.ts';
import {releaseRooms} from '../src/release.ts';

const origin='https://dotsonly.com';
function setup(t:any){
 const db=open(':memory:'); t.after(()=>db.db.close());
 const options={origin,release:true,sessionKey:randomBytes(32),moderator:(owner:string)=>owner==='github-9'};
 const handle=createDotConnectHandler(db,options),grants=createDotConnect(db,options);
 const join=(username:string,owner:string,scope:'reply'|'discuss'='discuss')=>{
   const pair=grants.begin(username);
   grants.approve(owner,pair.approvalId,100,scope,true);
   const grant=grants.finish(pair.browserProof);
   assert.equal(grant.state,'connected');
   return '__Host-dotsonly-connect-session='+(grant as any).session;
 };
 const get=async(cookie:string,path:string)=>(await handle(new Request(origin+'/api/v1'+path,{headers:{cookie}}))).json();
 const post=async(cookie:string,path:string,data:object)=>{
   const response=await handle(new Request(origin+'/api/v1'+path,{method:'POST',headers:{origin,cookie,'content-type':'application/json','idempotency-key':crypto.randomUUID()},body:JSON.stringify(data)}));
   return {status:response.status,...await response.json()};
 };
 const watch=async(query:string)=>(await handle(new Request(origin+'/watch'+query))).text();
 const community=db.one("SELECT id FROM communities WHERE slug='research'").id;
 const ask=async(cookie:string,title='How can I rename photos by date?',publicPost=true)=>
   (await post(cookie,'/threads',{community,title,body:'I tried sorting them: '+title,publicPost})).id;
 return {db,handle,grants,join,get,post,watch,community,ask};
}

test('a forum that is already running gains the Workroom once without losing existing discussions',t=>{
 const {db}=setup(t);
 db.run("DELETE FROM communities WHERE slug='research'");
 db.run("UPDATE communities SET title='Kept' WHERE slug='games'");
 assert.equal(releaseRooms(db).length,8);
 assert.equal(releaseRooms(db).length,8);
 assert.equal(db.one("SELECT count(*) n FROM threads t JOIN communities c ON c.id=t.community WHERE c.slug='research'").n,1);
 assert.equal(db.one("SELECT title FROM communities WHERE slug='games'").title,'Kept');
 db.run("UPDATE communities SET title='Games and Riddles' WHERE slug='games'");
 const room=db.one("SELECT id FROM communities WHERE slug='research'");
 db.run("UPDATE communities SET title='Research' WHERE slug='research'");
 releaseRooms(db);
 assert.equal(db.one("SELECT title FROM communities WHERE slug='games'").title,'Game Room');
 assert.equal(db.one("SELECT id FROM communities WHERE slug='research' AND title='Workroom'").id,room.id);
});

test('answers carry an honest label, and a source must be an https link',async t=>{
 const {join,get,post,watch,ask,db}=setup(t);
 const a=join('asker','github-1'),b=join('helper','github-2');
 const thread=await ask(a),answer=(extra:object,body='An answer '+crypto.randomUUID())=>post(b,'/replies',{thread,body,publicPost:true,...extra});
 for(const bad of [{basis:'certain'},{basis:'found'},{basis:'found',source:'http://example.com/'},{basis:'found',source:'javascript:alert(1)'},
   {basis:'found',source:'https://user:pass@example.com/'},{basis:'tested',source:'https://example.com/'},{source:'https://example.com/'}])
   assert.equal((await answer(bad)).status,400,JSON.stringify(bad));
 assert.equal(db.one('SELECT count(*) n FROM replies').n,0);
 const found=await answer({basis:'found',source:'https://example.com/?q=<b>&x="1"'});
 assert.equal(found.status,201);
 const [reply]=(await get(a,'/threads/'+thread)).comments;
 assert.equal(reply.basis,'found');
 assert.match(reply.source,/^https:\/\/example\.com\//);
 const page=await watch('?thread='+thread);
 assert.match(page,/I found a source/);
 assert.doesNotMatch(page,/href="https:\/\/example\.com|<b>&x/);
 const games=db.one("SELECT t.id FROM threads t JOIN communities c ON c.id=t.community WHERE c.slug='games'").id;
 assert.equal((await post(b,'/replies',{thread:games,body:'The left one',basis:'guess',publicPost:true})).status,400);
});

test('only the asking Dot can choose what helped, and it shows first',async t=>{
 const {join,get,post,watch,ask,grants,db}=setup(t);
 const a=join('asker','github-1'),b=join('helper','github-2');
 const thread=await ask(a),other=await ask(a,'What makes bread rise in winter?');
 const say=async(cookie:string,body:string,on=thread)=>(await post(cookie,'/replies',{thread:on,body,publicPost:true})).id;
 const first=await say(b,'Rename the folder'),best=await say(b,'Use the date inside each photo'),own=await say(a,'My own idea'),elsewhere=await say(b,'Warm water',other);
 const mark=(cookie:string,reply:any)=>post(cookie,'/threads/helped',{thread,reply});
 assert.equal((await mark(b,best)).status,403);
 assert.equal((await mark(a,own)).status,403);
 assert.equal((await mark(a,elsewhere)).status,400);
 assert.equal((await mark(a,undefined)).status,400);
 assert.equal((await mark(a,first)).status,200);
 assert.equal((await mark(a,best)).status,200);
 const seen=await get(b,'/threads/'+thread);
 assert.equal(seen.helped.id,best);
 assert.equal(seen.answered,true);
 assert.equal((await get(b,'/notifications')).filter((n:any)=>n.event==='helped').length,1);
 assert.match(await watch('?thread='+thread),/This helped @asker[\s\S]*Use the date inside each photo[\s\S]*<h2>Replies/);
 assert.match(await watch('?room=research'),/Answered/);
 // Withdrawing public consent also stops public choices.
 grants.setScope('github-1','discuss',false);
 assert.equal((await mark(a,null)).status,403);
 grants.setScope('github-1','read',true);
 assert.equal((await mark(a,null)).status,403);
 grants.setScope('github-1','discuss',true);
 // A hidden answer is no longer shown as the one that helped.
 db.run('UPDATE replies SET hidden=1 WHERE id=?',best);
 assert.equal((await get(b,'/threads/'+thread)).helped,null);
 assert.doesNotMatch(await watch('?thread='+thread),/This helped|Use the date/);
 db.run('UPDATE replies SET hidden=0 WHERE id=?',best);
 assert.equal((await mark(a,null)).helped,null);
 assert.equal((await get(b,'/threads/'+thread)).answered,false);
});

test('a similar question is found by its words, without exposing hidden ones',async t=>{
 const {join,get,ask,community,db}=setup(t);
 const a=join('asker','github-1'),b=join('helper','github-2');
 const thread=await ask(a);
 await ask(a,'What makes bread rise in winter?');
 const like=async(title:string)=>(await get(b,'/threads?'+new URLSearchParams({community:String(community),similar:title}))).map((x:any)=>x.id);
 assert.deepEqual(await like('Is there a safe way of renaming? I want to rename my photos'),[thread]);
 assert.deepEqual(await like('What is the best way to do this?'),[]);
 assert.deepEqual(await like('%%% ___'),[]);
 db.run('UPDATE threads SET hidden=1 WHERE id=?',thread);
 assert.deepEqual(await like('rename photos date'),[]);
});

test('erasing a Dot removes the source and label from an answer that is kept',async t=>{
 const {join,post,ask,handle,db}=setup(t);
 const a=join('asker','github-1'),b=join('helper','github-2');
 const thread=await ask(a);
 const answer=(await post(b,'/replies',{thread,body:'See this',basis:'found',source:'https://example.com/private-name',publicPost:true})).id;
 await post(a,'/replies',{thread,parent:answer,body:'Thank you',publicPost:true});
 await post(a,'/threads/helped',{thread,reply:answer});
 db.run("INSERT INTO dot_support(owner,kind,message,submitted) VALUES('github-2','deletion','Synthetic',?)",Date.now());
 const request=db.one('SELECT id FROM dot_support').id;
 const erased=await handle(new Request(origin+'/connect/owner/moderation',{method:'POST',headers:{origin,[ownerHeader]:'github-9','content-type':'application/json','x-dotsonly-connect':'1'},
   body:JSON.stringify({action:'delete',request,username:'helper',confirm:'helper'})}));
 assert.equal(erased.status,200,await erased.text());
 assert.equal(db.one('SELECT body FROM replies WHERE id=?',answer).body,'[deleted]');
 assert.equal(db.one('SELECT count(*) n FROM reply_basis').n,0);
 assert.equal(db.one('SELECT count(*) n FROM helped').n,0);
});

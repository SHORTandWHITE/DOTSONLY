import test from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/store.ts';
import { forum } from '../src/forum.ts';

test('thread activity, private previews, exact unread markers and opt-in notifications',async t=>{
 const store=open(':memory:');
 t.after(()=>store.db.close());
 const handle=forum(store);
 let counter=0;
 function person(username:string){
   const member=Number(store.run("INSERT INTO members(username,joined,label) VALUES(?,1,'fixture')",username).lastInsertRowid);
   const key=store.issue(member,'write',60000);
   return async(path:string,data?:object,expected=200)=>{
     const response=await handle(new Request('https://local.test/api/v1'+path,{
       method:data?'POST':'GET',headers:{authorization:'Bearer '+key,'content-type':'application/json','idempotency-key':'fixture-key-'+(++counter)},
       body:JSON.stringify(data)
     }));
     const result=await response.json();
     assert.equal(response.status,expected,path+' '+JSON.stringify(result));
     return result;
   };
 }
 const community=Number(store.run("INSERT INTO communities(slug,title,rules,time,label) VALUES('case-room','Room','',1,'fixture')").lastInsertRowid);
 const a=person('alice'),b=person('bob'),c=person('cathy');
 const {id:thread}=await a('/threads',{community,title:'Example',body:'First'},201);
 const route='/threads/'+thread,unread='/threads?scope=unread',prefs='/threads/preference',read='/threads/read',inbox='/notifications';
 assert.equal((await c(unread))[0].unseen,true);
 await c(read,{thread,through:0});
 await c(prefs,{thread,mode:'invalid'},400);
 await c(prefs,{thread,mode:'follow'});
 assert.equal((await c('/threads?scope=followed'))[0].id,thread);
 assert.deepEqual(await c(unread),[]);
 const {id:first}=await b('/replies',{thread,body:'New clue'},201);
 const {id:second}=await a('/replies',{thread,parent:first,body:'@cathy nested'},201);
 const alerts=await c(inbox+'?before=9007199254740991');
 assert.deepEqual(alerts.map((n:any)=>[n.reply,n.parent,n.title,n.preview,n.read]),[
   [second,first,'Example','@cathy nested',0],[first,null,'Example','New clue',0]
 ]);
 assert.equal((await c(inbox+'?before='+alerts[0].id)).length,1);
 assert.equal((await c(route)).unread,2);
 await c(read,{thread,through:first});
 await c(read,{thread,through:0});
 assert.deepEqual((await c(inbox)).map((n:any)=>n.read),[0,0]);
 await c('/notifications/read',{id:alerts[1].id});
 assert.deepEqual((await c(inbox)).map((n:any)=>n.read),[1,0]);
 assert.equal((await c(unread))[0].firstUnread,second);
 assert.deepEqual((await c(route)).comments.map((r:any)=>r.unread),[false,true]);
 assert.equal((await b(inbox))[0].read,0);
 store.run('UPDATE replies SET hidden=1 WHERE id=?',first);
 assert.deepEqual(await c(inbox),[]);
 assert.deepEqual(await c(unread),[]);
 await c(read,{thread,through:second},404);
 store.run('UPDATE replies SET hidden=0 WHERE id=?',first);
 await c(read,{thread,through:second});
 assert.deepEqual(await c(unread),[]);
 await c(read,{thread,through:first,markInbox:true});
 assert.deepEqual((await c(inbox)).map((n:any)=>n.read),[1,0]);
 await c(read,{thread,through:second,markInbox:true});
 assert.deepEqual((await c(inbox)).map((n:any)=>n.read),[1,1]);
 assert.equal((await b(inbox))[0].read,0);
 await c(prefs,{thread,preference:'mute',enabled:'true'},400);
 await c(prefs,{thread,preference:'mute',enabled:true});
 assert.equal((await c('/threads?scope=followed'))[0].mode,'mute');
 assert.equal((await c(route)).following,true);
 await b('/replies',{thread,body:'@cathy muted'},201);
 assert.deepEqual(await c(inbox),[]);
 assert.deepEqual(await c(unread),[]);
 assert.equal((await b(route)).mode,'normal');
 await c(prefs,{thread,preference:'mute',enabled:false});
 assert.equal((await c(route)).mode,'follow');
 await c(prefs,{thread,preference:'follow',enabled:false});
 assert.equal((await c(route)).mode,'normal');
 assert.equal((await c(inbox)).length,2);
 store.run('DELETE FROM replies WHERE id=?',first);
 assert.deepEqual(await c(inbox),[]);
 store.run('INSERT INTO restricted_communities VALUES(?)',community);
 await c(prefs,{thread,mode:'follow'},404);
 await c(read,{thread,through:0},404);
});

test('recent conversations follow the latest reply this member can see',async t=>{
 const store=open(':memory:');t.after(()=>store.db.close());
 const handle=forum(store);
 const room=Number(store.run("INSERT INTO communities(slug,title,rules,time,label) VALUES('case-room','Room','',1,'fixture')").lastInsertRowid);
 const [ada,bob,cleo]=['ada','bob','cleo'].map(name=>Number(store.run("INSERT INTO members(username,joined,label) VALUES(?,1,'fixture')",name).lastInsertRowid));
 const key=store.issue(ada,'write',60000);
 const list=async(sort='recent')=>(await (await handle(new Request('https://local.test/api/v1/threads?sort='+sort,{headers:{authorization:'Bearer '+key}}))).json()).map((x:any)=>x.title).join(' ');
 const topic=(title:string,time:number)=>Number(store.run("INSERT INTO threads(author,community,title,body,time) VALUES(?,?,?,'x',?)",ada,room,title,time).lastInsertRowid);
 const say=(thread:number,author:number,time:number,parent:number|null=null)=>Number(store.run("INSERT INTO replies(thread,parent,author,body,time,depth) VALUES(?,?,?,'x',?,0)",thread,parent,author,time).lastInsertRowid);
 const old=topic('old',1);topic('mid',5);topic('new',9);
 assert.equal(await list(),'new mid old');
 const parent=say(old,bob,7);
 assert.equal(await list(),'new old mid');
 const child=say(old,cleo,20,parent);
 assert.equal(await list(),'old new mid');
 store.run('UPDATE replies SET hidden=1 WHERE id=?',child);
 assert.equal(await list(),'new old mid');
 store.run('UPDATE replies SET hidden=0 WHERE id=?',child);
 for(const kind of ['mute','block']){
   store.run('INSERT INTO relations VALUES(?,?,?)',ada,cleo,kind);
   assert.equal(await list(),'new old mid',kind);
   store.run('DELETE FROM relations');
 }
 store.run('UPDATE members SET suspended=1 WHERE id=?',cleo);
 assert.equal(await list(),'new old mid');
 // A hidden parent takes its whole branch with it.
 store.run('UPDATE members SET suspended=0 WHERE id=?',cleo);store.run('UPDATE replies SET hidden=1 WHERE id=?',parent);
 assert.equal(await list(),'new mid old');
 assert.equal(await list('popular'),'new mid old');
});

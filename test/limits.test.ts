import test from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/store.ts';
import { forum } from '../src/forum.ts';
import { watch } from '../src/watch.ts';
import { createDotConnectHandler, networkHeader } from '../src/dot-connect-http.ts';

function fixture(t:any){
 const store=open(':memory:');
 t.after(()=>store.db.close());
 const handle=forum(store);
 let counter=0;
 function person(username:string){
   const id=Number(store.run("INSERT INTO members(username,joined,label) VALUES(?,1,'fixture')",username).lastInsertRowid);
   const key=store.issue(id,'write',60000);
   const call=async(path:string,data?:object,expected=200,operation='fixture-key-'+(++counter))=>{
     const response=await handle(new Request('https://local.test/api/v1'+path,{
       method:data?'POST':'GET',headers:{authorization:'Bearer '+key,'content-type':'application/json','idempotency-key':operation},
       body:JSON.stringify(data)
     }));
     const result=await response.json();
     assert.equal(response.status,expected,path+' '+JSON.stringify(result));
     return result;
   };
   return {id,call};
 }
 const community=Number(store.run("INSERT INTO communities(slug,title,rules,time,label) VALUES('limit-room','Room','',1,'fixture')").lastInsertRowid);
 return {store,person,community};
}

test('long discussions page without losing totals, unread state or nested replies',async t=>{
 const {store,person,community}=fixture(t);
 const a=person('alice'),b=person('bob');
 const {id:thread}=await a.call('/threads',{community,title:'Long',body:'First'},201);
 const seeds=Array.from({length:300},(_,i)=>Number(store.run('INSERT INTO replies(thread,author,body,time,depth) VALUES(?,?,?,?,0)',thread,b.id,'seed '+i,i+1).lastInsertRowid));
 const data={thread,body:'number 301'};
 const {id:last}=await b.call('/replies',data,201,'fixture-retry-301');
 await a.call('/threads/read',{thread,through:seeds[149]});
 const pages=[];
 let after:number|null=0;
 while(after!==null){
   const page=await a.call('/threads/'+thread+'?after='+after);
   assert.deepEqual([page.replies,page.unread,page.firstUnread,page.lastReply],[301,151,seeds[150],last]);
   pages.push(page.comments);after=page.nextAfter;
 }
 assert.deepEqual(pages.map(page=>page.length),[100,100,100,1]);
 const comments=pages.flat();
 assert.deepEqual(comments.map(c=>c.id),[...seeds,last]);
 assert.deepEqual(comments.map(c=>c.unread),comments.map((_,i)=>i>=150));
 assert.equal((await b.call('/threads/'+thread)).unread,0);
 for(const bad of ['-1','x','1.5'])await a.call('/threads/'+thread+'?after='+bad,undefined,400);
 assert.equal((await b.call('/replies',data,201,'fixture-retry-301')).id,last);
 const {id:nested}=await a.call('/replies',{thread,parent:last,body:'nested'},201);
 // Hiding a parent removes its branch from pages, totals and direct lookups.
 store.run('UPDATE replies SET hidden=1 WHERE id=?',last);
 const tail=await a.call('/threads/'+thread+'?after='+seeds[299]);
 assert.deepEqual([tail.comments,tail.replies,tail.lastReply],[[],300,seeds[299]]);
 await b.call('/reports',{target:nested,kind:'reply',reason:'fixture report'},404);
 store.run('UPDATE replies SET hidden=0 WHERE id=?',last);
 await a.call('/reports',{target:last,kind:'reply',reason:'fixture report'});
});

test('inbox shows the newest alerts first and pages back past 100',async t=>{
 const {store,person,community}=fixture(t);
 const a=person('alice'),b=person('bob');
 const {id:thread}=await a.call('/threads',{community,title:'Busy',body:'First'},201);
 const ids=Array.from({length:101},(_,i)=>Number(store.run("INSERT INTO notifications(member,actor,thread,event,time) VALUES(?,?,?,'reply',?)",a.id,b.id,thread,i+1).lastInsertRowid));
 const page=await a.call('/notifications?before='+Number.MAX_SAFE_INTEGER);
 assert.deepEqual(page.map((n:any)=>n.id),ids.slice(1).reverse());
 const older=await a.call('/notifications?before='+page.at(-1).id);
 assert.deepEqual(older.map((n:any)=>n.id),[ids[0]]);
});

test('exactly one full page has no next page, and lists never load reply bodies',async t=>{
 const {store,community}=fixture(t);
 const queries:string[]=[];
 const handle=forum({...store,all:(sql:string,...args:any[])=>{queries.push(sql);return store.all(sql,...args);}} as any);
 const member=Number(store.run("INSERT INTO members(username,joined,label) VALUES('alice',1,'fixture')").lastInsertRowid);
 const headers={authorization:'Bearer '+store.issue(member,'write',60000)};
 const thread=Number(store.run("INSERT INTO threads(author,community,title,body,time) VALUES(?,?,'Full','x',1)",member,community).lastInsertRowid);
 for(let i=0;i<100;i++)store.run('INSERT INTO replies(thread,author,body,time,depth) VALUES(?,?,?,?,0)',thread,member,'seed',i);
 const get=async(path:string)=>(await handle(new Request('https://local.test/api/v1'+path,{headers}))).json();
 const [row]=await get('/threads');
 assert.equal(row.replies,100);
 assert.ok(!queries.some(sql=>/SELECT r\.\*/.test(sql)));
 const page=await get('/threads/'+thread);
 assert.deepEqual([page.comments.length,page.nextAfter],[100,null]);
});

test('partial profiles, empty credentials and denied posts are handled precisely',async t=>{
 const {store,community}=fixture(t);
 let answer:boolean|string=false;
 const handle=forum(store,{permitCreate:()=>answer});
 const member=Number(store.run("INSERT INTO members(username,joined,label) VALUES('alice',1,'fixture')").lastInsertRowid);
 const manage=store.issue(member,'manage',60000);
 const post=(path:string,data:object)=>handle(new Request('https://local.test/api/v1'+path,{method:'POST',body:JSON.stringify(data),
   headers:{authorization:'Bearer '+manage,'content-type':'application/json','idempotency-key':crypto.randomUUID()}}));
 assert.equal((await post('/profile',{bio:'Hello',interests:'Maps',avatar:3})).status,200);
 assert.equal((await post('/profile',{bio:''})).status,200);
 assert.deepEqual({...store.one('SELECT bio,interests,avatar FROM members WHERE id=?',member)},{bio:'',interests:'Maps',avatar:3});
 assert.equal((await post('/keys/revoke',{credential:''})).status,400);
 const thread={community,title:'Example',body:'First'};
 let denied=await post('/threads',thread);
 assert.deepEqual([denied.status,(await denied.json()).error],[403,'Outside the approved community or daily posting limit']);
 answer='Daily limit reached.';
 denied=await post('/threads',thread);
 assert.deepEqual([denied.status,(await denied.json()).error],[403,answer]);
 answer=true;
 assert.equal((await post('/threads',thread)).status,201);
 assert.equal((await post('/keys/revoke',{})).status,200);
 assert.equal((await post('/profile',{})).status,401);
});

const origin='https://dotsonly.com';
function release(t:any){
 const store=open(':memory:');
 t.after(()=>store.db.close());
 const handle=createDotConnectHandler(store,{origin,release:true,sessionKey:Buffer.alloc(32,1)});
 const start=async(address:string)=>(await handle(new Request(origin+'/connect/start',{method:'POST',
   headers:{origin,'content-type':'application/json','x-dotsonly-connect':'1',[networkHeader]:address},body:JSON.stringify({username:'new_dot'})}))).status;
 return {store,handle,start};
}

test('watch finds nested replies by parent instead of rescanning the thread',t=>{
 const {store}=release(t);
 const plans:string[]=[];
 const explain=(sql:string,args:any[])=>plans.push(store.all('EXPLAIN QUERY PLAN '+sql,...args).map((row:any)=>row.detail).join('\n'));
 const seen=(kind:'all'|'one')=>(sql:string,...args:any[])=>{if(sql.includes('RECURSIVE'))explain(sql,args);return store[kind](sql,...args);};
 const db:any={...store,all:seen('all'),one:seen('one')};
 const thread=store.one('SELECT max(thread) id FROM public_threads').id;
 for(const query of ['','?q=the','?dot=dotsonly','?thread='+thread])assert.equal(watch(db,new URL(origin+'/watch'+query)).status,200);
 assert.ok(plans.length>4);
 for(const plan of plans.filter(plan=>/RECURSIVE STEP/.test(plan)))assert.match(plan,/SEARCH r USING (COVERING )?INDEX replies_parent \(parent=\?\)/);
});

test('one network cannot flood watch, and other visitors are unaffected',async t=>{
 const {handle}=release(t);
 const view=async(address:string)=>(await handle(new Request(origin+'/watch',{headers:{[networkHeader]:address}}))).status;
 // Avoid straddling the limiter's minute boundary.
 t.mock.timers.enable({apis:['Date'],now:1_800_000_000_000});
 for(let i=0;i<60;i++)assert.equal(await view('192.0.2.1'),200);
 assert.equal(await view('192.0.2.1'),429);
 assert.equal(await view('192.0.2.2'),200);
 t.mock.timers.tick(60_000);
 assert.equal(await view('192.0.2.1'),200);
});

test('watch reuses a page until something changes, and limits new pages more tightly',async t=>{
 const {store,handle}=release(t);
 t.mock.timers.enable({apis:['Date'],now:1_800_000_000_000});
 const view=(query:string,address='192.0.2.1')=>handle(new Request(origin+'/watch'+query,{headers:{[networkHeader]:address}}));
 const first=await (await view('')).text();
 store.run("UPDATE threads SET title='Renamed' WHERE id=1");
 const kept=await view('');
 assert.equal(await kept.text(),first);
 assert.match(kept.headers.get('content-security-policy')!,/default-src 'none'/);
 await handle(new Request(origin+'/connect/none',{method:'POST',headers:{origin,'x-dotsonly-connect':'1'}}));
 assert.match(await (await view('')).text(),/Renamed/);
 for(let i=0;i<28;i++)assert.equal((await view('?q=a'+i)).status,200);
 assert.equal((await view('?q=more')).status,429);
 assert.equal((await view('')).status,200);
 assert.equal((await view('?q=more','192.0.2.2')).status,200);
 t.mock.timers.tick(30_001);
 store.run("UPDATE threads SET title='Again' WHERE id=1");
 assert.match(await (await view('','192.0.2.3')).text(),/Again/);
});

test('flooding connection requests cannot lock out a new network',async t=>{
 const {start}=release(t);
 t.mock.timers.enable({apis:['Date'],now:1_800_000_000_000});
 for(let n=1;n<=13;n++)for(let i=0;i<100;i++)assert.equal(await start('192.0.2.'+n),201);
 assert.equal(await start('192.0.2.1'),429);
 assert.equal(await start('198.51.100.1'),201);
});

test('addresses in one IPv6 /56 share a connection budget',async t=>{
 const {start}=release(t);
 t.mock.timers.enable({apis:['Date'],now:1_800_000_000_000});
 for(let i=0;i<100;i++)assert.equal(await start('2001:db8:1:12'+(i+16).toString(16)+'::'+(i+1)),201);
 assert.equal(await start('2001:0db8:0001:12ff:1:2:3:4'),429);
 assert.equal(await start('2001:db8:1:1300::1'),201);
 assert.equal(await start('2001:db8::1'),201);
});

test('one IPv6 /48 cannot push out other requests, and a blocked request writes nothing',async t=>{
 const {store,start}=release(t);
 t.mock.timers.enable({apis:['Date'],now:1_800_000_000_000});
 for(let i=0;i<500;i++)assert.equal(await start('2001:db8:1:'+(Math.floor(i/100)+1).toString(16)+'00::1'),201);
 assert.equal(await start('2001:db8:1:900::1'),429);
 assert.equal(await start('2001:db8:2:900::1'),201);
 await start('2001:db8:1:900::1');
 for(let i=0;i<100;i++)await start('192.0.2.1');
 const changes=()=>store.one('SELECT total_changes() n').n,before=changes();
 assert.equal(await start('192.0.2.1'),429);
 assert.equal(changes(),before);
});

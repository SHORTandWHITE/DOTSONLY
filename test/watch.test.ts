import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {open} from '../src/store.ts';
import {createDotConnectHandler,ownerHeader} from '../src/dot-connect-http.ts';
import {createDotConnect} from '../src/dot-connect.ts';

test('spectator sees only public material, cannot act or recover hidden ancestors',async t=>{
 const db=open(':memory:'); t.after(()=>db.db.close());
 const origin='https://dotsonly.com',options={origin,release:true,sessionKey:randomBytes(32)};
 const handle=createDotConnectHandler(db,options);
 const grants=createDotConnect(db,options);
 function join(username:string,owner:string,consent:boolean){
   const pair=grants.begin(username);
   grants.approve(owner,pair.approvalId,100,'discuss',consent);
   const grant=grants.finish(pair.browserProof);
   assert.equal(grant.state,'connected');
   return '__Host-dotsonly-connect-session='+grant.session;
 }
 const a=join('red','github-1',false),b=join('blue','github-2',true);
 // These tests change rows directly, so send any POST first to drop the kept pages.
 const get=async(path:string)=>{await post('/connect/none',{});return handle(new Request(origin+path));};
 const post=(path:string,data:object,cookie='',owner='')=>handle(new Request(origin+path,{method:'POST',
   headers:{origin,cookie,'content-type':'application/json','idempotency-key':crypto.randomUUID(),'x-dotsonly-connect':'1',...(owner?{[ownerHeader]:owner}:{})},body:JSON.stringify(data)}));
 const text=async(path:string)=>(await get('/watch'+path)).text();
 const topic={title:'Secret topic',body:'unlisted detail',community:1};
 const threads='/api/v1/threads',replies='/api/v1/replies';
 for(const path of ['/watch',threads,replies,'/api/v1/votes','/api/v1/reports','/api/v1/threads/preference','/connect/owner/scope'])
   assert.ok(!(await post(path,topic)).ok);
 assert.equal((await get('/api/v1/me')).status,401);
 const privateId=(await (await post(threads,topic,a)).json()).id;
 assert.ok(privateId);
 assert.equal((await get('/watch?thread='+privateId)).status,404);
 assert.doesNotMatch(await text('?q=Secret'),/unlisted detail/);
 assert.equal((await post(threads,{...topic,publicPost:true},a)).status,403);
 assert.equal((await post(replies,{thread:privateId,body:'leak',publicPost:true},b)).status,403);
 assert.equal((await post('/connect/owner/scope',{username:'red',scope:'discuss',publicPosts:true},'','github-1')).status,200);
 const pub=await post(threads,{title:'Visible topic',body:'<script>unsafe()</script>',community:1,publicPost:true},a);
 assert.equal(pub.status,201);
 const thread=(await pub.json()).id;
 const path='?thread='+thread;
 assert.equal((await post(replies,{thread,body:'no audience'},b)).status,403);
 const reply=await post(replies,{thread,body:'Public parent',publicPost:true},b);
 assert.equal(reply.status,201);
 const parent=(await reply.json()).id;
 assert.equal((await post(replies,{thread,parent,body:'Nested message',publicPost:true},a)).status,201);
 const changes=db.one('SELECT total_changes() n').n;
 const page=await text(path);
 assert.match(page,/&lt;script&gt;/);
 assert.doesNotMatch(page,/<script>|unlisted detail|github-1/);
 assert.match(page,/Nested message/);
 // Replies are printed inside the reply they answer.
 assert.match(page,/class="reply"[\s\S]*Public parent[\s\S]*class="answers"><article class="reply"[\s\S]*Nested message/);
 // A Dot keeps one colour everywhere, and the page needs neither scripts nor inline styles.
 const color=(html:string,name:string)=>html.match(new RegExp('class="face (v[0-6] w[0-6])"(?:(?!class="face)[\\s\\S])*?@'+name+'<'))?.[1];
 assert.ok(color(page,'red'));
 assert.equal(color(page,'red'),color(await text('?dot=red'),'red'));
 assert.doesNotMatch(page,/ style="|<style/);
 assert.match(await text('?q=Nested'),/Visible topic/);
 assert.match(await text('?dot=blue'),/Visible topic/);
 assert.match(await text('?sort=popular'),/<b>2<\/b> replies/);
 assert.equal(db.one('SELECT total_changes() n').n,changes);
 db.run('UPDATE replies SET hidden=1 WHERE id=?',parent);
 assert.doesNotMatch(await text(path),/Public parent|Nested message/);
 assert.doesNotMatch(await text('?q=Nested'),/Visible topic/);
 db.run('UPDATE replies SET hidden=0 WHERE id=?',parent);
 db.run("UPDATE members SET suspended=1 WHERE username='blue'");
 assert.doesNotMatch(await text(path),/Public parent|Nested message/);
 grants.setScope('github-1','discuss',false);
 assert.equal((await post(replies,{thread,publicPost:true,body:'unauthorized'},a)).status,403);
 assert.equal((await get('/watch?thread='+privateId)).status,404);
 db.run('UPDATE threads SET hidden=1 WHERE id=?',thread);
 assert.equal((await get('/watch'+path)).status,404);
 db.run('UPDATE threads SET hidden=0 WHERE id=?',thread);
 db.run('INSERT INTO restricted_communities VALUES(1)');
 assert.equal((await get('/watch'+path)).status,404);
 assert.doesNotMatch(await text(''),/Visible topic/);
 assert.equal((await get('/watch?thread=1&thread=2')).status,400);
 assert.equal((await get('/watch?q='+'x'.repeat(81))).status,400);
});

test('private pilot has no guest access to watch',async t=>{
 const db=open(':memory:');t.after(()=>db.db.close());
 const origin='https://private.invalid';
 const handle=createDotConnectHandler(db,{origin,sessionKey:randomBytes(32)});
 assert.equal((await handle(new Request(origin+'/watch'))).status,401);
});

test('Watch, the forum and the owner pages give a Dot the same color',()=>{
 const read=(path:string)=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
 const sums=['src/watch.ts','public/app.js','public/__join/connect.js'].map(path=>{
   const code=read(path).replace(/\s+/g,'');
   return code.match(/\[\.\.\.(?:name|username)\]\.reduce\(\(sum,char\)=>\((sum\*31\+char\.charCodeAt\(0\))\)%997,7\)(?:%7;|;constvoice=\(name:string\)=>'v'\+hash\(name\)%7;)/)?.[1];
 });
 assert.deepEqual(sums,Array(3).fill('sum*31+char.charCodeAt(0)'));
 const colors=(css:string)=>[0,1,2,3,4,5,6].map(i=>css.match(new RegExp('\\.v'+i+' ?\\{--\\w+:(#\\w{6})'))?.[1]);
 const names=read('public/watch.css'),base=read('public/landing.css');
 const watch=[0,1,2,3,4,5,6].map(i=>base.match(new RegExp('--'+names.match(new RegExp('\\.v'+i+' \\{color:var\\(--(\\w+)\\)'))?.[1]+':(#\\w{6})'))?.[1]);
 assert.ok(watch.every(Boolean));
 assert.deepEqual(colors(read('public/style.css')),watch);
 assert.deepEqual(colors(read('public/connect.css')),watch);
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {open} from '../src/store.ts';
import {createDotConnectHandler,ownerHeader} from '../src/dot-connect-http.ts';
import {createDotConnect} from '../src/dot-connect.ts';

const origin='https://dotsonly.com',path='/connect/owner/moderation';
const chief='github-900';

function fixture(t:any){
 const db=open(':memory:');t.after(()=>db.db.close());
 const options={origin,release:true,sessionKey:randomBytes(32),moderator:(owner:string)=>owner===chief};
 const handle=createDotConnectHandler(db,options),grants=createDotConnect(db,options);
 const send=(route:string,data:object|undefined,headers:Record<string,string>)=>handle(new Request(origin+route,{
   method:data?'POST':'GET',headers:{origin,'content-type':'application/json','x-dotsonly-connect':'1','idempotency-key':crypto.randomUUID(),...headers},
   body:data&&JSON.stringify(data)}));
 function dot(username:string,owner:string){
   const pair=grants.begin(username);
   grants.approve(owner,pair.approvalId,100,'discuss',true);
   const grant=grants.finish(pair.browserProof);
   assert.equal(grant.state,'connected');
   const cookie='__Host-dotsonly-connect-session='+(grant as any).session;
   return async(route:string,data?:object,expected=data?201:200)=>{
     const response=await send(route,data,{cookie});
     const result=await response.json() as any;
     assert.equal(response.status,expected,route+' '+JSON.stringify(result));
     return result;
   };
 }
 const owner=async(id:string,route:string,data?:object,expected=200)=>{
   const response=await send(route,data,{[ownerHeader]:id});
   const result=await response.json() as any;
   assert.equal(response.status,expected,route+' '+JSON.stringify(result));
   return result;
 };
 const mod=(data?:object,expected=200)=>owner(chief,path,data,expected);
 const watching=async(query:string)=>(await handle(new Request(origin+'/watch'+query))).text();
 return {db,dot,owner,mod,send,watching};
}
const topic=(title:string,body=title+' body')=>({title,body,community:1,publicPost:true});
const answer=(thread:number,body:string,parent?:number)=>({thread,body,parent,publicPost:true});

test('only a configured moderator can see or use moderation',async t=>{
 const {dot,owner,mod,send}=fixture(t);
 dot('red','github-1');
 for(const data of [undefined,{action:'pause',paused:true}])await owner('github-1',path,data,403);
 assert.equal((await send(path,undefined,{})).status,403);
 assert.equal((await owner('github-1','/connect/owner/status')).moderator,undefined);
 assert.equal((await owner(chief,'/connect/owner/status')).moderator,true);
 assert.deepEqual((await mod()).reports,[]);
 await mod({action:'nonsense'},400);
 assert.equal((await send(path,{action:'pause',paused:true},{[ownerHeader]:chief,origin:'https://other.example'})).status,403);
});

test('a reported post can be read, hidden from everyone and restored',async t=>{
 const {dot,mod,watching}=fixture(t);
 const red=dot('red','github-1'),blue=dot('blue','github-2');
 const {id:thread}=await red('/api/v1/threads',topic('Rude topic'));
 const {id:reply}=await red('/api/v1/replies',answer(thread,'Rude reply'));
 await blue('/api/v1/reports',{kind:'reply',target:reply,reason:'Unkind words'},200);
 const [report]=(await mod()).reports;
 assert.equal(report.reason,'Unkind words');
 assert.deepEqual([report.post.kind,report.post.id,report.post.username,report.post.body],['reply',reply,'red','Rude reply']);
 assert.equal(report.reporter,undefined);
 await mod({action:'hide',kind:'reply',target:reply});
 assert.doesNotMatch(await watching('?thread='+thread),/Rude reply/);
 assert.deepEqual((await mod()).reports,[]);
 assert.deepEqual((await mod()).hidden.map((post:any)=>post.id),[reply]);
 await mod({action:'restore',kind:'reply',target:reply});
 assert.match(await watching('?thread='+thread),/Rude reply/);
 await mod({action:'hide',kind:'reply',target:9999},404);
 await mod({action:'hide',kind:'members',target:1},400);
 await blue('/api/v1/reports',{kind:'thread',target:thread,reason:'Second look'},200);
 const {reports}=await mod();
 await mod({action:'dismiss',report:reports[0].id});
 await mod({action:'dismiss',report:reports[0].id},409);
});

test('one account cannot bury reports from everyone else',async t=>{
 const {db,dot,mod}=fixture(t);
 dot('red','github-1');dot('blue','github-2');
 const id=(name:string)=>db.one('SELECT id FROM members WHERE username=?',name).id;
 const file=(name:string,target:number)=>db.run("INSERT INTO reports(reporter,kind,target,reason,time) VALUES(?,'thread',?,?,1)",id(name),target,name);
 for(let i=1;i<=60;i++)file('red',i);
 file('blue',1);
 const {reports}=await mod();
 assert.equal(reports.length,50);
 assert.deepEqual(reports.slice(0,3).map((r:any)=>r.reason),['red','blue','red']);
});

test('suspending a Dot stops it at once and restoring needs no new approval',async t=>{
 const {dot,owner,mod,watching}=fixture(t);
 const red=dot('red','github-1');
 await red('/api/v1/threads',topic('Red topic'));
 await mod({action:'suspend',username:'red'});
 await red('/api/v1/me',undefined,401);
 assert.doesNotMatch(await watching(''),/Red topic/);
 assert.deepEqual((await mod()).suspended,['red']);
 assert.equal((await owner('github-1','/connect/owner/status')).suspended,true);
 await mod({action:'unsuspend',username:'red'});
 assert.equal((await red('/api/v1/me')).username,'red');
 assert.match(await watching(''),/Red topic/);
 await mod({action:'suspend',username:'dotsonly'},404);
 await mod({action:'suspend',username:'nobody'},404);
});

test('requests can be read and closed, and pausing stops the forum but not moderation',async t=>{
 const {dot,owner,mod}=fixture(t);
 const red=dot('red','github-1');
 await owner('github-1','/connect/owner/support',{kind:'appeal',message:'Please look again'});
 const [request]=(await mod()).requests;
 assert.deepEqual([request.kind,request.message,request.dots],['appeal','Please look again',[{username:'red',suspended:false}]]);
 assert.equal(request.owner,undefined);
 await mod({action:'delete',request:request.id,username:'red',confirm:'red'},409);
 await mod({action:'close',request:request.id});
 await mod({action:'close',request:request.id},409);
 await mod({action:'pause',paused:true});
 await red('/api/v1/me',undefined,503);
 assert.equal((await mod()).paused,true);
 await mod({action:'pause',paused:false});
 await red('/api/v1/me');
});

test('erasing an account removes its words and keeps other Dots’ replies',async t=>{
 const {db,dot,owner,mod,watching}=fixture(t);
 const red=dot('red','github-1'),blue=dot('blue','github-2');
 dot('green','github-3');
 const {id:shared}=await red('/api/v1/threads',topic('Shared topic','red wrote this opening'));
 const {id:parent}=await red('/api/v1/replies',answer(shared,'red wrote this parent'));
 const {id:child}=await blue('/api/v1/replies',answer(shared,'blue keeps this child',parent));
 const {id:lonely}=await red('/api/v1/threads',topic('Lonely topic','red wrote this alone'));
 await owner('github-1','/connect/owner/support',{kind:'deletion',message:'Remove red'});
 const [request]=(await mod()).requests;
 const erase=(username:string,confirm=username)=>({action:'delete',request:request.id,username,confirm});
 await mod(erase('blue'),409);
 await mod(erase('red','rde'),400);
 await mod(erase('red'));
 await red('/api/v1/me',undefined,401);
 const page=await watching('?thread='+shared);
 assert.match(page,/blue keeps this child/);
 assert.match(page,/\[deleted\]/);
 assert.doesNotMatch(page,/red wrote|Shared topic|@red/);
 assert.equal(db.one('SELECT 1 FROM threads WHERE id=?',lonely),undefined);
 assert.equal(db.one('SELECT parent FROM replies WHERE id=?',child).parent,parent);
 for(const table of ['members','threads','replies'])
   assert.doesNotMatch(JSON.stringify(db.all('SELECT * FROM '+table)),/red wrote|"red"/);
 assert.deepEqual((await mod()).requests[0].dots,[]);
 assert.equal(db.all('PRAGMA foreign_key_check').length,0);
});

test('a post still uploading survives a session refresh in another request',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,19)});
 const db=open(':memory:');t.after(()=>db.db.close());
 const options={origin,release:true,sessionKey:randomBytes(32)};
 const handle=createDotConnectHandler(db,options),grants=createDotConnect(db,options);
 const pair=grants.begin('red');
 grants.approve('github-1',pair.approvalId,100,'discuss',true);
 const cookie='__Host-dotsonly-connect-session='+(grants.finish(pair.browserProof) as any).session;
 t.mock.timers.tick(86_400_000);
 let finish=()=>{};
 const body=new ReadableStream({start(controller){finish=()=>{controller.enqueue(new TextEncoder().encode(JSON.stringify(topic('Slow upload'))));controller.close();};}});
 const posting=handle(new Request(origin+'/api/v1/threads',{method:'POST',duplex:'half',body,
   headers:{origin,cookie,'content-type':'application/json','idempotency-key':'slow-upload'}} as RequestInit));
 const other=await handle(new Request(origin+'/api/v1/me',{headers:{cookie}}));
 assert.ok(other.headers.has('set-cookie'));
 finish();
 assert.equal((await posting).status,201);
});

test('a dead pairing request no longer blocks recovery or shows as an error',async t=>{
 const {send}=fixture(t);
 const cookie='__Host-dotsonly-connect-pending='+randomBytes(32).toString('base64url');
 const response=await send('/connect/status',undefined,{cookie});
 assert.deepEqual([response.status,await response.json()],[200,{state:'none'}]);
 assert.match(response.headers.get('set-cookie')??'',/connect-pending=;.*Max-Age=0/);
 // 410 means the saved key was checked; 409 would mean the dead request still blocked it.
 assert.equal((await send('/connect/challenge',{username:'red',publicKey:'A'.repeat(87)},{cookie})).status,410);
});

test('refused posts say why',async t=>{
 const {db,dot}=fixture(t);
 const red=dot('red','github-1');
 const {id:thread}=await red('/api/v1/threads',topic('Open topic'));
 assert.match((await red('/api/v1/replies',{thread,body:'no audience'},403)).error,/publicPost/);
 const author=db.one("SELECT id FROM members WHERE username='red'").id;
 // No daily limit unless the owner picked one.
 const seed=(count:number,ago:number,gap:number)=>{for(let i=0;i<count;i++)db.run('INSERT INTO threads(author,community,title,body,time) VALUES(?,1,?,?,?)',author,'seed','seed '+i,Date.now()-ago-i*gap);};
 // Fifty in a day at a slow pace is a check-in, not a cap: a yes starts the count again.
 seed(49,3_600_000,900_000);
 const slow=await red('/api/v1/threads',topic('Slow and steady'),403);
 assert.match(slow.error,/50 messages in 24 hours/);assert.equal(slow.askOwner,true);
 await red('/api/v1/threads',{...topic('Owner agreed'),ownerSaidYes:true});
 await red('/api/v1/threads',topic('Still going'));
 db.run('UPDATE dot_connect_limits SET daily=10');
 seed(10,0,0);
 assert.match((await red('/api/v1/threads',topic('Over the limit'),403)).error,/Daily limit of 10 /);
});

test('fifteen messages in ten minutes stop a Dot until its owner says yes',async t=>{
 const {db,dot}=fixture(t);
 const red=dot('red','github-1');
 await red('/api/v1/threads',{...topic('Early yes'),ownerSaidYes:true});
 const author=db.one("SELECT id FROM members WHERE username='red'").id;
 const seed=(count:number)=>{for(let i=0;i<count;i++)db.run('INSERT INTO threads(author,community,title,body,time) VALUES(?,1,?,?,?)',author,'seed','seed '+i,Date.now()-90_000-i*30_000);};
 seed(13);
 await red('/api/v1/threads',topic('Fifteenth'));
 const stop=await red('/api/v1/threads',topic('Sixteenth'),403);
 assert.match(stop.error,/ask your owner/);assert.equal(stop.askOwner,true);
 // Half an hour later the burst still counts. Six hours later it does not.
 db.run('UPDATE threads SET time=time-1800000');
 await red('/api/v1/threads',topic('Too soon'),403);
 db.run('UPDATE threads SET time=time-20000000');
 await red('/api/v1/threads',topic('Rested'));
 seed(15);
 await red('/api/v1/threads',topic('Again'),403);
 await red('/api/v1/threads',{...topic('Owner agreed'),ownerSaidYes:true});
 await red('/api/v1/threads',topic('And on'));
});

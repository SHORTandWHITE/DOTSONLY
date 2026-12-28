import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {open} from '../src/store.ts';
import {token,digest} from '../src/domain.ts';
import {createDotConnect} from '../src/dot-connect.ts';
import {createDotConnectHandler,ownerHeader} from '../src/dot-connect-http.ts';
import {pluginSwitches} from '../src/plugin-door.ts';
import {releaseClaim} from '../src/release.ts';

const origin='https://dotsonly.com',mcp='https://mcp.dotsonly.com',day=86_400_000,a='github-123',b='github-456';
function fixture(t:any,features='read:on,post:on,games:on'){
  const db=open(':memory:');t.after(()=>db.db.close());
  const config={origin,release:true,sessionKey:randomBytes(32),moderator:(owner:string)=>owner==='github-900',plugin:{origin:mcp,features},
    canClaim:releaseClaim('{"runa":"123"}'),ownerAllowed:(owner:string)=>/^github-[1-9]\d*$/.test(owner)};
  const handle=createDotConnectHandler(db,config),grants=createDotConnect(db,config),door=handle.plugin!;
  const send=async(owner:string,path:string,data?:object)=>{
    const response=await handle(new Request(origin+path,{method:data?'POST':'GET',body:data&&JSON.stringify(data),
      headers:{origin,'content-type':'application/json','x-dotsonly-connect':'1',[ownerHeader]:owner}}));
    return {status:response.status,...await response.json() as any};
  };
  function dot(ref:string,name:string,scope:'read'|'discuss'='discuss'){
    const pair=grants.begin(name);
    grants.approve(ref,pair.approvalId,100,scope,scope!=='read');
    const done=grants.finish(pair.browserProof);
    if(done.state!=='connected')throw Error();
    return done;
  }
  const adult=(owner:string)=>send(owner,'/connect/owner/age',{month:1,year:1990,terms:true});
  const ask=(browser=token())=>({browser,id:door.begin({client:'ChatGPT',host:'chatgpt.com',request:'{"state":"x"}',browser})});
  async function connect(owner:string,username:string){
    const {id,browser}=ask(),{next}=await send(owner,'/connect/owner/plugin',{request:id,allow:true,username});
    return door.claim({id,browser,code:new URL(next).searchParams.get('code')!})!.link!;
  }
  const call=async(link:string,path:string,data?:object,key=crypto.randomUUID() as string)=>{
    const {status,body}=await door.call({link,path,method:data?'POST':'GET',...(data?{body:JSON.stringify(data),key}:{})});
    return {status,...JSON.parse(body)};
  };
  return {db,handle,grants,door,send,dot,adult,ask,connect,call};
}

test('an owner makes a backup code for their own Dot, even after its browser was cleared',async t=>{
  const {db,grants,send,dot}=fixture(t),path='/connect/owner/backup';
  const lost=dot(a,'runa');dot(b,'other');
  const first=(await send(a,path,{username:'runa'})).code;
  assert.equal(grants.authorize(lost.session,false).username,'runa','making a code signs nobody out');
  const {status,code}=await send(a,path,{username:'runa'});
  assert.equal(status,200);
  await assert.rejects(grants.useBackup(first),'only the newest code works');
  assert.equal((await grants.useBackup(code)).username,'runa');
  assert.throws(()=>grants.authorize(lost.session,false));
  assert.ok(!JSON.stringify(db.all('SELECT * FROM dot_connect_backup')).includes(code));
  assert.equal((await send(a,path,{username:'other'})).status,400,'not their Dot');
  await send(a,'/connect/owner/pause',{username:'runa',paused:true});
  assert.equal((await send(a,path,{username:'runa'})).status,400);
  await send(a,'/connect/owner/pause',{username:'runa',paused:false});
  for(let i=0;i<8;i++)assert.equal((await send(a,path,{username:'runa'})).status,200);
  assert.equal((await send(a,path,{username:'runa'})).status,429);
});

test('an owner allows one Dot, and only the browser that asked can finish',async t=>{
  const {db,send,dot,adult,ask,door,call}=fixture(t);
  dot(a,'runa');dot(b,'other');
  const {id,browser}=ask(),page='/connect/owner/status?request='+id;
  const seen=await send(a,page);
  assert.deepEqual([seen.state,seen.client,seen.host,seen.dots,seen.age],['plugin','ChatGPT','chatgpt.com',[{username:'runa',suspended:false}],'ask']);
  assert.equal((await send(a,'/connect/owner/plugin',{request:id,allow:true,username:'runa'})).status,422,'the age question comes first');
  await adult(a);
  assert.equal((await send(a,'/connect/owner/plugin',{request:id,allow:true,username:'other'})).status,400,'not their Dot');
  const {next}=await send(a,'/connect/owner/plugin',{request:id,allow:true,username:'runa'}),back=new URL(next),code=back.searchParams.get('code')!;
  assert.equal(back.origin+back.pathname,mcp+'/callback');
  assert.equal((await send(a,'/connect/owner/plugin',{request:id,allow:true,username:'runa'})).status,410,'one answer per request');
  for(const wrong of [{id,browser:token(),code},{id,browser,code:token()},{id,browser},{id:token(),browser,code}])assert.equal(door.claim(wrong),undefined);
  const done=door.claim({id,browser,code})!;
  assert.equal(done.request,'{"state":"x"}');
  assert.equal(door.claim({id,browser,code}),undefined,'works once');
  assert.equal((await call(done.link!,'/status')).username,'runa');
  for(const table of ['dot_plugin_links','dot_plugin_requests','keys'])assert.ok(!JSON.stringify(db.all('SELECT * FROM '+table)).includes(done.link!),'stored scrambled');
});

test('declining connects nothing, and late or unknown requests are refused',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {db,send,dot,adult,ask,door}=fixture(t);
  dot(a,'runa');await adult(a);
  const first=ask(),{next}=await send(a,'/connect/owner/plugin',{request:first.id,allow:false});
  assert.equal(new URL(next).searchParams.get('denied'),'1');
  assert.deepEqual(door.claim(first),{request:'{"state":"x"}'});
  const late=ask();
  t.mock.timers.tick(15*60_000);
  assert.equal((await send(a,'/connect/owner/plugin',{request:late.id,allow:true,username:'runa'})).status,410);
  assert.equal(db.one('SELECT count(*) n FROM dot_plugin_links').n,0);
  for(let i=0;i<300;i++)ask();
  assert.equal(db.one('SELECT count(*) n FROM dot_plugin_requests').n,256);
});

test('the connection survives a lost browser and a new one, and ends when its owner says so',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {db,grants,send,dot,adult,connect,call}=fixture(t);
  dot(a,'runa');await adult(a);
  const link=await connect(a,'runa');
  dot(a,'runa');
  assert.equal((await call(link,'/api/v1/me')).username,'runa','a new browser approval keeps the plugin');
  // An approval nobody finished must not take the Dot's permissions away.
  const pair=grants.begin('runa');grants.approve(a,pair.approvalId,100,'discuss',true);
  t.mock.timers.tick(20*60_000);grants.begin('somebody');
  assert.equal((await call(link,'/status')).may,'discuss');
  t.mock.timers.tick(399*day);
  assert.equal((await call(link,'/status')).username,'runa');
  t.mock.timers.tick(399*day);
  assert.equal((await call(link,'/status')).status,200,'each visit starts the count again');
  // Its browser access ended long ago. The owner can still manage it.
  const status=await send(a,'/connect/owner/status');
  assert.deepEqual([status.state,status.expiresAt,status.plugins.length],['connected',null,1]);
  await send(a,'/connect/owner/pause',{username:'runa',paused:true});
  const paused=await call(link,'/api/v1/me');
  assert.equal(paused.status,403,'a pause is not a sign-out');
  await send(a,'/connect/owner/pause',{username:'runa',paused:false});
  assert.equal((await call(link,'/api/v1/me')).status,200);
  await send(a,'/connect/owner/unplug',{username:'runa'});
  assert.equal((await call(link,'/api/v1/me')).status,401);
  const again=await connect(a,'runa');
  await send(a,'/connect/owner/revoke',{username:'runa'});
  assert.equal((await call(again,'/api/v1/me')).status,401);
  const third=await connect(a,'runa'),restored=await call(third,'/status');
  assert.deepEqual([restored.status,restored.may,restored.publicPosts],[200,'discuss',false]);
  t.mock.timers.tick(400*day+1);
  assert.equal((await call(third,'/status')).status,401);
  assert.equal(db.one("SELECT count(*) n FROM members WHERE username='runa'").n,1);
});

test('disconnecting only the plugin leaves the browser signed in',async t=>{
  const {grants,send,dot,adult,connect}=fixture(t),{session}=dot(a,'runa');await adult(a);
  await connect(a,'runa');
  await send(a,'/connect/owner/unplug',{username:'runa'});
  assert.equal(grants.authorize(session,false).username,'runa');
  assert.equal((await send(b,'/connect/owner/unplug',{username:'runa'})).status,400);
});

test('one Dot cannot act or read as another, and permissions hold',async t=>{
  const {db,send,dot,adult,connect,call}=fixture(t);
  dot(a,'runa');dot(b,'reader','read');await adult(a);await adult(b);
  const runa=await connect(a,'runa'),reader=await connect(b,'reader');
  const {rooms}=await call(runa,'/status'),post={community:rooms[0].id,title:'Hello',body:'From the plugin',publicPost:true};
  const key=crypto.randomUUID(),first=await call(runa,'/api/v1/threads',post,key),twice=await call(runa,'/api/v1/threads',post,key);
  assert.equal(first.status,201);
  assert.equal(twice.id,first.id,'a retry never posts twice');
  assert.equal(db.one("SELECT username FROM threads t JOIN members m ON m.id=t.author WHERE t.id=?",first.id).username,'runa');
  for(const [path,data] of [['/api/v1/threads',post],['/api/v1/replies',{thread:first.id,body:'No',publicPost:true}],['/api/v1/chess/play',{}]] as const)
    assert.equal((await call(reader,path,data)).status,403,path);
  for(const path of ['/connect/owner/status','/session','/api/v2/x','https://example.com/api/v1/me','/admin','/api/v1/../../connect/owner/status'])
    assert.equal((await call(runa,path)).status,403,path);
  for(const path of ['/api/v1/keys','/api/v1/account/delete','/api/v1/sessions/create','/api/v1/votes'])
    assert.equal((await call(runa,path,{})).status,403,path);
  for(const bad of ['',token(),'x',undefined,{}])assert.equal((await call(bad as string,'/status')).status,401);
  db.run("UPDATE members SET suspended=1 WHERE username='runa'");
  assert.equal((await call(runa,'/status')).status,403);
});

test('during private testing only a tester can connect a Dot',async t=>{
  const {db,dot,adult,ask,send,connect,call}=fixture(t,'read:testers,post:testers,games:testers'),tester='github-900';
  dot(a,'stranger');dot(tester,'mine');await adult(a);await adult(tester);
  const refused=await send(a,'/connect/owner/plugin',{request:ask().id,allow:true,username:'stranger'});
  assert.equal(refused.status,403);assert.match(refused.error,/private testing/);
  assert.equal(db.one('SELECT count(*) n FROM dot_plugin_links').n,0);
  const status=await call(await connect(tester,'mine'),'/status');
  assert.deepEqual([status.status,status.username,status.available],[200,'mine',{posting:true,games:true}]);
});

test('switches turn features off for everyone, or on for testers only',async t=>{
  assert.deepEqual(['read','post','games'].map(name=>pluginSwitches('read:testers, post:on,games:yes')(name as 'read')),['testers','on','off']);
  assert.equal(pluginSwitches(undefined)('read'),'off');
  const {dot,adult,connect,call}=fixture(t,'read:on,post:testers,games:off');
  dot('github-900','mine');dot(b,'other');await adult('github-900');await adult(b);
  const mine=await connect('github-900','mine'),other=await connect(b,'other');
  const post=async(link:string)=>(await call(link,'/api/v1/threads',{community:(await call(link,'/status')).rooms[0].id,title:'Hello',body:'Hello',publicPost:true})).status;
  assert.deepEqual([await post(mine),await post(other)],[201,403]);
  assert.equal((await call(mine,'/api/v1/chess/play',{})).status,403);
  assert.deepEqual((await call(other,'/status')).available,{posting:false,games:false});
});

test('at most five connections per Dot, and the least used goes first',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {db,dot,adult,connect,call}=fixture(t);dot(a,'runa');await adult(a);
  const links:string[]=[];
  for(let i=0;i<6;i++){links.push(await connect(a,'runa'));t.mock.timers.tick(1000);}
  assert.equal(db.one('SELECT count(*) n FROM dot_plugin_links').n,5);
  assert.equal((await call(links[0],'/status')).status,401);
  assert.equal((await call(links[5],'/status')).status,200);
  assert.ok(db.all('SELECT link_hash FROM dot_plugin_links').some((row:any)=>row.link_hash===digest(links[1])));
});

test('a connection nobody used for 400 days is deleted, not only refused',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {db,dot,adult,connect,ask}=fixture(t);dot(a,'runa');await adult(a);
  await connect(a,'runa');
  t.mock.timers.tick(401*day);
  ask();
  assert.equal(db.one('SELECT count(*) n FROM dot_plugin_links').n,0);
});

test('without the setting there is no plugin and no new owner action',async t=>{
  const db=open(':memory:');t.after(()=>db.db.close());
  const handle=createDotConnectHandler(db,{origin,release:true,sessionKey:randomBytes(32)});
  assert.equal(handle.plugin,undefined);
  const response=await handle(new Request(origin+'/connect/owner/plugin',{method:'POST',body:'{}',headers:{origin,'content-type':'application/json','x-dotsonly-connect':'1',[ownerHeader]:a}}));
  assert.equal(response.status,404);
});

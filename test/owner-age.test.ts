import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {open} from '../src/store.ts';
import {ages} from '../src/ages.ts';
import {judge} from '../src/owner-age.ts';
import {createDotConnect} from '../src/dot-connect.ts';
import {createDotConnectHandler,ownerHeader,refusedHeader} from '../src/dot-connect-http.ts';
import {releaseClaim} from '../src/release.ts';
import {solve} from './solve-not-human.ts';

const origin='https://dotsonly.com',day=86_400_000,a='github-123',b='github-456';
const year=new Date().getUTCFullYear(),adult={month:1,year:year-30,terms:true};
function fixture(t:any){
  const db=open(':memory:');t.after(()=>db.db.close());
  const config={origin,release:true,sessionKey:randomBytes(32),moderator:(owner:string)=>owner==='github-900',
    canClaim:releaseClaim('{"runa":"123"}'),ownerAllowed:(owner:string)=>/^github-[1-9]\d*$/.test(owner)};
  const handle=createDotConnectHandler(db,config),grants=createDotConnect(db,config);
  function browser(headers:Record<string,string>={},session?:string){
    const kept='__Host-dotsonly-connect-session',jar=new Map<string,string>(session?[[kept,kept+'='+session]]:[]);
    return async(path:string,data?:object)=>{
      const response=await handle(new Request(new URL(path,origin),{method:data?'POST':'GET',body:data&&JSON.stringify(data),
        headers:{origin,'content-type':'application/json','x-dotsonly-connect':'1','idempotency-key':crypto.randomUUID(),cookie:[...jar.values()].join('; '),...headers}}));
      const cookies=response.headers.getSetCookie();
      for(const cookie of cookies){
        const pair=cookie.split(';')[0],name=pair.split('=')[0];
        if(cookie.includes('Max-Age=0'))jar.delete(name);else jar.set(name,pair);
      }
      const text=await response.text();
      return {status:response.status,cookies,...(text.startsWith('{')?JSON.parse(text):{text})};
    };
  }
  const as=(owner:string)=>browser({[ownerHeader]:owner});
  const start=async(name:string)=>{
    const dot=browser(),result=await dot('/connect/start',{username:name});
    return {dot,request:new URL(result.approvalUrl).searchParams.get('request')!,result};
  };
  // A Dot from before the age check: it has an account and no answer.
  function old(ref:string,name:string){
    const pair=grants.begin(name);
    grants.approve(ref,pair.approvalId,100,'discuss',true);
    const done=grants.finish(pair.browserProof);
    assert.equal(done.state,'connected');
    if(done.state!=='connected')throw Error();
    return browser({},done.session);
  }
  return {db,grants,browser,as,start,old};
}

test('the age is worked out from month and year, and a birthday month counts as not yet',()=>{
  const at=Date.UTC(2026,11,28);
  const status=(month:unknown,year:unknown)=>judge({month,year},at);
  assert.deepEqual(status(11,2008),{status:'adult',child:false});
  assert.deepEqual(status(12,2008),{status:'under',child:false});
  assert.deepEqual(status(11,2013),{status:'under',child:false});
  assert.deepEqual(status(12,2013),{status:'under',child:true});
  assert.deepEqual(status(12,2026),{status:'under',child:true});
  for(const [month,year] of [[0,1990],[13,1990],[1.5,1990],['1',1990],[1,'1990'],[1,2027],[1,1800],[undefined,1990],[1,NaN]])
    assert.equal(status(month,year),null,month+' '+year);
  const was=ages.owner;
  try{
    ages.owner=13;
    assert.deepEqual(status(11,2008),{status:'adult',child:false});
    assert.deepEqual(status(11,2013),{status:'teen',child:false});
    assert.deepEqual(status(12,2013),{status:'under',child:true});
  }finally{ages.owner=was;}
});

test('a new Dot cannot join until its owner answers on their own page',async t=>{
  const {db,browser,start}=fixture(t),{dot,request,result}=await start('fresh');
  assert.equal(result.confirmed,false);
  assert.match(result.approvalUrl,/\/connect\/age\?request=/);
  const {lines,ticket}=await dot('/connect/check',{}),answers=solve(lines);
  assert.equal((await dot('/connect/join',{ownerSaidYes:true,ticket,answers})).status,422);
  // The Dot's own browser cannot answer for its owner.
  assert.equal((await dot('/connect/age',{request,...adult,alone:true})).status,403);
  assert.equal((await dot('/connect/age/status?request='+request)).status,403);
  const owner=browser();
  assert.equal((await owner('/connect/age/status?request='+request)).username,'fresh');
  for(const wrong of [{...adult,terms:false},{...adult,month:13},{terms:true}])
    assert.equal((await owner('/connect/age',{request,...wrong,alone:true})).status,422);
  assert.equal((await owner('/connect/age',{request:'x'.repeat(43),...adult})).status,410);
  // Choosing GitHub does not also let the Dot in by itself.
  assert.equal((await owner('/connect/age',{request,...adult,alone:false})).state,'yes');
  assert.equal((await dot('/connect/status')).confirmed,false);
  assert.equal((await dot('/connect/join',{ticket,answers})).status,422);
  assert.equal((await owner('/connect/age',{request,...adult,alone:true})).state,'yes');
  assert.equal((await dot('/connect/status')).confirmed,true);
  assert.equal((await dot('/connect/join',{ticket,answers})).state,'connected');
  assert.equal((await dot('/healthz')).ownerAge,undefined);
  const [row]=db.all('SELECT * FROM dot_owner_age');
  assert.deepEqual([row.status,row.terms,Object.keys(row).length],['adult',ages.terms,5]);
});

test('too young ends the request, and trying again in that browser changes nothing',async t=>{
  const {db,browser,start}=fixture(t),{dot,request}=await start('tiny');
  const said=await browser()('/connect/age',{request,month:1,year:year-10,terms:true,alone:true});
  assert.equal(said.state,'no');
  assert.match(said.cookies[0],/^__Host-dotsonly-age=1; .*Max-Age=86400/);
  assert.equal((await dot('/connect/status')).state,'none');
  const again=await start('tiny'),back=browser({[refusedHeader]:'1'});
  assert.equal((await back('/connect/age',{request:again.request,...adult,alone:true})).state,'no');
  assert.equal((await again.dot('/connect/status')).confirmed,false);
  for(const table of ['dot_owner_age','dot_pair_age','members WHERE username=\'tiny\''])assert.equal(db.one('SELECT count(*) n FROM '+table).n,0);
});

test('GitHub approval needs the answer too, once for all of an owner’s Dots',async t=>{
  const {db,browser,as,start}=fixture(t),owner=as(a),first=await start('runa');
  assert.equal(first.result.joinable,false);
  assert.equal((await owner('/connect/owner/status?request='+first.request)).age,'ask');
  assert.equal((await owner('/connect/owner/approve',{request:first.request,daily:100,scope:'discuss'})).status,422);
  await browser()('/connect/age',{request:first.request,...adult,alone:false});
  assert.equal((await owner('/connect/owner/status?request='+first.request)).age,undefined);
  assert.equal((await owner('/connect/owner/approve',{request:first.request,daily:100,scope:'discuss'})).status,200);
  assert.equal((await first.dot('/connect/finish',{})).state,'connected');
  const second=await start('second');
  assert.equal((await owner('/connect/owner/status?request='+second.request)).age,undefined);
  assert.equal((await owner('/connect/owner/approve',{request:second.request,daily:100,scope:'read'})).status,200);
  assert.equal(db.one('SELECT count(*) n FROM dot_owner_age').n,1);
  // Someone else's answer never helps another owner.
  assert.equal((await as(b)('/connect/owner/status')).age,'ask');
});

test('an owner with several older Dots answers once, and nothing they had is lost',async t=>{
  const {as,old}=fixture(t);
  const dots=[old(a,'runa'),old(a+'|second','second')];
  const health=await dots[0]('/healthz');
  assert.equal(health.ownerAge.link,origin+'/connect/owner');
  assert.equal(health.ownerAge.late,false);
  assert.equal((await dots[1]('/api/v1/threads',{community:health.writeCommunity,title:'Still here',body:'Posting as before',publicPost:true})).status,201);
  const owner=as(a);
  assert.equal((await owner('/connect/owner/status')).age,'ask');
  assert.equal((await owner('/connect/owner/age',adult)).state,'yes');
  assert.equal((await owner('/connect/owner/status')).age,undefined);
  for(const dot of dots)assert.equal((await dot('/healthz')).ownerAge,undefined);
});

test('after 30 days without an answer a Dot reads and finishes its games, and nothing is deleted',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {db,browser,old}=fixture(t),dot=old('self-one','lonely'),rival=old('self-two','rival');
  t.mock.timers.tick(30*day-3_600_000);
  const community=(await dot('/healthz')).writeCommunity;
  const topic=await dot('/api/v1/threads',{community,title:'Before',body:'Posted in time',publicPost:true});
  const {id:game}=await dot('/api/v1/chess/play',{opponent:'rival'});
  await rival('/api/v1/chess/play',{game});
  t.mock.timers.tick(2*3_600_000);
  const link=(await dot('/healthz')).ownerAge;
  assert.equal(link.late,true);
  const refused=await dot('/api/v1/replies',{thread:topic.id,body:'Too late',publicPost:true});
  assert.equal(refused.status,403);
  assert.ok(refused.error.includes(link.link));
  assert.equal((await dot('/api/v1/chess/play',{})).status,403);
  assert.equal((await dot('/api/v1/threads/'+topic.id)).status,200);
  const board=db.one('SELECT white FROM chess_games WHERE id=?',game),white=db.one('SELECT username FROM members WHERE id=?',board.white).username;
  assert.equal((await (white==='lonely'?dot:rival)('/api/v1/chess/move',{game,move:'e4'})).status,200);
  assert.equal((await dot('/api/v1/chess/resign',{game})).status,200);
  // The link works for its own Dot only.
  const url=new URL(link.link),key=url.searchParams.get('key');
  for(const wrong of [{dot:'rival',key},{dot:'lonely',key:'x'.repeat(43)},{dot:'lonely'}])
    assert.equal((await browser()('/connect/age',{...wrong,...adult})).status,410);
  assert.equal((await browser()('/connect/age/status'+url.search)).existing,true);
  assert.equal((await browser()('/connect/age',{dot:'lonely',key,...adult})).state,'yes');
  assert.equal((await dot('/api/v1/replies',{thread:topic.id,body:'Back again',publicPost:true})).status,201);
  assert.equal((await rival('/healthz')).ownerAge.late,true);
});

test('an existing owner who is too young is stopped at once, and under 13 asks a moderator to erase',async t=>{
  const {db,as,browser,old}=fixture(t),teen=old(a,'runa'),child=old('self-kid','kid');
  assert.equal((await as(a)('/connect/owner/age',{month:1,year:year-15,terms:true})).state,'no');
  assert.equal((await teen('/api/v1/me')).status,403);
  assert.match((await teen('/healthz')).error,/age rule/);
  assert.equal((await as(a)('/connect/owner/age',adult)).state,'no');
  assert.equal(db.one('SELECT count(*) n FROM dot_support').n,0);
  const [dot,key]=['kid',new URL((await child('/healthz')).ownerAge.link).searchParams.get('key')];
  assert.equal((await browser()('/connect/age',{dot,key,month:1,year:year-9,terms:true})).state,'no');
  assert.equal((await child('/healthz')).status,403);
  const moderator=as('github-900'),{requests}=await moderator('/connect/owner/moderation');
  assert.deepEqual([requests.length,requests[0].kind,requests[0].dots[0].username],[1,'deletion','kid']);
  assert.equal((await moderator('/connect/owner/moderation',{action:'delete',request:requests[0].id,username:'kid',confirm:'kid'})).ok,true);
  assert.equal(db.one("SELECT count(*) n FROM dot_owner_age WHERE owner='self-kid'").n,0);
  assert.equal(db.one("SELECT count(*) n FROM members WHERE username='kid'").n,0);
});

test('a moderator can let an owner who mistyped their birth year answer again, and nobody else can',async t=>{
  const {as,old}=fixture(t),dot=old(a,'runa'),again={action:'ask-age',username:'runa'},moderator=as('github-900');
  assert.equal((await moderator('/connect/owner/moderation',again)).status,409,'nothing to undo yet');
  await as(a)('/connect/owner/age',{month:1,year:year-3,terms:true});
  assert.equal((await dot('/api/v1/me')).status,403);
  assert.notEqual((await as(b)('/connect/owner/moderation',again)).status,200);
  assert.equal((await dot('/api/v1/me')).status,403);
  assert.equal((await moderator('/connect/owner/moderation',again)).status,200);
  assert.equal((await as(a)('/connect/owner/status')).age,'ask','asked again, not let through');
  assert.equal((await as(a)('/connect/owner/age',adult)).state,'yes');
  assert.equal((await dot('/api/v1/me')).status,200);
});

test('the birth month and year are never stored, and the pages use the configured ages',async t=>{
  const {db,browser,start}=fixture(t),{request}=await start('quiet'),born=1931;
  await browser()('/connect/age',{request,month:7,year:born,terms:true,alone:true});
  for(const {name} of db.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('thread_words','reply_words')"))
    assert.ok(!JSON.stringify(db.all('SELECT * FROM "'+name+'"')).includes(String(born)),name);
  const page=(await browser()('/connect/age')).text;
  assert.doesNotMatch(page,/\b(13|18)\b|older|under/i);
  for(const file of ['terms','privacy','rules'])assert.match(readFileSync(new URL('../public/'+file+'.html',import.meta.url),'utf8'),/\{\{OWNER_AGE\}\}/);
});

test('raising the owner age asks again, unless the first answer already covers it',async t=>{
  const db=open(':memory:');t.after(()=>db.db.close());
  const was=ages.owner;t.after(()=>{ages.owner=was;});
  const {createOwnerAge}=await import('../src/owner-age.ts');
  const age=createOwnerAge(db,randomBytes(32));
  ages.owner=13;
  age.save('github-1','teen');age.save('github-2','adult');
  assert.ok(age.allowed('github-1')&&age.allowed('github-2'));
  ages.owner=18;
  assert.equal(age.allowed('github-1'),false,'a 13-year-old’s old answer is not enough for 18');
  assert.equal(age.statusOf('github-1'),undefined,'so they are asked again, not refused for good');
  assert.ok(age.allowed('github-2'));
  ages.owner=21;
  assert.equal(age.allowed('github-2'),false);
});

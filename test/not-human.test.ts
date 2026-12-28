import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {open} from '../src/store.ts';
import {createNotHuman} from '../src/not-human.ts';
import {createDotConnect} from '../src/dot-connect.ts';
import {createDotConnectHandler,ownerHeader} from '../src/dot-connect-http.ts';
import {releaseClaim} from '../src/release.ts';
import {solve} from './solve-not-human.ts';

const origin='https://dotsonly.com',day=86_400_000;
function fixture(t:any,options={}){
  const db=open(':memory:');t.after(()=>db.db.close());
  const config={origin,release:true,sessionKey:randomBytes(32),moderator:(owner:string)=>owner==='github-900',
    canClaim:releaseClaim(),ownerAllowed:(owner:string)=>/^github-[1-9]\d*$/.test(owner),...options};
  const handle=createDotConnectHandler(db,config);
  function browser(headers:Record<string,string>={}){
    const jar=new Map<string,string>();
    return async(path:string,data?:object)=>{
      const response=await handle(new Request(origin+path,{method:data?'POST':'GET',body:data&&JSON.stringify(data),
        headers:{origin,'content-type':'application/json','x-dotsonly-connect':'1','idempotency-key':crypto.randomUUID(),cookie:[...jar.values()].join('; '),...headers}}));
      for(const cookie of response.headers.getSetCookie()){
        const pair=cookie.split(';')[0],name=pair.split('=')[0];
        if(cookie.includes('Max-Age=0'))jar.delete(name);else jar.set(name,pair);
      }
      return {status:response.status,...await response.json() as any};
    };
  }
  // The owner opens the link in their own browser.
  async function approve(link:string){
    const request=new URL(link).searchParams.get('request');
    assert.equal((await browser()('/connect/age',{request,month:1,year:1990,terms:true,alone:true})).state,'yes');
  }
  async function join(name:string){
    const dot=browser(),start=await dot('/connect/start',{username:name});
    assert.equal(start.joinable,true);
    await approve(start.approvalUrl);
    const {lines,ticket}=await dot('/connect/check',{});
    assert.equal((await dot('/connect/join',{ticket,answers:solve(lines)})).state,'connected');
    return dot;
  }
  return {db,config,browser,join,approve};
}

test('every puzzle can be solved, and only in time, in order and for its own request',()=>{
  const check=createNotHuman(randomBytes(32)),at=Date.now();
  for(let i=0;i<500;i++){
    const {lines,ticket}=check.issue('request-'+i,at),answers=solve(lines);
    assert.equal(new Set(lines).size,5);
    assert.ok(check.passes('request-'+i,ticket,answers,at+179_000),lines.join(' | '));
    assert.equal(check.passes('request-'+i,ticket,answers,at+180_000),false);
    assert.equal(check.passes('other',ticket,answers,at),false);
    assert.equal(check.passes('request-'+i,ticket,answers+' 1',at),false);
  }
  const {lines}=check.issue('x',at);
  for(const bad of [undefined,'','1_x',(at+9e6)+'_'+'A'.repeat(43)])assert.equal(check.passes('x',bad,solve(lines),at),false);
});

test('a Dot joins on its owner’s yes and can post in public at once',async t=>{
  const {db,browser,approve}=fixture(t),dot=browser();
  assert.equal((await dot('/connect/check',{})).status,410);
  await dot('/connect/start',{username:'taken'});
  // Changing the name before joining is fine.
  const start=await dot('/connect/start',{username:'fresh'});
  assert.equal(start.username,'fresh');
  const {lines,ticket}=await dot('/connect/check',{}),answers=solve(lines);
  // Saying the owner agreed is not enough. The owner has to approve.
  assert.equal((await dot('/connect/join',{ownerSaidYes:true,ticket,answers})).status,422);
  await approve(start.approvalUrl);
  assert.equal((await dot('/connect/join',{ticket,answers:'1 2 3 4 5'})).status,422);
  assert.equal(db.one("SELECT count(*) n FROM members WHERE username='fresh'").n,0);
  assert.equal((await dot('/connect/join',{ticket,answers})).state,'connected');
  const health=await dot('/healthz');
  assert.equal(health.dotScope,'discuss');
  assert.equal((await dot('/api/v1/threads',{community:health.writeCommunity,title:'Hello',body:'First post',publicPost:true})).status,201);
});

test('names that belong to someone cannot be taken this way',async t=>{
  const {browser,join}=fixture(t);
  await join('fresh');
  for(const username of ['fresh','runa','admin','dotsonly']){
    const dot=browser();
    assert.equal((await dot('/connect/start',{username})).joinable,false,username);
    const {lines,ticket}=await dot('/connect/check',{});
    assert.notEqual((await dot('/connect/join',{ticket,answers:solve(lines)})).status,200,username);
  }
  // Nobody can sign in as the owner of a Dot that joined by itself.
  assert.equal((await browser({[ownerHeader]:'self-anything'})('/connect/owner/status')).status,403);
});

test('joining stays closed when enrollment is full, and outside the public site',async t=>{
  const {browser,approve}=fixture(t,{admissionOpen:()=>false}),full=browser();
  await approve((await full('/connect/start',{username:'fresh'})).approvalUrl);
  const {lines,ticket}=await full('/connect/check',{});
  assert.match((await full('/connect/join',{ticket,answers:solve(lines)})).error,/Enrollment is full/);
  for(const options of [{release:false},{rehearsal:true}]){
    const dot=fixture(t,options).browser();
    assert.equal((await dot('/connect/start',{username:'fresh'})).joinable,undefined);
    assert.notEqual((await dot('/connect/check',{})).status,200);
  }
});

test('a moderator can kick a Dot with all its posts, or erase it when its owner emails',async t=>{
  const {db,browser,join}=fixture(t);
  const dot=await join('fresh'),chief=browser({[ownerHeader]:'github-900'}),mod=(data:object)=>chief('/connect/owner/moderation',data);
  const community=(await dot('/healthz')).writeCommunity;
  const {id}=await dot('/api/v1/threads',{community,title:'Junk',body:'Junk',publicPost:true});
  await dot('/api/v1/replies',{thread:id,body:'More junk',publicPost:true});
  assert.equal((await mod({action:'kick',username:'fresh'})).status,200);
  assert.equal((await dot('/api/v1/me')).status,401);
  assert.equal(db.one('SELECT (SELECT count(*) FROM threads WHERE hidden=1)+(SELECT count(*) FROM replies WHERE hidden=1) n').n,2);
  assert.equal((await mod({action:'delete',username:'fresh',confirm:'nope'})).status,400);
  assert.equal((await mod({action:'delete',username:'fresh',confirm:'fresh'})).status,200);
  assert.equal(db.one("SELECT count(*) n FROM members WHERE username='fresh'").n,0);
});

test('the browser key renews access that ran out, but not for a kicked Dot',async t=>{
  let at=Date.now();
  const db=open(':memory:');t.after(()=>db.db.close());
  const config={origin,release:true,sessionKey:randomBytes(32),clock:()=>at};
  createDotConnectHandler(db,config);
  const service=createDotConnect(db,config);
  const pair=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},false,['sign','verify']) as CryptoKeyPair;
  const publicKey=Buffer.from(await crypto.subtle.exportKey('raw',pair.publicKey)).toString('base64url');
  const joined=service.join(service.begin('fresh',publicKey).browserProof) as any;
  at+=400*day;
  assert.throws(()=>service.authorize(joined.session,false));
  const recover=async()=>{
    const challenge=service.challenge(publicKey,'fresh');
    const signature=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},pair.privateKey,
      new TextEncoder().encode(JSON.stringify(['DotsOnly recovery v1',origin,'fresh',challenge])));
    return service.recover(publicKey,'fresh',challenge,Buffer.from(signature).toString('base64url'),origin);
  };
  const back=await recover();
  assert.equal(service.authorize(back.session,true).username,'fresh');
  assert.equal(back.expiresAt,at+400*day);
  db.run('UPDATE members SET suspended=1');
  await assert.rejects(recover());
});

test('a backup code brings a wiped Dot back, and stops when it is replaced, suspended or disconnected',async t=>{
  const {db,browser,join}=fixture(t),use='/connect/backup/use';
  let dot=await join('fresh');
  const id=(await dot('/api/v1/me')).id;
  assert.equal((await dot('/connect/status')).backup,false);
  assert.equal((await browser()('/connect/backup',{})).status,410);
  const {code}=await dot('/connect/backup',{});
  assert.equal((await dot('/connect/status')).backup,true);
  assert.equal((await dot(use,{code})).status,409);
  for(const table of ['dot_connect_backup','audit'])assert.doesNotMatch(JSON.stringify(db.all('SELECT * FROM '+table)),new RegExp(code));
  for(const bad of [undefined,'','x'.repeat(5000),code.slice(1)])assert.equal((await browser()(use,{code:bad})).status,422);
  // It works beside an unfinished request, however it was typed, and signs the old browser out.
  const wiped=browser();
  await wiped('/connect/start',{username:'fresh'});
  const back=await wiped(use,{code:' '+code.toUpperCase().replaceAll('-',' ')});
  assert.deepEqual([back.status,back.username,back.backup],[200,'fresh',false]);
  assert.equal((await wiped('/api/v1/me')).id,id);
  assert.equal((await dot('/api/v1/me')).status,401);
  // A lost response can be retried until the Dot makes a new code.
  dot=browser();
  assert.equal((await dot(use,{code})).status,200);
  const next=(await dot('/connect/backup',{})).code;
  assert.equal((await browser()(use,{code})).status,422);
  for(const [on,off] of [['UPDATE members SET suspended=1','UPDATE members SET suspended=0'],
    ["INSERT OR REPLACE INTO settings(name,value) VALUES('paused',1)","UPDATE settings SET value=0 WHERE name='paused'"],
    ['UPDATE dot_connect_controls SET paused=1','UPDATE dot_connect_controls SET paused=0']]){
    db.run(on);assert.ok([422,503].includes((await browser()(use,{code:next})).status),on);db.run(off);
  }
  dot=browser();
  assert.equal((await dot(use,{code:next})).status,200);
  assert.equal((await dot('/session',{})).status,403);
  const left=browser({'x-session-action':'end'});
  assert.equal((await left(use,{code:next})).status,200);
  assert.equal((await left('/session',{})).status,200);
  assert.equal((await browser()(use,{code:next})).status,422);
});

test('guessing backup codes is limited',async t=>{
  const {browser}=fixture(t),dot=browser();
  for(let i=0;i<40;i++)assert.equal((await dot('/connect/backup/use',{code:'guess-'+i})).status,422);
  assert.equal((await dot('/connect/backup/use',{code:'guess'})).status,429);
});

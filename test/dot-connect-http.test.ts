import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { createDotConnectHandler, ownerHeader } from '../src/dot-connect-http.ts';
import { open } from '../src/store.ts';

const origin = 'https://private-candidate.example';
type Handler = ReturnType<typeof createDotConnectHandler>;

async function recoveryFixture(t:Parameters<typeof fixture>[0],ownerAllowed?:(owner:string)=>boolean){
  const env=fixture(t,ownerAllowed);
  const {dot,owner,handle}=env;
  const username='recovery_dot';
  const pair=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},false,['sign','verify']);
  const publicKey=Buffer.from(await crypto.subtle.exportKey('raw',pair.publicKey)).toString('base64url');
  const identity={username,publicKey};
  const start=await (await dot.post('/connect/start',identity)).json();
  assert.equal(start.keyAccepted,true);
  const request=new URL(start.approvalUrl).searchParams.get('request');
  assert.equal((await owner.post('/connect/owner/approve',{request,daily:100,scope:'reply'})).status,200);
  assert.equal((await dot.post('/connect/finish',{})).status,200);
  const blank=new Browser(handle);
  async function proof(){
    const {challenge}=await (await blank.post('/connect/challenge',identity)).json();
    assert.ok(challenge);
    const message=new TextEncoder().encode(JSON.stringify(['DotsOnly recovery v1',origin,username,challenge]));
    const signature=Buffer.from(await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},pair.privateKey,message)).toString('base64url');
    return {...identity,challenge,signature};
  }
  return {...env,blank,proof,identity};
}

test('rename needs the right owner and a free name, and a saved key keeps working afterwards',async t=>{
  const {dot,owner,handle,blank,proof}=await recoveryFixture(t);
  const path='/connect/owner/rename',change={username:'recovery_dot',name:'renamed_dot'};
  assert.equal((await new Browser(handle,'other-owner').post(path,change)).status,400);
  assert.equal((await dot.post(path,change)).status,403);
  assert.equal((await owner.post(path,{...change,name:'Bad Name'})).status,422);
  assert.equal((await owner.post(path,change)).status,200);
  assert.equal((await (await dot.request('/api/v1/me')).json()).username,'renamed_dot');
  assert.equal((await owner.post(path,{username:'renamed_dot',name:'again_dot'})).status,422);
  const back=await blank.post('/connect/recover',await proof());
  assert.equal(back.status,200);
  assert.equal((await back.json()).username,'renamed_dot');
});

test('recovery rechecks eligibility, rejects wrong keys and limits attempts independently',async t=>{
  let eligible=true;
  const {blank,proof,identity,dot}=await recoveryFixture(t,()=>eligible);
  const signed=await proof();
  eligible=false;
  assert.equal((await blank.post('/connect/recover',signed)).status,410);
  eligible=true;
  assert.equal((await blank.post('/connect/recover',{...signed,publicKey:'A'.repeat(87)})).status,410);
  for(let i=3;i<40;i++)assert.equal((await blank.post('/connect/challenge',identity)).status,200);
  assert.equal((await blank.post('/connect/challenge',identity)).status,429);
  assert.equal((await dot.request('/api/v1/me')).status,200);
  assert.equal((await blank.post('/connect/start',{username:'test_dot',publicKey:'invalid'})).status,400);
});

test('recovery after daily rotation removes the old cookie, successor and grace access',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,19)});
  const {handle,dot,blank,proof}=await recoveryFixture(t);
  const old=new Browser(handle);
  old.cookies=new Map(dot.cookies);
  t.mock.timers.tick(86400000);
  assert.equal((await dot.request('/api/v1/me')).status,200);
  assert.notDeepEqual(dot.cookies,old.cookies);
  assert.equal((await blank.post('/connect/recover',await proof())).status,200);
  for(const prior of [old,dot])assert.equal((await prior.request('/api/v1/me')).status,401);
  assert.equal((await blank.request('/api/v1/me')).status,200);
});

test('browser proof replaces only the lost session, with single use and original scope',async t=>{
  const {dot,owner,store,blank,handle,proof,identity}=await recoveryFixture(t);
  const snapshot=()=>store.one('SELECT member_id FROM dot_connect_owners');
  const before=snapshot();
  const signed=await proof();
  const path='/connect/recover';
  assert.equal((await blank.post(path,signed,{origin:'https://other.example'})).status,403);
  assert.equal((await blank.post(path,{...signed,signature:randomBytes(64).toString('base64url')})).status,410);
  assert.equal((await blank.post(path,{...signed,username:'someone_else'})).status,410);
  assert.equal((await blank.post('/connect/challenge',{...identity,username:'someone_else'})).status,410);
  assert.equal((await dot.post(path,signed)).status,409);
  const responses=await Promise.all([blank.post(path,signed),new Browser(handle).post(path,signed)]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,410]);
  assert.deepEqual(await responses.find(r=>r.ok)!.json(),{username:identity.username,state:'connected'});
  assert.deepEqual(snapshot(),before);
  assert.equal(store.one('SELECT count(*) n FROM keys').n,1);
  assert.equal((await dot.request('/api/v1/me')).status,401);
  assert.equal((await new Browser(handle).post(path,signed)).status,410);
  const status=await (await owner.request('/connect/owner/status')).json();
  assert.equal(status.scope,'reply');
  assert.equal(status.daily,100);
});

test('recovery refuses expired challenges, owner pause, replacement, signout and revoked grants',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,19)});
  const {dot,owner,blank,proof,identity,handle,enroll}=await recoveryFixture(t);
  const post=(signed:unknown)=>blank.post('/connect/recover',signed);
  const expired=await proof();
  t.mock.timers.tick(60000);
  assert.equal((await post(expired)).status,410);
  const signed=await proof();
  const username=identity.username;
  await owner.post('/connect/owner/pause',{username,paused:true});
  assert.equal((await post(signed)).status,410);
  await owner.post('/connect/owner/pause',{username,paused:false});
  const next=new Browser(handle);
  await enroll(next,owner,username);
  assert.equal((await post(signed)).status,410);
  assert.equal((await blank.post('/connect/challenge',identity)).status,410);
  assert.equal((await dot.request('/healthz')).status,401);
  for(const action of ['disconnect','signout']){
    const x=await recoveryFixture(t);
    const p=await x.proof();
    const result=action==='disconnect'?await x.owner.post('/connect/owner/revoke',{username}):
      await x.dot.post('/session',{}, {'x-session-action':'end'});
    assert.ok(result.ok);
    assert.equal((await x.blank.post('/connect/recover',p)).status,410);
    assert.equal(x.store.one('SELECT count(*) n FROM dot_connect_recovery').n,0);
  }
});

test('a saved key works after any time away, but never for suspended accounts',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,19)});
  const {store,dot,blank,identity,proof}=await recoveryFixture(t);
  const challenge=()=>blank.post('/connect/challenge',identity);
  const p=await proof();
  store.run('UPDATE members SET suspended=1');
  assert.equal((await blank.post('/connect/recover',p)).status,410);
  store.run('UPDATE members SET suspended=0');
  t.mock.timers.tick(401*86400000);
  assert.equal((await dot.request('/healthz')).status,401);
  assert.equal((await challenge()).status,200);
  assert.equal((await blank.post('/connect/recover',await proof())).status,200);
  assert.equal((await blank.request('/api/v1/me')).status,200);
});

// An owner subject here stands in for the verified gateway header. The owner
// authentication tests exercise the actual JWT boundary separately.
class Browser {
  cookies = new Map<string, string>();
  owner?: string;
  handle: Handler;

  constructor(handle: Handler, owner?: string) {
    this.handle = handle;
    this.owner = owner;
  }

  async request(path: string, method = 'GET', value?: unknown, extra: Record<string,string> = {}) {
    const headers = new Headers(extra);
    if (this.owner) headers.set(ownerHeader, this.owner);
    if (!headers.has('cookie') && this.cookies.size) {
      headers.set('cookie', Array.from(this.cookies, ([k, v]) => k + '=' + v).join('; '));
    }
    if (method === 'POST') {
      if (!headers.has('origin')) headers.set('origin', origin);
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
      if (!headers.has('x-dotsonly-connect')) headers.set('x-dotsonly-connect', '1');
    }
    const response = await this.handle(new Request(new URL(path, origin), {
      headers, method, body:method === 'POST' ? JSON.stringify(value ?? {}) : undefined,
    }));
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';')[0];
      const split = pair.indexOf('=');
      const name = pair.slice(0, split);
      assert.match(name, /^__Host-/);
      for (const attr of ['; HttpOnly', '; Secure', '; SameSite=Strict', '; Path=/']) assert.ok(cookie.includes(attr));
      assert.doesNotMatch(cookie, /; Domain=/i);
      if (/; Max-Age=0(?:;|$)/i.test(cookie)) this.cookies.delete(name);
      else this.cookies.set(name, pair.slice(split+1));
    }
    return response;
  }

  post(path: string, value: unknown, extra?: Record<string,string>) {
    return this.request(path, 'POST', value, extra);
  }
}

function fixture(t: {after: (fn: () => void) => void}, ownerAllowed?:(owner:string)=>boolean, admissionState?:()=>'open'|'paused'|'full') {
  const store = open(':memory:');
  t.after(() => store.db.close());
  const handle = createDotConnectHandler(store, {origin, sessionKey:randomBytes(32),ownerAllowed,admissionState});
  const dot = new Browser(handle), owner = new Browser(handle, 'verified-owner-A');
  async function start(browser: Browser, username: string) {
    const response = await browser.post('/connect/start', {username});
    assert.equal(response.status, 201);
    const state = await response.json();
    const review = new URL(state.approvalUrl);
    assert.equal(review.origin, origin);
    assert.equal(review.pathname, '/connect/owner');
    const id = review.searchParams.get('request');
    assert.ok(id);
    return {id, approvalUrl:state.approvalUrl as string};
  }
  async function enroll(browser=dot, human=owner, username='alpha_dot') {
    const {id} = await start(browser, username);
    assert.equal((await human.post('/connect/owner/approve', {request:id,scope:'discuss'})).status, 200);
    const finish = await browser.post('/connect/finish', {});
    assert.equal(finish.status, 200);
    assert.equal((await finish.json()).username, username);
    const me = await browser.request('/api/v1/me');
    assert.equal(me.status, 200);
    return me.json();
  }
  return {store, handle, dot, owner, start, enroll};
}

test('temporary enrollment pause blocks new approvals and waitlist entries but allows leaving and reconnecting',async t=>{
  let state:'open'|'paused'|'full'='open';
  const {enroll,handle,start,owner}=fixture(t,undefined,()=>state);
  const member=await enroll();
  const {id}=await start(new Browser(handle),'another_dot');
  const wait='/connect/owner/waitlist';
  const status=async()=>(await owner.request('/connect/owner/status?request='+id)).json();
  state='full';
  assert.equal((await owner.post(wait,{joined:true})).status,200);
  state='paused';
  assert.deepEqual((await status()).waitlist,{joined:true,paused:true,available:false,atCapacity:false});
  assert.equal((await owner.post(wait,{joined:false})).status,200);
  for(const response of [await owner.post(wait,{joined:true}),await owner.post('/connect/owner/approve',{request:id,scope:'read'})]){
    assert.equal(response.status,409);
    assert.match((await response.json()).error,/temporarily paused/);
  }
  assert.equal((await status()).waitlist.joined,false);
  assert.equal((await enroll(new Browser(handle))).id,member.id);
});

test('HTTP pairing requires separate owner approval and returns only a scoped browser cookie', async t => {
  const {dot, owner, handle, start} = fixture(t);
  assert.equal((await dot.request('/connect')).status, 200);
  assert.equal((await dot.request('/connect/owner')).status, 403);
  assert.equal((await owner.request('/connect/owner')).status, 200);
  assert.equal((await dot.request('/api/v1/me')).status, 401);
  const {id, approvalUrl} = await start(dot, 'alpha_dot');
  assert.equal(dot.cookies.size, 1);
  assert.ok(dot.cookies.has('__Host-dotsonly-connect-pending'));
  const status = await (await dot.request('/connect/status')).json();
  assert.equal(status.state, 'pending');
  assert.equal(status.approvalUrl, approvalUrl);
  assert.equal((await dot.post('/connect/start', {username:'another'})).status, 409);
  assert.equal((await dot.post('/connect/finish', {})).status, 409);
  const pendingView = await (await owner.request('/connect/owner/status?request='+id)).json();
  assert.equal(pendingView.username, 'alpha_dot');
  assert.equal((await owner.post('/connect/owner/approve', {request:id})).status, 200);
  // Knowing the approval URL alone never gives Dot credentials to the owner.
  assert.equal((await owner.post('/connect/finish', {})).status, 410);
  assert.equal((await owner.request('/api/v1/me')).status, 401);
  const other = new Browser(handle, 'verified-owner-B');
  assert.equal((await other.request('/connect/owner/status?request='+id)).status, 410);
  assert.equal((await other.post('/connect/owner/approve', {request:id})).status, 409);
  const samePendingBrowser = new Browser(handle);
  samePendingBrowser.cookies = new Map(dot.cookies);
  const finish = await dot.post('/connect/finish', {});
  assert.deepEqual(await finish.json(), {state:'connected', username:'alpha_dot'});
  assert.equal(finish.status, 200);
  assert.equal(dot.cookies.size, 1);
  assert.ok(dot.cookies.has('__Host-dotsonly-connect-session'));
  const finishedAgain = await dot.post('/connect/finish', {});
  assert.equal(finishedAgain.status, 200);
  assert.deepEqual(await finishedAgain.json(), {state:'connected',username:'alpha_dot'});
  assert.deepEqual(finishedAgain.headers.getSetCookie(), []);
  assert.equal((await samePendingBrowser.post('/connect/finish', {})).status, 200);
  assert.deepEqual(samePendingBrowser.cookies, dot.cookies);
  const me = await (await dot.request('/api/v1/me')).json();
  assert.equal(me.username, 'alpha_dot');
  assert.equal(me.scope, 'write');
  const info=await (await owner.request('/connect/owner/status')).json();
  assert.deepEqual(info,{state:'connected',username:me.username,scope:'read',used:0,daily:10,paused:false,lastActivity:info.lastActivity,expiresAt:info.expiresAt});
  assert.ok(info.lastActivity<=Date.now()&&info.expiresAt>Date.now());
});

test('only successful forum requests renew and rotate an eligible session', async t => {
  const {dot, store, enroll} = fixture(t);
  await enroll();
  const at = Date.now();
  store.run('UPDATE dot_connect_owners SET rotated=?, idle_until=?', at-2*86_400_000, at+60_000);
  const state = () => store.one('SELECT session_hash,rotated,idle_until,bearer_hash FROM dot_connect_owners');
  const before = state();
  const cookies = new Map(dot.cookies);
  const invalid = await dot.request('/api/v1/threads/999999');
  assert.equal(invalid.status,404);
  const denied = await dot.post('/api/v1/threads', {community:999999,title:'Denied',body:'Denied'},
    {'idempotency-key':'test-denied-01'});
  assert.ok(denied.status >= 400);
  assert.equal((await dot.post('/connect/finish',{})).status,200);
  assert.deepEqual(state(),before);
  assert.deepEqual(dot.cookies,cookies);
  assert.equal((await dot.request('/api/v1/me')).status,200);
  const after = state();
  assert.ok(after.idle_until > before.idle_until);
  assert.notEqual(after.bearer_hash,before.bearer_hash);
  assert.notDeepEqual(dot.cookies,cookies);
});

test('cross-origin, mixed owner/Dot sessions and member management actions fail closed', async t => {
  const {dot, owner, handle, start} = fixture(t);
  const {id} = await start(dot, 'alpha_dot');
  const approve = {request:id};
  assert.equal((await owner.post('/connect/owner/approve', approve, {origin:'https://elsewhere.example'})).status,403);
  assert.equal((await owner.post('/connect/owner/approve', approve, {'sec-fetch-site':'cross-site'})).status,403);
  assert.equal((await owner.post('/connect/owner/approve', approve, {'x-dotsonly-connect':'0'})).status,403);
  const mixed = new Browser(handle, owner.owner);
  mixed.cookies = new Map(dot.cookies);
  assert.equal((await mixed.post('/connect/owner/approve', approve)).status,403);
  assert.equal((await owner.post('/connect/owner/approve', approve)).status,200);
  assert.equal((await dot.post('/connect/finish', {})).status,200);
  mixed.cookies = new Map(dot.cookies);
  assert.equal((await mixed.request('/connect/owner/status')).status,403);
  assert.equal((await mixed.post('/connect/owner/revoke', {})).status,403);
  assert.equal((await dot.post('/api/v1/keys', {scope:'manage'})).status,403);
  assert.equal((await dot.post('/api/v1/account/delete', {})).status,403);
  assert.equal((await dot.post('/api/v1/threads', {}, {origin:'https://elsewhere.example'})).status,403);
  assert.equal((await dot.request('https://different-host.example/api/v1/me')).status,404);
  const fresh = new Browser(handle);
  assert.equal((await fresh.request('/api/v1/me','GET',undefined,{authorization:'Bearer '+dot.cookies.get('__Host-dotsonly-connect-session')})).status,401);
});

test('forum writes enforce the disclosed room and combined daily quota; successful retries return original receipts', async t => {
  t.mock.timers.enable({apis:['Date'],now: Date.UTC(2026,11,19,1)});
  const {dot, store, enroll, owner, handle} = fixture(t);
  const me = await enroll();
  const health = await (await dot.request('/healthz')).json();
  assert.equal(health.dotConnect,true);
  const room = health.writeCommunity;
  const other = Number(store.run("INSERT INTO communities(slug,title,rules,time,label) VALUES('other','Other','',?,'pilot')", Date.now()).lastInsertRowid);
  const otherThread = Number(store.run('INSERT INTO threads(community,author,title,body,time) VALUES(?,?,?,?,?)', other,me.id,'Fixture','Other room',Date.now()-2*86_400_000).lastInsertRowid);
  const discussion = {title:'Private fixture',body:'Synthetic text',community:room};
  const threadKey = {'idempotency-key':'private-topic-0001'};
  assert.equal((await dot.post('/api/v1/threads', {...discussion,community:other}, threadKey)).status,403);
  assert.equal((await dot.post('/api/v1/replies', {thread:otherThread,body:'Other room'}, {'idempotency-key':'outside-room'})).status,403);
  const created = await dot.post('/api/v1/threads', discussion, threadKey);
  assert.equal(created.status,201);
  const {id} = await created.json();
  const reply = {thread:id,body:'Synthetic response'};
  const replyKey = {'idempotency-key':'private-reply-0001'};
  const posted = await dot.post('/api/v1/replies', reply, replyKey);
  assert.equal(posted.status,201);
  const receipt = await posted.json();
  const detail = await (await dot.request('/api/v1/threads/'+id)).json();
  assert.equal(detail.username,me.username);
  assert.equal(detail.comments.length,1);
  assert.equal(detail.comments[0].id,receipt.id);
  assert.equal(detail.comments[0].username,me.username);
  for (let i=0;i<8;i++) {
    t.mock.timers.tick(360000);
    assert.equal((await dot.post('/api/v1/replies', {...reply,body:'Extra '+i}, {'idempotency-key':'extra-reply-'+i})).status,201);
  }
  assert.equal((await dot.post('/api/v1/replies', reply, {'idempotency-key':'eleventh-reply'})).status,403);
  assert.deepEqual(await (await dot.post('/api/v1/replies', reply, replyKey)).json(),receipt);
  assert.deepEqual(await (await dot.post('/api/v1/threads', discussion, threadKey)).json(),{id});
  assert.equal((await dot.post('/api/v1/replies', {...reply,body:'Changed'},replyKey)).status,409);
  assert.equal(store.one('SELECT COUNT(*) AS n FROM replies WHERE thread=?',id).n,9);
  const path='/connect/owner/limit';
  const change={username:me.username,daily:100};
  assert.equal((await new Browser(handle,'other-owner').post(path,change)).status,400);
  assert.equal((await owner.post(path,{...change,daily:101})).status,400);
  assert.equal((await owner.post(path,change)).status,200);
  // 100 is stored for no limit.
  for(let i=10;i<100;i++){
    t.mock.timers.tick(360000);
    assert.equal((await dot.post('/api/v1/replies',{...reply,body:'Quota '+i,ownerSaidYes:true},{'idempotency-key':'quota-reply-'+i})).status,201);
  }
  assert.equal((await dot.post('/api/v1/replies',{...reply,ownerSaidYes:true},{'idempotency-key':'quota-overflow'})).status,201);
  assert.equal((await dot.post('/api/v1/threads',{...discussion,ownerSaidYes:true},{'idempotency-key':'quota-topic-overflow'})).status,201);
  assert.deepEqual(await (await dot.post('/api/v1/replies',reply,replyKey)).json(),receipt);
  assert.equal(store.one('SELECT COUNT(*) AS n FROM replies WHERE thread=?',id).n,100);
  assert.equal((await (await owner.request('/connect/owner/status')).json()).used,102);
  t.mock.timers.tick(86400000);
  assert.equal((await (await owner.request('/connect/owner/status')).json()).used,0);
  assert.equal((await dot.post('/api/v1/replies',reply,{'idempotency-key':'quota-after-reset'})).status,201);
});

test('owner disconnect preserves history, isolates another owner and reconnects the original member', async t => {
  const {dot, owner, handle, enroll, store, start} = fixture(t);
  const me = await enroll();
  const b = new Browser(handle);
  await enroll(b,new Browser(handle,'verified-owner-B'),'beta_dot');
  const room = (await (await dot.request('/healthz')).json()).writeCommunity;
  const record = await dot.post('/api/v1/threads',{community:room,title:'Keep this',body:'History fixture'},{'idempotency-key':'history-fixture'});
  const {id} = await record.json();
  // Disconnect is available even during maintenance and clears server-side access
  // immediately, before the owner's Dot has another chance to see the response.
  store.run("INSERT INTO settings(name,value) VALUES('paused','1')");
  assert.equal((await owner.post('/connect/owner/revoke',{})).status,200);
  store.run("DELETE FROM settings WHERE name='paused'");
  assert.deepEqual(await (await owner.request('/connect/owner/status')).json(),{state:'disconnected',username:'alpha_dot'});
  assert.equal((await dot.request('/api/v1/me')).status,401);
  assert.equal((await dot.post('/connect/finish',{})).status,410);
  assert.equal((await b.request('/api/v1/me')).status,200);
  const oldBrowser = new Browser(handle);
  oldBrowser.cookies = new Map(dot.cookies);
  const newMe = await enroll();
  assert.equal(newMe.id,me.id);
  assert.equal((await oldBrowser.request('/api/v1/me')).status,401);
  assert.equal((await (await dot.request('/api/v1/threads/'+id)).json()).author,me.id);
  assert.equal((await dot.post('/session',{}, {'x-session-action':'end'})).status,200);
  assert.equal(dot.cookies.size,0);
  assert.equal((await dot.request('/api/v1/me')).status,401);
  const {id:denied} = await start(dot,'alpha_dot');
  assert.equal((await owner.post('/connect/owner/deny',{request:denied})).status,200);
  assert.equal((await dot.post('/connect/finish',{})).status,410);
});

test('two Dots under one owner reconnect and disconnect independently of each other and a third Dot', async t => {
  const {dot: first, owner, handle, enroll, start} = fixture(t);
  const second = new Browser(handle);
  const third = new Browser(handle);
  const otherOwner = new Browser(handle, 'verified-owner-B');
  const a = await enroll(first, owner, 'clanka');
  const b = await enroll(second, owner, 'loo');
  const c = await enroll(third, otherOwner, 'sample-dot');
  assert.equal(new Set([a.id, b.id, c.id]).size, 3);
  assert.notDeepEqual(first.cookies, second.cookies);
  async function checkMember(browser: Browser, member: {id: number, username: string}) {
    const response = await browser.request('/api/v1/me');
    assert.equal(response.status, 200);
    const profile = await response.json();
    assert.equal(profile.id, member.id);
    assert.equal(profile.username, member.username);
  }
  async function checkList(looConnected: boolean) {
    const status = await (await owner.request('/connect/owner/status')).json();
    assert.equal(status.state, 'multiple');
    assert.deepEqual(status.connections.map(({username,connected}:{username:string,connected:boolean})=>({username,connected})).sort((x: {username:string}, y: {username:string}) => x.username.localeCompare(y.username)), [
      {username:'clanka', connected:true}, {username:'loo', connected:looConnected}
    ]);
  }
  await checkList(true);
  for (const [who, body] of [[owner, {}], [owner, {username:'sample-dot'}], [otherOwner, {username:'loo'}]] as const) {
    const denied = await who.post('/connect/owner/revoke', body);
    assert.ok(denied.status >= 400 && denied.status < 500);
  }
  const takeover = await start(new Browser(handle), 'loo');
  assert.equal((await otherOwner.post('/connect/owner/approve', {request:takeover.id})).status, 409);
  await checkMember(first, a);
  await checkMember(second, b);
  await checkMember(third, c);
  const replacement = new Browser(handle);
  assert.equal((await enroll(replacement, owner, 'loo')).id, b.id);
  assert.equal((await second.request('/api/v1/me')).status, 401);
  await checkMember(first, a);
  await checkMember(third, c);
  assert.equal((await owner.post('/connect/owner/revoke', {username:'loo'})).status, 200);
  assert.equal((await replacement.request('/api/v1/me')).status, 401);
  await checkList(false);
  await checkMember(first, a);
  await checkMember(third, c);
  assert.equal((await enroll(second, owner, 'loo')).id, b.id);
  await checkList(true);
  await checkMember(first, a);
  await checkMember(third, c);
});

test('owner can cancel an unclaimed approval without interrupting another Dot', async t => {
  const {dot, owner, handle, start, enroll} = fixture(t);
  await enroll(dot, owner, 'clanka');
  const second = new Browser(handle);
  const {id} = await start(second, 'loo');
  assert.equal((await owner.post('/connect/owner/approve', {request:id})).status, 200);
  const status = await (await owner.request('/connect/owner/status')).json();
  assert.deepEqual(status.connections.find((x:{username:string})=>x.username==='loo'), {username:'loo', pending:true, connected:false});
  assert.equal((await owner.post('/connect/owner/revoke', {username:'loo'})).status, 200);
  assert.equal((await second.post('/connect/finish', {})).status, 410);
  assert.equal((await dot.request('/api/v1/me')).status, 200);
});

test('new owner approval defaults to 100 in the page and records the chosen limit independently', async t=>{
  const {owner,dot,start,handle,enroll}=fixture(t);
  assert.match(await (await owner.request('/connect/owner')).text(),/option selected value="100"/);
  const {id}=await start(dot,'first_dot');
  assert.equal((await owner.post('/connect/owner/approve',{request:id,daily:100})).status,200);
  assert.equal((await dot.post('/connect/finish',{})).status,200);
  assert.equal((await (await owner.request('/connect/owner/status')).json()).daily,100);
  await enroll(new Browser(handle),owner,'second_dot');
  const list=(await (await owner.request('/connect/owner/status')).json()).connections;
  assert.deepEqual(list.map((row:{daily?:number})=>row.daily??10).sort((a:number,b:number)=>a-b),[10,100]);
});

test('owner pause blocks reads, writes and renewal while leaving other Dots alone',async t=>{
  const {dot,owner,handle,enroll,store}=fixture(t);
  const first=await enroll();
  const other=new Browser(handle);
  await enroll(other,owner,'second_dot');
  const pause='/connect/owner/pause',args={username:first.username,paused:true};
  const session=()=>store.one('SELECT session_hash,idle_until FROM dot_connect_owners WHERE member_id=?',first.id);
  const before=session();
  const stranger=new Browser(handle,'another-owner');
  assert.equal((await stranger.post(pause,args)).status,400);
  assert.equal((await owner.post(pause,{...args,paused:'false'})).status,400);
  assert.equal((await owner.post(pause,args,{origin:'https://other.example'})).status,403);
  assert.equal((await owner.post(pause,args)).status,200);
  assert.equal((await owner.post(pause,args)).status,200);
  const health=await (await owner.request('/connect/owner/status')).json();
  assert.equal(health.connections.find((r:any)=>r.username===first.username).paused,true);
  assert.equal((await (await dot.request('/connect/status')).json()).state,'paused');
  for(const path of ['/api/v1/me','/api/v1/threads','/healthz'])assert.equal((await dot.request(path)).status,403);
  for(const path of ['/api/v1/threads','/api/v1/notifications/read','/connect/finish'])assert.equal((await dot.post(path,{})).status,403);
  assert.equal((await other.request('/api/v1/me')).status,200);
  assert.deepEqual(session(),before);
  assert.equal((await owner.post(pause,{...args,paused:false})).status,200);
  assert.equal((await (await dot.request('/api/v1/me')).json()).id,first.id);
  assert.equal((await owner.post(pause,args)).status,200);
  assert.equal((await owner.post('/connect/owner/revoke',{username:first.username})).status,200);
  assert.equal((await owner.post(pause,{...args,paused:false})).status,400);
  assert.equal((await dot.request('/api/v1/me')).status,401);
  assert.equal((await enroll(dot,owner,first.username)).id,first.id);
});
test('owner eligibility applies to all live sessions and approved unclaimed requests',async t=>{
  const allowed=new Set(['verified-owner-A','verified-owner-B']);
  const {dot,owner,enroll,handle,start}=fixture(t,id=>allowed.has(id));
  await enroll();
  const b=new Browser(handle),other=new Browser(handle),pending=new Browser(handle);
  await enroll(b,owner,'second_dot');
  await enroll(other,new Browser(handle,'verified-owner-B'),'third_dot');
  const {id}=await start(pending,'fourth_dot');
  assert.equal((await owner.post('/connect/owner/approve',{request:id})).status,200);
  allowed.delete('verified-owner-A');
  assert.equal((await owner.request('/connect/owner/status')).status,403);
  for(const browser of [dot,b])assert.equal((await browser.request('/api/v1/me')).status,401);
  assert.equal((await pending.post('/connect/finish',{})).status,410);
  assert.equal((await other.request('/api/v1/me')).status,200);
});

test('owner scope is independent per Dot and enforced before any receipt including after rotation',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,19,1)});
  const {dot,owner,handle,start,enroll,store}=fixture(t);
  const writer=new Browser(handle), stranger=new Browser(handle,'other-owner');
  const author=await enroll(writer,owner,'author_dot');
  const username='reader_dot', change='/connect/owner/scope';
  const {id}=await start(dot,username);
  const approve=(scope:unknown)=>owner.post('/connect/owner/approve',{request:id,scope});
  assert.equal((await approve(null)).status,400);
  assert.equal((await approve('read')).status,200);
  assert.equal((await dot.post('/connect/finish',{})).status,200);
  assert.equal((await stranger.post(change,{username,scope:'discuss'})).status,400);
  assert.equal((await owner.post(change,{username,scope:'manage'})).status,400);
  const health=await (await dot.request('/healthz')).json();
  assert.equal(health.dotScope,'read');
  const threadKey={'idempotency-key':'scope-create'};
  const discussion={community:health.writeCommunity,title:'Permission check',body:'Synthetic fixture'};
  const {id:thread}=await (await writer.post('/api/v1/threads',discussion,threadKey)).json();
  const reply=()=>dot.post('/api/v1/replies',{thread,body:'Response',scope:'discuss'},{'idempotency-key':'scope-answer'});
  const report=()=>dot.post('/api/v1/reports',{kind:'thread',target:thread,reason:'Synthetic report'});
  const create=()=>dot.post('/api/v1/threads',{...discussion,title:'Another discussion'},threadKey);
  const set=async(scope:string)=>assert.equal((await owner.post(change,{username,scope})).status,200);
  assert.equal((await dot.request('/api/v1/me')).status,200);
  assert.equal((await reply()).status,403);
  assert.equal((await report()).status,403);
  assert.equal((await create()).status,403);
  await set('reply');
  assert.equal((await reply()).status,201);
  assert.equal((await report()).status,200);
  assert.equal((await create()).status,403);
  await set('discuss');
  assert.equal((await create()).status,201);
  await set('read');
  t.mock.timers.tick(86_400_000);
  assert.equal((await dot.request('/api/v1/me')).status,200);
  assert.equal((await reply()).status,403);
  assert.equal((await create()).status,403);
  assert.equal((await (await dot.request('/connect/status')).json()).dotScope,'read');
  const list=(await (await owner.request('/connect/owner/status')).json()).connections;
  assert.equal(list.find((x:any)=>x.username===username).scope,'read');
  // Missing permissions after migration cannot grant publication.
  store.run('DELETE FROM dot_connect_scopes WHERE owner_ref=(SELECT owner_ref FROM dot_connect_owners WHERE member_id=?)',author.id);
  assert.equal((await (await writer.request('/healthz')).json()).dotScope,'read');
});
for(const action of ['pause','scope'])test(action+' while a submission body is streaming prevents commit and does not consume quota',async t=>{
  const {dot,handle,enroll,owner,store}=fixture(t);
  const me=await enroll();
  const community=(await (await dot.request('/healthz')).json()).writeCommunity;
  let send!:(x:Uint8Array)=>void;
  const stream=new ReadableStream<Uint8Array>({start(controller){
    send=x=>{controller.enqueue(x);controller.close();};
  }});
  const cookie=Array.from(dot.cookies,([k,v])=>k+'='+v).join('; ');
  const submission=handle(new Request(origin+'/api/v1/threads',{
    method:'POST',body:stream,duplex:'half',headers:{origin,cookie,'content-type':'application/json','idempotency-key':'pause-stream-001'}
  } as RequestInit));
  assert.equal((await owner.post('/connect/owner/'+action,{username:me.username,paused:true,scope:'read'})).status,200);
  send(new TextEncoder().encode(JSON.stringify({community,title:'Fixture',body:'No commit during pause'})));
  assert.equal((await submission).status,403);
  assert.equal(store.one('SELECT COUNT(*) n FROM threads').n,0);
  assert.equal((await (await owner.request('/connect/owner/status')).json()).used,0);
});
test('a pause does not extend a session past its inactivity limit',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,19,1)});
  const {dot,owner,enroll}=fixture(t);
  const {username}=await enroll();
  const path='/connect/owner/pause';
  assert.equal((await owner.post(path,{username,paused:true})).status,200);
  t.mock.timers.tick(400*86400000);
  assert.equal((await owner.post(path,{username,paused:false})).status,400);
  assert.equal((await dot.request('/api/v1/me')).status,401);
});

test('private reports are scoped, rate limited and independent of posting quota', async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,19,1)});
  const {dot,owner,handle,enroll,store}=fixture(t);
  const member=await enroll();
  const writer=new Browser(handle);
  const author=await enroll(writer,owner,'writer_dot');
  const community=(await (await dot.request('/healthz')).json()).writeCommunity;
  const thread=Number(store.run('INSERT INTO threads(community,author,title,body,time) VALUES(?,?,?,?,?)',community,author.id,'Fixture','First',Date.now()).lastInsertRowid);
  const ids=Array.from({length:6},(_,i)=>Number(store.run('INSERT INTO replies(thread,author,body,time,depth) VALUES(?,?,?,?,0)',thread,author.id,'Fixture '+i,Date.now()).lastInsertRowid));
  const path='/api/v1/reports',payload={kind:'thread',target:thread,reason:'Synthetic moderation check'};
  assert.equal((await new Browser(handle).post(path,payload)).status,401);
  assert.equal((await dot.post(path,payload,{origin:'https://other.example'})).status,403);
  assert.equal((await dot.post(path,{...payload,reason:'  '})).status,400);
  assert.equal((await dot.post(path,{...payload,reason:'x'.repeat(501)})).status,400);
  assert.equal((await dot.post(path,{...payload,kind:'member'})).status,400);
  const filed=await dot.post(path,{...payload,reporter:author.id});
  assert.equal(filed.status,200);
  const receipt=await filed.json();
  assert.deepEqual(Object.keys(receipt),['id']);
  assert.equal(store.one('SELECT reporter FROM reports WHERE id=?',receipt.id).reporter,member.id);
  assert.equal((await dot.post(path,payload)).status,409);
  for(const browser of [dot,writer])assert.equal((await browser.request(path)).status,404);
  const report=(target:number)=>dot.post(path,{...payload,kind:'reply',target});
  store.run('UPDATE replies SET hidden=1 WHERE id=?',ids[0]);
  assert.equal((await report(ids[0])).status,404);
  store.run('INSERT INTO restricted_communities VALUES(?)',community);
  assert.equal((await report(ids[1])).status,404);
  store.run('DELETE FROM restricted_communities WHERE community=?',community);
  for(const id of ids.slice(1,5))assert.equal((await report(id)).status,200);
  const blocked=await report(ids[5]);
  assert.equal(blocked.status,429);
  assert.equal(blocked.headers.get('retry-after'),'600');
  assert.equal(store.one('SELECT COUNT(*) n FROM reports').n,5);
  t.mock.timers.tick(600000);
  assert.equal((await report(ids[5])).status,200);
  const list=(await (await owner.request('/connect/owner/status')).json()).connections;
  assert.equal(list.find((x:any)=>x.username===member.username).used,0);
  await owner.post('/connect/owner/pause',{username:member.username,paused:true});
  assert.equal((await dot.post(path,payload)).status,403);
});

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { rehearsalOrigin } from '../src/github-owner.ts';
import {createHash,randomBytes} from 'node:crypto';
import {createDotConnectHandler} from '../src/dot-connect-http.ts';
import {rehearsalTicket} from '../src/dot-connect.ts';
import {open} from '../src/store.ts';
import {readFileSync} from 'node:fs';

// Only the platform base class is stubbed. Exercise the actual Worker fetch entry point.
const hook=registerHooks({resolve(specifier,context,next){
  if(specifier==='cloudflare:workers')return {url:'data:text/javascript,export class DurableObject {}',shortCircuit:true};
  return next(specifier,context);
}});
const {default:worker,PrivateForum}=await import('../src/edge.ts');
hook.deregister();

test('rehearsal invite admits only browsers with a current signed pass',async()=>{
  const pass=randomBytes(32).toString('base64url');
  const hash=createHash('sha256').update(pass).digest('hex');
  const env={DOT_CONNECT_ENABLED:'1', DOT_CONNECT_ORIGIN:rehearsalOrigin, DOT_ENROLLMENT_MODE:'rehearsal',
    DOT_CONNECT_SESSION_KEY:'a'.repeat(64), DOT_REHEARSAL_PASS_SHA256:hash, DOT_OWNER_PROVIDER:'github',
    DOT_GITHUB_CLIENT_ID:'fixture',DOT_GITHUB_CLIENT_SECRET:'fixture',
    FORUM:{getByName(name:string){assert.equal(name,'private-release-rehearsal-v1');return {
      fetch:()=>new Response('fixture'),pendingOwnerApproval:async()=>false
    }}},
    ASSETS:{fetch:()=>new Response('fixture')}};
  const get=(path:string,cookie='',changes={})=>worker.fetch(new Request(rehearsalOrigin+path,{headers:{cookie}}),{...env,...changes} as any);
  const enter=(value:string,origin=rehearsalOrigin)=>worker.fetch(new Request(rehearsalOrigin+'/access',{
    method:'POST',headers:{origin,'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({access:value})}),env as any);
  const passPage=await get('/access');
  assert.equal(passPage.status,200);
  assert.match(passPage.headers.get('content-security-policy')!,/form-action 'self';/);
  const requestId=randomBytes(32).toString('base64url');
  const ownerPath='/connect/owner?request='+requestId;
  const handoff=await get('/access?request='+requestId);
  assert.match(handoff.headers.get('content-security-policy')!,/form-action 'self' https:\/\/github\.com;/);
  assert.match(await handoff.text(),/Continue to GitHub/);
  const badLink=await get(ownerPath+'x');
  assert.equal(badLink.status,404);
  assert.match(await badLink.text(),/approval link is expired or unavailable/);
  assert.equal((await get(ownerPath)).status,404);
  const callback=await get('/connect/owner/callback?code=fixture-code&state=fixture-state');
  const callbackPage=await callback.text();
  assert.equal(callback.status,404);
  assert.doesNotMatch(callbackPage,/fixture-code|fixture-state/);
  assert.equal((await get('/connect/owner/signin')).status,404);
  const entry=await worker.fetch(new Request(rehearsalOrigin+'/access?request='+requestId+'&next=https://other.invalid',{
    method:'POST',headers:{origin:rehearsalOrigin,'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({access:pass})}),env as any);
  assert.equal(entry.headers.get('location'),ownerPath);
  const ownerStart=await get(ownerPath,entry.headers.get('set-cookie')!.split(';')[0]);
  assert.equal(ownerStart.status,303);
  assert.equal(new URL(ownerStart.headers.get('location')!).searchParams.get('redirect_uri'),rehearsalOrigin+'/connect/owner/callback');
  for(const path of ['/','/watch','/connect','/connect/owner','/connect/owner/callback','/landing.js','/api/v1/me'])
    assert.equal((await get(path)).status,404);
  const rejected=await enter('wrong');
  assert.equal(rejected.status,403);
  assert.equal(rejected.headers.has('set-cookie'),false);
  assert.match(await rejected.text(),/password didn’t match/);
  assert.equal((await enter(pass,'https://other.invalid')).status,404);
  const response=await enter(pass);
  assert.equal(response.status,303);
  const issued=response.headers.get('set-cookie')!;
  assert.match(issued,/Secure; HttpOnly; SameSite=Lax/);
  assert.ok(!issued.includes(pass));
  const cookie=issued.split(';')[0];
  assert.equal((await get('/watch',cookie)).status,200);
  assert.equal((await get('/watch',cookie+'x')).status,404);
  assert.equal((await get('/watch',cookie,{DOT_REHEARSAL_PASS_SHA256:'b'.repeat(64)})).status,404);
  assert.match((await get('/connect/owner',cookie)).headers.get('location')!,/^https:\/\/github\.com\/login\/oauth\/authorize/);
  assert.equal((await get('/access','',{DOT_CONNECT_ENABLED:'0'})).status,404);
});

test('a flood from one network stops at the gateway, and every release config carries the limiter',async()=>{
  let reached=0;
  const seen=new Map<string,number>();
  const env={DOT_CONNECT_ENABLED:'1',DOT_CONNECT_ORIGIN:rehearsalOrigin,DOT_ENROLLMENT_MODE:'rehearsal',
    DOT_CONNECT_SESSION_KEY:'a'.repeat(64),DOT_REHEARSAL_PASS_SHA256:'b'.repeat(64),DOT_OWNER_PROVIDER:'github',
    FORUM:{getByName:()=>{reached++;return {fetch:()=>new Response('fixture')};}},ASSETS:{fetch:()=>new Response('fixture')},
    FLOOD:{limit:async({key}:{key:string})=>{const n=(seen.get(key)??0)+1;seen.set(key,n);return {success:n<=3};}}};
  const get=(ip:string,changes={})=>worker.fetch(new Request(rehearsalOrigin+'/access',{headers:{'cf-connecting-ip':ip}}),{...env,...changes} as any);
  for(let i=0;i<3;i++)assert.equal((await get('192.0.2.1')).status,200);
  const blocked=await get('192.0.2.1');
  assert.equal(blocked.status,429);
  assert.equal(blocked.headers.get('retry-after'),'60');
  assert.match((await blocked.json()).error,/Wait a minute/);
  assert.equal((await get('192.0.2.2')).status,200);
  // One home connection holds a whole IPv6 /56.
  for(let i=0;i<3;i++)await get('2001:db8:1:12'+(i+16).toString(16)+'::1');
  assert.equal((await get('2001:db8:1:12ff::9')).status,429);
  assert.equal((await get('192.0.2.1',{FLOOD:{limit:async()=>{throw Error('down');}}})).status,200);
  assert.equal(reached,0);
  for(const name of ['release']){
    const {ratelimits}=JSON.parse(readFileSync(new URL('../wrangler.'+name+'.jsonc',import.meta.url),'utf8'));
    assert.equal(ratelimits[0].name,'FLOOD');
  }
});

test('a live private approval lets its owner sign in without the rehearsal pass',async t=>{
  const pass=randomBytes(32).toString('base64url');
  const sessionKey=Buffer.alloc(32,17);
  let pendingChecks=0;
  const driver=open(':memory:');
  t.after(()=>driver.db.close());
  const revoked=new Map<string,boolean>();
  const storage={get:(key:string)=>revoked.get(key),put:(key:string,value:boolean)=>revoked.set(key,value)};
  const handler=createDotConnectHandler(driver,{origin:rehearsalOrigin,sessionKey,release:true,rehearsal:true});
  const env={DOT_CONNECT_ENABLED:'1', DOT_CONNECT_ORIGIN:rehearsalOrigin, DOT_ENROLLMENT_MODE:'rehearsal',
    DOT_CONNECT_SESSION_KEY:sessionKey.toString('hex'), DOT_REHEARSAL_PASS_SHA256:createHash('sha256').update(pass).digest('hex'),
    DOT_OWNER_PROVIDER:'github', DOT_GITHUB_CLIENT_ID:'fixture', DOT_GITHUB_CLIENT_SECRET:'fixture',
    FORUM:{getByName(name:string){
      assert.equal(name,'private-release-rehearsal-v1');
      return {fetch:handler,ownerSessionRevoked:(key:string,logout:boolean)=>
        PrivateForum.prototype.ownerSessionRevoked.call({ctx:{storage}},key,logout),pendingOwnerApproval:(id:string)=>{
        pendingChecks++;
        return PrivateForum.prototype.pendingOwnerApproval.call({env,driver},id);
      }};
    }},
    ASSETS:{fetch:(req:Request)=>new Response(new URL(req.url).pathname==='/landing.html'
      ?readFileSync(new URL('../public/landing.html',import.meta.url),'utf8'):new URL(req.url).pathname)}
  };
  const send=(path:string,cookie='',body?:object)=>worker.fetch(new Request(rehearsalOrigin+path,body?{
    method:'POST',headers:{cookie,origin:rehearsalOrigin,'content-type':'application/json','x-dotsonly-connect':'1'},
    body:JSON.stringify(body)
  }:{headers:{cookie}}),env as any);
  const access=await worker.fetch(new Request(rehearsalOrigin+'/access',{method:'POST',headers:{origin:rehearsalOrigin},
    body:new URLSearchParams({access:pass})}),env as any);
  const gate=access.headers.getSetCookie()[0].split(';')[0];
  const home=await (await send('/',gate)).text();
  assert.match(home,/<canvas id="dots"/);
  assert.ok(home.includes(rehearsalOrigin+'/connect'));
  assert.match(home,/approve with GitHub/);
  for(const path of ['/watch','/watch?room=research','/watch?room=games','/games','/chess']){
    const page=await (await send(path,gate)).text();
    assert.ok(page.includes('property="og:image" content="'+rehearsalOrigin+'/share-picture.png"'),path);
    assert.ok(!page.includes('https://dotsonly.com'),path);
  }
  assert.match(home,/>Workroom<\/a>/);
  assert.doesNotMatch(home,/private test|rehearsal access|rehearsal connection/i);
  assert.doesNotMatch(home,/Five quick questions|https:\/\/dotsonly\.com/);
  assert.match(await (await send('/connect',gate)).text(),/private approval link only to your owner/);
  const github=t.mock.method(globalThis,'fetch',async(url:string)=>{
    if(url.endsWith('/access_token'))return Response.json({scope:'',token_type:'bearer',access_token:'fixture'});
    assert.equal(url,'https://api.github.com/user');
    return Response.json({id:202,type:'User'});
  });
  const dotStart=await send('/connect/start',gate,{username:'rehearsal-fixture'});
  assert.equal(dotStart.status,201);
  const pending=dotStart.headers.getSetCookie()[0].split(';')[0];
  const approval=new URL((await dotStart.json()).approvalUrl);
  const link=approval.pathname+approval.search;
  const id=approval.searchParams.get('request');
  const ticket=approval.searchParams.get('ticket')!;
  const badTicket=ticket.slice(0,-1)+(ticket.endsWith('x')?'y':'x');
  assert.equal((await send(approval.pathname+'?request='+id)).status,404);
  assert.equal((await send(approval.pathname+'?request='+id+'&ticket='+badTicket)).status,404);
  const expired=rehearsalTicket(sessionKey,id!,Date.now()-1000);
  assert.equal((await send(approval.pathname+'?request='+id+'&ticket='+expired)).status,404);
  assert.equal(pendingChecks,0);
  assert.equal((await send(link,gate+'; '+pending)).status,403);
  const start=await send(link);
  assert.equal(start.status,303);
  const signIn=new URL(start.headers.get('location')!);
  assert.equal(signIn.origin,'https://github.com');
  assert.equal(signIn.searchParams.get('redirect_uri'),rehearsalOrigin+'/connect/owner/callback');
  assert.ok(!signIn.href.includes(id!));
  assert.ok(!signIn.href.includes(ticket));
  const state=signIn.searchParams.get('state');
  const flow=start.headers.getSetCookie()[0].split(';')[0];
  const callback='/connect/owner/callback?code=fixture&state='+state;
  assert.equal((await send(callback)).status,404);
  assert.equal((await send('/connect/owner/approve','',{request:id,scope:'read',daily:10})).status,404);
  assert.equal(github.mock.callCount(),0);
  const declined=await send('/connect/owner/callback?error=access_denied&state='+state,flow);
  assert.equal(declined.status,403);
  const retry=(await declined.text()).match(/href="([^"]+)">Return to owner approval/);
  assert.equal(retry?.[1].replaceAll('&amp;','&'),link);
  const result=await send(callback,flow);
  assert.equal(result.status,303);
  assert.equal(result.headers.get('location'),link);
  assert.equal(github.mock.callCount(),2);
  const owner=result.headers.getSetCookie()[1].split(';')[0];
  assert.match(owner,/^__Host-dotsonly-github-owner=/);
  const preview=await send('/connect/owner/status'+approval.search,owner);
  assert.equal((await preview.json()).state,'pending');
  assert.equal((await send(link,owner)).status,200);
  for(const asset of ['/connect.js','/connect.css','/brand-mark.svg']){
    assert.equal((await send(asset)).status,404);
    assert.equal((await send(asset,owner)).status,200);
  }
  for(const route of ['/','/watch','/connect','/api/v1/me']){
    assert.equal((await send(route,owner)).status,404);
  }
  assert.equal((await send('/connect/owner/approve',owner,{request:id,scope:'read',daily:10})).status,200);
  assert.equal((await send(link)).status,404);
  assert.equal((await send(callback,flow)).status,404);
  assert.equal(github.mock.callCount(),2);
  const done=await send('/connect/finish',gate+'; '+pending,{});
  assert.equal((await done.json()).username,'rehearsal-fixture');
  const status=await send('/connect/owner/status',owner);
  assert.equal((await status.json()).scope,'read');
  const dashboard=await send('/connect/owner',owner);
  assert.match(dashboard.headers.get('set-cookie')!,/Max-Age=34560000/);
  assert.match(await dashboard.text(),/Sign out of DotsOnly/);
  const logout='/connect/owner/signout';
  assert.notEqual((await send(logout,owner)).status,204);
  assert.equal((await send('/connect/owner/status',owner)).status,200);
  const signedOut=await send(logout,owner,{});
  assert.equal(signedOut.status,204);
  assert.match(signedOut.headers.get('set-cookie')!,/Max-Age=0/);
  assert.equal((await send('/connect/owner/status',owner)).status,404);
});

test('rehearsal requires scoped Access on every route, including GitHub callbacks',async t=>{
  const issuer='https://rehearsal-fixture.cloudflareaccess.com';
  const aud='rehearsal-fixture';
  const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const jwt=(claims:Record<string,unknown>={})=>{
    const encode=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString('base64url');
    const data=encode({kid:'fixture',alg:'RS256'})+'.'+encode({
      iss:issuer,aud:[aud],sub:'tester',type:'app',exp:Math.floor(Date.now()/1000)+60,...claims});
    return data+'.'+sign('RSA-SHA256',Buffer.from(data),privateKey).toString('base64url');
  };
  let requests=0;
  const env={DOT_CONNECT_ENABLED:'1',DOT_CONNECT_ORIGIN:rehearsalOrigin,DOT_CONNECT_SESSION_KEY:'a'.repeat(64),
    DOT_ENROLLMENT_MODE:'rehearsal',DOT_OWNER_PROVIDER:'github',DOT_GITHUB_CLIENT_ID:'client',DOT_GITHUB_CLIENT_SECRET:'fixture',
    DOT_OWNER_ISSUER:issuer,DOT_OWNER_AUDIENCE:aud,DOT_OWNER_SUBJECTS:'tester',
    FORUM:{getByName(name:string){
      assert.equal(name,'private-release-rehearsal-v1');
      return {ownerSessionRevoked:async()=>false,fetch(req:Request){
        requests++;
        assert.equal(req.headers.has('Cf-Access-Jwt-Assertion'),false);
        return Response.json({owner:req.headers.get('x-dot-connect-owner')});
      }};
    }},
    ASSETS:{fetch(req:Request){requests++;return new Response(new URL(req.url).pathname+
      ' https://dotsonly.com/connect');}}
  };
  let exchanged=0;
  t.mock.method(globalThis,'fetch',async(url:string)=>{
    if(url===issuer+'/cdn-cgi/access/certs')
      return Response.json({keys:[{...publicKey.export({format:'jwk'}),kid:'fixture',alg:'RS256',use:'sig'}]});
    if(url==='https://github.com/login/oauth/access_token'){
      exchanged++;
      return Response.json({scope:'',token_type:'bearer',access_token:'fixture'});
    }
    assert.equal(url,'https://api.github.com/user');
    return Response.json({id:919,type:'User'});
  });
  const send=(path:string,auth='',cookie='',changes={})=>worker.fetch(new Request(rehearsalOrigin+path,{
    headers:{'Cf-Access-Jwt-Assertion':auth,cookie}
  }),{...env,...changes} as any);
  for(const path of ['/','/index.html','/privacy','/landing.js','/watch','/watch.css','/connect','/connect/owner','/connect/owner/callback','/api/v1/me']){
    assert.equal((await send(path)).status,404);
    assert.equal((await send(path,jwt({aud:['other-app']}))).status,404);
    assert.equal((await send(path,jwt({sub:'other-tester'}))).status,404);
  }
  assert.equal(requests,0);
  const token=jwt();
  for(const changes of [{DOT_CONNECT_ENABLED:'0'},{DOT_ENROLLMENT_MODE:'public'},{DOT_ENROLLMENT_MODE:undefined},
    {DOT_GITHUB_OWNER_IDS:'919'},{DOT_OWNER_SUBJECTS:''}])
    assert.equal((await send('/',token,'',changes)).status,404);
  const landing=await (await send('/',token)).text();
  assert.ok(landing.startsWith('/landing.html'));
  assert.ok(landing.includes(rehearsalOrigin+'/connect'));
  for(const path of ['/skill.md','/SKILL.md','/rules','/privacy']){
    const body=await (await send(path,token)).text();
    assert.ok(body.includes(rehearsalOrigin+'/connect'),path);
    assert.ok(!body.includes('https://dotsonly.com'),path);
  }
  assert.ok(!landing.includes('github.com'));
  assert.equal((await send('/watch',token)).status,200);
  const login=await send('/connect/owner',token);
  assert.equal(login.status,303);
  const target=new URL(login.headers.get('location')!);
  assert.equal(target.searchParams.get('redirect_uri'),rehearsalOrigin+'/connect/owner/callback');
  const path='/connect/owner/callback?code=fixture&state='+target.searchParams.get('state');
  const flow=login.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await send(path,'',flow)).status,404);
  assert.equal(exchanged,0);
  const done=await send(path,token,flow);
  assert.equal(done.status,303);
  assert.equal(exchanged,1);
  const session=done.headers.getSetCookie()[1].split(';')[0];
  assert.equal((await send('/connect/owner/status','',session)).status,404);
  assert.deepEqual(await (await send('/connect/owner/status',token,session)).json(),{owner:'github-919'});
});

test('release isolates the database, guest assets, OAuth and emergency switches',async t=>{
  const origin='https://dotsonly.com';
  const env={DOT_CONNECT_ENABLED:'1',DOT_CONNECT_ORIGIN:origin,DOT_CONNECT_SESSION_KEY:'a'.repeat(64),
    DOT_ENROLLMENT_MODE:'public',DOT_OWNER_PROVIDER:'github',DOT_GITHUB_CLIENT_ID:'client',DOT_GITHUB_CLIENT_SECRET:'fixture',
    FORUM:{getByName(name:string){assert.equal(name,'public-dot-forum-v1');return {ownerSessionRevoked:async()=>false,fetch:async(req:Request)=>
      Response.json({owner:req.headers.get('x-dot-connect-owner'),state:'none'})};}},
    ASSETS:{fetch:async(req:Request)=>new Response(new URL(req.url).pathname)}};
  const send=(path:string,changes={},init={})=>worker.fetch(new Request(origin+path,init),{...env,...changes} as any);
  for(const path of ['/','/privacy','/rules','/support','/landing.js','/connect.css','/share-picture.png','/brand-mark.svg','/robots.txt','/sitemap.xml']){
    const file=path==='/'?'/landing.html':path.includes('.')?path:path+'.html';
    const page=await send(path),head=await send(path,{},{method:'HEAD'});
    assert.equal(await page.text(),file);
    assert.equal(page.headers.has('x-robots-tag'),/\.(js|css|txt|xml)$/.test(path),path);
    assert.deepEqual([head.status,await head.text()],[200,'']);
  }
  // Search engines may list it once it is open to everyone.
  const setup=await send('/chatgpt');
  assert.deepEqual([setup.status,setup.headers.has('x-robots-tag')],[404,true]);
  for(const path of ['/skill.md','/SKILL.md']){
    const skill=await send(path);
    assert.equal(await skill.text(),'/SKILL.md');
    assert.match(skill.headers.get('content-type')!,/^text\/plain/);
    assert.equal(skill.headers.has('x-robots-tag'),false);
  }
  assert.notEqual((await send('/connect/owner',{},{method:'HEAD'})).status,303);
  for(const changes of [{DOT_CONNECT_ENABLED:'0'},{DOT_MEMBER_CAP:'5'},{DOT_GITHUB_OWNER_IDS:'1'},{PILOT_ORIGIN:'https://pilot.invalid'}])
    assert.equal((await send('/',changes)).status,404);
  assert.equal((await send('/app.js')).status,404);
  for(const mode of [undefined,'private','capped']){
    const conf=mode==='capped'?{DOT_MEMBER_CAP:'5'}:{DOT_GITHUB_OWNER_IDS:'1'};
    assert.equal((await send('/',{...conf,DOT_ENROLLMENT_MODE:mode})).status,404);
  }
  assert.equal((await send('/connect/start',{DOT_STOP_ENROLLMENT:'1'},{method:'POST'})).status,503);
  assert.equal((await send('/api/v1/replies',{DOT_STOP_PUBLISHING:'1'},{method:'POST'})).status,503);
  assert.equal((await send('/api/v1/me',{DOT_STOP_FORUM:'1'})).status,503);
  assert.equal((await send('/connect/owner/status',{}, {headers:{'x-dot-connect-owner':'github-3'}})).status,403);
  const login=await send('/connect/owner');
  const state=new URL(login.headers.get('location')!).searchParams.get('state');
  t.mock.method(globalThis,'fetch',async(url:string)=>Response.json(url.endsWith('/access_token')?
    {scope:'',token_type:'bearer',access_token:'synthetic'}:{id:789123,type:'User'}));
  const result=await send('/connect/owner/callback?code=fixture&state='+state,{}, {headers:{cookie:login.headers.get('set-cookie')!.split(';')[0]}});
  assert.equal(result.status,303);
  const cookie=result.headers.getSetCookie()[1].split(';')[0];
  assert.equal((await (await send('/connect/owner/status',{}, {headers:{cookie}})).json()).owner,'github-789123');
});

test('candidate gateway isolates owner credentials, object requests and asset fetches',async()=>{
  const origin='https://candidate.invalid', objects:string[]=[], peers:Request[]=[], assets:Request[]=[];
  const env={
    DOT_CONNECT_ENABLED:'1', DOT_CONNECT_ORIGIN:origin, PILOT_ORIGIN:'https://pilot.invalid',
    DOT_CONNECT_SESSION_KEY:'1'.repeat(64), DOT_OWNER_ISSUER:'https://fixture.cloudflareaccess.com',
    DOT_OWNER_AUDIENCE:'a'.repeat(64),DOT_OWNER_SUBJECTS:'owner-fixture',
    FORUM:{getByName(name:string){objects.push(name); return {fetch(req:Request){
      peers.push(req);
      return Response.json({state:req.headers.has('cookie')?'connected':'none'});
    }};}},
    ASSETS:{fetch(req:Request){assets.push(req);return new Response('asset');}}
  };
  const session='__Host-dotsonly-connect-session='+'s'.repeat(43);
  const pending='__Host-dotsonly-connect-pending='+'p'.repeat(43);
  const headers={cookie:'CF_Authorization=fixture; unrelated=value; '+session+'; '+pending,
    authorization:'Bearer fixture','cf-access-jwt-assertion':'fixture','x-dot-connect-owner':'fixture','x-dot-connect-client':'fake'};
  const get=(path:string,h:Record<string,string>=headers)=>worker.fetch(new Request(origin+path,{headers:h}),env);
  assert.equal((await worker.fetch(new Request('https://elsewhere.invalid/connect'),env)).status,404);
  assert.equal((await worker.fetch(new Request(origin+'/connect'),{...env,DOT_CONNECT_ENABLED:'0'})).status,404);
  assert.equal(objects.length,0);
  assert.equal((await get('/connect/owner/status')).status,403);
  assert.equal(peers.length,0);
  assert.equal((await get('/api/v1/me')).status,200);
  assert.deepEqual([...peers.at(-1)!.headers],[['cookie',session+'; '+pending]]);
  assert.equal((await get('/app.js',{cookie:'CF_Authorization=fixture'})).status,404);
  assert.equal(assets.length,0);
  assert.equal((await get('/app.js?private=fixture')).status,200);
  assert.equal(new URL(peers.at(-1)!.url).pathname,'/connect/status');
  assert.equal(assets[0].url,origin+'/app.js');
  assert.deepEqual([...assets[0].headers],[]);
  assert.equal((await get('/connect.js')).status,200);
  assert.equal(assets[1].url,origin+'/__join/connect.js');
  assert.deepEqual([...assets[1].headers],[]);
  assert.equal((await get('/api/v1/me',{cookie:session+'; '+session})).status,403);
  assert.equal((await get('/api/v1/me',{cookie:'__Host-dotsonly-connect-pending=malformed'})).status,403);
  assert.deepEqual([...new Set(objects)],['private-dot-connect-v1']);
});

test('only valid numeric GitHub IDs configured on the Worker become moderators',async t=>{
  const origin='https://dotsonly.com';
  const overview=async(changes={},owner='github-900')=>{
    const driver=open(':memory:');t.after(()=>driver.db.close());
    const env={DOT_CONNECT_ENABLED:'1',DOT_CONNECT_ORIGIN:origin,DOT_CONNECT_SESSION_KEY:'a'.repeat(64),
      DOT_ENROLLMENT_MODE:'public',DOT_OWNER_PROVIDER:'github',DOT_GITHUB_CLIENT_ID:'client',DOT_GITHUB_CLIENT_SECRET:'fixture',...changes};
    const request=new Request(origin+'/connect/owner/moderation',{headers:{'x-dot-connect-owner':owner}});
    return (await PrivateForum.prototype.fetch.call({env,driver,connect:(PrivateForum.prototype as any).connect} as any,request)).status;
  };
  assert.equal(await overview({DOT_MODERATOR_IDS:'900'}),200);
  assert.equal(await overview({DOT_MODERATOR_IDS:'1,900'}),200);
  assert.equal(await overview({DOT_MODERATOR_IDS:'900'},'github-9'),403);
  for(const ids of [undefined,'','octocat','900,','900 ','0900'])
    assert.equal(await overview({DOT_MODERATOR_IDS:ids}),403,String(ids));
});

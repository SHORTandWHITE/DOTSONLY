import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { githubOwner, rehearsalOrigin } from '../src/github-owner.ts';

const origin = 'https://candidate.invalid';
const env = { DOT_CONNECT_ORIGIN: origin, DOT_CONNECT_SESSION_KEY: 'a'.repeat(64),
  DOT_GITHUB_CLIENT_ID: 'client', DOT_GITHUB_CLIENT_SECRET: 'secret-fixture', DOT_GITHUB_OWNER_IDS: '12, 34' };
const id = 'r'.repeat(43);
const ownerPath = '/connect/owner';

test('exchange and profile throttling return bounded retry guidance without replay or credentials',async t=>{
  let stage='exchange';
  const network=t.mock.method(globalThis,'fetch',async (url:string)=>{
    if(stage==='exchange')return new Response('sensitive',{status:429,headers:{'retry-after':'95'}});
    if(url.endsWith('/access_token'))return Response.json({scope:'',token_type:'bearer',access_token:'sensitive'});
    return new Response(null,{status:403,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':String(Math.floor(Date.now()/1000)+121)}});
  });
  for(stage of ['exchange','profile']){
    const {flow,callback}=await begin();
    const response=await githubOwner(request(callback,flow),env) as Response;
    assert.equal(response.status,429);
    assert.equal(response.headers.get('retry-after'),stage==='exchange'?'95':'121');
    assert.match(response.headers.get('set-cookie')!,/Max-Age=0/);
    const message=await response.text();
    assert.match(message,/original DotsOnly owner link/);
    assert.doesNotMatch(message,/fixture|sensitive|code=/);
  }
  assert.equal(network.mock.callCount(),3);
});
const request = (suffix: string, cookie = '') => new Request(origin + ownerPath + suffix, { headers: { cookie } });

test('rehearsal approval tabs retain separate browser proofs and GitHub callback failures give recovery text',async t=>{
  const config={...env,DOT_CONNECT_ORIGIN:rehearsalOrigin,DOT_ENROLLMENT_MODE:'rehearsal',DOT_GITHUB_OWNER_IDS:undefined};
  const ask=(suffix:string,cookie='')=>githubOwner(new Request(rehearsalOrigin+ownerPath+suffix,{headers:{cookie}}),config);
  const secondId='s'.repeat(43);
  async function open(pair:string,cookie=''){
    const start=await ask('?request='+pair,cookie) as Response;
    assert.equal(start.status,303);
    const authorization=new URL(start.headers.get('location')!);
    return {cookie:start.headers.getSetCookie()[0].split(';')[0],state:authorization.searchParams.get('state'),
      challenge:authorization.searchParams.get('code_challenge')};
  }
  const first=await open(id);
  const second=await open(secondId,first.cookie);
  const both=first.cookie+'; '+second.cookie;
  assert.notEqual(first.cookie.split('=')[0],second.cookie.split('=')[0]);
  const network=t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    if(url.endsWith('/access_token')){
      const body=init.body as URLSearchParams;
      assert.equal(body.get('redirect_uri'),rehearsalOrigin+ownerPath+'/callback');
      assert.equal(createHash('sha256').update(body.get('code_verifier')!).digest('base64url'),first.challenge);
      return Response.json({scope:'',token_type:'bearer',access_token:'fixture'});
    }
    return Response.json({id:34,type:'User'});
  });
  const callback='/callback?code=fixture&state='+first.state+'&iss=https%3A%2F%2Fgithub.com';
  const rejected=await ask(callback,second.cookie) as Response;
  assert.equal(rejected.status,403);
  const invalidPage=await rejected.text();
  assert.match(invalidPage,/active browser attempt/);
  assert.doesNotMatch(invalidPage,/Return to owner approval|request=/);
  assert.equal(network.mock.callCount(),0);
  const result=await ask(callback,both) as Response;
  assert.equal(result.status,303);
  assert.equal(result.headers.get('location'),ownerPath+'?request='+id);
  assert.match(result.headers.getSetCookie()[0],/Max-Age=0/);
  assert.ok(result.headers.getSetCookie()[0].startsWith(first.cookie.split('=')[0]+'='));
  assert.equal(network.mock.callCount(),2);
});

test('owner sign-in recovery keeps the signed approval link and starts a fresh GitHub attempt',async t=>{
  const config={...env,DOT_CONNECT_ORIGIN:rehearsalOrigin,DOT_ENROLLMENT_MODE:'rehearsal',DOT_GITHUB_OWNER_IDS:undefined};
  const ask=(path:string,cookie='')=>githubOwner(new Request(rehearsalOrigin+path,{headers:{cookie}}),config);
  const original=ownerPath+'?request='+id;
  const network=t.mock.method(globalThis,'fetch',async()=>new Response('private error text',{
    status:429,headers:{'retry-after':'300'}
  }));
  const begin=await ask(original) as Response;
  const target=new URL(begin.headers.get('location')!);
  const cookie=begin.headers.getSetCookie()[0].split(';')[0];
  const callback=ownerPath+'/callback?state='+target.searchParams.get('state');
  const error=await ask(callback+'&code=private-code&request='+'s'.repeat(43),cookie) as Response;
  assert.equal(error.status,429);
  assert.equal(error.headers.get('retry-after'),'300');
  assert.equal(error.headers.get('referrer-policy'),'no-referrer');
  assert.equal(error.headers.get('cache-control'),'no-store');
  assert.match(error.headers.getSetCookie()[0],/Max-Age=0/);
  const page=await error.text();
  assert.match(page,/href="\/connect\/owner\?request=r{43}">Return to owner approval/);
  assert.doesNotMatch(page,/private-code|private error text|s{43}|code_verifier/);
  const fresh=await ask(original) as Response;
  const freshTarget=new URL(fresh.headers.get('location')!);
  assert.notEqual(freshTarget.searchParams.get('state'),target.searchParams.get('state'));
  const declined=await ask(ownerPath+'/callback?state='+freshTarget.searchParams.get('state')+
    '&error=access_denied',fresh.headers.getSetCookie()[0].split(';')[0]) as Response;
  assert.equal(declined.status,403);
  assert.match(await declined.text(),/Return to owner approval/);
  assert.equal(network.mock.callCount(),1);
});

async function begin() {
  const result = await githubOwner(request('?request=' + id), env);
  assert(result instanceof Response);
  assert.equal(result.status, 303);
  const auth = new URL(result.headers.get('location')!);
  assert.equal(auth.origin + auth.pathname, 'https://github.com/login/oauth/authorize');
  assert(!auth.href.includes(id) && !auth.href.includes(env.DOT_GITHUB_CLIENT_SECRET));
  assert.equal(auth.searchParams.get('redirect_uri'), origin + ownerPath + '/callback');
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  assert(!auth.searchParams.has('scope'));
  const cookie = result.headers.get('set-cookie')!;
  assert.match(cookie, /Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600/);
  return { flow: cookie.split(';')[0], callback: '/callback?code=fixture&state=' + auth.searchParams.get('state'),
    challenge: auth.searchParams.get('code_challenge') };
}

test('owner OAuth requires signed browser state and a single callback code', async t => {
  const network = t.mock.method(globalThis, 'fetch', async () => { throw Error('Unexpected network'); });
  const { flow, callback } = await begin();
  for (const invalid of [request(callback), request(callback, (await begin()).flow), request(callback, flow + '; ' + flow),
    request(callback + '&state=wrong', flow), request(callback + '&error=denied', flow),
    request(callback + '&code=other', flow), request('/status'), request('?request=https://other.invalid'),
    request('', '__Host-dotsonly-connect-pending=fixture'), request('', '__Host-dotsonly-connect-session=fixture')]) {
    assert.equal(await githubOwner(invalid, env), null);
  }
  const denied = await githubOwner(request(callback.replace('code=fixture', 'error=access_denied'), flow), env);
  assert(denied instanceof Response);
  assert.equal(denied.status, 403);
  assert.match(await denied.text(), /authorization declined/);
  t.mock.method(Date, 'now', () => 4_000_000_000_000);
  assert.equal(await githubOwner(request(callback, flow), env), null);
  assert.equal(network.mock.callCount(), 0);
});

test('owner OAuth checks PKCE, allowlist, identity, expiry and origin without persisting GitHub secrets', async t => {
  const { flow, callback, challenge } = await begin();
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(options.redirect, 'manual');
    if (url === 'https://github.com/login/oauth/access_token') {
      const body = options.body as URLSearchParams;
      assert.equal(body.get('client_secret'), env.DOT_GITHUB_CLIENT_SECRET);
      assert.equal(body.get('code'), 'fixture');
      assert.equal(createHash('sha256').update(body.get('code_verifier')!).digest('base64url'), challenge);
      return Response.json({ scope: '', token_type: 'bearer', access_token: 'fixture-token' });
    }
    assert.equal(url, 'https://api.github.com/user');
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer fixture-token');
    return Response.json({ id: 34, type: 'User', login: 'mutable-name' });
  });
  const response = await githubOwner(request(callback, flow), env);
  assert(response instanceof Response);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), ownerPath + '?request=' + id);
  const [clear, session] = response.headers.getSetCookie();
  assert.match(clear, /Max-Age=0/);
  assert.match(session, /Secure; HttpOnly; SameSite=Lax; Max-Age=34560000/);
  assert(!session.includes('fixture'));
  const cookie = session.split(';')[0];
  const status = request('/status', cookie);
  assert.equal(await githubOwner(status, env), 'github-34');
  assert.equal(await githubOwner(status, { ...env, DOT_GITHUB_OWNER_IDS: '12' }), null);
  assert.equal(await githubOwner(status, { ...env, DOT_CONNECT_ORIGIN: 'https://other.invalid' }), null);
  assert.equal(await githubOwner(request('/status', cookie + 'x'), env), null);
  assert.equal(await githubOwner(request('/status', cookie + '; ' + cookie), env), null);
  t.mock.method(Date, 'now', () => 4_000_000_000_000);
  assert.equal(await githubOwner(status, env), 'github-34');
});

test('owner OAuth rejects excessive scopes, nonmember IDs, and provider failures', async t => {
  const { flow, callback } = await begin();
  let scope = 'repo';
  let failure = false;
  const network = t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (failure) throw Error('private-fixture');
    if (url.endsWith('/user')) return Response.json({ id: 123, type: 'User' });
    return Response.json({ scope, token_type: 'bearer', access_token: 'fixture-token' });
  });
  assert.equal((await githubOwner(request(callback, flow), env) as Response).status, 403);
  assert.equal(network.mock.callCount(), 1);
  scope = '';
  assert.equal((await githubOwner(request(callback, flow), env) as Response).status, 403);
  failure = true;
  const result = await githubOwner(request(callback, flow), env);
  assert(result instanceof Response);
  assert.equal(result.status, 503);
  assert(!(await result.text()).includes('private-fixture'));
});

test('GitHub redirects fail closed at token exchange and profile lookup', async t => {
  const { flow, callback } = await begin();
  let redirectToken = true;
  const network = t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(options.redirect, 'manual');
    if (!redirectToken && url.endsWith('/access_token')) {
      return Response.json({ scope: '', token_type: 'bearer', access_token: 'fixture-token' });
    }
    return Response.redirect('https://other.invalid/', 302);
  });
  assert.equal((await githubOwner(request(callback, flow), env) as Response).status, 403);
  assert.equal(network.mock.callCount(), 1);
  redirectToken = false;
  assert.equal((await githubOwner(request(callback, flow), env) as Response).status, 403);
  assert.equal(network.mock.callCount(), 3);
});

test('owner can select a GitHub account before pairing, then review a Dot without a second OAuth round trip', async t => {
  const pairing = await begin();
  const result = await githubOwner(request('/signin'), env);
  assert(result instanceof Response);
  const auth = new URL(result.headers.get('location')!);
  assert.equal(auth.searchParams.get('prompt'), 'select_account');
  assert.equal(auth.searchParams.get('redirect_uri'), origin + ownerPath + '/callback');
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  assert(!auth.searchParams.has('scope'));
  const cookie = result.headers.get('set-cookie')!.split(';')[0];
  const callback = '/callback?code=fixture&state=' + auth.searchParams.get('state');
  assert.equal(await githubOwner(request(callback, pairing.flow), env), null);
  assert.equal(await githubOwner(request('/signin?request=' + id), env), null);
  const network = t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/user')) return Response.json({ id: 34, type: 'User' });
    return Response.json({ scope: '', token_type: 'bearer', access_token: 'fixture' });
  });
  const response = await githubOwner(request(callback, pairing.flow + '; ' + cookie), env);
  assert(response instanceof Response);
  assert.equal(response.headers.get('location'), ownerPath);
  const session = response.headers.getSetCookie()[1].split(';')[0];
  assert.equal(await githubOwner(request('?request=' + id, session), env), 'github-34');
  assert.equal(network.mock.callCount(), 2);
});

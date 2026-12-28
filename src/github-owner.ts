import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { token } from './domain.ts';
import { rehearsalTicketPattern } from './dot-connect.ts';
import { securityHeaders } from './forum.ts';

export type GithubOwnerEnv = {
  DOT_MEMBER_CAP?: string;
  DOT_ENROLLMENT_MODE?: string;
  DOT_GITHUB_CLIENT_ID?: string;
  DOT_GITHUB_CLIENT_SECRET?: string;
  DOT_GITHUB_OWNER_IDS?: string;
  DOT_CONNECT_SESSION_KEY?: string;
  DOT_CONNECT_ORIGIN?: string;
};

const ownerPath = '/connect/owner';
export const rehearsalOrigin='https://dotsonly-final-rehearsal.example.workers.dev';
export function privateRehearsal(env:GithubOwnerEnv) {
  return env.DOT_ENROLLMENT_MODE==='rehearsal' && env.DOT_CONNECT_ORIGIN===rehearsalOrigin
    && env.DOT_MEMBER_CAP===undefined && env.DOT_GITHUB_OWNER_IDS===undefined;
}
export function publicEnrollment(env:GithubOwnerEnv) {
  return env.DOT_ENROLLMENT_MODE==='public' && env.DOT_CONNECT_ORIGIN==='https://dotsonly.com'
    && env.DOT_MEMBER_CAP===undefined && env.DOT_GITHUB_OWNER_IDS===undefined;
}
// Never relax an existing invite list. Capped enrollment requires a separate,
// explicitly configured origin and a numeric limit, even in a release build.
export function cappedEnrollment(env:GithubOwnerEnv) {
  return env.DOT_ENROLLMENT_MODE==='capped' && env.DOT_GITHUB_OWNER_IDS===undefined &&
    env.DOT_CONNECT_ORIGIN==='https://dotsonly.com' && /^(?:[1-9]|1[0-9]|20)$/.test(env.DOT_MEMBER_CAP??'');
}
const callbackPath = ownerPath + '/callback';
const flowCookie = '__Host-dotsonly-github-flow';
const browserLifetime = 400 * 86400;
const ownerCookie = '__Host-dotsonly-github-owner';
const proof = /^[A-Za-z0-9_-]{43}$/;

function cookie(name: string, value: string, seconds: number) {
  return name + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + seconds;
}

function redirect(location: string, ...cookies: string[]) {
  const headers = new Headers({ ...securityHeaders, location });
  for (const value of cookies) headers.append('set-cookie', value);
  return new Response(null, { status: 303, headers });
}

function denied(reason: string) {
  return new Response('GitHub sign-in unavailable (' + reason + '). Reopen the original owner link.', {
    status: 403, headers: securityHeaders
  });
}

async function recoveryPage(failure: Response, destination?: string) {
  const message = (await failure.text()).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const link = destination
    ? '<p><a href="' + destination.replaceAll('&', '&amp;') + '">Return to owner approval</a></p>'
    : '';
  const headers = new Headers(failure.headers);
  headers.set('content-type', 'text/html; charset=utf-8');
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>GitHub sign-in · DotsOnly</title><link rel="stylesheet" href="/connect.css"></head>
<body><main><h1>GitHub sign-in needs attention</h1><p>${message}</p>${link}</main></body></html>`,
  { status: failure.status, headers });
}

function upstreamFailure(response:Response, stage:string) {
  const retry=response.headers.get('retry-after');
  const remaining=response.headers.get('x-ratelimit-remaining');
  if(response.status!==429 && !(response.status===403 && (remaining==='0'||retry!==null)))
    return denied(stage+' HTTP '+response.status);
  console.warn('GitHub limited sign-in at '+stage+' HTTP '+response.status);
  const now=Date.now()/1000;
  const seconds=retry && /^\d+$/.test(retry) ? Number(retry) : Date.parse(retry??'')/1000-now;
  const reset=Number(response.headers.get('x-ratelimit-reset'))-now;
  const delay=Math.ceil(Math.max(60, ...[seconds,reset].filter(t=>Number.isFinite(t)&&t>0&&t<=86400)));
  return new Response('GitHub temporarily limited sign-ins. Wait at least '+delay+' seconds, then reopen your original DotsOnly owner link in this browser. Do not reload this callback. If the request expired, ask your Dot to restart with the same handle.',{
    status:429,headers:{...securityHeaders,'retry-after':String(delay),'cache-control':'no-store','content-type':'text/plain; charset=utf-8'}
  });
}

async function identify(client: string, secret: string, callback: string, code: string, verifier: string) {
  // Workers at our compatibility date reject redirect: 'error'. Reject 3xx via response.ok before parsing.
  const response = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
    headers: { accept: 'application/json', 'user-agent': 'DotsOnly-private-connect' },
    body: new URLSearchParams({
      client_id: client, client_secret: secret, code, redirect_uri: callback, code_verifier: verifier
    })
  });
  if (!response.ok) return upstreamFailure(response,'exchange');
  const grant = await response.json() as { error?: string; access_token?: string; token_type?: string; scope?: string };
  if (grant.error) {
    const errors = ['incorrect_client_credentials', 'bad_verification_code', 'redirect_uri_mismatch', 'invalid_grant'];
    return denied(errors.includes(grant.error) ? grant.error : 'exchange rejected');
  }
  // GitHub may return scopes previously granted to the same app. Require a dedicated, unscoped grant.
  if (grant.scope !== '' || grant.token_type?.toLowerCase() !== 'bearer'
    || typeof grant.access_token !== 'string' || !grant.access_token) return denied('grant format or scope');
  const profile = await fetch('https://api.github.com/user', {
    redirect: 'manual', signal: AbortSignal.timeout(8000),
    headers: {
      authorization: 'Bearer ' + grant.access_token, 'user-agent': 'DotsOnly-private-connect',
      accept: 'application/vnd.github+json'
    }
  });
  if (!profile.ok) return upstreamFailure(profile,'profile');
  const { id, type } = await profile.json() as { id: number; type: string };
  return type === 'User' && Number.isSafeInteger(id) && id > 0 ? String(id) : null;
}

export async function githubOwner(req: Request, env: GithubOwnerEnv, options:{
  pendingApproval?:(id:string,ticket:string)=>Promise<boolean>;
  sessionOnly?:boolean;
  sessionRevoked?:(id:string,signOut:boolean)=>Promise<boolean>;
  remember?:(header:string)=>void;
}={}): Promise<Response | string | null> {
  const { DOT_GITHUB_CLIENT_ID: client, DOT_GITHUB_CLIENT_SECRET: secret, DOT_CONNECT_ORIGIN: origin,
    DOT_CONNECT_SESSION_KEY: key, DOT_GITHUB_OWNER_IDS: ids } = env;
  const url = new URL(req.url);
  if (!client || !secret || !origin || url.origin !== origin || url.protocol !== 'https:'
    || (!ids && !cappedEnrollment(env) && !publicEnrollment(env) && !privateRehearsal(env)) || !key || !/^[a-f0-9]{64}$/i.test(key)
    || !(options.sessionOnly || url.pathname === ownerPath || url.pathname.startsWith(ownerPath + '/'))) return null;
  const allowed = ids?.split(',').map(id => id.trim())??[];
  const separateAttempts=privateRehearsal(env)||publicEnrollment(env);
  const eligible=(id:string)=>allowed.includes(id)||((publicEnrollment(env)||privateRehearsal(env)||cappedEnrollment(env))&&/^[1-9][0-9]*$/.test(id));
  if (allowed.some(id => !/^[1-9][0-9]*$/.test(id))) return null;
  const cookies = (req.headers.get('cookie') ?? '').split(';').map(item => item.trim());
  if (cookies.some(item => /^__Host-dotsonly-connect-(pending|session)=/.test(item))) return null;
  const now = Math.floor(Date.now() / 1000);
  const callback = origin + callbackPath;
  const signature = (name: string, value: string) => createHmac('sha256', Buffer.from(key, 'hex'))
    .update(JSON.stringify(['github-v1', origin, client, name, value])).digest('base64url');

  function issue(name: string, seconds: number, ...data: string[]) {
    const payload = [now + seconds, ...data].join('.');
    return cookie(name, payload + '.' + signature(name, payload), seconds);
  }

  function read(name: string, fields: number) {
    const matches = cookies.filter(item => item.startsWith(name + '='));
    if (matches.length !== 1) return null;
    const parts = matches[0].slice(name.length + 1).split('.');
    const mac = parts.pop();
    if (parts.length !== fields + 1 || !mac || !proof.test(mac)
      || !timingSafeEqual(Buffer.from(mac), Buffer.from(signature(name, parts.join('.'))))
      || Number(parts[0]) <= now) return null;
    return parts.slice(1);
  }

  // Browser retention rolls forward on dashboard visits. Approval attempts still expire.
  function rememberOwner(id:string, nonce=token()) {
    const value = ['remember',id,nonce].join('.');
    return cookie(ownerCookie,value+'.'+signature(ownerCookie,value),browserLifetime);
  }
  const values=cookies.filter(item=>item.startsWith(ownerCookie+'='));
  const saved=values.length===1?values[0].slice(ownerCookie.length+1):'';
  const [kind,id,nonce,mac]=saved.split('.');
  const remembered=kind==='remember' && /^[1-9]\d*$/.test(id) && proof.test(nonce) && proof.test(mac)
    && saved===['remember',id,nonce,mac].join('.')
    && timingSafeEqual(Buffer.from(mac),Buffer.from(signature(ownerCookie,['remember',id,nonce].join('.'))));
  const owner=remembered?id:read(ownerCookie,1)?.[0];
  const authenticated=owner&&eligible(owner)?'github-'+owner:null;
  const signOut=url.pathname===ownerPath+'/signout';
  if(signOut && (req.method!=='POST'||req.headers.get('origin')!==origin||
      req.headers.get('x-dotsonly-connect')!=='1'||(req.headers.has('sec-fetch-site')&&req.headers.get('sec-fetch-site')!=='same-origin')))return null;
  if(authenticated && options.sessionRevoked && await options.sessionRevoked(createHash('sha256').update(saved).digest('hex'),signOut) && !signOut)return null;
  if(signOut)return new Response(null,{status:204,headers:{...securityHeaders,'set-cookie':cookie(ownerCookie,'',0)}});
  if(options.sessionOnly)return authenticated;
  if(authenticated && remembered && req.method==='GET' && url.pathname===ownerPath)
    options.remember?.(rememberOwner(id,nonce));

  // Keep standalone account selection independent of the Dot's short pairing window.
  const selectionCookie = flowCookie + '-select';
  const attemptName=(state:string)=>flowCookie+'-'+state;
  const attemptNames=separateAttempts?[...new Set(cookies.map(item=>item.split('=',1)[0]))].filter(name=>
    name.startsWith(flowCookie+'-')&&proof.test(name.slice(flowCookie.length+1))):[];
  if (url.pathname === callbackPath) {
    if (req.method !== 'GET') return null;
    const params = url.searchParams;
    const state=params.get('state');
    const selection = read(selectionCookie, 3);
    const selected = selection && selection[0] === state;
    const attempt=separateAttempts&&state&&proof.test(state)?attemptName(state):null;
    const activeCookie = attempt&&attemptNames.includes(attempt)?attempt:selected?selectionCookie:flowCookie;
    const flow = read(activeCookie, 3);
    const code = params.get('code');
    if (!flow || params.getAll('state').length !== 1 || state !== flow[0])
      return separateAttempts && !options.pendingApproval
        ? recoveryPage(denied('This sign-in did not match an active browser attempt. Use the browser where you opened the owner link')) : null;
    const [requestId,ticket]=flow[2].split('~');
    if(options.pendingApproval&&(!proof.test(requestId)||!ticket||!await options.pendingApproval(requestId,ticket)))return null;
    // Only the signed browser attempt can supply a pairing to resume.
    const destination = ownerPath + (proof.test(requestId)
      ? '?request=' + requestId + (ticket&&rehearsalTicketPattern.test(ticket)?'&ticket='+ticket:'') : '');
    function failed(response: Response) {
      response.headers.append('set-cookie',cookie(activeCookie,'',0));
      return separateAttempts ? recoveryPage(response, destination) : response;
    }
    if (params.has('error')) {
      if (params.has('code') || params.getAll('error').length !== 1) return null;
      const reason = params.get('error');
      if (reason === 'unverified_user_email') return failed(denied('verify your email on GitHub'));
      if (reason === 'access_denied') return failed(denied('authorization declined'));
      return failed(denied('authorization request rejected'));
    }
    if (params.getAll('code').length !== 1 || !code || !/^[a-zA-Z0-9_-]{1,512}$/.test(code)) return null;
    try {
      const id = await identify(client, secret, callback, code, flow[1]);
      if (id instanceof Response) return failed(id);
      if (!id || !eligible(id)) return failed(denied('account not eligible'));
      return redirect(destination, cookie(activeCookie, '', 0), rememberOwner(id));
    } catch {
      return failed(new Response('GitHub sign-in failed. Reopen your original owner link.', {
        status: 503, headers: securityHeaders
      }));
    }
  }

  const selectAccount = url.pathname === ownerPath + '/signin';
  if (selectAccount && (req.method !== 'GET' || url.search)) return null;
  if (!selectAccount && authenticated) return authenticated;
  if (req.method !== 'GET' || (!selectAccount && url.pathname !== ownerPath)) return null;
  const requestId = url.searchParams.get('request');
  if (requestId !== null && (!proof.test(requestId) || url.searchParams.getAll('request').length !== 1)) return null;
  const tickets=url.searchParams.getAll('ticket');
  const ticket=privateRehearsal(env)&&tickets.length===1&&rehearsalTicketPattern.test(tickets[0])?tickets[0]:null;
  if(options.pendingApproval&&(!requestId||!ticket||!await options.pendingApproval(requestId,ticket)))return null;
  const pairing=requestId?requestId+(ticket?'~'+ticket:''):'';
  const state = token();
  const verifier = token();
  const params = new URLSearchParams({
    client_id: client, redirect_uri: callback, state, allow_signup: 'false',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256'
  });
  if (selectAccount) params.set('prompt', 'select_account');
  if(separateAttempts){
    // One tab starting OAuth should not overwrite another tab's browser proof.
    // Expire the oldest attempts so abandoned tabs cannot accumulate cookies.
    const older=attemptNames.map(name=>({name,expiry:Number(cookies.find(item=>item.startsWith(name+'='))?.slice(name.length+1).split('.')[0])||0}))
      .sort((a,b)=>b.expiry-a.expiry).slice(3,11);
    return redirect('https://github.com/login/oauth/authorize?'+params,
      issue(attemptName(state),600,state,verifier,pairing),...older.map(({name})=>cookie(name,'',0)));
  }
  return redirect('https://github.com/login/oauth/authorize?' + params,
    issue(selectAccount ? selectionCookie : flowCookie, 600, state, verifier, requestId ?? ''));
}

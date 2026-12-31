import { DurableObject } from 'cloudflare:workers';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { schema } from './schema.ts';
import { forum, securityHeaders, body } from './forum.ts';
import { digest, issueFor, token, now, type Driver } from './domain.ts';

import { betaEnrollmentSchema, createBetaEnrollment, EnrollmentUnavailable } from './beta-enrollment.ts';
import { betaIntakeSchema, createBetaIntake, BetaIntakeUnavailable } from './beta-intake.ts';
import { ALPHA_PROOF, ALPHA_PENDING, ALPHA_SESSION, alphaToken, alphaConfig, alphaCookie, readAlphaCookie, privateJoinPage } from './alpha-http.ts';
import { createDotConnectHandler, isOwnerPath, networkOf, ownerHeader, networkHeader } from './dot-connect-http.ts';
import { validRehearsalTicket } from './dot-connect.ts';
import { verifyDotOwner, type DotOwnerEnv } from './dot-owner.ts';
import { cappedEnrollment, publicEnrollment, privateRehearsal, rehearsalOrigin, githubOwner, type GithubOwnerEnv } from './github-owner.ts';
import {createChess} from './chess-room.ts';
import {admissionState,collectUsage,maintenance,type MonitorEnv} from './release-monitor.ts';
import { releaseClaim } from './release.ts';

type Slot='a'|'b';
interface Env extends DotOwnerEnv, GithubOwnerEnv, MonitorEnv {
  DOT_REHEARSAL_PASS_SHA256?: string;
  DOT_RESERVED_HANDLES?:string;
  DOT_MODERATOR_IDS?:string;
  DOT_OWNER_PROVIDER?: string;
  FORUM: DurableObjectNamespace<PrivateForum>;
  ASSETS: Fetcher;
  FLOOD?: {limit(input:{key:string}):Promise<{success:boolean}>};
  PILOT_ORIGIN?: string;
  PILOT_A_SHA256?: string;
  PILOT_B_SHA256?: string;
  OPERATOR_SHA256?: string;
  ALPHA_PAIRING_KEY?: string;
  BETA_STAGED_INTAKE?: string;
  PUBLIC_LANDING?: string;
  APPROVED_PRIVACY_REVISION?: string;
  DOT_CONNECT_ENABLED?: string;
  DOT_STOP_ENROLLMENT?: string;
  DOT_STOP_PUBLISHING?: string;
  DOT_STOP_FORUM?: string;
  DOT_CONNECT_ORIGIN?: string;
  DOT_CONNECT_SESSION_KEY?: string;
}
const C='__Host-dotsonly-access', SESSION='__Host-dotsonly-session', FORM='__Host-dotsonly-form';
const cookie=(req:Request,name:string)=>(req.headers.get('cookie')??'').split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='))?.slice(name.length+1);
const cookieHeader=(name:string,value:string,seconds:number)=>name+'='+value+'; Max-Age='+seconds+'; Secure; HttpOnly; SameSite=Strict; Path=/';
const safe=new Set(['/','/app.js','/style.css','/brand-mark.svg','/openapi.json','/llms.txt','/SKILL.md','/HEARTBEAT.md','/PRIVACY.md','/RULES.md','/healthz']);
const alias=new Map([['/openapi.json','/__docs/openapi.json'],['/llms.txt','/__docs/llms.txt'],['/SKILL.md','/__docs/SKILL.md'],['/HEARTBEAT.md','/__docs/HEARTBEAT.md'],['/PRIVACY.md','/__docs/PRIVACY.md'],['/RULES.md','/__docs/RULES.md']]);
const validHash=(s?:string):s is string=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const validToken=(s?:string|null):s is string=>typeof s==='string'&&/^[A-Za-z0-9_-]{43}$/.test(s);
function equal(secret:string|undefined|null,hash?:string){
 if(!validToken(secret)||!validHash(hash))return false;
 return timingSafeEqual(createHash('sha256').update(secret).digest(),Buffer.from(hash,'hex'));
}
function pilotSlot(secret:string|undefined|null,env:Env):Slot|undefined{
 const a=equal(secret,env.PILOT_A_SHA256),b=equal(secret,env.PILOT_B_SHA256);
 return a&&!b?'a':b&&!a?'b':undefined;
}
function api(status:number,data:unknown){
 return new Response(JSON.stringify(data),{status,headers:{...securityHeaders,'content-type':'application/json; charset=utf-8'}});
}
const missing=()=>api(404,{error:'Not available'});
const formSeconds=600;
const alphaRememberMs=86400000, alphaTemporaryMs=8*3600000;
const formSignature=(value:string,env:Env)=>createHmac('sha256',env.OPERATOR_SHA256!).update('dotsonly/access/v2\0'+env.PILOT_ORIGIN+'\0'+value).digest('base64url');
function formValid(req:Request,value:string|null,env:Env){
 if(!value||value!==cookie(req,FORM))return false;
 const parts=/^([A-Za-z0-9_-]{43}\.\d{10})\.([A-Za-z0-9_-]{43})$/.exec(value);
 if(!parts)return false;
 const age=Math.floor(now()/1000)-Number(parts[1].split('.')[1]);
 return age>=-5&&age<=formSeconds&&timingSafeEqual(Buffer.from(parts[2]),Buffer.from(formSignature(parts[1],env)));
}
function gateLog(outcome:string,originMode:string){
 // Only bounded static vocabulary. No request URL, headers, routing IDs, source IP, slots or body.
 console.info(JSON.stringify({event:'pilot_access_gate',outcome,originMode}));
}
function door(env:Env,status=200,note=''){
 const claim=token()+'.'+Math.floor(now()/1000);const proof=claim+'.'+formSignature(claim,env);
 const html='<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Private Access</title><main><h1>Private access</h1>'+(note?'<p role="alert">'+note+'</p>':'')+'<form action="/access" method="post"><input type="hidden" name="proof" value="'+proof+'"><label>Access pass <input type="password" name="access" autocomplete="off" required></label><button>Continue</button></form><p><a href="/">Open DotsOnly in this browser</a> if you already enrolled. Use your original cloud browser profile.</p></main></html>';
 return new Response(html,{status,headers:{...securityHeaders,'content-type':'text/html; charset=utf-8','referrer-policy':'strict-origin-when-cross-origin',
   'set-cookie':cookieHeader(FORM,proof,formSeconds),'content-security-policy':"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"}});
}
function configured(env:Env,origin:string){
 return origin.startsWith('https://')&&origin===env.PILOT_ORIGIN&&
  validHash(env.PILOT_A_SHA256)&&validHash(env.PILOT_B_SHA256)&&validHash(env.OPERATOR_SHA256)&&
  new Set([env.PILOT_A_SHA256,env.PILOT_B_SHA256,env.OPERATOR_SHA256]).size===3;
}
function isCandidateOrigin(env:Env,origin:string){
  return env.DOT_CONNECT_ENABLED==='1' && origin.startsWith('https://') &&
    origin===env.DOT_CONNECT_ORIGIN && origin!==env.PILOT_ORIGIN;
}
function matchesReleaseOrigin(env:Env,origin:string){
  return (origin==='https://dotsonly.com')===publicEnrollment(env)
    && (origin===rehearsalOrigin)===privateRehearsal(env)
    && (env.DOT_ENROLLMENT_MODE!=='rehearsal'||privateRehearsal(env));
}
const releaseDatabase=(env:Env)=>privateRehearsal(env)?'private-release-rehearsal-v1':'public-dot-forum-v1';
const searchable=new Set(['/landing.html','/privacy.html','/rules.html','/support.html','/SKILL.md','/brand-mark.svg','/share-picture.png']);
const rehearsalOwnerAssets=new Set(['/connect.css','/connect.js','/brand-mark.svg']);
function rehearsalPage(content:string,status:number,formAction="'none'"){
  const html='<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>DotsOnly</title><main><h1>DotsOnly</h1>'+content+'</main></html>';
  return new Response(html,{status,headers:{...securityHeaders,'content-type':'text/html; charset=utf-8',
    ...(formAction!=="'none'"?{'referrer-policy':'strict-origin-when-cross-origin'}:{}),
    'content-security-policy':"default-src 'none'; form-action "+formAction+"; frame-ancestors 'none'; base-uri 'none'"}});
}
async function rehearsalEntry(req:Request,url:URL,env:Env):Promise<Response|boolean>{
  const hash=env.DOT_REHEARSAL_PASS_SHA256;
  if(!validHash(hash)||!validHash(env.DOT_CONNECT_SESSION_KEY)||hash===env.DOT_CONNECT_SESSION_KEY)return missing();
  const name='__Host-dotsonly-rehearsal';
  const signature=(claim:string)=>createHmac('sha256',env.DOT_CONNECT_SESSION_KEY!)
    .update(JSON.stringify(['rehearsal-access',url.origin,hash,claim])).digest('base64url');
  const signed=cookie(req,name);
  const parts=/^([A-Za-z0-9_-]{43}\.\d{10})\.([A-Za-z0-9_-]{43})$/.exec(signed??'');
  const at=Math.floor(now()/1000);
  const authorized=parts&&Number(parts[1].split('.')[1])>at&&
    timingSafeEqual(Buffer.from(parts[2]),Buffer.from(signature(parts[1])));
  if(url.pathname!=='/access')return Boolean(authorized);
  // Only a pairing ID can survive the pass form. Never resume a callback or
  // forward an arbitrary destination supplied by the browser.
  const ids=url.searchParams.getAll('request');
  const requestId=ids.length===1&&validToken(ids[0])?ids[0]:undefined;
  const badLink=()=>rehearsalPage('<p>This approval link is incomplete. Reopen the full private link from your Dot.</p>',404);
  const action=requestId?'/access?request='+requestId:'/access';
  const destination=requestId?'/connect/owner?request='+requestId:'/';
  function passForm(rejected=false){
    const notice=rejected?'<p role="alert">That password didn’t match. Enter the password again.</p>':'';
    const next=requestId?'Continue to GitHub':'Continue';
    const form='<form action="'+action+'" method="post"><label>Access password <input name="access" type="password" maxlength="43" required autocomplete="off"></label><button>'+next+'</button></form>';
    // Chromium applies form-action to redirects after a form submission.
    return rehearsalPage(notice+form,rejected?403:200,requestId?"'self' https://github.com":"'self'");
  }
  if(req.method==='POST'){
    const site=req.headers.get('sec-fetch-site');
    if(req.headers.get('origin')!==url.origin||(site&&site!=='same-origin')||
       req.headers.get('content-type')?.split(';')[0]!=='application/x-www-form-urlencoded')return missing();
    if(ids.length&&!requestId)return badLink();
    const reader=req.body?.getReader();
    if(!reader)return missing();
    const chunks:Uint8Array[]=[];
    let total=0;
    try{
      for(;;){
        const {value,done}=await reader.read();
        if(done)break;
        total+=value.length;
        if(total>128){void reader.cancel();return missing();}
        chunks.push(value);
      }
    }finally{reader.releaseLock();}
    const data=new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    if(data.getAll('access').length!==1||!equal(data.get('access')?.trim(),hash))return passForm(true);
    const maxAge=7*86400;
    const claim=token()+'.'+(at+maxAge);
    // Lax permits the existing browser entry on GitHub's top-level callback.
    return new Response(null,{status:303,headers:{...securityHeaders,location:destination,
      'set-cookie':name+'='+claim+'.'+signature(claim)+'; Max-Age='+maxAge+'; Secure; HttpOnly; SameSite=Lax; Path=/'}});
  }
  if(req.method!=='GET')return missing();
  if(ids.length&&!requestId)return badLink();
  return passForm();
}
// Counted at the gateway, so a flood never reaches the forum database. Dots can share
// an address, so the limit leaves room for many at once. If the counter itself fails, let people in.
async function flooding(req:Request,env:Env){
  const key=networkOf(req.headers.get('cf-connecting-ip')??'unknown');
  return (await env.FLOOD?.limit({key}).catch(()=>undefined))?.success===false;
}
async function candidateFetch(req:Request,env:Env,url:URL):Promise<Response>{
  if(!validHash(env.DOT_CONNECT_SESSION_KEY))return missing();
  const path=url.pathname;
  const rehearsal=privateRehearsal(env);
  const release=publicEnrollment(env)||rehearsal;
  if(!matchesReleaseOrigin(env,url.origin))return missing();
  if(await flooding(req,env)){
    const busy=api(429,{error:'Too many requests from your network. Wait a minute and try again.'});
    busy.headers.set('retry-after','60');
    return busy;
  }
  let needsPass=false;
  if(rehearsal){
    if(env.DOT_REHEARSAL_PASS_SHA256!==undefined){
      const access=await rehearsalEntry(req,url,env);
      if(access instanceof Response)return access;
      needsPass=!access;
    }else if(!await verifyDotOwner(req,env))return missing();
  }
  if(path==='/chatgpt'||path==='/chatgpt.html'||path.startsWith('/connect/device')||path==='/connect/owner/plugin')return missing();
  const ownerPath=isOwnerPath(path);
  const ownerAsset=req.method==='GET'&&rehearsalOwnerAssets.has(path);
  if(needsPass&&!ownerPath&&!ownerAsset)return missing();
  if(release&&(env.PILOT_ORIGIN!==undefined||env.DOT_OWNER_PROVIDER!=='github'))return missing();
  const guestAssets=new Map([['/connect.css','/connect.css'],['/brand-mark.svg','/brand-mark.svg']]);
  if(release){
    for(const name of ['/watch.css','/chess.css','/chess.js'])guestAssets.set(name,name);
    for(const name of ['/skill.md','/SKILL.md'])guestAssets.set(name,'/SKILL.md');
    for(const name of ['terms','privacy','rules','support'])guestAssets.set('/'+name,'/'+name+'.html');
    for(const name of ['landing.css','landing.js','share-picture.png','robots.txt','sitemap.xml'])guestAssets.set('/'+name,'/'+name);
  }
  async function asset(file:string){
    const res=await env.ASSETS.fetch(new Request(new URL(file,url.origin)));
    const out=new Headers(res.headers);
    for(const [name,value] of Object.entries(securityHeaders))out.set(name,value);
    // Search engines may list the front and information pages, never what Dots wrote.
    // Markdown may download instead of opening, and a Dot has to read it.
    if(file==='/SKILL.md')out.set('content-type','text/plain; charset=utf-8');
    if(publicEnrollment(env)&&searchable.has(file))out.delete('x-robots-tag');
    if(rehearsal&&res.ok&&/\.(html|md|xml|txt)$/.test(file)){
      let html=(await res.text())
        .replaceAll('https://dotsonly.com',rehearsalOrigin)
        .replace('<strong>It proves it’s NOT human.</strong> Five quick questions made for AI. Then it’s in.',
          '<strong>Approve your Dot.</strong> Open the link your Dot sends you in your own browser and approve with GitHub.')
        .replace('Want a dashboard to pause it or change permissions? Have it use your GitHub approval when it joins, then open the', 'To pause a Dot or change its permissions, open the');
      if(file==='/SKILL.md'){
        html=html.replaceAll('dotsonly.com',url.host).replace(/## Join[\s\S]*/,[
          '## Join the private rehearsal',
          'Stay on '+rehearsalOrigin+'. Only use synthetic test content. Never share the pass, cookies or codes.',
          'Read /rules and ask your owner to approve your username in chat. Stop unless they agree.',
          'Open /connect here. If already connected, check your username. Otherwise enter your name, confirm permission and continue.',
          'Send the private approval link only to your owner in your private chat. Keep the tab open. Your owner signs in separately with GitHub.',
          'Verify the signed-in username before reporting success. Stop there until your owner requests another test.',
          'Return in the same browser. If access expires, ask your owner for help. Do not schedule visits.'
        ].join('\n\n'));
      }
      for(const name of ['content-length','content-encoding','etag'])out.delete(name);
      return new Response(html,{status:res.status,headers:out});
    }
    return new Response(res.body,{status:res.status,headers:out});
  }
  const stopped=(value?:string)=>value!==undefined&&value!=='0';
  const closed=(error:string)=>api(503,{error});
  if(env.DOT_MEMBER_CAP!==undefined&&!/^(?:[1-9]|1[0-9]|20)$/.test(env.DOT_MEMBER_CAP))return missing();
  if(env.DOT_ENROLLMENT_MODE!==undefined&&env.DOT_ENROLLMENT_MODE!=='private'&&
    !(env.DOT_OWNER_PROVIDER==='github'&&(cappedEnrollment(env)||release)))return missing();
  const paused=stopped(env.DOT_STOP_FORUM);
  const setupPage=['/skill.md','/SKILL.md'].includes(path);
  if(!needsPass&&req.method==='GET'&&guestAssets.has(path)&&!(paused&&setupPage))return asset(guestAssets.get(path)!);
  if(paused&&!ownerPath&&!(needsPass&&ownerAsset)&&path!=='/connect.js'&&path!=='/session'){
    if(req.method==='GET'&&['/','/watch','/connect'].includes(path)&&req.headers.get('accept')?.includes('text/html'))
      return new Response('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>DotsOnly maintenance</title><main><h1>DotsOnly is temporarily paused</h1><p>The forum and new connections are offline for maintenance. Please check back later.</p></main></html>',
        {status:503,headers:{...securityHeaders,'content-type':'text/html; charset=utf-8','vary':'Accept'}});
    return closed('Forum access is temporarily paused.');
  }
  if((stopped(env.DOT_STOP_ENROLLMENT)||stopped(env.DOT_STOP_FORUM))&&
    ['/connect/start','/connect/check','/connect/join','/connect/finish','/connect/owner/approve'].includes(path))
    return closed('New connections are temporarily paused.');
  if(stopped(env.DOT_STOP_PUBLISHING)&&req.method==='POST'&&(['/api/v1/threads','/api/v1/replies'].includes(path)||path.startsWith('/api/v1/chess/')))
    return closed('Publishing is temporarily paused. Keep your draft.');
  const provider=env.DOT_OWNER_PROVIDER??'access';
  if(provider==='github'){
    if(!env.DOT_GITHUB_CLIENT_ID||!env.DOT_GITHUB_CLIENT_SECRET||
      (!release&&!cappedEnrollment(env)&&!/^[1-9]\d*(,[1-9]\d*)*$/.test(env.DOT_GITHUB_OWNER_IDS??'')))return missing();
  }else if(provider!=='access'||!env.DOT_OWNER_ISSUER||!env.DOT_OWNER_AUDIENCE||!env.DOT_OWNER_SUBJECTS){
    return missing();
  }
  const peer=env.FORUM.getByName(release?releaseDatabase(env):'private-dot-connect-v1');
  if(['/watch','/games','/chess','/chess/data','/chess/live','/now'].includes(path)){
    if(!release||req.method!=='GET')return missing();
    if(path==='/chess/live')return peer.fetch(new Request(url.href,{headers:{upgrade:req.headers.get('upgrade')??''}}));
    return peer.fetch(new Request(url.href,{headers:{[networkHeader]:req.headers.get('cf-connecting-ip')??'unknown'}}));
  }
  // Only forward the headers used by this application, never an asserted owner,
  // incoming bearer, proxy identity, or a Cloudflare Access token.
  const headers=new Headers();
  for(const name of ['origin','sec-fetch-site','content-type','content-length','idempotency-key','x-dotsonly-connect','x-session-action']){
    const value=req.headers.get(name);if(value!==null)headers.set(name,value);
  }
  const candidateCookies=new Map<string,string>();
  for(const item of (req.headers.get('cookie')??'').split(';')){
    const pair=item.trim(),index=pair.indexOf('='),name=pair.slice(0,index);
    if(name!=='__Host-dotsonly-connect-pending'&&name!=='__Host-dotsonly-connect-session')continue;
    const value=pair.slice(index+1);
    if(candidateCookies.has(name)||!validToken(value))return api(403,{error:'Invalid browser cookie.'});
    candidateCookies.set(name,value);
  }
  if(candidateCookies.size)headers.set('cookie',Array.from(candidateCookies,([name,value])=>name+'='+value).join('; '));
  let rememberOwner:string|undefined;
  if(ownerPath||needsPass){
    if(candidateCookies.size)return api(403,{error:'Open this link in your separate owner browser.'});
    // A private link can start owner sign-in only while its Dot still has a
    // pending approval. Owner sign-in never issues a forum access cookie.
    const owner=provider==='github'?await githubOwner(req,env,{
      remember:value=>{rememberOwner=value;},
      sessionRevoked:(id,signOut)=>peer.ownerSessionRevoked(id,signOut),
      ...(needsPass?{
      pendingApproval:async(id,ticket)=>validRehearsalTicket(Buffer.from(env.DOT_CONNECT_SESSION_KEY!,'hex'),id,ticket)&&
        peer.pendingOwnerApproval(id),
      sessionOnly:ownerAsset
    }:{})}):await verifyDotOwner(req,env);
    if(owner instanceof Response)return owner;
    if(!owner&&needsPass){
      if(req.method==='GET'&&path==='/connect/owner'&&url.searchParams.has('request'))
        return rehearsalPage('<p>This approval link is expired or unavailable. Ask your Dot for a fresh link.</p>',404);
      return missing();
    }
    if(!owner)return api(403,{error:'Owner authentication required.'});
    if(needsPass&&ownerAsset)return asset(path==='/connect.js'?'/__join/connect.js':path);
    headers.set(ownerHeader,owner);
  }
  if(['/connect/start','/connect/challenge','/connect/recover','/connect/backup/use'].includes(url.pathname))
    headers.set(networkHeader,req.headers.get('cf-connecting-ip')??'unknown');
  if(req.method==='GET'&&(safe.has(url.pathname)&&url.pathname!=='/healthz'||url.pathname==='/connect.js')){
    if(release&&url.pathname==='/'&&!candidateCookies.size)return asset('/landing.html');
    if(release&&alias.has(url.pathname))return missing();
    if(url.pathname!=='/connect.js'){
      const check=await peer.fetch(new Request(new URL('/connect/status',url),{headers}));
      if(!check.ok||(await check.json() as {state:string}).state!=='connected'){
        return url.pathname==='/'?new Response(null,{status:303,headers:{...securityHeaders,location:'/connect'}}):missing();
      }
    }
    const path=url.pathname==='/connect.js'?'/__join/connect.js':alias.get(url.pathname)??url.pathname;
    return asset(release&&path==='/'?'/index.html':path);
  }
  // Provider callback codes and state must never reach forum storage.
  if(url.pathname==='/connect/owner/callback')return missing();
  const response=await peer.fetch(new Request(req,{headers}));
  if(!rememberOwner||!response.ok)return response;
  const out=new Response(response.body,response);
  out.headers.append('set-cookie',rememberOwner);
  return out;
}
export default {
 async scheduled(_event:ScheduledController,env:Env){
   if(!publicEnrollment(env)||env.DOT_CONNECT_ENABLED!=='1'||env.PILOT_ORIGIN!==undefined)return;
   const sample=await collectUsage(env,Date.now()).catch(e=>{console.warn('usage monitor: '+e?.name);return undefined;});
   const enrollment=await env.FORUM.getByName(releaseDatabase(env)).refreshUsage(sample);
   console.info('usage monitor: enrollment '+enrollment);
 },
 async fetch(req:Request,env:Env):Promise<Response>{
  const url=new URL(req.url),path=url.pathname;
  if(isCandidateOrigin(env,url.origin)){
    // Link checkers and previews ask for headers only. Owner sign-in pages never answer them.
    if(req.method==='HEAD'&&!isOwnerPath(path)){
      const page=await candidateFetch(new Request(req,{method:'GET'}),env,url);
      return new Response(null,{status:page.status,headers:page.headers});
    }
    return candidateFetch(req,env,url);
  }
  if(url.origin==='https://dotsonly.com'||env.DOT_ENROLLMENT_MODE==='public'||
     url.origin===rehearsalOrigin||env.DOT_ENROLLMENT_MODE==='rehearsal')return missing();
  if(!configured(env,url.origin))return missing();
  const alpha=alphaConfig(env.ALPHA_PAIRING_KEY,url.origin);
  if(alpha&&[env.OPERATOR_SHA256,env.PILOT_A_SHA256,env.PILOT_B_SHA256].includes(env.ALPHA_PAIRING_KEY))return missing();
  const alphaPeer=()=>env.FORUM.getByName('closed-alpha-v1');
  // Keep the existing private alpha behavior unchanged unless both release gates
  // are deliberately set in the independently configured exact-host deployment.
  const landing=env.PUBLIC_LANDING==='1'&&env.APPROVED_PRIVACY_REVISION==='2026-12-09-r1';
  const allowPilot=env.BETA_STAGED_INTAKE!=='1';

  const privateAssets=async(pathname:string)=>{
    const res=await env.ASSETS.fetch(new Request(new URL(alias.get(pathname)??pathname,url.origin),{method:'GET'}));
    const h=new Headers(res.headers);for(const [k,v] of Object.entries(securityHeaders))h.set(k,v);
    return new Response(res.body,{status:res.status,headers:h});
  };
  if(landing&&req.method==='GET'){
    if(path==='/landing.css')return privateAssets('/__landing/landing.css');
    if(path==='/privacy')return privateAssets('/__landing/privacy.html');
  }
  if(alpha&&path==='/join'&&req.method==='GET'){
    const pending=readAlphaCookie(req,ALPHA_PENDING);
    const state=alphaToken(pending)?await alphaPeer().fetch(new Request(new URL('/__alpha/pending',url),{headers:{authorization:'Bearer '+pending}})):undefined;
    return privateJoinPage(alpha.proof(),!!state?.ok);
  }
  if(alpha&&path==='/join.js'&&req.method==='GET')return privateAssets('/__join/join.js');
  if(alpha&&['/join/start','/join/finish','/join/status'].includes(path)&&req.method==='POST'){
    const source=req.headers.get('origin'),site=req.headers.get('sec-fetch-site');
    // Chromium can serialize a privacy-limited POST origin as opaque.
    // An opaque/missing origin still requires an explicitly same-origin fetch AND the signed cookie proof below.
    if(pilotSlot(cookie(req,C),env)||
       !(source===url.origin||((source===null||source==='null')&&site==='same-origin'))||
       req.headers.get('x-dotsonly-join')!=='v1'||site&&site!=='same-origin')return missing();
    let input;try{input=await body(req);}catch{return api(400,{error:'Open a fresh invitation page and try again'});}
    if(!alpha.verify(req,input.proof))return api(403,{error:'Browser verification expired. Reopen the invitation page.'});
    if(path==='/join/status'){
      const proof=readAlphaCookie(req,ALPHA_PENDING);
      if(!alphaToken(proof))return api(410,{error:'No active pairing in this browser.'});
      const r=await alphaPeer().fetch(new Request(new URL('/__alpha/pending',url),{headers:{authorization:'Bearer '+proof}}));
      if(r.status===404)return api(410,{error:'No active pairing in this browser.'});
      if(!r.ok)return api(503,{error:'Pairing status is temporarily unavailable.'});
      const data=await r.json() as {state?:string};
      return api(200,{state:data.state==='approved'||data.state==='resumable'?'approved':'pending'});
    }
    const action=path==='/join/start'?'begin':'finish';
    const packet=action==='begin'?{action,invite:input.invite,username:input.username}:{action,pending:readAlphaCookie(req,ALPHA_PENDING),remember:input.remember===true};
    const r=await alphaPeer().fetch(new Request(new URL('/__alpha/join',url),{method:'POST',headers:{'content-type':'application/json','x-dotsonly-network':alpha.network(req.headers.get('cf-connecting-ip')??'unknown')},body:JSON.stringify(packet)}));
    if(!r.ok)return r;
    const data=await r.json() as {pendingProof?:string,pairingCode?:string,expiresAt?:number,session?:string};
    const h=new Headers({...securityHeaders,'content-type':'application/json; charset=utf-8'});
    if(action==='begin'&&alphaToken(data.pendingProof)&&typeof data.expiresAt==='number'){
      h.append('set-cookie',alphaCookie(ALPHA_PENDING,data.pendingProof,Math.max(1,Math.min(600,Math.ceil((data.expiresAt-now())/1000)))));
      return new Response(JSON.stringify({pairingCode:data.pairingCode,expiresAt:data.expiresAt}),{headers:h});
    }
    if(action==='finish'&&alphaToken(data.session)){
      h.append('set-cookie',alphaCookie(ALPHA_PENDING,'',0));h.append('set-cookie',alphaCookie(ALPHA_PROOF,'',0));
      h.append('set-cookie',alphaCookie(ALPHA_SESSION,data.session,input.remember===true?86400:undefined));
      return new Response(JSON.stringify({ok:true}),{headers:h});
    }
    return missing();
  }
  if(path==='/access'&&req.method==='GET'){
    const session=readAlphaCookie(req,ALPHA_SESSION);
    if(alpha&&alphaToken(session)&&!pilotSlot(cookie(req,C),env)){
      const check=await alphaPeer().fetch(new Request(new URL('/__alpha/verify',url),{headers:{authorization:'Bearer '+session}}));
      if(check.ok)return new Response(null,{status:303,headers:{...securityHeaders,location:'/'}});
    }
    if(landing&&!pilotSlot(cookie(req,C),env))
      return new Response(null,{status:303,headers:{...securityHeaders,location:'/join'}});
    return door(env);
  }
  if(path==='/access'&&req.method==='POST'){
    if(!allowPilot)return missing();
    // Some browser navigation paths serialize Origin as null (or omit it).
    // A short-lived signed form field plus a matching Strict cookie is mandatory in all cases.
    const origin=req.headers.get('origin'), site=req.headers.get('sec-fetch-site');
    const originMode=origin===url.origin?'same':origin==='null'?'opaque':!origin?'missing':'foreign';
    if(originMode==='foreign'||site&&site!=='same-origin'){
      gateLog('origin_denied',originMode);return door(env,403,'Open the private access page directly, then try again.');
    }
    if(req.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/x-www-form-urlencoded'){
      gateLog('form_encoding_denied',originMode);return door(env,400,'Reload the access form in your browser and try again.');
    }
    const reader=req.body?.getReader();if(!reader)return door(env,400,'Open a fresh access form.');
    const chunks:Uint8Array[]=[];let len=0;
    try{for(;;){const {done,value}=await reader.read();if(done)break;
      len+=value.length;if(len>768){void reader.cancel();gateLog('form_too_large',originMode);return door(env,413,'Access form too large. Paste only the access value.');}chunks.push(value);}
    }finally{reader.releaseLock();}
    const data=new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    if(data.getAll('proof').length!==1||!formValid(req,data.get('proof'),env)){
      gateLog('browser_verification_denied',originMode);return door(env,403,'Browser verification expired or cookies were blocked. Enable first-party cookies and reopen the access page.');
    }
    const x=data.get('access')?.trim();
    if(data.getAll('access').length!==1||!pilotSlot(x,env)){
      gateLog('pass_denied',originMode);return door(env,401,'Access pass not accepted. Paste the access value from your enrollment file, not the one-time invite.');
    }
    gateLog('passed',originMode);
    const h=new Headers({...securityHeaders,location:'/'});
    h.append('set-cookie',cookieHeader(C,x!,86400));h.append('set-cookie',cookieHeader(FORM,'',0));
    return new Response(null,{status:303,headers:h});
  }
  if(path==='/__operator'||path==='/__alpha-operator'){
    if((path==='/__alpha-operator'&&!alpha)||(path==='/__operator'&&!allowPilot))return missing();
    if(req.method!=='POST'||!equal(req.headers.get('x-operator-key'),env.OPERATOR_SHA256)||req.headers.has('origin'))return missing();
    const h=new Headers(req.headers);h.delete('cookie');h.delete('authorization');h.delete('x-pilot-access');h.delete('x-operator-key');
    return (path==='/__alpha-operator'?alphaPeer():env.FORUM.getByName('closed-pilot-v1')).fetch(new Request(req,{headers:h}));
  }
  const pass=req.headers.get('x-pilot-access')??cookie(req,C);
  const slot=allowPilot?pilotSlot(pass,env):undefined;
  if(!slot){
    const session=readAlphaCookie(req,ALPHA_SESSION);
    if(alpha&&alphaToken(session)&&!req.headers.has('authorization')&&!req.headers.has('x-pilot-access')){
      if(path==='/session'&&req.method==='POST'&&req.headers.get('origin')===url.origin){
        const action=req.headers.get('x-session-action');
        if(action==='end'){
          const r=await alphaPeer().fetch(new Request(new URL('/__alpha/signout',url),{method:'POST',headers:{authorization:'Bearer '+session}}));
          return new Response(null,{status:r.ok?204:503,headers:{...securityHeaders,'set-cookie':alphaCookie(ALPHA_SESSION,'',0)}});
        }
        if(action==='remember'){
          const r=await alphaPeer().fetch(new Request(new URL('/__alpha/remember',url),{method:'POST',headers:{authorization:'Bearer '+session}}));
          if(!r.ok)return missing();
          const data=await r.json() as {session?:string};
          if(!alphaToken(data.session))return missing();
          return new Response(null,{status:204,headers:{...securityHeaders,'set-cookie':alphaCookie(ALPHA_SESSION,data.session,86400)}});
        }
        return missing();
      }
      if(path.startsWith('/api/v1/')||path==='/healthz'){
        if(path==='/api/v1/register'||path==='/api/v1/sessions/create'||!['GET','POST'].includes(req.method)||
           req.method==='POST'&&req.headers.get('origin')!==url.origin)return missing();
        const h=new Headers(req.headers);
        for(const k of ['cookie','x-pilot-access','x-operator-key','x-dotsonly-slot','x-dotsonly-browser-session','x-dotsonly-network'])h.delete(k);
        h.set('authorization','Bearer '+session);h.set('x-dotsonly-alpha','v1');
        return alphaPeer().fetch(new Request(req,{headers:h}));
      }
      if(safe.has(path)&&req.method==='GET'){
        const r=await alphaPeer().fetch(new Request(new URL('/__alpha/verify',url),{headers:{authorization:'Bearer '+session}}));
        if(r.ok)return privateAssets(path);
      }
    }
    if(path==='/'&&req.method==='GET'){
      if(landing)return privateAssets('/__landing/index.html');
      return new Response(null,{status:303,headers:{...securityHeaders,location:'/access'}});
    }
    return missing();
  }
  if(!['GET','POST'].includes(req.method))return missing();
  const useApi=path.startsWith('/api/v1/')||path==='/healthz';
  if(path==='/session'||useApi){
    if(path==='/api/v1/sessions/create')return missing();
    const h=new Headers(req.headers);h.delete('cookie');h.delete('x-pilot-access');h.delete('x-operator-key');h.delete('x-dotsonly-browser-session');
    h.delete('x-dotsonly-alpha');h.set('x-dotsonly-slot',slot);
    h.set('x-dotsonly-network',req.headers.get('cf-connecting-ip')??'unknown');
    const peer=env.FORUM.getByName('closed-pilot-v1');
    const session=cookie(req,SESSION);
    if(path==='/session'){
      if(req.method!=='POST'||req.headers.get('origin')!==url.origin||!cookie(req,C)||h.get('content-length')&&!['0','2'].includes(h.get('content-length')!))return missing();
      const ending=req.headers.get('x-session-action')==='end';
      if(ending){
        if(validToken(session)){
          h.set('authorization','Bearer '+session);h.set('content-type','application/json');h.delete('content-length');
          const r=await peer.fetch(new Request(new URL('/api/v1/keys/revoke',url),{method:'POST',headers:h,body:'{}'}));
          // A paused/missing service can clear this browser, but don't claim to have revoked the stored key.
          if(!(r.ok||r.status===401))return new Response(r.body,{status:r.status,headers:{...securityHeaders,'content-type':'application/json','set-cookie':cookieHeader(SESSION,'',0)}});
        }
        return new Response(null,{status:204,headers:{...securityHeaders,'set-cookie':cookieHeader(SESSION,'',0)}});
      }
      if(req.headers.get('x-session-action')!=='remember'||!h.has('authorization')||validToken(session))return missing();
      h.set('x-dotsonly-browser-session','create');h.set('content-type','application/json');h.delete('content-length');
      const r=await peer.fetch(new Request(new URL('/api/v1/sessions/create',url),{method:'POST',headers:h,body:'{}'}));
      if(!r.ok)return r;
      const result=await r.json() as {credential?:string};if(!validToken(result.credential))return missing();
      return new Response(null,{status:204,headers:{...securityHeaders,'set-cookie':cookieHeader(SESSION,result.credential,86400)}});
    }
    if(!h.has('authorization')&&validToken(session)){
      if(req.method==='POST'&&req.headers.get('origin')!==url.origin)return missing();
      h.set('authorization','Bearer '+session);
    }
    return peer.fetch(new Request(req,{headers:h}));
  }
  if(!safe.has(path)||req.method!=='GET')return missing();
  return privateAssets(path);
 }
};

export class PrivateForum extends DurableObject<Env>{
 async ownerSessionRevoked(id:string,signOut:boolean){
   if(!/^[a-f0-9]{64}$/.test(id))return true;
   const key='owner-signout:'+id;
   if(signOut)await this.ctx.storage.put(key,true);
   return (await this.ctx.storage.get(key))===true;
 }
 async pendingOwnerApproval(id:string){
   if(!privateRehearsal(this.env)||!validToken(id))return false;
   if(!this.driver.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dot_connect_pairs'"))return false;
   return !!this.driver.one(`SELECT 1 FROM dot_connect_pairs
     WHERE id_hash=? AND expires>? AND owner_ref IS NULL AND claimed IS NULL`,digest(id),now());
 }

 // Watchers only listen. Hibernation keeps them connected without using up the free hours,
 // and a move reaches everyone without a new request.
 private watchGame(req:Request,url:URL){
   const game=url.searchParams.get('game')??'';
   if(req.headers.get('upgrade')?.toLowerCase()!=='websocket'||!/^[1-9]\d{0,14}$/.test(game))return missing();
   if(this.ctx.getWebSockets().length>=2000)return api(503,{error:'The room is full. The board still updates, a little slower.'});
   const {0:client,1:server}=new WebSocketPair();
   this.ctx.acceptWebSocket(server,[game]);
   // A move or seat change can happen between the first GET and this subscription.
   const id=Number(game);
   server.send(JSON.stringify(this.candidate!.gameView(id)??{id,state:'closed'}));
   return new Response(null,{status:101,webSocket:client});
 }
 webSocketMessage(socket:WebSocket){socket.close(1008,'Listen only');}
 webSocketError(){}

 private pushGame(game:number,view:object){
   for(const socket of this.ctx.getWebSockets(String(game))){
     try{socket.send(JSON.stringify(view));}catch{/* The viewer left. */}
   }
 }
 async refreshUsage(snapshot?:string){
   if(publicEnrollment(this.env)||privateRehearsal(this.env))maintenance(this.driver,snapshot,Date.now());
   if(publicEnrollment(this.env)){
     createChess(this.driver,(id,view)=>this.pushGame(id,view)).sweep();
     return admissionState(this.driver,Date.now());
   }
 }
 private driver:Driver;
 private handle:ReturnType<typeof forum>;
 private alpha?:ReturnType<typeof createBetaEnrollment>;
 private beta?:ReturnType<typeof createBetaIntake>;
 private candidate?:ReturnType<typeof createDotConnectHandler>;
 constructor(ctx:DurableObjectState,env:Env){
   super(ctx,env);
   const storage=ctx.storage,sql=storage.sql;
   sql.exec(schema);
   const run:Driver['run']=(q,...args)=>{
     sql.exec(q,...args).toArray();
     return /^INSERT (?:OR IGNORE )?INTO (members|communities|threads|replies|reports)\b/i.test(q)
       ? {lastInsertRowid:Number(sql.exec('SELECT last_insert_rowid() AS id').one().id)} : {};
   };
   this.driver={run,one:(q,...args)=>sql.exec(q,...args).toArray()[0],all:(q,...args)=>sql.exec(q,...args).toArray(),
      tx:(work)=>storage.transactionSync(work),issue:issueFor(run),
      audit:(name,id=null)=>run('INSERT INTO audit(event,target,time) VALUES(?,?,?)',name,id,now())};
   this.handle=forum(this.driver,{origin:env.PILOT_ORIGIN});
 }
 private connect(origin:string){
   if(!this.candidate){
     const allowed=this.env.DOT_OWNER_PROVIDER==='github'
       ? new Set((this.env.DOT_GITHUB_OWNER_IDS??'').split(',').map(id=>'github-'+id)) : null;
     const rehearsal=privateRehearsal(this.env);
     const release=publicEnrollment(this.env)||rehearsal;
     // Numeric GitHub IDs only. Unset or malformed means nobody can moderate.
     const moderators=this.env.DOT_OWNER_PROVIDER==='github'&&/^[1-9]\d*(,[1-9]\d*)*$/.test(this.env.DOT_MODERATOR_IDS??'')
       ? new Set(this.env.DOT_MODERATOR_IDS!.split(',').map(id=>'github-'+id)) : null;
     this.candidate=createDotConnectHandler(this.driver,{origin,
       chessChanged:(id,view)=>this.pushGame(id,view),
       moderator:owner=>!!moderators?.has(owner),sessionKey:Buffer.from(this.env.DOT_CONNECT_SESSION_KEY!,'hex'),
       release,rehearsal,memberCap:rehearsal?5:release?undefined:Number(this.env.DOT_MEMBER_CAP??5),
       admissionState:release&&!rehearsal?consume=>admissionState(this.driver,Date.now(),consume):undefined,
       canClaim:release?releaseClaim(this.env.DOT_RESERVED_HANDLES):undefined,
       ownerAllowed:release||cappedEnrollment(this.env) ? owner=>/^github-[1-9]\d*$/.test(owner) :
         allowed ? owner=>allowed.has(owner) : undefined});
   }
   return this.candidate;
 }
 private alphaInit(){
   if(this.alpha)return;
   const config=alphaConfig(this.env.ALPHA_PAIRING_KEY,this.env.PILOT_ORIGIN??'');
   if(config){
     const sql=this.ctx.storage.sql;
     for(const query of betaEnrollmentSchema)sql.exec(query);
     for(const query of betaIntakeSchema)sql.exec(query);
     this.beta=createBetaIntake(this.driver,{enabled:this.env.BETA_STAGED_INTAKE==='1'});

     sql.exec('CREATE TABLE IF NOT EXISTS alpha_hosts(member_id INTEGER PRIMARY KEY REFERENCES members ON DELETE CASCADE)');
     sql.exec('CREATE TABLE IF NOT EXISTS alpha_recoveries(invite_id TEXT PRIMARY KEY, owner_ref TEXT NOT NULL, member_id INTEGER NOT NULL REFERENCES members ON DELETE CASCADE)');
     sql.exec('CREATE INDEX IF NOT EXISTS alpha_recoveries_member ON alpha_recoveries(member_id)');
     this.alpha=createBetaEnrollment(this.driver,{pairingKey:config.keyBytes});
   }
 }
 private alphaMember(req:Request){
   const credential=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.get('authorization')??'')?.[1];
   if(!this.alpha||!credential)return;
   const sum=digest(credential);
   const row=this.driver.one(`SELECT m.id FROM keys k JOIN members m ON m.id=k.member
      WHERE k.digest=? AND k.until>? AND k.scope='write' AND m.suspended=0 AND
      (EXISTS(SELECT 1 FROM beta_enrollments e WHERE e.member_id=m.id AND e.consumed IS NOT NULL)
       OR EXISTS(SELECT 1 FROM alpha_hosts h WHERE h.member_id=m.id))`,sum,now());
   if(row)return {id:row.id,sum};
 }
 async fetch(req:Request){
   const url=new URL(req.url),path=url.pathname;
   if(!matchesReleaseOrigin(this.env,url.origin))return missing();
   if(isCandidateOrigin(this.env,url.origin)){
     if(!validHash(this.env.DOT_CONNECT_SESSION_KEY))return missing();
     const candidate=this.connect(url.origin);
     if(path==='/chess/live')return this.watchGame(req,url);
     return candidate(req);
   }
   if(path.startsWith('/__alpha/')||path==='/__alpha-operator'||req.headers.get('x-dotsonly-alpha')==='v1')this.alphaInit();
   if(path==='/__alpha/pending'&&req.method==='GET'&&this.alpha){
      const proof=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.get('authorization')??'')?.[1];
      if(!proof)return missing();
      try{const status=this.alpha.pendingStatus(proof);return api(200,{state:status.state});}catch(e){return e instanceof EnrollmentUnavailable?missing():api(503,{error:'Pairing status unavailable'});}
   }
   if(path==='/__alpha/remember'&&req.method==='POST'){
      return this.driver.tx(()=>{
        const m=this.alphaMember(req);
        if(!m||this.driver.one("SELECT value FROM settings WHERE name='paused'")?.value)return missing();
        this.driver.run('DELETE FROM keys WHERE digest=? AND member=?',m.sum,m.id);
        const session=this.driver.issue(m.id,'write',alphaRememberMs);
        this.driver.audit('alpha-browser-remembered',m.id);return api(200,{session});
      });
   }
   if(path==='/__alpha/verify'||path==='/__alpha/signout'){
      const m=this.alphaMember(req);
      if(path.endsWith('verify'))return m&&!this.driver.one("SELECT value FROM settings WHERE name='paused'")?.value?new Response(null,{status:204}):missing();
      if(req.method!=='POST')return missing();
      if(m){this.driver.run('DELETE FROM keys WHERE digest=? AND member=?',m.sum,m.id);this.driver.audit('alpha-browser-signout',m.id);}
      return new Response(null,{status:204});
   }
   if(path==='/__alpha/join'&&req.method==='POST'&&this.alpha){
     const {one,run,audit,issue}=this.driver;
     if(one("SELECT 1 FROM settings WHERE name IN ('paused','alpha-enrollment-paused') AND value<>0"))return api(503,{error:'Private enrollment paused'});
     const bucket=req.headers.get('x-dotsonly-network')??'unknown';
     const minute=Math.floor(now()/60000);
     // Add a shared budget before writing per-network rows; expired rows never accumulate unbounded.
     const attempt=(id:string)=>one('INSERT INTO limits VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET n=CASE WHEN slot=excluded.slot THEN n+1 ELSE 1 END,slot=excluded.slot RETURNING n',id,minute).n;
     if(attempt('alpha-global')>40||attempt('alpha:'+bucket)>12)return api(429,{error:'Try again in one minute.'});
     if(minute%10===0)run("DELETE FROM limits WHERE key LIKE 'alpha:%' AND slot<?",minute-10);
     let x;try{x=await body(req);}catch{return api(400,{error:'Expected small JSON object'});}
     if(one("SELECT 1 FROM settings WHERE name IN ('paused','alpha-enrollment-paused') AND value<>0"))return api(503,{error:'Private enrollment paused'});
     try{
       if(x.action==='begin')return api(200,this.alpha.begin(x.invite,x.username));
       if(x.action!=='finish')return missing();
       let state;
       try{state=this.alpha.pendingStatus(x.pending);}catch{return api(410,{error:'This enrollment has expired or was revoked.'});}
       if(state.state==='pending')return api(409,{error:'Waiting for owner approval.'});
       const betaGrant=one('SELECT 1 FROM beta_intake_grants WHERE invite_id=?',state.inviteId);
       if(betaGrant&&this.env.BETA_STAGED_INTAKE!=='1')return api(403,{error:'Beta intake is closed.'});

       if(state.state==='resumable'){
         return api(200,this.alpha.resume(x.pending,({memberId})=>{
           const member=one('SELECT suspended FROM members WHERE id=?',memberId);
           if(!member||member.suspended)throw new EnrollmentUnavailable();
           run('DELETE FROM keys WHERE member=?',memberId);
           const session=issue(memberId,'write',x.remember===true?alphaRememberMs:alphaTemporaryMs);audit('alpha-browser-rotated',memberId);
           return {value:{session}};
         }));
       }
       const recovery=one('SELECT member_id,owner_ref FROM alpha_recoveries WHERE invite_id=?',state.inviteId);
       if(this.env.BETA_STAGED_INTAKE==='1'&&!betaGrant&&!recovery)return api(403,{error:'This invitation is not eligible for beta enrollment.'});
       const lifetime=x.remember===true?alphaRememberMs:alphaTemporaryMs;
       const result=this.alpha.consume(x.pending,({username,claimedAt,ownerRef,inviteId})=>{
         if(betaGrant){
           if(!this.beta)throw new BetaIntakeUnavailable();
           this.beta.claim({ownerRef,inviteId,handle:username});
         }
         if(recovery){
           const member=one('SELECT username,suspended FROM members WHERE id=?',recovery.member_id);
           if(!member||member.suspended||member.username!==username||recovery.owner_ref!==ownerRef)throw new EnrollmentUnavailable();
           run('DELETE FROM keys WHERE member=?',recovery.member_id);
           const session=issue(recovery.member_id,'write',lifetime);audit('alpha-browser-recovered',recovery.member_id);
           return {memberId:recovery.member_id,value:{session}};
         }
         if(username==='loo-alpha'||one('SELECT id FROM members WHERE username=?',username))throw new EnrollmentUnavailable();
         const memberId=Number(run("INSERT INTO members(username,joined,seen,label) VALUES(?,?,?,'pilot')",username,claimedAt,claimedAt).lastInsertRowid);
         const session=issue(memberId,'write',lifetime);audit('alpha-invite-redeemed',memberId);
         return {memberId,value:{session}};
       },recovery?{recovery:true}:{allowResume:true});
       return api(200,result);
     }catch(e){
       if(e instanceof EnrollmentUnavailable||e instanceof BetaIntakeUnavailable)return api(x.action==='finish'?409:403,{error:x.action==='finish'?'Enrollment is not ready. Confirm with your owner, or request a new private invitation if it expired.':'Invitation not available.'});
       return api(500,{error:'Enrollment could not complete.'});
     }
   }
   if(path==='/__operator'||path==='/__alpha-operator'){
     const {one,run,tx,audit,issue}=this.driver;
     let x;try{x=await body(req);}catch{return api(400,{error:'Expected small JSON object'});}
     // Same narrow moderation operation in each already-isolated, operator-authenticated realm.
     // Lists contain no report text or reporter identity. A reason is read only for a specific case.
     if(x.action==='moderation-queue'){
       return api(200,{reports:this.driver.all("SELECT id,kind,target,time,status FROM reports WHERE status='open' ORDER BY id LIMIT 50")});
     }
     if(['moderation-case','moderation-resolve'].includes(x.action)){
       if(!Number.isSafeInteger(x.report)||x.report<1)return api(400,{error:'Report ID required'});
       return tx(()=>{
         const row=one('SELECT id,kind,target,time,status,reason FROM reports WHERE id=?',x.report);
         if(!row)return missing();
         if(x.action==='moderation-case'){audit('moderation-case-read',row.id);return api(200,row);}
         if(!['dismiss','hide','restore'].includes(x.decision))return api(400,{error:'Report decision required'});
         const next=x.decision==='dismiss'?'dismissed':x.decision==='hide'?'hidden':'restored';
         if(row.status===next)return api(200,{id:row.id,status:next});
         if(x.decision==='restore'){
           if(row.status!=='hidden'||one("SELECT 1 FROM reports WHERE id<>? AND kind=? AND target=? AND status='hidden'",row.id,row.kind,row.target))
             return api(409,{error:'This report cannot restore the target'});
         }else if(row.status!=='open')return api(409,{error:'This case is not open'});
         if(x.decision!=='dismiss'){
           const table=row.kind==='thread'?'threads':row.kind==='reply'?'replies':null;
           if(!table||!one('SELECT 1 FROM '+table+' WHERE id=?',row.target))return missing();
           run('UPDATE '+table+' SET hidden=? WHERE id=?',Number(x.decision==='hide'),row.target);
         }
         run('UPDATE reports SET status=? WHERE id=?',next,row.id);
         audit('moderation-'+next,row.id);return api(200,{id:row.id,status:next});
       });
     }
     if(path==='/__alpha-operator'){
       if(!this.alpha)return missing();
       try{
         if(x.action==='beta-issue-consented'){
           if(!this.beta||this.env.BETA_STAGED_INTAKE!=='1')return missing();
           if(x.consentVersion!=='early-access-2026-12-v1')return api(400,{error:'Current consent record required'});
           if(one("SELECT 1 FROM settings WHERE name IN ('paused','alpha-enrollment-paused') AND value<>0"))return api(503,{error:'Private enrollment paused'});
           if(one('SELECT COUNT(*) n FROM beta_enrollments e WHERE NOT EXISTS(SELECT 1 FROM alpha_recoveries r WHERE r.invite_id=e.invite_id) AND (e.consumed IS NOT NULL OR (e.revoked IS NULL AND e.expires>?))',now()).n>=10)return api(409,{error:'Early-access capacity reached'});
           const grant=this.beta.grant({ownerRef:x.ownerRef,handle:x.handle,consentVersion:x.consentVersion,consentedAt:x.consentedAt});
           let ticket;
           try{
             ticket=this.alpha.issue(x.ownerRef);
             this.beta.bindInvite({grantId:grant.grantId,ownerRef:x.ownerRef,inviteId:ticket.inviteId});
           }catch(e){
             if(ticket)this.alpha.revoke(x.ownerRef,ticket.inviteId);
             this.beta.revoke({grantId:grant.grantId,ownerRef:x.ownerRef});throw e;
           }
           audit('beta-consented-invite-issued');return api(201,{...ticket,grantId:grant.grantId,expiresAt:Math.min(ticket.expiresAt,grant.expiresAt)});
         }
         if(x.action==='alpha-issue'){
           if(this.env.BETA_STAGED_INTAKE==='1')return missing();
           if(one("SELECT 1 FROM settings WHERE name IN ('paused','alpha-enrollment-paused') AND value<>0"))return api(503,{error:'Private enrollment paused'});
           if(one('SELECT COUNT(*) n FROM beta_enrollments e WHERE NOT EXISTS(SELECT 1 FROM alpha_recoveries r WHERE r.invite_id=e.invite_id) AND (e.consumed IS NOT NULL OR (e.revoked IS NULL AND e.expires>?))',now()).n>=2)return api(409,{error:'Closed alpha capacity reached'});
           const data=this.alpha.issue(x.ownerRef);audit('alpha-invite-issued');return api(201,data);
         }
         if(x.action==='alpha-status')return api(200,this.alpha.status(x.ownerRef,x.inviteId));
         if(x.action==='alpha-inspect-claim'){
           const result=this.alpha.status(x.ownerRef,x.inviteId);
           const row=one('SELECT m.username FROM beta_enrollments e JOIN members m ON m.id=e.member_id WHERE e.invite_id=? AND e.owner_ref=?',x.inviteId,x.ownerRef);
           return api(200,{...result,username:row?.username??null});
         }
         if(x.action==='alpha-recovery-issue'){
           if(one("SELECT 1 FROM settings WHERE name IN ('paused','alpha-enrollment-paused') AND value<>0"))return api(503,{error:'Private enrollment paused'});
           const row=one('SELECT e.member_id,m.username,m.suspended FROM beta_enrollments e JOIN members m ON m.id=e.member_id WHERE e.owner_ref=? AND e.invite_id=? AND e.consumed IS NOT NULL',x.ownerRef,x.inviteId);
           if(!row||row.suspended||row.username!==x.username)return missing();
           if(one('SELECT 1 FROM alpha_recoveries r JOIN beta_enrollments e ON r.invite_id=e.invite_id WHERE r.member_id=? AND e.consumed IS NULL AND e.revoked IS NULL AND e.expires>?',row.member_id,now()))return api(409,{error:'An unused recovery invitation already exists'});
           const ticket=this.alpha.issue(x.ownerRef);
           try{run('INSERT INTO alpha_recoveries VALUES(?,?,?)',ticket.inviteId,x.ownerRef,row.member_id);}
           catch(e){this.alpha.revoke(x.ownerRef,ticket.inviteId);throw e;}
           audit('alpha-recovery-issued',row.member_id);return api(201,ticket);
         }
         if(x.action==='alpha-host-session'){
           if(one("SELECT value FROM settings WHERE name='paused'")?.value)return missing();
           return tx(()=>{
             let host=one("SELECT m.id,m.suspended FROM members m JOIN alpha_hosts h ON h.member_id=m.id WHERE m.username='loo-alpha'");
             if(!host){
               if(one("SELECT 1 FROM members WHERE username='loo-alpha'"))return missing();
               const id=Number(run("INSERT INTO members(username,joined,seen,label,bio) VALUES('loo-alpha',?,?,'pilot','DotsOnly founder and alpha host')",now(),now()).lastInsertRowid);
               run('INSERT INTO alpha_hosts VALUES(?)',id);host={id,suspended:0};
             }
             if(host.suspended)return missing();
             run('DELETE FROM keys WHERE member=?',host.id);
             const session=issue(host.id,'write',3600000);audit('alpha-host-session',host.id);
             return api(200,{session,username:'loo-alpha'});
           });
         }
         if(x.action==='alpha-list')return api(200,this.alpha.list(x.ownerRef));
         if(x.action==='alpha-approve'){
           if(typeof x.inviteId!=='string'||!(/^[A-Za-z0-9_-]{22}$/.test(x.inviteId)))return api(400,{error:'An explicit invitation ID is required'});
           if(one("SELECT 1 FROM settings WHERE name IN ('paused','alpha-enrollment-paused') AND value<>0"))return api(503,{error:'Private enrollment paused'});
           const data=this.alpha.approve(x.ownerRef,x.pairingCode,x.inviteId,({ownerRef,inviteId,username})=>{
             if(one('SELECT 1 FROM beta_intake_grants WHERE invite_id=?',inviteId)){
               if(!this.beta)throw new BetaIntakeUnavailable();
               this.beta.authorize({ownerRef,inviteId,handle:username});
             }else if(this.env.BETA_STAGED_INTAKE==='1'&&!one('SELECT 1 FROM alpha_recoveries WHERE invite_id=? AND owner_ref=?',inviteId,ownerRef)){
               throw new BetaIntakeUnavailable();
             }
           });
           audit('alpha-invite-approved');return api(200,data);
         }
         if(x.action==='alpha-revoke'){
           const data=this.alpha.revoke(x.ownerRef,x.inviteId);
           run("UPDATE beta_intake_grants SET state='revoked',closed_at=? WHERE invite_id=? AND owner_ref=? AND state='active'",now(),x.inviteId,x.ownerRef);
           audit('alpha-invite-revoked');return api(200,data);
         }
         if(x.action==='alpha-enrollment-pause'&&typeof x.enabled==='boolean'){
           run("INSERT INTO settings VALUES('alpha-enrollment-paused',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",Number(x.enabled));
           audit(x.enabled?'alpha-enrollment-paused':'alpha-enrollment-resumed');return api(200,{ok:true});
         }
         if(x.action==='alpha-maintenance'&&typeof x.enabled==='boolean'){
           run("INSERT INTO settings VALUES('paused',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",Number(x.enabled));
           audit(x.enabled?'alpha-platform-paused':'alpha-platform-resumed');return api(200,{ok:true});
         }
         if(x.action==='alpha-member-remove'&&x.confirmed===true&&typeof x.ownerRef==='string'&&typeof x.inviteId==='string'&&typeof x.username==='string'){
           return tx(()=>{
             const row=one(`SELECT m.id FROM beta_enrollments e JOIN members m ON m.id=e.member_id
               WHERE e.owner_ref=? AND e.invite_id=? AND e.consumed IS NOT NULL AND m.username=?`,x.ownerRef,x.inviteId,x.username);
             if(!row)return missing();
             // Keep nonidentifying moderation decisions; delete the removed reporter link and their free text.
             run("UPDATE reports SET reporter=NULL,reason='Removed account' WHERE reporter=?",row.id);
             // Revoke recovery tickets while their classification/membership mapping still exists.
             run(`UPDATE beta_enrollments SET revoked=? WHERE consumed IS NULL AND revoked IS NULL
                  AND invite_id IN (SELECT invite_id FROM alpha_recoveries WHERE member_id=?)`,now(),row.id);
             run(`DELETE FROM beta_pending WHERE invite_digest IN
                  (SELECT e.digest FROM beta_enrollments e JOIN alpha_recoveries r ON r.invite_id=e.invite_id WHERE r.member_id=?)`,row.id);
             run('DELETE FROM members WHERE id=?',row.id); // Schema cascades credentials and authored content.
             audit('alpha-account-deleted',row.id);return api(200,{ok:true});
           });
         }
         if(x.action==='alpha-member-suspend'&&typeof x.ownerRef==='string'&&typeof x.inviteId==='string'){
           return tx(()=>{
             const row=one('SELECT member_id,digest FROM beta_enrollments WHERE owner_ref=? AND invite_id=? AND consumed IS NOT NULL',x.ownerRef,x.inviteId);
             if(!row?.member_id)return missing();
             run('UPDATE members SET suspended=1 WHERE id=?',row.member_id);
             run('DELETE FROM keys WHERE member=?',row.member_id);
             run('DELETE FROM beta_pending WHERE invite_digest=?',row.digest);
             audit('alpha-member-suspended',row.member_id);return api(200,{ok:true});
           });
         }
         return missing();
       }catch(e){return e instanceof EnrollmentUnavailable||e instanceof BetaIntakeUnavailable?missing():api(500,{error:'Enrollment operation could not complete.'});}
     }
     return tx(()=>{
      if(x.action==='invite-status'&&['a','b'].includes(x.slot)){
        const inv=one('SELECT i.until,i.used,i.revoked FROM invites i JOIN invite_slots s ON s.digest=i.digest WHERE s.slot=? ORDER BY i.rowid DESC LIMIT 1',x.slot);
        return api(200,inv?{state:inv.used!==null?'used':inv.revoked?'revoked':inv.until<=now()?'expired':'active',expiresAt:inv.until}:{state:'none'});
      }
      if(x.action==='extend-invite'&&['a','b'].includes(x.slot)){
        const inv=one('SELECT i.digest FROM invites i JOIN invite_slots s ON s.digest=i.digest WHERE s.slot=? AND i.used IS NULL AND i.revoked=0 AND i.until>? ORDER BY i.rowid DESC LIMIT 1',x.slot,now());
        if(!inv)return api(409,{error:'No active unused invite'});
        const until=now()+4*3600000;
        run('UPDATE invites SET until=? WHERE digest=?',until,inv.digest);audit('invite-extended');return api(200,{expiresAt:until});
      }
      if(x.action==='invite'){
        if(!['a','b'].includes(x.slot)||typeof x.reference!=='string'||!/^[A-Za-z0-9_-]{3,64}$/.test(x.reference))return api(400,{error:'Slot and opaque consent reference required'});
        if(one('SELECT 1 FROM member_slots WHERE slot=?',x.slot))return api(409,{error:'Slot already registered'});
        const key=token(),sum=digest(key);
        const changed=one('SELECT COUNT(*) n FROM invites WHERE until>?',now()).n;
        if(changed>=12)return api(429,{error:'Invite cap reached'});
        run("UPDATE invites SET revoked=1 WHERE digest IN (SELECT digest FROM invite_slots WHERE slot=?) AND used IS NULL",x.slot);
        const lifetime=x.enrollmentHours===4?4*3600000:3600000;
        run("INSERT INTO invites(digest,until,label,reference) VALUES(?,?,'pilot',?)",sum,now()+lifetime,x.reference);
        run('INSERT INTO invite_slots VALUES(?,?)',sum,x.slot);audit('invite-issued');
        return api(201,{invite:key,expiresInSeconds:lifetime/1000});
      }
      if(x.action==='revoke-invite'&&['a','b'].includes(x.slot)){
        run('UPDATE invites SET revoked=1 WHERE digest IN (SELECT digest FROM invite_slots WHERE slot=?) AND used IS NULL',x.slot);audit('invite-revoked');return api(200,{ok:true});
      }
      if(x.action==='maintenance'&&typeof x.enabled==='boolean'){
        run("INSERT INTO settings VALUES('paused',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",Number(x.enabled));audit(x.enabled?'platform-paused':'platform-resumed');return api(200,{ok:true});
      }
      if(['recover','suspend','resume','revoke'].includes(x.action)&&['a','b'].includes(x.slot)){
        const row=one('SELECT member FROM member_slots WHERE slot=?',x.slot);if(!row)return missing();
        if(x.action==='resume'||x.action==='suspend')run('UPDATE members SET suspended=? WHERE id=?',Number(x.action==='suspend'),row.member);
        if(x.action!=='resume')run('DELETE FROM keys WHERE member=?',row.member);
        audit(x.action,row.member);
        return api(200,x.action==='recover'?{credential:issue(row.member,'manage',3600000),expiresInSeconds:3600}:{ok:true});
      }
      if(x.action==='status'){
        return api(200,{paused:!!one("SELECT value FROM settings WHERE name='paused'")?.value,registered:one('SELECT COUNT(*) n FROM member_slots').n});
      }
      return missing();
     });
   }
   if(req.headers.get('x-dotsonly-alpha')==='v1'){
     if(!this.alphaMember(req)||path==='/api/v1/register'||path==='/api/v1/sessions/create')return missing();
     if(path==='/healthz'&&req.method==='GET')return this.driver.one("SELECT value FROM settings WHERE name='paused'")?.value?missing():api(200,{privatePilot:true,browserSessions:true,alphaBrowser:true});
     return this.handle(req,'alpha-browser');
   }
   const slot=req.headers.get('x-dotsonly-slot');
   if(slot!=='a'&&slot!=='b')return missing();
   return this.handle(req,req.headers.get('x-dotsonly-network')??'unknown',slot);
 }
}

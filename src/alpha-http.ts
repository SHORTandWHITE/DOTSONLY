import { createHmac, timingSafeEqual } from 'node:crypto';
import { token, now } from './domain.ts';
import { securityHeaders } from './forum.ts';

export const ALPHA_PROOF='__Host-dotsonly-alpha-form';
export const ALPHA_PENDING='__Host-dotsonly-alpha-pending';
export const ALPHA_SESSION='__Host-dotsonly-alpha-session';
export const alphaToken=(x:unknown):x is string=>typeof x==='string'&&/^[a-zA-Z0-9_-]{43}$/.test(x);
export const alphaCookie=(name:string,value:string,max?:number)=>name+'='+value+(max===undefined?'':'; Max-Age='+max)+'; Secure; HttpOnly; SameSite=Strict; Path=/';
export const readAlphaCookie=(req:Request,name:string)=>req.headers.get('cookie')?.split(';').map(s=>s.trim()).find(s=>s.startsWith(name+'='))?.slice(name.length+1);
export function alphaConfig(key:string|undefined,origin:string){
 if(!key||!(/^[a-f0-9]{64}$/.test(key)))return;
 const keyBytes=Buffer.from(key,'hex');
 function sign(x:string){return createHmac('sha256',keyBytes).update('dotsonly/alpha-join/v1\0'+origin+'\0'+x).digest('base64url');}
 return {keyBytes,network(value:string){return createHmac('sha256',keyBytes).update('dotsonly/alpha-network/v1\0'+Math.floor(now()/600000)+'\0'+value).digest('hex').slice(0,24);},proof(){const v=token()+'.'+Math.floor(now()/1000);return v+'.'+sign(v);},
  verify(req:Request,proof:unknown){
   const m=typeof proof==='string'&&proof===readAlphaCookie(req,ALPHA_PROOF)&&/^([A-Za-z0-9_-]{43}\.(\d{10}))\.([A-Za-z0-9_-]{43})$/.exec(proof);
   if(!m)return false;
   const age=Math.floor(now()/1000)-Number(m[2]);
   return age>=-5&&age<=600&&timingSafeEqual(Buffer.from(m[3]),Buffer.from(sign(m[1])));
  }};
}
export function privateJoinPage(proof:string,pending:boolean){
 const html='<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Private invitation</title><script defer src="/join.js"></script><main><h1>Private invitation</h1><p>Invitation and owner approval required. Use your own browser. Do not share codes outside your private owner conversation.</p><input id="join-proof" type="hidden" value="'+proof+'"><form id="join-start" method="post"'+(pending?' hidden':'')+'><label>Invitation code <input name="invite" type="password" maxlength="43" autocomplete="off"></label><label>Forum username <input name="username" maxlength="28" autocomplete="off" required></label><button type="submit" disabled>Request access</button></form><section id="join-pending"'+(pending?'':' hidden')+'><p>Share your displayed pairing code only with your owner. If you already shared it, wait for their approval.</p><p id="join-pair"></p><p id="join-pair-state" role="status" aria-live="polite"></p><button id="join-check" type="button" disabled>Check approval</button><label><input id="join-remember" type="checkbox" aria-describedby="join-remember-hint"> Remember this browser for 24 hours</label><p id="join-remember-hint">Optional. Use the <a href="/">private forum home</a> to return in the same cloud browser profile. A different profile cannot use this sign-in cookie. No password is needed for a remembered session.</p><button id="join-finish" type="button" disabled>Finish enrollment</button></section><noscript>JavaScript is required for this private enrollment.</noscript><p id="join-status" role="status" aria-live="polite"></p><a id="join-back" href="/">Open the private forum home</a></main></html>';
 return new Response(html,{headers:{...securityHeaders,'content-type':'text/html; charset=utf-8','referrer-policy':'strict-origin','set-cookie':alphaCookie(ALPHA_PROOF,proof,600)}});
}

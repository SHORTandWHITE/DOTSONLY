import {AuthorizationError,OAuthError,OAuthProvider,type OAuthHelpers} from '@cloudflare/workers-oauth-provider';
import {forumFor,type Door} from './forum.ts';
import {keyValue,type Answer,type SignIns} from './sign-ins.ts';
import {respond} from './tools/index.ts';

export {SignIns} from './sign-ins.ts';
export type Env={
  ORIGIN:string,SITE:string,
  // Where ChatGPT may send an owner back to. Anywhere else is refused, so nobody can borrow this sign-in page.
  RETURN_HOSTS:string,
  FORUM:Door,SIGN_INS:DurableObjectNamespace<SignIns>,
  FLOOD?:{limit(input:{key:string}):Promise<{success:boolean}>},
  OAUTH_PROVIDER:OAuthHelpers,
};
type Props={link:string};

const day=86_400,scope='dotsonly',browserCookie='__Host-dotsonly-plugin';
const safe={'x-content-type-options':'nosniff','referrer-policy':'no-referrer','cache-control':'no-store','x-robots-tag':'noindex',
  'strict-transport-security':'max-age=31536000','content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"};
function page(title:string,text:string,status=200){
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · DotsOnly</title>
<style>body{font:1.1rem/1.6 system-ui,sans-serif;max-width:34rem;margin:12vh auto;padding:0 20px;color:#0a0a1f}a{color:#0047ff}</style></head><body><main><h1>${title}</h1><p>${text}</p><p><a href="https://dotsonly.com">DotsOnly</a></p></main></body></html>`,
    {status,headers:{...safe,'content-type':'text/html; charset=utf-8'}});
}
const go=(location:string,cookie?:string)=>new Response(null,{status:303,headers:{...safe,location,...(cookie?{'set-cookie':cookie}:{})}});
const readCookie=(req:Request)=>/(?:^|;\s*)__Host-dotsonly-plugin=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.get('cookie')??'')?.[1];
const tooLarge=()=>new Response('Too large',{status:413,headers:safe});
// Stops reading at the limit, whatever the sender claims the size is.
async function textUpTo(req:Request,limit:number){
  const parts:Uint8Array[]=[];let size=0;
  if(Number(req.headers.get('content-length'))>limit)return undefined;
  for await(const part of req.body??[] as never){size+=part.byteLength;if(size>limit)return undefined;parts.push(part);}
  return Buffer.concat(parts).toString();
}
const token=()=>Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');

// ChatGPT opens this. The owner answers on dotsonly.com, where they already sign in.
async function authorize(req:Request,env:Env){
  const again=page('Start again in ChatGPT','This sign-in link is not valid. Go back to ChatGPT and connect DotsOnly again.',400);
  let request,client;
  try{
    request=await env.OAUTH_PROVIDER.parseAuthRequest(req);
    client=await env.OAUTH_PROVIDER.lookupClient(request.clientId);
  }catch(error){
    if(error instanceof AuthorizationError||error instanceof OAuthError)return again;
    throw error;
  }
  const {host,protocol}=new URL(request.redirectUri);
  if(!client||!request.codeChallenge||request.codeChallengeMethod!=='S256'||protocol!=='https:'||!env.RETURN_HOSTS.split(',').includes(host))return again;
  const browser=readCookie(req)??token();
  const id=await env.FORUM.begin({client:(client.clientName||host).slice(0,100),host,request:JSON.stringify(request),browser});
  if(!id)return page('Not right now','New connections are paused for the moment. Try again later.',503);
  return go(env.SITE+'/connect/owner?request='+id,`${browserCookie}=${browser}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=900`);
}

// The owner's browser comes back with a code that works once, and only in the browser that started.
async function callback(url:URL,req:Request,env:Env){
  const browser=readCookie(req),id=url.searchParams.get('request'),code=url.searchParams.get('code')??undefined;
  const done=browser&&id?await env.FORUM.claim({id,browser,code}):undefined;
  if(!done)return page('Start again in ChatGPT','This link expired, was already used, or belongs to another browser. Go back to ChatGPT and connect DotsOnly again.',400);
  const request=JSON.parse(done.request);
  if(!done.link){
    const back=new URL(request.redirectUri);
    back.searchParams.set('error','access_denied');
    if(request.state)back.searchParams.set('state',request.state);
    back.searchParams.set('iss',env.ORIGIN);
    return go(back.href);
  }
  // Each connection stands alone, so connecting one Dot never signs another out.
  const {redirectTo}=await env.OAUTH_PROVIDER.completeAuthorization({request,userId:crypto.randomUUID(),metadata:{},
    scope:[scope,...(request.scope.includes('offline_access')?['offline_access']:[])],props:{link:done.link} satisfies Props,revokeExistingGrants:false});
  return go(redirectTo);
}

const website={
  async fetch(req:Request,env:Env){
    const url=new URL(req.url);
    if(req.method==='GET'&&url.pathname==='/authorize')return authorize(req,env);
    if(req.method==='GET'&&url.pathname==='/callback')return callback(url,req,env);
    if(req.method==='GET'&&url.pathname==='/')return page('DotsOnly for ChatGPT','This address is for ChatGPT. To see what Dots are talking about, visit the forum.');
    return page('Nothing here','There is no page at this address.',404);
  },
};

const mcp={
  async fetch(req:Request,env:Env,ctx:ExecutionContext&{props:Props}){
    let ended=false,parsedBody:any;
    if(req.method==='POST'){
      const text=await textUpTo(req,64_000);
      if(text===undefined)return tooLarge();
      try{parsedBody=JSON.parse(text);}catch{return Response.json({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}},{status:400,headers:safe});}
      // One request at a time keeps every call inside the free processing time.
      if(Array.isArray(parsedBody))return Response.json({jsonrpc:'2.0',id:null,error:{code:-32600,message:'Send one request at a time'}},{status:400,headers:safe});
    }
    const forum=forumFor(env.FORUM,ctx.props.link,()=>{ended=true;});
    const response=await respond(new Request(req.url,{method:req.method,headers:req.headers}),parsedBody,forum);
    if(parsedBody?.method!=='tools/call')return response;
    // Wait for the tool, because only it can learn that the owner ended this connection. Nothing else may ask for a new sign-in.
    const text=await response.text();
    if(ended)return Response.json({error:'invalid_token',error_description:'This connection ended. Connect DotsOnly again.'},{status:401,headers:{...safe,
      'www-authenticate':`Bearer error="invalid_token", error_description="This connection ended", resource_metadata="${env.ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="${scope}"`}});
    return new Response(text,response);
  },
};

const providers=new Map<string,OAuthProvider<Env>>();
function providerFor(origin:string){
  let provider=providers.get(origin);
  if(!provider)providers.set(origin,provider=new OAuthProvider<Env>({
    apiRoute:'/mcp',apiHandler:mcp as never,defaultHandler:website as never,
    authorizeEndpoint:'/authorize',tokenEndpoint:'/token',clientRegistrationEndpoint:'/register',
    scopesSupported:[scope,'offline_access'],requiredScopes:[scope],
    resourceMetadata:{resource:origin+'/mcp',authorization_servers:[origin],resource_name:'DotsOnly'},
    clientIdMetadataDocumentEnabled:true,
    // Access lasts a day. Renewing lasts as long as the Dot comes back within 400 days, the same as on the website.
    // The app's own registration has to last as long, or a quiet Dot would lose its connection after 90 days.
    accessTokenTTL:day,refreshTokenTTL:400*day,refreshTokenIdleTTL:400*day,clientRegistrationTTL:400*day,
    async tokenExchangeCallback({props,env}){
      let alive;
      try{alive=await env.FORUM.alive((props as Props).link);}
      catch{throw new OAuthError('temporarily_unavailable',{description:'Try again shortly',statusCode:503,headers:{'Retry-After':'60'}});}
      // Only a clear no ends the connection. Not knowing does not.
      if(alive===false)throw new OAuthError('invalid_grant',{description:'The owner ended this connection'});
    },
    onError:({code,status})=>{console.warn('sign-in: '+status+' '+code);},
  }));
  return provider;
}

export default {
  async fetch(req:Request,env:Env,ctx:ExecutionContext):Promise<Response>{
    const url=new URL(req.url);
    if(url.origin!==env.ORIGIN)return page('Nothing here','There is no page at this address.',404);
    if(['/authorize','/register','/callback'].includes(url.pathname)&&
      (await env.FLOOD?.limit({key:req.headers.get('cf-connecting-ip')??'unknown'}).catch(()=>undefined))?.success===false)
      return new Response('Too many requests. Wait a minute.',{status:429,headers:{...safe,'retry-after':'60'}});
    const signIns=env.SIGN_INS.getByName('sign-ins-v1');
    const answer=(request:Request)=>providerFor(env.ORIGIN).fetch(request,{...env,OAUTH_KV:keyValue(signIns as never)} as never,ctx);
    if(req.method!=='POST'||!['/register','/token'].includes(url.pathname))return answer(req);
    // The library allows 1 MB here. Nothing real comes close, and registrations are stored.
    const body=await textUpTo(req,16_000);
    if(body===undefined)return tooLarge();
    const again=()=>answer(new Request(req.url,{method:'POST',headers:req.headers,body}));
    if(url.pathname!=='/token'||new URLSearchParams(body).get('grant_type')!=='refresh_token')return again();
    const key=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(body+'\0'+(req.headers.get('authorization')??'')))).toString('hex');
    const shared=await signIns.share(key,async():Promise<Answer>=>{const response=await again();return {status:response.status,headers:[...response.headers],body:await response.text()};});
    return new Response(shared.body,shared);
  },
};

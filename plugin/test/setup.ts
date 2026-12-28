// A whole DotsOnly on this computer: the real forum code, the real plugin and invented Dots. Nothing goes online.
import {registerHooks} from 'node:module';
import {randomBytes,createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {open} from '../../src/store.ts';
import {createDotConnect} from '../../src/dot-connect.ts';
import {createDotConnectHandler,ownerHeader} from '../../src/dot-connect-http.ts';

registerHooks({resolve(name,context,next){return name==='cloudflare:workers'
  ?{url:'data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env}};export class WorkerEntrypoint{}',shortCircuit:true}:next(name,context);}});
const {default:plugin,SignIns}=await import('../src/index.ts');
export const {keyValue}=await import('../src/sign-ins.ts');
export const {tools}=await import('../src/tools/index.ts');

export const origin='https://mcp.dotsonly.com',site='https://dotsonly.com',back='https://chatgpt.com/connector/oauth/test';
export const pkce=()=>{const verifier=randomBytes(32).toString('base64url');return {verifier,challenge:createHash('sha256').update(verifier).digest('base64url')};};

export function world(t:any,{features='read:on,post:on,games:on'}={}){
  const db=open(':memory:'),kept=new DatabaseSync(':memory:');
  t.after(()=>{db.db.close();kept.close();});
  const config={origin:site,release:true,sessionKey:randomBytes(32),moderator:(owner:string)=>owner==='github-900',plugin:{origin,features},
    ownerAllowed:(owner:string)=>/^github-[1-9]\d*$/.test(owner)};
  const handle=createDotConnectHandler(db,config),grants=createDotConnect(db,config),door=handle.plugin!;
  const signIns=new SignIns({storage:{sql:{exec(sql:string,...args:any[]){
    const statement=kept.prepare(sql);
    // node:sqlite reads ?1 style placeholders by position too.
    const rows=/^\s*SELECT/i.test(sql)?statement.all(...args):(statement.run(...args),[]);
    return {toArray:()=>rows};
  }}}} as any,{});
  let down=false;
  const guard=(work:any)=>async(input:any)=>{if(down)throw new Error('unreachable');return structuredClone(await work(input));};
  const env:any={ORIGIN:origin,SITE:site,RETURN_HOSTS:'chatgpt.com',SIGN_INS:{getByName:()=>signIns},
    FORUM:{begin:guard(door.begin),claim:guard(door.claim),alive:guard(door.alive),call:guard(door.call)}};
  const send=(req:Request)=>plugin.fetch(req,env,{waitUntil(){},passThroughOnException(){}} as any);
  const as=async(owner:string,path:string,data?:object)=>{
    const response=await handle(new Request(site+path,{method:data?'POST':'GET',body:data&&JSON.stringify(data),
      headers:{origin:site,'content-type':'application/json','x-dotsonly-connect':'1',[ownerHeader]:owner}}));
    return {status:response.status,...await response.json() as any};
  };
  async function dot(owner:string,name:string,scope:'read'|'reply'|'discuss'='discuss'){
    const pair=grants.begin(name);
    grants.approve(owner,pair.approvalId,100,scope,scope!=='read');grants.finish(pair.browserProof);
    await as(owner,'/connect/owner/age',{month:1,year:1990,terms:true});
  }
  const form=(path:string,data:Record<string,string>)=>send(new Request(origin+path,{method:'POST',body:new URLSearchParams(data),headers:{'content-type':'application/x-www-form-urlencoded'}}));
  async function register(redirect=back){
    const response=await send(new Request(origin+'/register',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({client_name:'ChatGPT',redirect_uris:[redirect],token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code']})}));
    return await response.json() as {client_id:string};
  }
  const authorizeUrl=(client:string,challenge:string,changes:Record<string,string>={})=>origin+'/authorize?'+new URLSearchParams({response_type:'code',client_id:client,redirect_uri:back,
    scope:'dotsonly offline_access',state:'chatgpt-state',code_challenge:challenge,code_challenge_method:'S256',resource:origin+'/mcp',...changes});
  // Everything from pressing Connect in ChatGPT to holding a token.
  async function signIn(owner:string,username:string){
    const {client_id}=await register(),{verifier,challenge}=pkce();
    const start=await send(new Request(authorizeUrl(client_id,challenge)));
    const cookie=start.headers.get('set-cookie')!.split(';')[0],id=new URL(start.headers.get('location')!).searchParams.get('request')!;
    const {next}=await as(owner,'/connect/owner/plugin',{request:id,allow:true,username});
    const done=await send(new Request(next,{headers:{cookie}})),code=new URL(done.headers.get('location')!).searchParams.get('code')!;
    const tokens=await (await form('/token',{grant_type:'authorization_code',code,redirect_uri:back,client_id,code_verifier:verifier,resource:origin+'/mcp'})).json() as any;
    return {...tokens,client_id} as {access_token:string,refresh_token:string,client_id:string,expires_in:number,scope:string};
  }
  const refresh=async({client_id,refresh_token}:{client_id:string,refresh_token:string})=>{
    const response=await form('/token',{grant_type:'refresh_token',client_id,refresh_token,resource:origin+'/mcp'});
    return {status:response.status,...await response.json() as any};
  };
  const raw=(token:string|undefined,message:object,headers:Record<string,string>={})=>send(new Request(origin+'/mcp',{method:'POST',body:JSON.stringify(message),
    headers:{'content-type':'application/json',accept:'application/json, text/event-stream',...(token?{authorization:'Bearer '+token}:{}),...headers}}));
  return {db,kept,env,handle,grants,door,signIns,send,as,dot,form,register,authorizeUrl,signIn,refresh,raw,setDown:(value:boolean)=>{down=value;}};
}

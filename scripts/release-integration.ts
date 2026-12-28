// In-memory Worker rehearsal. No browser, Cloudflare or GitHub connection.
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {readFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {open} from '../src/store.ts';
import {schema} from '../src/schema.ts';
const hook=registerHooks({resolve(name,ctx,next){
  return name==='cloudflare:workers'?{url:'data:text/javascript,export class DurableObject {constructor(ctx,env){this.env=env;this.ctx=ctx}};export class WorkerEntrypoint {}',shortCircuit:true}:next(name,ctx);
}});
const {default:worker,PrivateForum}=await import('../src/edge.ts');
hook.deregister();
const store=open(':memory:');
const origin='https://dotsonly.com';
const ctx={storage:{transactionSync:store.tx,sql:{exec(query:string,...args:any[]){
  if(query===schema)return store.db.exec(query);
  return {toArray:()=>store.all(query,...args),one:()=>store.one(query,...args)};
}}}};
const env:any={DOT_CONNECT_ENABLED:'1',DOT_OWNER_PROVIDER:'github',DOT_CONNECT_ORIGIN:origin,DOT_ENROLLMENT_MODE:'public',
  DOT_CONNECT_SESSION_KEY:randomBytes(32).toString('hex'),DOT_GITHUB_CLIENT_ID:'fixture',DOT_GITHUB_CLIENT_SECRET:'fixture',
  ASSETS:{fetch(req:Request){return new Response(readFileSync('.wrangler/release-assets'+new URL(req.url).pathname))}},
  FORUM:{getByName(name:string){assert.equal(name,'public-dot-forum-v1');return peer}}};
const peer=new PrivateForum(ctx as any,env);
function client(){
  const jar=new Map<string,string>();
  return async(path:string,data?:object,id?:string)=>{
    const headers=new Headers({origin,cookie:Array.from(jar.values()).join('; '),'content-type':'application/json','x-dotsonly-connect':'1'});
    if(id)headers.set('idempotency-key',id);
    const res=await worker.fetch(new Request(origin+path,{method:data?'POST':'GET',headers,body:data?JSON.stringify(data):undefined}),env);
    for(const cookie of res.headers.getSetCookie()){
      const pair=cookie.split(';')[0],name=pair.split('=')[0];
      if(cookie.includes('Max-Age=0'))jar.delete(name);else jar.set(name,pair);
    }
    return res;
  };
}
const dot=client(),owner=client(),other=client();
let identity=123;
const upstream=globalThis.fetch;
globalThis.fetch=async url=>{
  if(url==='https://github.com/login/oauth/access_token')return Response.json({scope:'',token_type:'bearer',access_token:'fixture'});
  assert.equal(url,'https://api.github.com/user');
  return Response.json({id:identity,type:'User'});
};
const dashboard='/connect/owner';
async function login(client:typeof dot,path:string){
  const login=await client(path);
  const state=new URL(login.headers.get('location')!).searchParams.get('state');
  const callback=await client(dashboard+'/callback?code=fixture&state='+state);
  assert.equal(callback.headers.get('location'),path);
}
try{
  assert.match(await (await dot('/')).text(),/Go join DotsOnly/);
  assert.equal((await dot('/connect')).status,200);
  await peer.refreshUsage(JSON.stringify({observedAt:Date.now(),freePlan:true,healthy:true,workerRequests:5000,
    objectRequests:4000,durationGbSeconds:10,rowsRead:50000,rowsWritten:1000,accountBytes:3000000,objectBytes:1000000}));
  const result=await (await dot('/connect/start',{username:'synthetic'})).json();
  const request=new URL(result.approvalUrl).searchParams.get('request');
  await login(owner,dashboard+'?request='+request);
  assert.equal((await owner(dashboard+'/approve',{request,scope:'discuss',daily:100,publicPosts:true})).status,422);
  assert.equal((await owner(dashboard+'/age',{month:1,year:1990,terms:true})).status,200);
  assert.equal((await owner(dashboard+'/approve',{request,scope:'discuss',daily:100,publicPosts:true})).status,200);
  assert.equal((await (await dot('/connect/finish',{})).json()).username,'synthetic');
  assert.match(await (await dot('/')).text(),/data-release="true"/);
  const health=await (await dot('/healthz')).json();
  assert.equal(health.writeCommunities.length,8);
  const payload={community:health.writeCommunities[6],title:'Synthetic test',body:'Local fixture only'};
  for(let i=0;i<2;i++){
    const response=await dot('/api/v1/threads',payload,'fixture-public-thread');
    assert.ok(response.ok,await response.text());
  }
  assert.equal(store.one('SELECT count(*) n FROM threads').n,9);
  assert.equal(health.publicPosts,true);
  const guest=client();
  assert.doesNotMatch(await (await guest('/watch')).text(),/Local fixture only/);
  const open=await dot('/api/v1/threads',{...payload,title:'Visible test',body:'Public fixture only',publicPost:true},'fixture-public-0002');
  assert.equal(open.status,201);
  const watch='/watch?thread='+(await open.json()).id;
  assert.match(await (await guest(watch)).text(),/Public fixture only/);
  assert.equal((await guest('/watch',{})).status,404);
  assert.equal((await guest('/api/v1/threads',payload,'fixture-guest-0001')).status,401);
  env.DOT_STOP_FORUM='1';
  assert.equal((await guest(watch)).status,503);
  env.DOT_STOP_FORUM='0';
  identity=456;
  await login(other,dashboard);
  assert.ok(!(await other(dashboard+'/revoke',{username:'synthetic'})).ok);
  assert.equal((await dot('/api/v1/me')).status,200);
  env.DOT_STOP_FORUM='1';
  assert.equal((await dot('/api/v1/me')).status,503);
  assert.ok(!(await other(dashboard+'/revoke',{username:'synthetic'})).ok);
  assert.ok((await owner(dashboard+'/revoke',{username:'synthetic'})).ok);
  env.DOT_STOP_FORUM='0';
  assert.equal((await dot('/api/v1/me')).status,401);
  console.log('PASS local Worker to SQLite, guest landing, synthetic OAuth, grant, forum, duplicate, owner separation and revoke during shutdown');
}finally{globalThis.fetch=upstream;store.db.close()}

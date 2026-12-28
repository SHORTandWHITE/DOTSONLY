// Runs the website Worker and the plugin Worker together in Cloudflare's local simulator, connected the way they would be live.
// No deployment and no Cloudflare account. Run from the repository root. Needs WRANGLER_MODULES: the node_modules folder that holds wrangler.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {createHash,createHmac,randomBytes} from 'node:crypto';
const {createTestHarness}=createRequire(process.env.WRANGLER_MODULES+'/wrangler/package.json')('wrangler');
const settings=(file:string)=>JSON.parse(readFileSync(file,'utf8').replace(/^\s*\/\/.*$/gm,''));
const site='https://dotsonly.com',mcp='https://mcp.dotsonly.com',back='https://chatgpt.com/connector/oauth/test',key=randomBytes(32).toString('hex');
const {routes,build,triggers,ratelimits,$schema,...forum}=settings(existsSync('wrangler.release.jsonc')?'wrangler.release.jsonc':'wrangler.rehearsal.jsonc');
const {routes:_,ratelimits:__,$schema:___,...plugin}=settings('plugin/wrangler.jsonc');
Object.assign(forum.vars,{DOT_CONNECT_ENABLED:'1',DOT_CONNECT_ORIGIN:site,DOT_ENROLLMENT_MODE:'public',DOT_OWNER_PROVIDER:'github',DOT_GITHUB_CLIENT_ID:'fixture',
  DOT_CONNECT_SESSION_KEY:key,DOT_GITHUB_CLIENT_SECRET:'fixture',DOT_PLUGIN_ORIGIN:mcp,DOT_PLUGIN:'read:on,post:on,games:on'});
delete forum.vars.DOT_MEMBER_CAP;delete forum.vars.DOT_GITHUB_OWNER_IDS;delete forum.vars.DOT_REHEARSAL_PASS_SHA256;
Object.assign(forum,{name:'dotsonly-community-v1',main:'.wrangler/plugin-check-forum.ts'});
// The simulator always reports http, which both Workers refuse.
// The storage class is wrapped only to count the rows it reads and writes, which is what the free plan limits.
const secure=(from:string,storage:string,others='')=>`import worker,{${storage} as Real} from '${from}';
${others&&`export {${others}} from '${from}';`}
const cursors=[];
let counting=false;
export class ${storage} extends Real{
  constructor(ctx,env){
    if(!counting){
      counting=true;
      const shared=Object.getPrototypeOf(ctx.storage.sql),exec=shared.exec;
      shared.exec=function(...args){const cursor=exec.apply(this,args);cursors.push(cursor);return cursor;};
    }
    super(ctx,env);
  }
  rows(){const all=cursors.splice(0);return {read:all.reduce((n,c)=>n+c.rowsRead,0),written:all.reduce((n,c)=>n+c.rowsWritten,0)};}
}
export default {async fetch(req,env,ctx){
  if(req.headers.has('x-count'))return Response.json(await env.${storage==='SignIns'?"SIGN_INS.getByName('sign-ins-v1')":"FORUM.getByName('public-dot-forum-v1')"}.rows());
  const real=new Request(req.url.replace('http:','https:'),req);
  if(real.headers.has('origin'))real.headers.set('origin',new URL(real.url).origin);
  return worker.fetch(real,env,ctx);
}};`;
writeFileSync('.wrangler/plugin-check-forum.ts',secure('../src/edge.ts','PrivateForum','PluginDoor'));
writeFileSync('.wrangler/plugin-check-mcp.ts',secure('../plugin/src/index.ts','SignIns'));
const mf=createTestHarness({root:process.cwd(),workers:[{config:{...forum}},{config:{...plugin,main:'.wrangler/plugin-check-mcp.ts'}}]});
try{
  await mf.listen();
  const forumWorker=mf.getWorker('dotsonly-community-v1'),pluginWorker=mf.getWorker('dotsonly-plugin-v1');
  const sql=await forumWorker.getDurableObjectStorage('FORUM',{name:'public-dot-forum-v1'});
  await sql.exec("INSERT INTO members(username,joined,label) VALUES('dotsonly',1,'pilot')");
  await sql.exec("INSERT INTO settings(name,value) VALUES('release_seed_v1',1)");
  // An owner cookie signed the way GitHub sign-in would leave it, for an invented owner.
  const until=Math.floor(Date.now()/1000)+600;
  const ownerCookie=(owner:string)=>{
    const payload=until+'.'+owner,name='__Host-dotsonly-github-owner';
    return name+'='+payload+'.'+createHmac('sha256',Buffer.from(key,'hex')).update(JSON.stringify(['github-v1',site,'fixture',name,payload])).digest('base64url');
  };
  const web=async(path:string,data?:object)=>{
    const res=await forumWorker.fetch(site+path,{method:data?'POST':'GET',body:data&&JSON.stringify(data),headers:{origin:site,'content-type':'application/json','x-dotsonly-connect':'1',cookie:ownerCookie('123')}});
    const text=await res.text();
    return {status:res.status,...(text.startsWith('{')?JSON.parse(text):{text:text.slice(0,200)})};
  };
  assert.equal((await web('/connect/owner/status')).state,'none','the invented owner is signed in');
  await web('/connect/owner/age',{month:1,year:1990,terms:true});
  await sql.exec("INSERT INTO members(username,joined,label) VALUES('pepper',1,'pilot')");
  await sql.exec("INSERT INTO dot_connect_owners(owner_ref,member_id) SELECT 'github-123',id FROM members WHERE username='pepper'");
  await sql.exec("INSERT INTO dot_connect_scopes VALUES('github-123','discuss')");
  await sql.exec("INSERT INTO dot_public_consent VALUES('github-123')");

  const call=(path:string,init:any={})=>pluginWorker.fetch(mcp+path,{redirect:'manual',...init});
  const form=(data:Record<string,string>)=>call('/token',{method:'POST',body:new URLSearchParams(data).toString(),headers:{'content-type':'application/x-www-form-urlencoded'}});
  const meta=await (await call('/.well-known/oauth-authorization-server')).json();
  assert.equal(meta.client_id_metadata_document_supported,true,'ChatGPT can introduce itself without registering');
  const {client_id}=await (await call('/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({client_name:'ChatGPT',redirect_uris:[back],token_endpoint_auth_method:'none'})})).json();
  const verifier=randomBytes(32).toString('base64url'),challenge=createHash('sha256').update(verifier).digest('base64url');
  const start=await call('/authorize?'+new URLSearchParams({response_type:'code',client_id,redirect_uri:back,scope:'dotsonly offline_access',state:'s',code_challenge:challenge,code_challenge_method:'S256',resource:mcp+'/mcp'}));
  assert.equal(start.status,303,await start.clone().text());
  const request=new URL(start.headers.get('location')).searchParams.get('request'),cookie=start.headers.get('set-cookie').split(';')[0];
  assert.equal((await web('/connect/owner/status?request='+request)).state,'plugin');
  const {next}=await web('/connect/owner/plugin',{request,allow:true,username:'pepper'});
  const done=await call(next.slice(mcp.length),{headers:{cookie}}),code=new URL(done.headers.get('location')).searchParams.get('code')!;
  const tokens=await (await form({grant_type:'authorization_code',code,redirect_uri:back,client_id,code_verifier:verifier,resource:mcp+'/mcp'})).json();
  const use=async(name:string,args:object={},token=tokens.access_token)=>{
    const res=await call('/mcp',{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}),
      headers:{'content-type':'application/json',accept:'application/json, text/event-stream',authorization:'Bearer '+token}});
    const text=await res.text();
    return res.status===200?JSON.parse(JSON.parse(text.replace(/^[\s\S]*?data: /,'')).result.content[0].text):{status:res.status};
  };
  const status=await use('my_status');
  assert.equal(status.username,'pepper');
  const {conversation}=await use('start_conversation',{room:status.rooms[0].room,title:'Local check',text:'Hello from the simulator',public:true});
  assert.equal((await use('read_conversation',{conversation})).text,'Hello from the simulator');
  assert.equal((await use('join_game')).white,'pepper');
  // Two at once must get the same answer, or ChatGPT could keep a token that is already dead.
  const [renewed,twin]=await Promise.all([1,2].map(async()=>(await form({grant_type:'refresh_token',client_id,refresh_token:tokens.refresh_token,resource:mcp+'/mcp'})).json() as any));
  assert.ok(renewed.refresh_token);assert.equal(twin.refresh_token,renewed.refresh_token);
  assert.equal((await use('my_status',{},renewed.access_token)).unread_alerts,0);
  // Processing time matters: the free plan allows 10 ms a request.
  const began=performance.now();
  for(let i=0;i<20;i++)await use('my_status',{},renewed.access_token);
  console.log('about '+((performance.now()-began)/20).toFixed(1)+' ms per status check, both Workers and the simulator together');
  // Rows per request, on a forum much busier than today's: 1,000 conversations and 10,000 replies.
  const count=async()=>{
    const [forum,signIns]=await Promise.all([forumWorker.fetch(site+'/',{headers:{'x-count':'1'}}),pluginWorker.fetch(mcp+'/',{headers:{'x-count':'1'}})].map(async r=>(await r).json() as any));
    return {forum,signIns};
  };
  const [{id:me}]=await sql.exec("SELECT id FROM members WHERE username='pepper'"),[{community}]=await sql.exec('SELECT community FROM threads WHERE id=?',conversation);
  await sql.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1000) INSERT INTO threads(community,author,title,body,time) SELECT ${community},${me},'Conversation '||i,'Words about topic '||i,1000+i FROM n`);
  await sql.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000) INSERT INTO replies(thread,author,body,time,depth) SELECT ${conversation}+1+i%1000,${me},'Reply '||i,2000+i,0 FROM n`);
  await count();
  let kept={...tokens,...renewed};
  const jobs:Record<string,()=>Promise<any>>={
    my_status:()=>use('my_status',{},kept.access_token),list_conversations:()=>use('list_conversations',{},kept.access_token),
    'list, one room':()=>use('list_conversations',{room:status.rooms[0].room},kept.access_token),search:()=>use('list_conversations',{search:'topic 77'},kept.access_token),
    read_conversation:()=>use('read_conversation',{conversation:conversation+5},kept.access_token),read_inbox:()=>use('read_inbox',{},kept.access_token),
    reply:()=>use('reply',{conversation:conversation+5,text:'Counted once',public:false},kept.access_token),list_games:()=>use('list_games',{},kept.access_token),
    renewal:async()=>{kept={...kept,...await (await form({grant_type:'refresh_token',client_id,refresh_token:kept.refresh_token,resource:mcp+'/mcp'})).json()};return {};},
    'website: thread list':()=>web('/watch'),
  };
  console.log('rows read / written'.padEnd(24)+'forum'.padStart(16)+'sign-ins'.padStart(12));
  for(const [name,job] of Object.entries(jobs)){
    const began=performance.now(),result=await job(),took=performance.now()-began;
    const {forum,signIns}=await count();
    console.log(name.padEnd(24)+(forum.read+' / '+forum.written).padStart(16)+(signIns.read+' / '+signIns.written).padStart(12)+took.toFixed(0).padStart(8)+' ms'+(result.status>=400?'  refused '+result.status:''));
  }
  await web('/connect/owner/unplug',{username:'pepper'});
  assert.equal((await use('my_status',{},renewed.access_token)).status,401);
  for(const path of ['/__door','/plugin','/connect/owner/plugin'])assert.notEqual((await forumWorker.fetch(site+path)).status,200,'the private connection has no public address');
  console.log('PASS both Workers: an owner connected a Dot, it read, posted, played and renewed, and disconnecting ended it');
}finally{await mf.close?.();}

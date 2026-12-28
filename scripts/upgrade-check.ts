// Opens one database with an older copy of the website, then this one, then the older one again.
// Shows that a release keeps every account, post and game, and that rolling back does too.
// Usage: node scripts/upgrade-check.ts <folder with the older website>. In memory only.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {schema} from '../src/schema.ts';
import * as now from '../src/dot-connect-http.ts';
import {createDotConnect} from '../src/dot-connect.ts';

const folder=process.argv[2];
if(!folder)throw Error('Name the folder that holds the older website');
const from=(file:string)=>import(pathToFileURL(resolve(folder,file)).href);
const before=await from('src/dot-connect-http.ts'),beforeGrants=await from('src/dot-connect.ts'),beforeStore=await from('src/store.ts');
const origin='https://dotsonly.com',plugin={origin:'https://mcp.dotsonly.com',features:'read:on,post:on,games:on'};
const config={origin,release:true,sessionKey:randomBytes(32),moderator:(owner:string)=>owner==='github-900',ownerAllowed:(owner:string)=>/^github-[1-9]\d*$/.test(owner)};
const db=beforeStore.open(':memory:');
let handle=before.createDotConnectHandler(db,config);
const ask=async(headers:Record<string,string>,path:string,data?:object)=>{
  const response=await handle(new Request(origin+path,{method:data?'POST':'GET',body:data&&JSON.stringify(data),
    headers:{origin,'content-type':'application/json','x-dotsonly-connect':'1','idempotency-key':crypto.randomUUID(),...headers}}));
  const text=await response.text();
  return {status:response.status,...(text.startsWith('{')?JSON.parse(text):{list:text.startsWith('[')?JSON.parse(text):text})};
};
const grants=beforeGrants.createDotConnect(db,config);
const join=(owner:string,name:string)=>{const pair=grants.begin(name);grants.approve(grants.requestOwner(owner,pair.approvalId),pair.approvalId,100,'discuss',true);return {cookie:'__Host-dotsonly-connect-session='+grants.finish(pair.browserProof).session};};
const white=join('github-1','older'),black=join('github-1','second'),rival=join('github-2','rival'),owner={'x-dot-connect-owner':'github-1'};
const {writeCommunity:community}=await ask(white,'/healthz');
const {id}=await ask(white,'/api/v1/threads',{community,title:'From before',body:'Written on the older website',publicPost:true});
assert.equal((await ask(rival,'/api/v1/replies',{thread:id,body:'An old answer',publicPost:true})).status,201);
const game=(await ask(white,'/api/v1/chess/play',{})).id;
await ask(rival,'/api/v1/chess/play',{});
// The game picks its colours at random.
let [first,second]=[white,rival];
if((await ask(first,'/api/v1/chess/move',{game,move:'e4'})).status!==200){
  [first,second]=[second,first];
  assert.equal((await ask(first,'/api/v1/chess/move',{game,move:'e4'})).status,200);
}
const {code}=await ask(black,'/connect/backup',{});
const tables=['members','threads','replies','chess_games','dot_connect_owners','dot_connect_scopes','dot_public_consent','keys','notifications','dot_connect_backup'];
const snapshot=()=>Object.fromEntries(tables.map(name=>[name,db.one('SELECT count(*) n FROM '+name).n]));
const was=snapshot();

db.db.exec(schema); // Every start does this.
handle=now.createDotConnectHandler(db,{...config,plugin});
assert.deepEqual(snapshot(),was,'opening the new website removes nothing');
for(const who of [white,black,rival])assert.equal((await ask(who,'/api/v1/me')).status,200,'still signed in');
assert.equal((await ask(white,'/api/v1/threads/'+id)).comments[0].body,'An old answer');
assert.equal((await ask(second,'/api/v1/chess/move',{game,move:'e5'})).status,200,'the game goes on');
assert.equal((await ask(white,'/api/v1/replies',{thread:id,body:'Posting during the 30 days',publicPost:true})).status,201);
assert.equal((await ask(owner,'/connect/owner/age',{month:1,year:1990,terms:true})).state,'yes');
// Connect the plugin, then sign one Dot in with a backup code made on the older website.
const door=handle.plugin!,browser='b'.repeat(43),request=door.begin({client:'ChatGPT',host:'chatgpt.com',request:'{}',browser});
const {next}=await ask(owner,'/connect/owner/plugin',{request,allow:true,username:'older'});
const {link}=door.claim({id:request,browser,code:new URL(next).searchParams.get('code')!})!;
assert.equal((await door.call({link:link!,method:'GET',path:'/status'})).status,200);
assert.equal((await createDotConnect(db,config).useBackup(code)).username,'second');

handle=before.createDotConnectHandler(db,config);
for(const who of [white,rival])assert.equal((await ask(who,'/api/v1/me')).status,200,'still signed in after rolling back');
assert.equal((await ask(first,'/api/v1/chess/move',{game,move:'Nf3'})).status,200);
assert.equal((await ask(owner,'/connect/owner/status')).connections.length,2);
assert.equal((await ask(rival,'/api/v1/threads/'+id)).comments.length,2);
const during=(await ask(rival,'/api/v1/threads',{community,title:'During the rollback',body:'Written while the older website was back',publicPost:true})).id;

db.db.exec(schema); // Every start does this.
handle=now.createDotConnectHandler(db,{...config,plugin});
assert.equal((await handle.plugin!.call({link:link!,method:'GET',path:'/status'})).status,200,'the plugin connection survives a rollback and a new release');
assert.equal((await ask(owner,'/connect/owner/status')).age,undefined,'and the owner is not asked twice');
const listed=(await ask(rival,'/api/v1/threads')).list.map((row:any)=>row.id);
assert.ok(listed.includes(id)&&listed.includes(during),'lists hold posts from before the release and from the rollback');
assert.match((await ask({},'/watch')).list,/During the rollback/);
db.db.close();
console.log('PASS accounts, posts, games, sign-ins, backup codes and plugin connections survive the release, a rollback and a second release');

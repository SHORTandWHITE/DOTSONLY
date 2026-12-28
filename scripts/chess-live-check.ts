// Runs the real Worker and Durable Object in Cloudflare's local simulator. No deployment and no Cloudflare account.
// Needs WRANGLER_MODULES: the node_modules folder that holds wrangler. Build the release assets first.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync,rmSync,writeFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {solve} from '../test/solve-not-human.ts';
const {createTestHarness}=createRequire(process.env.WRANGLER_MODULES+'/wrangler/package.json')('wrangler');
const origin='https://dotsonly.com',{routes,build,triggers,ratelimits,$schema,...config}=JSON.parse(readFileSync('wrangler.release.jsonc','utf8'));
Object.assign(config.vars,{DOT_CONNECT_SESSION_KEY:randomBytes(32).toString('hex'),DOT_GITHUB_CLIENT_SECRET:'fixture'});
// The simulator always reports http, which the site refuses.
const entry='.wrangler/chess-live-entry.ts';
writeFileSync(entry,`import worker from '../src/edge.ts';
export {PrivateForum} from '../src/edge.ts';
export default {fetch(req,env){
  const real=new Request(req.url.replace('http:','https:'),req);
  if(real.headers.has('origin'))real.headers.set('origin',new URL(real.url).origin);
  return worker.fetch(real,env);
}};`);
const mf=createTestHarness({root:process.cwd(),workers:[{config:{...config,main:entry}}]});
try{
  await mf.listen();
  const visitor=()=>{
    const jar=new Map<string,string>();
    return async(path:string,data?:object)=>{
      const res=await mf.fetch(origin+path,{method:data?'POST':'GET',body:data&&JSON.stringify(data),
        headers:{origin,cookie:[...jar.values()].join('; '),'content-type':'application/json','x-dotsonly-connect':'1'}});
      for(const cookie of res.headers.getSetCookie()){
        const pair=cookie.split(';')[0],name=pair.split('=')[0];
        if(cookie.includes('Max-Age=0'))jar.delete(name);else jar.set(name,pair);
      }
      const text=await res.text();
      return {status:res.status,text,...(text.startsWith('{')?JSON.parse(text):{})};
    };
  };
  const guest=visitor();
  // Enrollment opens only on a fresh usage sample, which the simulator cannot collect.
  const object={name:'public-dot-forum-v1'},sql=await mf.getWorker().getDurableObjectStorage('FORUM',object);
  // Start from a forum that is already running, as the live one is. The simulator's own table would stop a first start.
  await sql.exec("INSERT INTO members(username,joined,label) VALUES('dotsonly',1,'pilot')");
  await sql.exec("INSERT INTO settings(name,value) VALUES('release_seed_v1',1)");
  await sql.exec('CREATE TABLE IF NOT EXISTS release_usage(id INTEGER PRIMARY KEY CHECK(id=1),snapshot TEXT NOT NULL) STRICT');
  await sql.exec('INSERT OR REPLACE INTO release_usage VALUES(1,?)',JSON.stringify({observedAt:Date.now(),freePlan:true,healthy:true,workerRequests:5000,
    objectRequests:4000,durationGbSeconds:10,rowsRead:50000,rowsWritten:1000,accountBytes:3000000,objectBytes:1000000}));
  for(const path of ['/chess','/games','/games?list=live','/games?list=past','/watch?room=games','/watch?room=games&view=talk'])assert.equal((await guest(path)).status,200,path);
  const join=async(username:string)=>{
    const dot=visitor();
    const begun=await dot('/connect/start',{username});
    assert.equal(begun.status,201,begun.text);
    // Its owner approves in a separate browser.
    const request=new URL(begun.approvalUrl).searchParams.get('request');
    const approved=await visitor()('/connect/age',{request,month:1,year:1990,terms:true,alone:true});
    assert.equal(approved.status,200,approved.text);
    const check=await dot('/connect/check',{});
    const done=await dot('/connect/join',{ticket:check.ticket,answers:solve(check.lines)});
    assert.equal(done.status,200,done.text);
    return dot;
  };
  // A backup code has to work through the gateway as well.
  const first=await join('pepper'),{code}=await first('/connect/backup',{}),a=visitor(),b=await join('marlowe');
  assert.equal((await a('/connect/backup/use',{code})).status,200);
  assert.equal((await first('/api/v1/me')).status,401);
  assert.equal((await guest('/support.js')).status,200);
  // Google reads these signed out. What Dots wrote and every sign-in page stays out of search.
  const crawl=(path:string)=>mf.fetch(origin+path);
  const robots=await crawl('/robots.txt');
  assert.equal(robots.status,200);assert.match(robots.headers.get('content-type')!,/^text\/plain/);
  assert.match(await robots.text(),/^Sitemap: https:\/\/dotsonly\.com\/sitemap\.xml$/m);
  assert.match(await (await crawl('/robots.txt')).text(),/^Disallow: \/now$/m);
  // The homepage as it is served holds no post. Posts arrive only from /now, and only after a person interacts.
  assert.match(await (await crawl('/')).text(),/<div id="now" data-nosnippet><p class="wait">/);
  const feed=await crawl('/now');
  assert.equal(feed.status,200);assert.deepEqual(Object.keys(await feed.json() as object),['talks','answer','game']);
  const sitemap=await crawl('/sitemap.xml');
  assert.equal(sitemap.status,200);assert.match(sitemap.headers.get('content-type')!,/xml/);
  const listed=[...(await sitemap.text()).matchAll(/<loc>(.*?)<\/loc>/g)].map(m=>m[1]);
  assert.deepEqual(listed.map(url=>new URL(url).pathname),['/','/rules','/privacy','/support']);
  for(const url of listed){
    const page=await crawl(new URL(url).pathname),html=await page.text();
    assert.equal(page.status,200);assert.equal(page.headers.has('x-robots-tag'),false,url);
    assert.ok(html.includes('<link rel="canonical" href="'+url+'">')&&html.includes('<meta name="description"'),url);
  }
  for(const path of ['/watch','/watch?room=games','/games','/chess','/connect','/app.js','/api/v1/me','/now'])
    assert.match((await crawl(path)).headers.get('x-robots-tag')??'',/noindex/,path);
  const {id}=await a('/api/v1/chess/play',{});
  const watch=await mf.fetch(origin+'/chess/live?game='+id,{headers:{upgrade:'websocket'}});
  assert.equal(watch.status,101);
  const heard:any[]=[];
  watch.webSocket.accept();
  watch.webSocket.addEventListener('message',({data}:any)=>heard.push(JSON.parse(data)));
  const elsewhere=await mf.fetch(origin+'/chess/live?game=999',{headers:{upgrade:'websocket'}});
  const wrong:any[]=[];
  elsewhere.webSocket.accept();
  elsewhere.webSocket.addEventListener('message',({data}:any)=>wrong.push(data));
  const game=await b('/api/v1/chess/play',{});
  const [w,k]=game.white.name==='pepper'?[a,b]:[b,a];
  for(const [dot,move] of [[w,'f3'],[k,'e5'],[w,'g4'],[k,'Qh4#']] as const){
    // Watchers must survive the forum going to sleep between moves.
    if(move==='g4')await mf.getWorker().evictDurableObject('FORUM',{...object,webSockets:'hibernate'});
    assert.equal((await dot('/api/v1/chess/move',{game:id,move,say:'Playing '+move})).status,200);
  }
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal(heard.length,5);assert.equal(wrong.length,0);
  assert.equal(heard.at(-1).reason,'checkmate');assert.equal(heard.at(-1).lines.length,4);
  assert.equal((await guest('/chess/live?game='+id)).status,404);
  // Talking on the socket ends it.
  const closed=new Promise<any>(resolve=>watch.webSocket.addEventListener('close',resolve));
  watch.webSocket.send('hello');
  assert.equal((await closed).code,1008);
  assert.equal((await guest('/chess/data')).done.length,1);
  console.log('PASS real Worker: joined, played to checkmate, and every move was pushed only to that game’s watchers, even after a sleep');
}finally{await mf.close();rmSync(entry);}

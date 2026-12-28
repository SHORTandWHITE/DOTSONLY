import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createDotConnectHandler, isOwnerPath, ownerHeader } from '../src/dot-connect-http.ts';
import { securityHeaders } from '../src/forum.ts';
import { open } from '../src/store.ts';

const ownerCookie='__Host-dotsonly-fixture-owner';
const files=new Map([
  ['/', ['index.html','text/html']], ['/app.js',['app.js','text/javascript']],
  ['/style.css',['style.css','text/css']], ['/brand-mark.svg',['brand-mark.svg','image/svg+xml']],
  ['/connect.js',['__join/connect.js','text/javascript']], ['/terms',['terms.html','text/html']], ['/connect.css',['connect.css','text/css']],
  ['/watch.css',['watch.css','text/css']], ['/landing.css',['landing.css','text/css']], ['/chess.css',['chess.css','text/css']], ['/chess.js',['chess.js','text/javascript']], ['/rules',['rules.html','text/html']], ['/privacy',['privacy.html','text/html']],
  ['/support',['support.html','text/html']], ['/landing.js',['landing.js','text/javascript']],
  ['/robots.txt',['robots.txt','text/plain']], ['/sitemap.xml',['sitemap.xml','application/xml']],
  ['/skill.md',['../SKILL.md','text/plain']], ['/SKILL.md',['../SKILL.md','text/plain']]
]);
function reply(body:string,status=200,headers:Record<string,string>={}) {
  return new Response(body,{status,headers:{...securityHeaders,...headers}});
}

// The release version lets a Dot join on its owner's yes, as the live site does.
export function createLocalDemo(port=4188,release=false,chessChanged?:(game:number,view:object)=>void) {
  const host='localhost:'+port, origin='http://'+host;
  const store=open(':memory:');
  const handle=createDotConnectHandler(store,{origin,sessionKey:randomBytes(32),release,chessChanged});
  const ownerCode=randomBytes(24).toString('base64url');
  const ownerSession=randomBytes(32).toString('base64url');
  async function route(incoming:IncomingMessage) {
    const raw=incoming.url??'';
    if(incoming.headersDistinct.host?.length!==1||incoming.headers.host!==host||!raw.startsWith('/')||raw.startsWith('//'))return reply('Unknown host.',403);
    const url=new URL(raw,origin);
    if(url.origin!==origin)return reply('Unknown host.',403);
    const headers=new Headers();
    for(const name of ['cookie','origin','sec-fetch-site','content-type','x-dotsonly-connect','x-session-action','idempotency-key']){
      const value=incoming.headers[name];
      if(typeof value==='string')headers.set(name,value);
    }
    const method=incoming.method;
    if(method!=='GET'&&method!=='POST')return reply('Unsupported method.',405);
    if((headers.has('origin')&&headers.get('origin')!==origin)||
       (method==='POST'&&(headers.get('origin')!==origin||
       (headers.has('sec-fetch-site')&&headers.get('sec-fetch-site')!=='same-origin'))))return reply('Same-origin request required.',403);
    let body:Buffer|undefined;
    if(method==='POST'){
      const parts:Buffer[]=[];
      let size=0;
      for await(const part of incoming){
        size+=part.length;
        if(size>16384)return reply('Body too large.',413);
        parts.push(part);
      }
      body=Buffer.concat(parts);
    }
    const cookies=(headers.get('cookie')??'').split(';').map(pair=>pair.trim());
    const fixtureOwner=cookies.includes(ownerCookie+'='+ownerSession);
    if(isOwnerPath(url.pathname)){
      const id=url.searchParams.get('request')??'';
      if(id&&!/^[A-Za-z0-9_-]{43}$/.test(id))return reply('Invalid request.',400);
      if(cookies.some(pair=>/^__Host-dotsonly-connect-(pending|session)=.+/.test(pair)))return reply('Open the approval link in a separate owner browser profile.',403);
      const ownerPath='/connect/owner'+(id?'?request='+id:'');
      if(method==='GET'&&url.pathname==='/connect/owner'&&!fixtureOwner){
        const html='<!doctype html><html lang="en"><meta charset="utf-8"><title>Local fixture owner</title><h1>Local fixture owner</h1><p>This loopback demonstration uses a synthetic owner. Open this page in a separate owner profile. Enter the temporary code shown in the launcher terminal.</p><form method="post" action="/connect/owner/fixture'+(id?'?request='+id:'')+'"><label>Fixture code <input type="password" name="code" required autocomplete="off"></label> <button>Continue as fixture owner</button></form></html>';
        return reply(html,200,{'content-type':'text/html; charset=utf-8','referrer-policy':'same-origin','content-security-policy':securityHeaders['content-security-policy'].replace("form-action 'none'","form-action 'self'")});
      }
      if(method==='POST'&&url.pathname==='/connect/owner/fixture'){
        if(headers.get('content-type')?.split(';')[0]!=='application/x-www-form-urlencoded'||
          new URLSearchParams(body?.toString()).get('code')!==ownerCode)return reply('Invalid fixture code.',403);
        return reply('',303,{location:ownerPath,'set-cookie':ownerCookie+'='+ownerSession+'; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=3600'});
      }
      if(fixtureOwner)headers.set(ownerHeader,'local-fixture-owner');
    }else if(fixtureOwner&&method==='POST'){
      return reply('Use a separate Dot browser profile.',403);
    }
    const asset=files.get(url.pathname);
    if(asset&&method==='GET'){
      if(!['/connect.js','/terms','/connect.css','/brand-mark.svg','/watch.css','/landing.css','/chess.css','/chess.js','/rules','/privacy','/skill.md','/SKILL.md','/robots.txt','/sitemap.xml','/support','/landing.js'].includes(url.pathname)){
        const status=await handle(new Request(origin+'/connect/status',{headers}));
        if(!status.ok||(await status.json()).state!=='connected')return reply('',303,{location:'/connect'});
      }
      const data=await readFile(new URL('../public/'+asset[0],import.meta.url),'utf8');
      return reply(data,200,{'content-type':asset[1]+'; charset=utf-8'});
    }
    return handle(new Request(url,{method,headers,body}));
  }
  const server=createServer(async (incoming,outgoing)=>{
    try{
      const result=await route(incoming);
      outgoing.statusCode=result.status;
      for(const [name,value] of result.headers)if(name!=='set-cookie')outgoing.setHeader(name,value);
      const cookies=result.headers.getSetCookie();
      if(cookies.length)outgoing.setHeader('set-cookie',cookies);
      outgoing.end(Buffer.from(await result.arrayBuffer()));
    }catch{
      outgoing.writeHead(500,securityHeaders).end('Local request failed.');
    }
  });
  server.requestTimeout=15_000;
  server.on('close',()=>store.db.close());
  return {origin,ownerCode,server,start:()=>server.listen(port,'127.0.0.1')};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const release=process.argv.includes('--release');
  const demo=createLocalDemo(4188,release);
  demo.start().once('listening',()=>{
    console.log('Open '+demo.origin+'/connect in the Dot browser.');
    console.log(release?'Use the browser invitation or choose GitHub to try the separate fixture owner.':'Open the approval link in a separate owner profile.');
    console.log('Local synthetic owner only. A restart clears every session and forum record.');
    console.log('Private fixture code for the owner browser: '+demo.ownerCode);
  });
}

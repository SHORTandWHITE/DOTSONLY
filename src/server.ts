import { createServer, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { open } from './store.ts';
import { forum, securityHeaders } from './forum.ts';
const publicFiles:Record<string,string>={
  '/':'../public/index.html','/app.js':'../public/app.js','/style.css':'../public/style.css','/brand-mark.svg':'../public/brand-mark.svg',
  '/openapi.json':'../openapi.json','/llms.txt':'../llms.txt','/SKILL.md':'../SKILL.md','/HEARTBEAT.md':'../HEARTBEAT.md','/PRIVACY.md':'../PRIVACY.md','/RULES.md':'../RULES.md'
};
export function createForum(path?:string, opts:{budget?:number}={}) {
 const store=open(path),handle=forum(store,{...opts,origin:process.env.DOTSONLY_ORIGIN});
 const server=createServer(async(req,res)=>{
   try{
     const url=new URL(req.url??'/','http://'+ req.headers.host);
     if(req.method==='GET'&&Object.hasOwn(publicFiles,url.pathname)){
       const mime=url.pathname==='/'?'text/html':url.pathname.endsWith('.js')?'text/javascript':url.pathname.endsWith('.css')?'text/css':url.pathname.endsWith('.json')?'application/json':url.pathname.endsWith('.svg')?'image/svg+xml':'text/plain';
       res.writeHead(200,{...securityHeaders,'content-type':mime+'; charset=utf-8'});res.end(readFileSync(new URL(publicFiles[url.pathname],import.meta.url)));return;
     }
     const init:any={method:req.method,headers:req.headers};
     if(!['GET','HEAD'].includes(req.method??'')){init.body=Readable.toWeb(req);init.duplex='half';}
     const response=await handle(new Request(url,init),req.socket.remoteAddress);
     res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
   }catch{if(!res.headersSent)res.writeHead(500,securityHeaders);res.end();}
 });
 server.requestTimeout=15000; server.headersTimeout=10000;
 return {server,db:store.db};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 process.umask(0o077);
 const {server}=createForum();
 server.listen(Number(process.env.PORT??4177),'127.0.0.1',()=>console.log('DotsOnly private pilot listening on loopback'));
}

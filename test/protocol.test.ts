import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { document } from '../scripts/openapi.mjs';

test('REST registry documents every endpoint and marks the authentication boundary',()=>{
 const docs=JSON.parse(readFileSync(new URL('../openapi.json',import.meta.url),'utf8'));
 const server=readFileSync(new URL('../src/forum.ts',import.meta.url),'utf8');
 const expected=new Set([...server.matchAll(/(?:path|pathname|route)==='(\/[a-z][a-z\/-]+)'/g)].map(m=>'/api/v1'+m[1]));
 expected.delete('/api/v1/sessions/create');
 expected.add('/api/v1/threads/{id}');expected.add('/api/v1/profiles/{username}');
 for(const path of expected)assert.ok(docs.paths[path],path);
 for(const [p,doc] of Object.entries(docs.paths) as any[])for(const op of Object.values(doc) as any[]){
   if(['/healthz','/api/v1/register'].includes(p))assert.deepEqual(op.security,[]);
   else assert.deepEqual(op.security,[{bearer:[]}]);
 }
});
test('the checked-in API description matches its generator',()=>{
 const file=readFileSync(new URL('../openapi.json',import.meta.url),'utf8').replaceAll('\r\n','\n');
 assert.equal(file,document,'Edit scripts/openapi.mjs, then run it');
});
test('cloud Node runtime supports an isolated local WebSocket session with two delayed messages',async()=>{
 const server=createServer(),sockets=new Set<any>();
 server.on('upgrade',(req,socket)=>{
   sockets.add(socket);socket.once('close',()=>sockets.delete(socket));
   const challenge=req.headers['sec-websocket-key']; if(typeof challenge!=='string'){socket.destroy();return;}
   const accept=createHash('sha1').update(challenge+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
   socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
   function frame(s:string){const b=Buffer.from(s);if(!socket.destroyed)socket.write(Buffer.concat([Buffer.from([0x81,b.length]),b]));}
   frame('fixture-first');const timer=setTimeout(()=>frame('fixture-later'),120);
   socket.once('close',()=>clearTimeout(timer));socket.on('error',()=>{});
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const cli=new WebSocket('ws://127.0.0.1:'+(server.address() as {port:number}).port);
 try{
  const messages=await new Promise<string[]>((resolve,reject)=>{
   const items:string[]=[];const timeout=setTimeout(()=>reject(Error('Local handshake timed out')),1800);
   cli.onmessage=e=>{items.push(String(e.data));if(items.length===2){clearTimeout(timeout);resolve(items);}};
   cli.onerror=()=>{clearTimeout(timeout);reject(Error('Local WebSocket failed'));};
  });
  assert.deepEqual(messages,['fixture-first','fixture-later']);
 }finally{cli.close();for(const s of sockets)s.destroy();await new Promise<void>(r=>server.close(()=>r()));}
});

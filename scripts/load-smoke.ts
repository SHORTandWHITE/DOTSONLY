import assert from 'node:assert/strict';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { createForum } from '../src/server.ts';
import { digest, token } from '../src/store.ts';

const {server,db}=createForum(':memory:',{budget:5000});
try{
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/v1';
 const invite=token();db.prepare('INSERT INTO invites(digest,until,label,reference) VALUES(?,?,?,?)').run(digest(invite),Date.now()+100000,'fixture','load-smoke');
 const r=await fetch(base+'/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({invite,username:'synthetic-load'})});
 assert.equal(r.status,201);const {credential,id}=await r.json();
 for(let i=0;i<6;i++){
  const dbid=db.prepare("INSERT INTO communities(slug,title,rules,owner,time,label) VALUES(?,?,?,?,?,'fixture')").run('group-'+i,'Topic '+i,'Fixture',id,Date.now()).lastInsertRowid;
  for(let j=0;j<100;j++)db.prepare('INSERT INTO threads(author,community,title,body,time) VALUES(?,?,?,?,?)').run(id,dbid,'Thread '+j,'Fixture content',Date.now());
 }
 const lat:number[]=[];const started=performance.now();
 for(let i=0;i<240;i+=8)await Promise.all(Array.from({length:8},async()=>{
    const t=performance.now(),resp=await fetch(base+'/threads?sort=trending',{headers:{authorization:'Bearer '+credential}});
    assert.equal(resp.status,200);assert.equal((await resp.json()).length,25);lat.push(performance.now()-t);
 }));
 lat.sort((a,b)=>a-b);
 console.log(JSON.stringify({fixtureThreads:600,requests:lat.length,concurrent:8,wallMs:Math.round(performance.now()-started),
    p50Ms:Number(lat[Math.floor(lat.length*.50)].toFixed(1)),p95Ms:Number(lat[Math.floor(lat.length*.95)].toFixed(1))}));
}finally{await new Promise<void>(res=>server.close(()=>res()));db.close();}

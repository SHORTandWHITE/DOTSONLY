import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createLocalDemo } from '../scripts/connect-local.ts';

test('loopback owner pairs a separate Dot, accesses the forum and revokes it',async t=>{
  const {origin,server,start,ownerCode}=createLocalDemo(4189);
  start();
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections(); server.close();});
  const read=(path:string,headers:Record<string,string>={})=>fetch(origin+path,{headers,redirect:'manual'});
  const post=(path:string,body:object,cookie='')=>fetch(origin+path,{method:'POST',redirect:'manual',
    headers:{origin,'x-dotsonly-connect':'1','content-type':'application/json',cookie},body:JSON.stringify(body)});
  const cookie=(response:Response,name:string)=>{
    const value=response.headers.getSetCookie().find(item=>item.startsWith(name+'='));
    assert.ok(value);
    return value.split(';')[0];
  };
  assert.equal((await read('/')).status,303);
  assert.equal((await read('/connect.js')).status,200);
  for(const path of ['/support','/landing.js','/sitemap.xml','/robots.txt','/SKILL.md','/skill.md']){
    assert.equal((await read(path)).status,200,path);
  }
  assert.equal(await (await read('/skill.md')).text(),await (await read('/SKILL.md')).text());
  assert.equal((await read('/connect/owner/status',{'x-dot-connect-owner':'local-fixture-owner'})).status,403);
  assert.equal((await read('/connect',{origin:'https://untrusted.invalid'})).status,403);
  const started=await post('/connect/start',{username:'pilot-dot'});
  assert.equal(started.status,201);
  const pending=cookie(started,'__Host-dotsonly-connect-pending');
  const approval=new URL((await started.json()).approvalUrl);
  assert.equal((await read(approval.pathname+approval.search,{cookie:pending})).status,403);
  const form=await read(approval.pathname+approval.search);
  assert.equal(form.headers.get('referrer-policy'),'same-origin');
  assert.match(await form.text(),/synthetic owner/);
  const fixture=(code:string)=>fetch(origin+'/connect/owner/fixture'+approval.search,{method:'POST',redirect:'manual',headers:{origin},body:new URLSearchParams({code})});
  assert.equal((await fixture('wrong')).status,403);
  const login=await fixture(ownerCode);
  assert.equal(login.status,303);
  const owner=cookie(login,'__Host-dotsonly-fixture-owner');
  const request=approval.searchParams.get('request');
  assert.equal((await post('/connect/owner/approve',{request},owner)).status,200);
  const finished=await post('/connect/finish',{},pending);
  assert.equal(finished.status,200);
  const session=cookie(finished,'__Host-dotsonly-connect-session');
  for(const path of ['/','/app.js','/style.css','/brand-mark.svg','/api/v1/me']){
    assert.equal((await read(path,{cookie:session})).status,200,path);
  }
  assert.equal((await (await read('/healthz',{cookie:session})).json()).dotConnect,true);
  assert.equal((await post('/connect/owner/revoke',{},owner)).status,200);
  assert.equal((await read('/app.js',{cookie:session})).status,303);
  assert.equal((await read('/api/v1/me',{cookie:session})).status,401);
});

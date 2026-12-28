import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { registerHooks } from 'node:module';
import { randomBytes } from 'node:crypto';
import { open } from '../src/store.ts';
import { createDotConnect, dotConnectSchema, EnrollmentFull } from '../src/dot-connect.ts';
import { cappedEnrollment } from '../src/github-owner.ts';
const hook=registerHooks({resolve(specifier,context,next){
  return specifier==='cloudflare:workers'
    ? {url:'data:text/javascript,export class DurableObject {}',shortCircuit:true}
    : next(specifier,context);
}});
const {default:worker}=await import('../src/edge.ts');
hook.deregister();

test('legacy authorizations migrate once and missing scopes stay read-only on restart',t=>{
  const db=open(':memory:');
  t.after(()=>db.db.close());
  for(const sql of dotConnectSchema)db.run(sql);
  const opts={sessionKey:randomBytes(32)};
  const service=createDotConnect(db,opts);
  const pair=service.begin('writer');
  service.approve('owner',pair.approvalId,10,'discuss');
  const grant=service.finish(pair.browserProof);
  assert.equal(grant.state,'connected');
  db.run('DELETE FROM dot_connect_scopes');
  db.run("DELETE FROM settings WHERE name='dot_scope_v1'");
  const upgraded=createDotConnect(db,opts);
  assert.equal(upgraded.scopeFor(grant.memberId),'discuss');
  assert.equal(upgraded.authorize(grant.session,false).memberId,grant.memberId);
  db.run('DELETE FROM dot_connect_scopes');
  assert.equal(createDotConnect(db,opts).scopeFor(grant.memberId),'read');
});

test('admission reserves approvals, releases expired slots and keeps reconnect available',t=>{
  const db=open(':memory:');
  t.after(()=>db.db.close());
  for(const sql of dotConnectSchema)db.run(sql);
  let now=Date.now();
  const opts={sessionKey:randomBytes(32),clock:()=>now,memberCap:1};
  const c=createDotConnect(db,opts);
  const a=c.begin('first');
  c.approve('a',a.approvalId);
  now+=100;
  const b=c.begin('second');
  assert.throws(()=>c.approve('b',b.approvalId),EnrollmentFull);
  now+=599900;
  c.approve('b',b.approvalId);
  const original=c.finish(b.browserProof);
  assert.equal(original.state,'connected');
  const other=c.begin('third');
  assert.throws(()=>c.approve('c',other.approvalId),EnrollmentFull);
  const replacement=c.begin('second');
  c.approve('b',replacement.approvalId);
  const fresh=c.finish(replacement.browserProof);
  assert.equal(fresh.state,'connected');
  assert.equal(fresh.memberId,original.memberId);
  const larger=createDotConnect(db,{...opts,memberCap:2});
  larger.approve('c',other.approvalId);
  assert.throws(()=>c.finish(other.browserProof),EnrollmentFull);
  assert.equal(db.one('SELECT count(*) n FROM members').n,1);
});

test('capped enrollment requires an explicit separate release origin, no invite list and valid cap',()=>{
  const opt={DOT_CONNECT_ORIGIN:'https://dotsonly.com',DOT_ENROLLMENT_MODE:'capped',DOT_MEMBER_CAP:'10'};
  assert.ok(cappedEnrollment(opt));
  for(const patch of [{DOT_GITHUB_OWNER_IDS:'123'},{DOT_CONNECT_ORIGIN:'https://candidate.invalid'},
    {DOT_ENROLLMENT_MODE:undefined},...['','0','21','-1','1.5','10x'].map(DOT_MEMBER_CAP=>({DOT_MEMBER_CAP}))])
    assert.equal(cappedEnrollment({...opt,...patch}),false);
});

test('release configuration keeps the forum paused during the rebuild',async()=>{
  const {vars}=JSON.parse(readFileSync(new URL('../wrangler.release.jsonc',import.meta.url),'utf8'));
  assert.equal(vars.DOT_STOP_FORUM,'1');
  // Exercise release routing only in memory. The distributed sample cannot route traffic.
  const env={...vars,DOT_CONNECT_ORIGIN:'https://dotsonly.com',DOT_CONNECT_ENABLED:'1',DOT_CONNECT_SESSION_KEY:'a'.repeat(64),DOT_GITHUB_CLIENT_SECRET:'fixture',
    FORUM:{getByName(){assert.fail('paused request reached forum storage');}}};
  for(const [path,method] of [['/','GET'],['/watch','GET'],['/skill.md','GET'],['/SKILL.md','GET'],['/connect/start','POST'],['/api/v1/threads','POST']]){
    const res=await worker.fetch(new Request(env.DOT_CONNECT_ORIGIN+path,{method}),env);
    assert.equal(res.status,503,path);
    assert.match(res.headers.get('content-type')!,/application\/json/);
  }
  for(const path of ['/','/watch','/connect']){
    const res=await worker.fetch(new Request(env.DOT_CONNECT_ORIGIN+path,{headers:{accept:'text/html'}}),env);
    assert.equal(res.status,503);
    assert.match(res.headers.get('content-type')!,/text\/html/);
    assert.match(await res.text(),/temporarily paused/);
  }
});

test('emergency controls block at the gateway without removing owner authentication',async()=>{
  const origin='https://candidate.invalid';
  let hits=0;
  const env={DOT_CONNECT_ENABLED:'1',DOT_CONNECT_ORIGIN:origin,DOT_CONNECT_SESSION_KEY:'a'.repeat(64),
    DOT_OWNER_ISSUER:'https://fixture.cloudflareaccess.com',DOT_OWNER_AUDIENCE:'b'.repeat(64),DOT_OWNER_SUBJECTS:'fixture',
    FORUM:{getByName(){return {fetch(){hits++;return Response.json({});}}}}};
  const check=async(path:string,flags:Record<string,string>,method='POST')=>
    (await worker.fetch(new Request(origin+path,{method}),{...env,...flags})).status;
  for(const path of ['/connect/start','/connect/finish','/connect/owner/approve'])
    assert.equal(await check(path,{DOT_STOP_ENROLLMENT:'1'}),503);
  for(const path of ['/api/v1/threads','/api/v1/replies'])
    assert.equal(await check(path,{DOT_STOP_PUBLISHING:'1'}),503);
  const closed={DOT_STOP_FORUM:'1'};
  assert.equal(await check('/api/v1/me',closed,'GET'),503);
  assert.equal(await check('/connect/owner/revoke',closed),403);
  assert.equal(await check('/connect/start',{DOT_ENROLLMENT_MODE:'capped'}),404);
  assert.equal(hits,0);
  assert.equal(await check('/session',closed),200);
  assert.equal(await check('/api/v1/threads',{DOT_STOP_PUBLISHING:'1'},'GET'),200);
  assert.equal(await check('/api/v1/replies',{DOT_STOP_ENROLLMENT:'1'}),200);
  assert.equal(hits,3);
});

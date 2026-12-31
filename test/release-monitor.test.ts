import {test} from 'node:test';
import assert from 'node:assert/strict';
import {open} from '../src/store.ts';
import {randomBytes} from 'node:crypto';
import {createDotConnectHandler} from '../src/dot-connect-http.ts';
import {createDotConnect,EnrollmentFull,EnrollmentPaused} from '../src/dot-connect.ts';
import {collectUsage,maintenance,admissionState,project} from '../src/release-monitor.ts';

const at=Date.UTC(2026,11,20,13);
const data:any={durableObjectsSqlStorageGroups:[{dimensions:{namespaceId:'example'},max:{storedBytes:1500000}}]};
for(const prefix of ['','today_']){
  data[prefix+'workersInvocationsAdaptive']=[{sum:{requests:5000,errors:0}}];
  data[prefix+'durableObjectsInvocationsAdaptiveGroups']=[{sum:{requests:4000,errors:0}}];
  data[prefix+'durableObjectsPeriodicGroups']=[{sum:{duration:2.5,rowsRead:300000,rowsWritten:6000}}];
  data[prefix+'forumWorkers']=[{sum:{requests:5000,errors:0}}];
  data[prefix+'forumObjects']=[{sum:{requests:4000,errors:0}}];
}
test('monitor checks plan attestation, telemetry, quota reserve and API errors',async t=>{
  const env={DOT_FREE_CONFIRMED_UNTIL:String(at+950000),DOT_ACCOUNT_ID:'fixture',DOT_ANALYTICS_TOKEN:'fake'};
  let errors:any[]=[];
  const net=t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    assert.equal(url,'https://api.cloudflare.com/client/v4/graphql');
    assert.equal(init.redirect,'manual');
    const {variables,query}=JSON.parse(String(init.body));
    assert.equal(variables.start,'2026-12-19T13:00:00Z');
    assert.match(query,/today_workersInvocationsAdaptive:workersInvocationsAdaptive/);
    assert.match(query,/forumWorkers:workersInvocationsAdaptive\(limit:1,filter:\{scriptName:"dotsonly-community-v1",datetime_geq:\$start/);
    assert.match(query,/today_forumObjects:durableObjectsInvocationsAdaptiveGroups\(limit:1,filter:\{scriptName:"dotsonly-community-v1",datetime_geq:\$midnight/);
    return Response.json({data:{viewer:{accounts:[data]}},errors});
  });
  assert.equal(await collectUsage({},at),undefined);
  assert.equal(await collectUsage(env,at+60000),undefined);
  assert.equal(net.mock.callCount(),0);
  const log=t.mock.method(console,'warn',()=>{});
  assert.ok(await collectUsage(env,at));
  errors=[{message:'incomplete'}];
  assert.equal(await collectUsage(env,at),undefined);
  for(const invalid of [{durableObjectsSqlStorageGroups:[]},{durableObjectsPeriodicGroups:[]},
    {today_forumWorkers:[{sum:{requests:20,errors:11}}]},
    {forumWorkers:[{sum:{requests:5000,errors:51}}]},
    {forumObjects:[{sum:{requests:4000,errors:41}}]},
    {forumWorkers:[{sum:{requests:5000}}]},
    {durableObjectsInvocationsAdaptiveGroups:[]},
    {durableObjectsPeriodicGroups:[{sum:{duration:8,rowsRead:500,rowsWritten:-1}}]}])
    assert.equal(project({...data,...invalid},at),undefined);
  for(const fine of [{today_forumWorkers:[{sum:{requests:20,errors:1}}]},
    {forumWorkers:[{sum:{requests:5000,errors:50}}]}])
    assert.ok(project({...data,...fine},at));
  const townErrors={...data,durableObjectsInvocationsAdaptiveGroups:[{sum:{requests:69000,errors:526}}]};
  assert.equal(JSON.parse(project(townErrors,at)!).objectRequests,73000);
  // A few visits just after midnight UTC must not look like a full day of traffic.
  const midnight=Date.UTC(2026,11,20,0,10);
  const early={...data,today_workersInvocationsAdaptive:[{sum:{requests:2000,errors:0}}],today_durableObjectsInvocationsAdaptiveGroups:[{sum:{requests:1500,errors:0}}],today_durableObjectsPeriodicGroups:[{sum:{duration:1,rowsRead:20000,rowsWritten:900}}]};
  assert.ok(project(early,midnight));
  assert.ok(project({...early,today_workersInvocationsAdaptive:[{sum:{requests:20000,errors:0}}]},midnight));
  assert.match(String(log.mock.calls[0].arguments[0]),/incomplete/);
  assert.ok(!JSON.stringify(log.mock.calls.map(c=>c.arguments)).includes('fake'));
});
test('maintenance expires support requests and admission follows usage, not arrivals, without excluding reconnects',t=>{
  const db=open(':memory:');
  t.after(()=>db.db.close());
  let clock=at;
  const config={sessionKey:randomBytes(32),clock:()=>clock,admissionState:(consume=false)=>admissionState(db,clock,consume)};
  createDotConnectHandler(db,{...config,origin:'https://dotsonly.com',release:true});
  const service=createDotConnect(db,config);
  assert.equal(service.enrollmentState(),'paused');
  db.run("INSERT INTO dot_support(owner,kind,message,submitted) VALUES('fixture','appeal','old',?),('fixture','support','keep',?)",at-30*86400000,at);
  maintenance(db,project(data,at),at);
  assert.equal(db.one('SELECT count(*) n FROM dot_support').n,1);
  assert.equal(service.enrollmentState(),'open');
  const [a,b,c]=['alice','bravo','charlie'].map(n=>service.begin(n));
  service.approve('github-1',a.approvalId);
  service.approve('github-2',b.approvalId);
  service.approve('github-3',c.approvalId);
  for(let i=10;i<40;i++){
    const pair=service.begin('crowd-'+i);
    service.approve('github-'+i,pair.approvalId);
    assert.equal(service.finish(pair.browserProof).state,'connected');
  }
  const alice=service.finish(a.browserProof);
  assert.equal(alice.state,'connected');
  if(alice.state!=='connected')throw new Error('Expected Alice connection');
  service.finish(b.browserProof);
  assert.equal(service.enrollmentState(),'open');
  // A sample older than 15 minutes closes joining until the monitor reports again.
  clock+=900001;
  assert.equal(service.enrollmentState(),'paused');
  maintenance(db,project(data,clock),clock);
  assert.equal(service.enrollmentState(),'open');
  const retry=service.begin('charlie');
  service.approve('github-3',retry.approvalId);
  const full={...data,durableObjectsPeriodicGroups:[{sum:{duration:8,rowsRead:500,rowsWritten:65000}}]};
  assert.ok(project(full,clock));
  maintenance(db,project(full,clock),clock);
  assert.equal(service.enrollmentState(),'full');
  assert.throws(()=>service.finish(retry.browserProof),EnrollmentFull);
  assert.equal(service.authorize(alice.session,true).username,'alice');
  maintenance(db,undefined,clock);
  assert.equal(service.authorize(alice.session,true).username,'alice');
  const back=service.begin('alice');
  service.approve('github-1',back.approvalId);
  assert.equal(service.finish(back.browserProof).state,'connected');
  maintenance(db,undefined,clock);
  assert.equal(service.enrollmentState(),'paused');
});

test('independent namespaces share the account limit but do not add up to one object',()=>{
  const snapshot=(...sizes:number[])=>project({...data,durableObjectsSqlStorageGroups:sizes.map((storedBytes,i)=>({
    dimensions:{namespaceId:'space-'+i},max:{storedBytes}
  }))},at);
  const sample=JSON.parse(snapshot(400000000,400000000)!);
  assert.equal(sample.accountBytes,810000000);
  assert.equal(sample.objectBytes,410000000);
  assert.equal(JSON.parse(snapshot(690000000,1)!).objectBytes,700000000);
  assert.equal(JSON.parse(snapshot(...Array(6).fill(600000000))!).accountBytes,3610000000);
});

test('simultaneous claims share strict write headroom and only a newer reading restores it',async t=>{
  const db=open(':memory:');
  t.after(()=>db.db.close());
  let clock=at;
  const config={sessionKey:randomBytes(32),clock:()=>clock,admissionState:(consume=false)=>admissionState(db,clock,consume)};
  createDotConnectHandler(db,{...config,origin:'https://dotsonly.com',release:true});
  const service=createDotConnect(db,config);
  const sample=(rowsWritten:number)=>JSON.stringify({...JSON.parse(project(data,clock)!),rowsWritten});
  const near=sample(70000-64*3);
  maintenance(db,near,clock);
  const pairs=Array.from({length:8},(_,i)=>{
    const pair=service.begin('burst-'+i);
    service.approve('burst-owner-'+i,pair.approvalId);
    return pair;
  });
  assert.throws(()=>db.tx(()=>{
    assert.equal(admissionState(db,clock,true),'open');
    throw Error('rollback');
  }),/rollback/);
  const results=await Promise.allSettled(pairs.map(async pair=>service.finish(pair.browserProof)));
  assert.equal(results.filter(r=>r.status==='fulfilled'&&r.value.state==='connected').length,2);
  assert.equal(results.filter(r=>r.status==='rejected'&&r.reason instanceof EnrollmentPaused).length,6);
  for(const reading of [near,undefined,'{}',near,sample(1000)]){
    maintenance(db,reading,clock);
    assert.equal(service.enrollmentState(),'paused');
  }
  clock+=60000;
  maintenance(db,sample(69935),clock);
  assert.equal(service.enrollmentState(),'open');
  assert.equal(service.finish(pairs[2].browserProof).state,'connected');
  assert.equal(service.enrollmentState(),'paused');
  maintenance(db,near,clock);
  assert.equal(service.enrollmentState(),'paused');
  maintenance(db,sample(69935),clock);
  assert.equal(service.enrollmentState(),'paused');
});

test('a healthy observation caps bursts even with ample headroom and expires after fifteen minutes',t=>{
  const db=open(':memory:');
  t.after(()=>db.db.close());
  createDotConnectHandler(db,{sessionKey:randomBytes(32),origin:'https://dotsonly.com',release:true});
  maintenance(db,project(data,at),at);
  for(let i=0;i<78;i++)assert.equal(db.tx(()=>admissionState(db,at,true)),'open');
  assert.equal(admissionState(db,at),'paused');
  for(const [i,workerRequests] of [69984,70000].entries()){
    const clock=at+(i+1)*60000;
    maintenance(db,JSON.stringify({...JSON.parse(project(data,clock)!),workerRequests}),clock);
    assert.equal(admissionState(db,clock),i?'full':'paused');
    assert.equal(admissionState(db,clock+900000),'paused');
  }
});

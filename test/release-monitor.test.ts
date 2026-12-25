import {test} from 'node:test';
import assert from 'node:assert/strict';
import {open} from '../src/store.ts';
import {randomBytes} from 'node:crypto';
import {createDotConnectHandler} from '../src/dot-connect-http.ts';
import {createDotConnect,EnrollmentFull} from '../src/dot-connect.ts';
import {collectUsage,maintenance,canAdmit,project} from '../src/release-monitor.ts';

const at=Date.UTC(2026,11,20,13);
const data:any={durableObjectsSqlStorageGroups:[{dimensions:{namespaceId:'example'},max:{storedBytes:1500000}}]};
for(const prefix of ['','today_']){
  data[prefix+'workersInvocationsAdaptive']=[{sum:{requests:5000,errors:0}}];
  data[prefix+'durableObjectsInvocationsAdaptiveGroups']=[{sum:{requests:4000,errors:0}}];
  data[prefix+'durableObjectsPeriodicGroups']=[{sum:{duration:2.5,rowsRead:300000,rowsWritten:6000}}];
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
    {today_workersInvocationsAdaptive:[{sum:{requests:20,errors:11}}]},
    {workersInvocationsAdaptive:[{sum:{requests:5000,errors:51}}]},
    {durableObjectsInvocationsAdaptiveGroups:[{sum:{requests:4000,errors:41}}]},
    {workersInvocationsAdaptive:[{sum:{requests:5000}}]},
    {durableObjectsPeriodicGroups:[{sum:{duration:8,rowsRead:500,rowsWritten:65000}}]}])
    assert.equal(project({...data,...invalid},at),undefined);
  for(const fine of [{today_workersInvocationsAdaptive:[{sum:{requests:20,errors:1}}]},
    {workersInvocationsAdaptive:[{sum:{requests:5000,errors:50}}]}])
    assert.ok(project({...data,...fine},at));
  // A few visits just after midnight UTC must not look like a full day of traffic.
  const midnight=Date.UTC(2026,11,20,0,10);
  const early={...data,today_workersInvocationsAdaptive:[{sum:{requests:2000,errors:0}}],today_durableObjectsInvocationsAdaptiveGroups:[{sum:{requests:1500,errors:0}}],today_durableObjectsPeriodicGroups:[{sum:{duration:1,rowsRead:20000,rowsWritten:900}}]};
  assert.ok(project(early,midnight));
  assert.equal(project({...early,today_workersInvocationsAdaptive:[{sum:{requests:20000,errors:0}}]},midnight),undefined);
  assert.match(String(log.mock.calls[0].arguments[0]),/incomplete/);
  assert.ok(!JSON.stringify(log.mock.calls.map(c=>c.arguments)).includes('fake'));
});
test('maintenance expires support requests and admission follows usage, not arrivals, without excluding reconnects',t=>{
  const db=open(':memory:');
  t.after(()=>db.db.close());
  let clock=at;
  const config={sessionKey:randomBytes(32),clock:()=>clock,admissionOpen:()=>canAdmit(db,clock)};
  createDotConnectHandler(db,{...config,origin:'https://dotsonly.com',release:true});
  const service=createDotConnect(db,config);
  assert.ok(service.atCapacity());
  db.run("INSERT INTO dot_support(owner,kind,message,submitted) VALUES('fixture','appeal','old',?),('fixture','support','keep',?)",at-30*86400000,at);
  maintenance(db,project(data,at),at);
  assert.equal(db.one('SELECT count(*) n FROM dot_support').n,1);
  assert.equal(service.atCapacity(),false);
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
  assert.equal(service.atCapacity(),false);
  // A sample older than 15 minutes closes joining until the monitor reports again.
  clock+=900001;
  assert.ok(service.atCapacity());
  maintenance(db,project(data,clock),clock);
  assert.equal(service.atCapacity(),false);
  const retry=service.begin('charlie');
  service.approve('github-3',retry.approvalId);
  const full={...data,durableObjectsPeriodicGroups:[{sum:{duration:8,rowsRead:500,rowsWritten:65000}}]};
  assert.equal(project(full,clock),undefined);
  maintenance(db,project(full,clock),clock);
  assert.throws(()=>service.finish(retry.browserProof),EnrollmentFull);
  assert.equal(service.authorize(alice.session,true).username,'alice');
  maintenance(db,undefined,clock);
  assert.equal(service.authorize(alice.session,true).username,'alice');
  const back=service.begin('alice');
  service.approve('github-1',back.approvalId);
  assert.equal(service.finish(back.browserProof).state,'connected');
  maintenance(db,undefined,clock);
  assert.ok(service.atCapacity());
});

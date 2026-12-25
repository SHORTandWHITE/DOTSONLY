import {capacityOpen} from './capacity.ts';
import type {Driver} from './domain.ts';

const day=86400000;
export type MonitorEnv={DOT_ANALYTICS_TOKEN?:string,DOT_ACCOUNT_ID?:string,DOT_FREE_CONFIRMED_UNTIL?:string};
const counters=`
 workersInvocationsAdaptive(limit:1,filter:{datetime_geq:$start,datetime_lt:$end}){sum{requests errors}}
 durableObjectsInvocationsAdaptiveGroups(limit:1,filter:{datetime_geq:$start,datetime_lt:$end}){sum{requests errors}}
 durableObjectsPeriodicGroups(limit:1,filter:{datetime_geq:$start,datetime_lt:$end}){sum{duration rowsRead rowsWritten}}`;

// Usage totals and Cloudflare's own messages only. Stored logs are off, so this shows in a live tail.
function refused(why:string):undefined{console.warn('usage monitor: '+why);}

// Server-side only. No incoming HTTP request can publish a capacity sample.
export async function collectUsage(env:MonitorEnv,at:number) {
  const {DOT_ACCOUNT_ID:account,DOT_ANALYTICS_TOKEN:token}=env;
  const until=Number(env.DOT_FREE_CONFIRMED_UNTIL);
  if(!account||!token||!Number.isFinite(until)||until<=at+900000||until>at+day*31)return refused('settings missing or plan confirmation expired');
  const end=Math.floor(at/60000)*60000;
  const iso=(x:number)=>new Date(x).toISOString().replace('.000Z','Z');
  const query=`query($account:String!,$start:Time!,$end:Time!,$midnight:Time!){
    viewer{accounts(filter:{accountTag:$account}){
      ${counters}
      ${counters.replaceAll('$start','$midnight').replace(/(\w+)\(limit/g,'today_$1:$1(limit')}
      durableObjectsSqlStorageGroups(limit:1000,filter:{datetime_geq:$start,datetime_lt:$end}){dimensions{namespaceId} max{storedBytes}}
    }}}`;
  const midnight=end-end%day;
  const variables={account,start:iso(end-day),end:iso(end),midnight:iso(Math.min(midnight,end-60000))};
  const res=await fetch('https://api.cloudflare.com/client/v4/graphql',{method:'POST',redirect:'manual',
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},signal:AbortSignal.timeout(8000),body:JSON.stringify({query,variables})});
  if(!res.ok)return refused('Cloudflare answered '+res.status);
  const payload=await res.json() as any;
  if(payload.errors?.length||payload.data?.viewer?.accounts?.length!==1)
    return refused('query failed '+JSON.stringify(payload.errors?.map((e:any)=>e?.message)));
  const usage=payload.data.viewer.accounts[0];
  return project(usage,end)??refused('usage not accepted '+JSON.stringify(usage));
}

export function project(data:any,at:number){
  const valid=(v:number)=>Number.isSafeInteger(v)&&v>=0;
  const storage=data?.durableObjectsSqlStorageGroups;
  if(!Array.isArray(storage)||!storage.length||storage.length>=1000)return;
  let bytes=0;
  const seen=new Set<string>();
  for(const group of storage){
    const id=group?.dimensions?.namespaceId;
    if(typeof id!=='string'||!id||seen.has(id)||!valid(group?.max?.storedBytes))return;
    seen.add(id);
    bytes+=group.max.storedBytes;
  }
  if(!bytes)return;
  // A few errors are normal. More than ten, and more than 1% of requests, means something is wrong.
  const healthy=(sum:any)=>valid(sum?.errors)&&sum.errors<=Math.max(10,sum.requests/100);
  const totals=(prefix:string)=>{
    const sum=(name:string)=>data[prefix+name]?.[0]?.sum;
    const worker=sum('workersInvocationsAdaptive'),objects=sum('durableObjectsInvocationsAdaptiveGroups'),db=sum('durableObjectsPeriodicGroups');
    if(!healthy(worker)||!healthy(objects)||!Number.isFinite(db?.duration)||db.duration<0)return;
    return [worker.requests,objects.requests,Math.ceil(db.duration),db.rowsRead,db.rowsWritten];
  };
  const prior=totals(''),today=totals('today_');
  if(!prior?.every(valid)||!today?.every(valid))return;
  // The first hours are too short to judge a day by. Scaling them up would let a few visits close joining.
  const forecast=(i:number)=>Math.max(prior[i],Math.ceil(today[i]*day/Math.max(day/4,at%day)));
  // Leave additional headroom for measurement delay, browser traffic and new Dots.
  // Using the whole account as the upper bound for a single object errs toward closure.
  const raw=JSON.stringify({observedAt:at,freePlan:true,healthy:true,workerRequests:forecast(0)+4000,
    objectRequests:forecast(1)+4000,durationGbSeconds:forecast(2)+250,rowsRead:forecast(3)+250000,
    rowsWritten:forecast(4)+5000,accountBytes:bytes+10000000,objectBytes:bytes+10000000});
  return capacityOpen(raw,at)?raw:undefined;
}

export function maintenance(db:Driver,snapshot:string|undefined,at:number){
  if(!db.one("SELECT 1 FROM settings WHERE name='release_seed_v1'"))return;
  db.tx(()=>{
    db.run('DELETE FROM dot_support WHERE submitted<=?',at-30*day);
    db.run('CREATE TABLE IF NOT EXISTS release_usage(id INTEGER PRIMARY KEY CHECK(id=1),snapshot TEXT NOT NULL) STRICT');
    db.run('INSERT OR REPLACE INTO release_usage VALUES(1,?)',capacityOpen(snapshot,at)?snapshot!:'{}');
  });
}

// shortcut: any number may join until the next sample, 10 minutes later. Cap arrivals here if a rush outruns it.
export function canAdmit(db:Driver,at:number){
  if(!db.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='release_usage'"))return false;
  return capacityOpen(db.one('SELECT snapshot FROM release_usage WHERE id=1')?.snapshot,at);
}

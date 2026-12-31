import {freeLimits,readCapacity} from './capacity.ts';
import type {Driver} from './domain.ts';

// Local signups changed 15 table rows. Allow 64 including the counter, indexes and cleanup.
// Other metrics are planning allowances, not measured billing totals.
const signupCost={workerRequests:16,objectRequests:16,durationGbSeconds:2,rowsRead:1024,
  rowsWritten:64,accountBytes:65536,objectBytes:65536};
const writeReserve=5000;
function signupBudget(usage:Record<keyof typeof freeLimits,number>){
  let slots=Math.floor(writeReserve/signupCost.rowsWritten);
  for(const k of Object.keys(freeLimits) as (keyof typeof freeLimits)[]){
    const available=freeLimits[k]*7/10-1-usage[k];
    slots=Math.min(slots,Math.floor(available/signupCost[k]));
  }
  return Math.max(0,slots);
}

const day=86400000;
export type MonitorEnv={DOT_ANALYTICS_TOKEN?:string,DOT_ACCOUNT_ID?:string,DOT_FREE_CONFIRMED_UNTIL?:string};
const counters=`
 workersInvocationsAdaptive(limit:1,filter:{datetime_geq:$start,datetime_lt:$end}){sum{requests errors}}
 durableObjectsInvocationsAdaptiveGroups(limit:1,filter:{datetime_geq:$start,datetime_lt:$end}){sum{requests errors}}
 durableObjectsPeriodicGroups(limit:1,filter:{datetime_geq:$start,datetime_lt:$end}){sum{duration rowsRead rowsWritten}}`;
const forumHealth=(prefix:string,start:string)=>`
 ${prefix}forumWorkers:workersInvocationsAdaptive(limit:1,filter:{scriptName:"dotsonly-community-v1",datetime_geq:${start},datetime_lt:$end}){sum{requests errors}}
 ${prefix}forumObjects:durableObjectsInvocationsAdaptiveGroups(limit:1,filter:{scriptName:"dotsonly-community-v1",datetime_geq:${start},datetime_lt:$end}){sum{requests errors}}`;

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
      ${forumHealth('','$start')}
      ${forumHealth('today_','$midnight')}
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
  let bytes=0,largestNamespace=0;
  const seen=new Set<string>();
  for(const group of storage){
    const id=group?.dimensions?.namespaceId;
    if(typeof id!=='string'||!id||seen.has(id)||!valid(group?.max?.storedBytes))return;
    seen.add(id);
    bytes+=group.max.storedBytes;
    largestNamespace=Math.max(largestNamespace,group.max.storedBytes);
  }
  if(!bytes)return;
  // Keep quota projections account-wide. Only forum errors determine enrollment health.
  // A few errors are normal. More than ten, and more than 1% of requests, pauses enrollment.
  const healthy=(sum:any)=>valid(sum?.requests)&&valid(sum?.errors)&&
    sum.errors<=Math.min(sum.requests,Math.max(10,sum.requests/100));
  const totals=(prefix:string)=>{
    const sum=(name:string)=>data[prefix+name]?.[0]?.sum;
    const worker=sum('workersInvocationsAdaptive'),objects=sum('durableObjectsInvocationsAdaptiveGroups'),db=sum('durableObjectsPeriodicGroups');
    if(!healthy(sum('forumWorkers'))||!healthy(sum('forumObjects'))||!Number.isFinite(db?.duration)||db.duration<0)return;
    return [worker?.requests,objects?.requests,Math.ceil(db.duration),db.rowsRead,db.rowsWritten];
  };
  const prior=totals(''),today=totals('today_');
  if(!prior?.every(valid)||!today?.every(valid))return;
  // The first hours are too short to judge a day by. Scaling them up would let a few visits close joining.
  const forecast=(i:number)=>Math.max(prior[i],Math.ceil(today[i]*day/Math.max(day/4,at%day)));
  // Leave additional headroom for measurement delay, browser traffic and new Dots.
  // Each object fits inside its namespace. Keep the account total separate from this upper bound.
  const raw=JSON.stringify({observedAt:at,freePlan:true,healthy:true,workerRequests:forecast(0)+4000,
    objectRequests:forecast(1)+4000,durationGbSeconds:forecast(2)+250,rowsRead:forecast(3)+250000,
    rowsWritten:forecast(4)+writeReserve,accountBytes:bytes+10000000,objectBytes:largestNamespace+10000000});
  return readCapacity(raw,at)?raw:undefined;
}

export function maintenance(db:Driver,snapshot:string|undefined,at:number){
  if(!db.one("SELECT 1 FROM settings WHERE name='release_seed_v1'"))return;
  db.tx(()=>{
    db.run('DELETE FROM dot_support WHERE submitted<=?',at-30*day);
    db.run('CREATE TABLE IF NOT EXISTS release_usage(id INTEGER PRIMARY KEY CHECK(id=1),snapshot TEXT NOT NULL) STRICT');
    // Keep the high-water mark across failed refreshes and upgrades from snapshot-only storage.
    db.run('CREATE TABLE IF NOT EXISTS release_admissions(id INTEGER PRIMARY KEY CHECK(id=1),observed INTEGER NOT NULL,spent INTEGER NOT NULL CHECK(spent>=0),budget INTEGER NOT NULL CHECK(budget>=0)) STRICT');
    const sample=readCapacity(snapshot,at);
    if(sample)db.run(`INSERT INTO release_admissions VALUES(1,?,0,?)
      ON CONFLICT(id) DO UPDATE SET observed=excluded.observed,
      spent=CASE WHEN excluded.observed=observed THEN spent ELSE 0 END,
      budget=CASE WHEN excluded.observed=observed THEN min(budget,excluded.budget) ELSE excluded.budget END
      WHERE excluded.observed>=observed`,sample.observedAt,signupBudget(sample.usage));
    db.run('INSERT OR REPLACE INTO release_usage VALUES(1,?)',sample?snapshot!:'{}');
  });
}

export function admissionState(db:Driver,at:number,consume=false):'open'|'paused'|'full'{
  if(db.one("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name IN ('release_usage','release_admissions')").n!==2)return 'paused';
  const row=db.one('SELECT snapshot,observed,spent,budget FROM release_usage JOIN release_admissions USING(id) WHERE id=1');
  const sample=readCapacity(row?.snapshot,at);
  if(!sample||sample.observedAt!==row.observed||!Number.isSafeInteger(row.spent)||row.spent<0)return 'paused';
  if(sample.full)return 'full';
  if(!Number.isSafeInteger(row.budget)||row.spent>=Math.min(row.budget,signupBudget(sample.usage)))return 'paused';
  // The caller owns the transaction that also creates the member.
  if(consume)db.run('UPDATE release_admissions SET spent=spent+1 WHERE id=1');
  return 'open';
}

export function canAdmit(db:Driver,at:number){
  return admissionState(db,at)==='open';
}

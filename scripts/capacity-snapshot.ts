import {readFileSync} from 'node:fs';
import {capacityOpen,freeLimits} from '../src/capacity.ts';

// Input comes from a trusted operator's aggregate usage export. No network access.
function forecast() {
  const {observedAt,freePlan,healthy,today,last24h,reserve,accountBytes,objectBytes}=JSON.parse(readFileSync(0,'utf8'));
  const elapsed=Math.max(1,observedAt%86_400_000);
  const projected:Record<string,number>={};
  for(const key of Object.keys(freeLimits)){
    const storage=key.endsWith('Bytes');
    const actual=storage?(key==='accountBytes'?accountBytes:objectBytes):today[key];
    const previous=storage?actual:last24h[key];
    const allowance=reserve[key];
    if(![actual,previous,allowance].every(v=>Number.isSafeInteger(v)&&v>=0)||allowance===0)throw Error();
    projected[key]=Math.max(previous,storage?actual:Math.ceil(actual*86_400_000/elapsed))+allowance;
  }
  const output=JSON.stringify({observedAt,freePlan,healthy,...projected});
  if(!capacityOpen(output,Date.now()))throw Error();
  return output;
}
try {console.log(forecast());}
catch {
  console.log('{}');
  console.error('Enrollment paused. Review sample freshness, health, reserves and Free limits.');
  process.exitCode=1;
}

// Projected account totals, including simultaneous admissions until the next sample.
export const freeLimits = {
  workerRequests: 100_000, objectRequests: 100_000, durationGbSeconds: 13_000,
  rowsRead: 5_000_000, rowsWritten: 100_000, accountBytes: 5_000_000_000, objectBytes: 1_000_000_000,
} as const;
const metrics = Object.keys(freeLimits) as (keyof typeof freeLimits)[];
const count = (v:unknown): v is number => typeof v==='number' && Number.isSafeInteger(v) && v>=0;

// Trusted deployment configuration only. Never accept a projection from a client.
export function readCapacity(snapshot:string|undefined, nowMs:number) {
  if(typeof snapshot!=='string'||snapshot.length>2048||!count(nowMs))return;
  try {
    const s=JSON.parse(snapshot);
    if(s?.freePlan===true && s.healthy===true && count(s.observedAt) &&
      s.observedAt<=nowMs && nowMs-s.observedAt<900_000 &&
      Object.keys(s).length===metrics.length+3 &&
      metrics.every(k=>count(s[k])) &&
      s.objectBytes<=s.accountBytes){
      const full=metrics.some(k=>s[k]*10>=freeLimits[k]*7);
      return {observedAt:s.observedAt as number,full,usage:s as Record<keyof typeof freeLimits,number>};
    }
  } catch {return;}
}

export function capacityOpen(snapshot:string|undefined, nowMs:number):boolean {
  return readCapacity(snapshot,nowMs)?.full===false;
}

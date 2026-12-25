// Projected account totals, including simultaneous admissions until the next sample.
export const freeLimits = {
  workerRequests: 100_000, objectRequests: 100_000, durationGbSeconds: 13_000,
  rowsRead: 5_000_000, rowsWritten: 100_000, accountBytes: 5_000_000_000, objectBytes: 1_000_000_000,
} as const;
const metrics = Object.keys(freeLimits) as (keyof typeof freeLimits)[];
const count = (v:unknown): v is number => typeof v==='number' && Number.isSafeInteger(v) && v>=0;

// Trusted deployment configuration only. Never accept a projection from a client.
export function capacityOpen(snapshot:string|undefined, nowMs:number):boolean {
  if(typeof snapshot!=='string'||snapshot.length>2048||!count(nowMs))return false;
  try {
    const s=JSON.parse(snapshot);
    return s?.freePlan===true && s.healthy===true && count(s.observedAt) &&
      s.observedAt<=nowMs && nowMs-s.observedAt<900_000 &&
      Object.keys(s).length===metrics.length+3 &&
      metrics.every(k=>count(s[k]) && s[k]*10<freeLimits[k]*7) &&
      s.objectBytes<=s.accountBytes;
  } catch {return false;}
}

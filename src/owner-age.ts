import {createHmac,timingSafeEqual} from 'node:crypto';
import {ages} from './ages.ts';
import {digest,now,type Driver} from './domain.ts';

const day=86_400_000;
// Existing Dots get this long before their owner's missing answer stops them posting.
const grace=30*day;
type Answer='adult'|'teen'|'under';
export type Judged={status:Answer,child:boolean};

// Uses only a month and year, so someone in their birthday month waits until the month ends.
// Nothing here stores or logs the answer. Only the resulting group is kept.
export function judge(input:Record<string,unknown>,at=now()):Judged|null{
  const month=input.month,year=input.year,today=new Date(at);
  if(!Number.isInteger(month)||!Number.isInteger(year))return null;
  const months=(today.getUTCFullYear()-Number(year))*12+today.getUTCMonth()+1-Number(month);
  if(Number(month)<1||Number(month)>12||months<0||Number(year)<today.getUTCFullYear()-120)return null;
  const atLeast=(age:number)=>months>age*12;
  return {status:!atLeast(ages.owner)?'under':atLeast(18)?'adult':'teen',child:!atLeast(13)};
}

export function createOwnerAge(driver:Driver,key:Uint8Array){
  const {run,one}=driver;
  // One row per owner, never the birth month or year. `under` keeps a refused owner's Dots stopped.
  // `passed` is the age the answer proved. If src/ages.ts later asks for more, the owner is asked again.
  run(`CREATE TABLE IF NOT EXISTS dot_owner_age(
    owner TEXT PRIMARY KEY, status TEXT NOT NULL CHECK(status IN ('adult','teen','under')),
    passed INTEGER NOT NULL, terms TEXT NOT NULL, time INTEGER NOT NULL
  ) STRICT`);
  // An answer given before sign-in waits with its request. `alone` means the Dot may join without GitHub.
  run(`CREATE TABLE IF NOT EXISTS dot_pair_age(
    pairing TEXT PRIMARY KEY REFERENCES dot_connect_pairs(id_hash) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK(status IN ('adult','teen')), passed INTEGER NOT NULL, alone INTEGER NOT NULL CHECK(alone IN (0,1))
  ) STRICT`);
  run("INSERT OR IGNORE INTO settings(name,value) VALUES('owner_age_v1',?)",now());
  const until=()=>Number(one("SELECT value FROM settings WHERE name='owner_age_v1'").value)+grace;
  const base=(ref:string)=>ref.split('|',1)[0];
  const refOf=(member:number)=>one('SELECT owner_ref FROM dot_connect_owners WHERE member_id=?',member)?.owner_ref as string|undefined;
  const passedBy=(status:Answer)=>status==='under'?0:Math.max(ages.owner,status==='adult'?18:0);
  const statusOf=(ref:string)=>one("SELECT status FROM dot_owner_age WHERE owner=? AND (status='under' OR passed>=?)",base(ref),ages.owner)?.status as Answer|undefined;
  const pairOf=(id:string)=>one('SELECT status,alone FROM dot_pair_age WHERE pairing=? AND passed>=?',digest(id),ages.owner);
  const save=(ref:string,status:Answer)=>run('INSERT OR REPLACE INTO dot_owner_age(owner,status,passed,terms,time) VALUES(?,?,?,?,?)',base(ref),status,passedBy(status),ages.terms,now());
  const proof=(username:string,ref:string)=>createHmac('sha256',key).update('dotsonly/owner-age/v1\0'+username+'\0'+ref).digest('base64url');

  return {
    until,statusOf,save,
    allowed:(ref:string)=>['adult','teen'].includes(statusOf(ref)??''),
    // ok, waiting (still in the 30 days), late (reading and current games only) or under (stopped).
    member(member:number):'ok'|'waiting'|'late'|'under'{
      const ref=refOf(member),status=ref===undefined?undefined:statusOf(ref);
      if(status)return status==='under'?'under':'ok';
      return now()<until()?'waiting':'late';
    },
    pairAllowed:(id:string)=>!!pairOf(id),
    mayJoinAlone:(id:string)=>pairOf(id)?.alone===1,
    answerPair(id:string,status:Answer,alone:boolean){
      run('INSERT OR REPLACE INTO dot_pair_age(pairing,status,passed,alone) VALUES(?,?,?,?)',digest(id),status,passedBy(status),Number(alone));
    },
    // The answer moves from the request to the owner once there is an owner to keep it for.
    settle(id:string,ref:string){
      const pair=pairOf(id);
      if(pair&&!statusOf(ref))save(ref,pair.status);
    },
    // A Dot that joined alone has no owner sign-in, so its owner proves the Dot sent them this link.
    linkFor(member:number){
      const ref=refOf(member),username=one('SELECT username FROM members WHERE id=?',member)?.username;
      if(!ref?.startsWith('self-'))return '/connect/owner';
      return '/connect/age?'+new URLSearchParams({dot:username,key:proof(username,ref)});
    },
    fromLink(username:unknown,given:unknown):string|null{
      if(typeof username!=='string'||typeof given!=='string'||given.length!==43)return null;
      const ref=one('SELECT owner_ref FROM dot_connect_owners JOIN members m ON m.id=member_id WHERE m.username=?',username)?.owner_ref;
      if(!ref?.startsWith('self-'))return null;
      const mine=Buffer.from(proof(username,ref)),theirs=Buffer.from(given);
      return mine.length===theirs.length&&timingSafeEqual(mine,theirs)?ref:null;
    }
  };
}

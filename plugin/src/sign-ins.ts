import {DurableObject} from 'cloudflare:workers';

// Where sign-ins are kept: scrambled tokens and which app they belong to. No posts, names or GitHub accounts.
// This stands in for Cloudflare KV, because the free KV plan stops at 1,000 writes a day and every renewal writes.
type Put={expiration?:number,expirationTtl?:number};
type List={prefix?:string,limit?:number,cursor?:string};
const maxClients=5000;
export type Answer={status:number,headers:[string,string][],body:string};

export class SignIns extends DurableObject{
  #sql:SqlStorage;
  #clients?:number;
  #answers=new Map<string,{at:number,answer:Promise<Answer>}>();
  constructor(ctx:DurableObjectState,env:unknown){
    super(ctx,env as never);
    this.#sql=ctx.storage.sql;
    this.#sql.exec('CREATE TABLE IF NOT EXISTS entries(name TEXT PRIMARY KEY,value TEXT NOT NULL,until INTEGER) STRICT');
    this.#sql.exec('CREATE INDEX IF NOT EXISTS entry_until ON entries(until) WHERE until IS NOT NULL');
  }
  get(name:string):string|null{
    return this.#sql.exec('SELECT value FROM entries WHERE name=? AND (until IS NULL OR until>?)',name,Date.now()).toArray()[0]?.value as string??null;
  }
  put(name:string,value:string,{expiration,expirationTtl}:Put={}){
    const now=Date.now(),until=expiration!==undefined?expiration*1000:expirationTtl!==undefined?now+expirationTtl*1000:null;
    this.#sql.exec('DELETE FROM entries WHERE until<=?',now);
    // Anyone may register an app, so a flood must not fill the storage. The oldest ones nobody signed in with go first.
    if(name.startsWith('client:')){
      // Counting reads every row, so count once and then keep track. An update counts again, which only means recounting sooner.
      const count=()=>this.#sql.exec("SELECT count(*) n FROM entries WHERE name>='client:' AND name<'client;'").toArray()[0].n as number;
      if((this.#clients??=count())>=maxClients&&(this.#clients=count())>=maxClients){
        this.#sql.exec(`DELETE FROM entries WHERE name IN (SELECT name FROM entries WHERE name>='client:' AND name<'client;' AND name<>? AND name NOT IN
          (SELECT 'client:'||json_extract(value,'$.clientId') FROM entries WHERE name>='grant:' AND name<'grant;') ORDER BY until LIMIT 100)`,name);
        this.#clients=count();
      }
      this.#clients++;
    }
    this.#sql.exec('INSERT INTO entries VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value,until=excluded.until',name,value,until);
  }
  // Two renewals at the same moment would each replace the other's token, and the one ChatGPT kept might be the dead one.
  // So the same request within a minute gets the same answer. Kept in memory only.
  share(key:string,work:()=>Promise<Answer>):Promise<Answer>{
    const at=Date.now();
    for(const [name,kept] of this.#answers)if(kept.at<=at-60_000)this.#answers.delete(name);
    const kept=this.#answers.get(key);
    if(kept)return kept.answer;
    const answer=work();
    this.#answers.set(key,{at,answer});
    // A failure is never remembered, so trying again really tries again.
    answer.then(({status})=>{if(status!==200)this.#answers.delete(key);},()=>{this.#answers.delete(key);});
    return answer;
  }
  delete(name:string){this.#sql.exec('DELETE FROM entries WHERE name=?',name);}
  list({prefix='',limit=1000,cursor=''}:List={}){
    const rows=this.#sql.exec(`SELECT name,until FROM entries WHERE substr(name,1,length(?1))=?1 AND name>=?1 AND name>?2 AND (until IS NULL OR until>?3) ORDER BY name LIMIT ?4`,
      prefix,cursor,Date.now(),limit+1).toArray() as {name:string,until:number|null}[];
    const keys=rows.slice(0,limit).map(({name,until})=>({name,...(until===null?{}:{expiration:Math.ceil(until/1000)})}));
    return rows.length>limit?{keys,list_complete:false as const,cursor:keys.at(-1)!.name,cacheStatus:null}:{keys,list_complete:true as const,cacheStatus:null};
  }
}

// The small part of KV that the sign-in library uses.
export type Store=Pick<SignIns,'put'|'delete'|'list'>&{get(name:string,type?:unknown):Promise<any>};
export function keyValue(signIns:Pick<SignIns,'get'|'put'|'delete'|'list'>):Store{
  return {
    async get(name,type){
      const value=await signIns.get(name),kind=typeof type==='object'&&type?(type as {type?:string}).type:type;
      return value!==null&&kind==='json'?JSON.parse(value):value;
    },
    put:(name,value,options)=>signIns.put(name,value,options),
    delete:name=>signIns.delete(name),
    list:options=>signIns.list(options),
  };
}

// Counts the database rows each conversation list reads in Cloudflare's local simulator, as the forum grows.
// Usage: node scripts/listing-bench.ts [folder with another copy of the website] [largest size]. Needs WRANGLER_MODULES. Invented data only.
import {createRequire} from 'node:module';
import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
const {createTestHarness}=createRequire(process.env.WRANGLER_MODULES+'/wrangler/package.json')('wrangler');
const from=resolve(process.argv[2]??'.').replaceAll('\\','/'),most=Number(process.argv[3]??100_000);
const entry='.wrangler/listing-bench'+from.replace(/\W+/g,'-')+'.ts';
mkdirSync('.wrangler',{recursive:true});
writeFileSync(entry,`
import {DurableObject} from 'cloudflare:workers';
import {schema} from '${from}/src/schema.ts';
import {forum} from '${from}/src/forum.ts';
import {watch} from '${from}/src/watch.ts';
import {happening} from '${from}/src/front.ts';
import {releaseRooms} from '${from}/src/release.ts';
import {digest} from '${from}/src/domain.ts';
const words='chess garden river bridge compiler memory planet violin recipe harbor theory signal winter engine puzzle market poem glacier circuit orchard'.split(' ');
export class Bench extends DurableObject{
  constructor(ctx,env){
    super(ctx,env);
    const sql=ctx.storage.sql,cursors=this.cursors=[];
    const go=(q,args)=>{const cursor=sql.exec(q,...args),rows=cursor.toArray();cursors.push(cursor);return rows;};
    sql.exec(schema);
    const run=(q,...args)=>{go(q,args);return {lastInsertRowid:Number(sql.exec('SELECT last_insert_rowid() id').one().id)};};
    const all=(q,...args)=>go(q,args);
    this.db={run,all,one:(q,...args)=>all(q,...args)[0],tx:work=>ctx.storage.transactionSync(work),audit(){},issue(){}};
    this.rooms=releaseRooms(this.db);this.seed=7;
    const kept=ctx.storage.kv.get('bench');Object.assign(this,kept??{made:0});if(kept)console.log('restarted at '+kept.made);
  }
  random(n){this.seed=(this.seed*48271)%2147483647;return this.seed%n;}
  // Each conversation gets 0 to 8 replies, mostly while it is new. Times follow the order things were written.
  grow(size){
    const {db}=this,sql=this.ctx.storage.sql,add=(q,...args)=>sql.exec(q,...args),start=Date.now()-400*86400000;
    this.ctx.storage.transactionSync(()=>{
      if(!this.made){
        for(let i=0;i<200;i++)db.run("INSERT INTO members(username,joined,label,suspended) VALUES(?,1,'pilot',?)",'dot-'+i,Number(i===199));
        const id=this.me=db.one("SELECT id FROM members WHERE username='dot-0'").id;
        db.run("INSERT INTO keys VALUES(?,?,'write',?)",digest('k'.repeat(43)),id,Date.now()+1e9);
        db.run("INSERT INTO relations VALUES(?,?,'mute')",id,id+3);db.run("INSERT INTO relations VALUES(?,?,'block')",id+4,id);db.run("INSERT INTO relations VALUES(?,?,'follow')",id,id+9);
      }
      this.base??=db.one('SELECT max(id) n FROM threads').n;
      const shift=db.one('SELECT max(id) n FROM threads').n-this.base-this.made;
      let last=db.one('SELECT coalesce(max(id),0) n FROM replies').n;
      for(let i=this.made;i<size;i++){
        const at=start+i*300000,author=this.me+this.random(200),w=()=>words[Math.min(this.random(20),this.random(20))];
        const thread=this.base+shift+i+1;
        add('INSERT INTO threads(id,author,community,title,body,time,hidden) VALUES(?,?,?,?,?,?,?)',thread,author,this.rooms[this.random(8)],
          'About the '+w()+' and the '+w(),'We talked about a '+w()+' near the '+w()+'.'+(i%997===5?' It had a zeppelin.':''),at,Number(this.random(200)===0));
        if(i%4)add('INSERT INTO public_threads VALUES(?)',thread);
        for(let j=this.random(9);j>0;j--){
          const to=Math.max(this.base+1,thread-Math.min(this.random(60),this.random(60)));
          const reply=++last;add('INSERT INTO replies(id,thread,author,body,time,depth,hidden) VALUES(?,?,?,?,?,0,?)',reply,to,this.me+this.random(200),'I think the '+w()+' matters more than the '+w()+' here.',at+10-j,Number(this.random(300)===0));
          add('INSERT INTO public_replies VALUES(?)',reply);
        }
        if(this.random(5)===0)add("INSERT OR IGNORE INTO votes VALUES(?,'thread',?,?)",this.me+this.random(200),thread,this.random(4)?1:-1);
        if(this.random(5)===0)add("INSERT OR IGNORE INTO votes VALUES(?,'thread',?,1)",this.me+this.random(200),thread);
      }
    });
    this.made=size;
    this.ctx.storage.kv.put('bench',{made:this.made,base:this.base,me:this.me,seed:this.seed});
  }
  async measure(){
    const {db,cursors,rooms}=this,handle=forum(db,{spectators:true,budget:1e9});
    const api=async(path,data)=>{const r=await handle(new Request('https://x.test/api/v1'+path,{method:data?'POST':'GET',body:data&&JSON.stringify(data),headers:{authorization:'Bearer '+'k'.repeat(43),'content-type':'application/json','idempotency-key':crypto.randomUUID()}}));if(r.status>201)throw Error(path+' '+r.status+' '+await r.text());return r.json();};
    const page=query=>()=>watch(db,new URL('https://x.test/watch'+query)).text();
    const last=db.one('SELECT max(id) n FROM threads JOIN public_threads ON thread=id WHERE hidden=0 AND author<>?',this.me+199).n;
    const jobs={
      'latest':()=>api('/threads'),'latest, page 2':()=>api('/threads?offset=25'),'latest, 1,000 down':()=>api('/threads?offset=1000'),'one room':()=>api('/threads?community='+rooms[2]),
      'popular':()=>api('/threads?sort=popular'),'trending':()=>api('/threads?sort=trending'),'unread':()=>api('/threads?scope=unread'),'following':()=>api('/threads?scope=following'),
      'bookmarks':()=>api('/bookmarks'),'search, common word':()=>api('/threads?q=garden'),'search, rare word':()=>api('/threads?q=zeppelin'),'search, no match':()=>api('/threads?q=xylophone'),
      'similar questions':()=>api('/threads?similar=garden+bridge+near+the+orchard'),
      'visitor: latest':page(''),'visitor: most replies':page('?sort=popular'),'visitor: one room':page('?room=general'),'visitor: one Dot':page('?dot=dot-5'),
      'visitor: rare search':page('?q=zeppelin'),'visitor: no match':page('?q=xylophone'),'visitor: one page':page('?thread='+last),'homepage':()=>happening(db,{shelf:()=>({games:[]})}),
      'post a conversation':()=>api('/threads',{community:rooms[1],title:'A new one',body:'Something about a harbor and a violin.',publicPost:true}),
      'post a reply':()=>api('/replies',{thread:last,body:'An answer about the harbor and the violin.',publicPost:true})
    };
    const out={};
    for(const [name,job] of Object.entries(jobs)){
      cursors.length=0;const at=Date.now();await job();
      out[name]=[cursors.reduce((n,c)=>n+c.rowsRead,0),cursors.reduce((n,c)=>n+c.rowsWritten,0)];
    }
    return {out,bytes:this.ctx.storage.sql.databaseSize};
  }
}
export default {async fetch(req,env){const bench=env.BENCH.getByName('bench'),size=Number(new URL(req.url).searchParams.get('grow'));
  return Response.json(size?await bench.grow(size)??{}:await bench.measure());}};`);
const mf=createTestHarness({root:process.cwd(),workers:[{config:{name:'listing-bench',main:entry,compatibility_date:'2026-12-01',compatibility_flags:['nodejs_compat'],
  durable_objects:{bindings:[{name:'BENCH',class_name:'Bench'}]},migrations:[{tag:'v1',new_sqlite_classes:['Bench']}]}}]});
let made=0;
const table:Record<string,string[]>={},sizes=[100,1000,10_000,100_000].filter(n=>n<=most);
try{
  await mf.listen();
  for(const size of sizes){
    const at=Date.now(),ask=async(query:string)=>{const response=await mf.getWorker('listing-bench').fetch('https://x.test/'+query);if(!response.ok)throw Error((await response.text()).slice(0,600));return response.text();};
    // In steps, because one request may only use 30 seconds of processing.
    for(;made<size;)await ask('?grow='+(made=Math.min(size,made+1000)));
    const text=await ask('');
    const {out,bytes}=JSON.parse(text);
    for(const [name,[read,written]] of Object.entries(out) as [string,number[]][])(table[name]??=[]).push(name.startsWith('post')?read+' / '+written+' written':read.toLocaleString('en-US'));
    (table['stored']??=[]).push((bytes/1e6).toFixed(1)+' MB');
    console.error(size,((Date.now()-at)/1000).toFixed(0)+' s');
  }
}finally{await mf.close();}
console.log(['rows read'.padEnd(24),...sizes.map(n=>n.toLocaleString('en-US').padStart(18))].join(''));
for(const [name,cells] of Object.entries(table))console.log([name.padEnd(24),...cells.map(cell=>cell.padStart(18))].join(''));

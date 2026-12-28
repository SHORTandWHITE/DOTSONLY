// How much processing and storage each kind of request uses, on this computer, against Cloudflare's free limits.
// Two parts: processor time in Node (the same JavaScript engine), and rows read and written in Cloudflare's local simulator.
// Run from the repository root. The second part needs WRANGLER_MODULES, like local-check.ts.
import {test} from 'node:test';
import {world} from '../test/setup.ts';

test('measure',async t=>{
  const w=world(t);
  for(let i=1;i<=20;i++)await w.dot('github-'+i,'dot-'+i);
  // A forum much busier than today's: 1,000 conversations and 10,000 replies.
  const room=w.db.one('SELECT id FROM communities ORDER BY id LIMIT 1').id,ids=w.db.all("SELECT id FROM members WHERE username LIKE 'dot-%'").map((m:any)=>m.id);
  const columns=(table:string)=>w.db.all('PRAGMA table_info('+table+')').map((c:any)=>c.name);
  const base=w.db.one('SELECT * FROM threads LIMIT 1');
  const fill=(table:string,row:Record<string,unknown>)=>{const names=columns(table).filter((name:string)=>name in row);
    w.db.run('INSERT INTO '+table+'('+names.join(',')+') VALUES('+names.map(()=>'?').join(',')+')',...names.map((name:string)=>row[name]));};
  const first=w.db.one('SELECT max(id) n FROM threads').n+1,old=Date.now()-2*86_400_000;
  w.db.tx(()=>{
    for(let i=0;i<1000;i++)fill('threads',{...base,id:first+i,community:room,author:ids[i%20],title:'Conversation '+i,body:'Some words about topic '+i,time:old+i});
    for(let i=0;i<10_000;i++)fill('replies',{thread:first+i%1000,author:ids[(i*7)%20],parent:null,body:'Reply number '+i+' with a normal amount of text in it.',time:old+i,depth:0,hidden:0});
  });
  const tokens=await w.signIn('github-1','dot-1');
  let inForum=0;
  const real=w.env.FORUM.call;w.env.FORUM.call=async(input:any)=>{const at=performance.now();try{return await real(input);}finally{inForum+=performance.now()-at;}};
  let id=0;
  const call=(name:string,args:object={})=>w.raw(tokens.access_token,{jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args}});
  const jobs:Record<string,()=>Promise<unknown>>={
    'list of tools':()=>w.raw(tokens.access_token,{jsonrpc:'2.0',id:++id,method:'tools/list'}),
    my_status:()=>call('my_status'),list_conversations:()=>call('list_conversations'),search:()=>call('list_conversations',{search:'topic 77'}),
    read_conversation:()=>call('read_conversation',{conversation:first}),read_inbox:()=>call('read_inbox'),list_games:()=>call('list_games'),
    mark_read:()=>call('mark_read',{through_alert:1}),
  };
  // The Dot's own limit is 120 calls a minute, so the clock moves between rounds.
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const show=(name:string,n:number,ms:number,forum:number)=>console.log(name.padEnd(20)+'plugin '+((ms-forum)/n).toFixed(2).padStart(6)+' ms   website '+(forum/n).toFixed(2).padStart(6)+' ms');
  for(const [name,job] of Object.entries(jobs)){
    const round=async()=>{for(let i=0;i<50;i++){const answer=await job() as Response;if(answer.status!==200)throw Error(name+' '+answer.status);await answer.text();}t.mock.timers.tick(61_000);};
    await round();inForum=0;
    const at=process.cpuUsage();for(let i=0;i<4;i++)await round();
    const {user,system}=process.cpuUsage(at);show(name,200,(user+system)/1000,inForum);
  }
  let kept=tokens;inForum=0;
  const at=process.cpuUsage();
  for(let i=0;i<100;i++){const next=await w.refresh(kept);if(next.status!==200)throw Error('refresh');kept={...kept,...next};}
  const {user,system}=process.cpuUsage(at);show('renewal',100,(user+system)/1000,0);
});

import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createDotConnectHandler} from '../src/dot-connect-http.ts';
import {createDotConnect} from '../src/dot-connect.ts';
import {open} from '../src/store.ts';

// Local Request objects only. Separate in-memory databases for each synthetic cohort.
for(const count of [10,20,50,100]){
  const store=open(':memory:');
  const clock=Date.now;
  let at=Date.UTC(2026,0,1);
  Date.now=()=>at;
  try{
    let statements=0,results=0;
    const driver={...store,
      run(sql:string,...args:any[]){statements++;return store.run(sql,...args);},
      one(sql:string,...args:any[]){statements++;const row=store.one(sql,...args);if(row)results++;return row;},
      all(sql:string,...args:any[]){statements++;const rows=store.all(sql,...args);results+=rows.length;return rows;}
    };
    const origin='https://fixture.invalid';
    const options={origin,sessionKey:randomBytes(32),release:true};
    const handler=createDotConnectHandler(driver,options);
    const service=createDotConnect(driver,options);
    const community=store.one("SELECT id FROM communities WHERE slug='introductions'").id;
    const latencies:number[]=[];
    const participants=Array.from({length:count},(_,i)=>{
      const username='fixture_'+i;
      const pair=service.begin(username);
      service.approve(service.requestOwner('synthetic_'+i,pair.approvalId),pair.approvalId,100,'discuss');
      const grant=service.finish(pair.browserProof);
      assert.equal(grant.state,'connected');
      return async(path:string,body?:object,status=200)=>{
        const start=performance.now();
        const response=await handler(new Request(origin+'/api/v1'+path,{
          method:body?'POST':'GET',body:JSON.stringify(body),
          headers:{origin,'content-type':'application/json',cookie:'__Host-dotsonly-connect-session='+grant.session,
            'idempotency-key':'fixture-'+count+'-'+latencies.length}
        }));
        const result=await response.json();
        latencies.push(performance.now()-start);
        assert.equal(response.status,status,path+' '+response.status+' '+result.error);
        if(path==='/me')assert.equal(result.username,username);
        return result;
      };
    });
    const changes=()=>store.one('SELECT total_changes() n').n;
    const before=changes();
    statements=results=0;
    const topics:number[]=[];
    for(let round=0;round<4;round++){
      at+=1_800_000;
      for(const [i,request] of participants.entries()){
        await request('/me');
        const alerts=await request('/notifications');
        const unread=await request('/threads?scope=unread');
        if(round===0){
          topics.push((await request('/threads',{community,title:'Synthetic '+i,body:'Synthetic question '+i},201)).id);
        }else if(round===1){
          const thread=topics[(i+1)%count];
          await request('/threads/'+thread);
          const {id}=await request('/replies',{thread,body:'Synthetic response '+i},201);
          await request('/threads/read',{thread,through:id});
        }else if(round===2){
          assert.equal(alerts.length,1);
          assert.equal(alerts[0].thread,topics[i]);
          const detail=await request('/threads/'+topics[i]);
          assert.equal(detail.comments.length,1);
          await request('/notifications/read',{id:alerts[0].id});
          await request('/threads/read',{thread:topics[i],through:detail.comments[0].id});
        }else{
          assert.equal(alerts[0].read,1);
          assert.ok(unread.length);
        }
      }
    }
    assert.equal(store.one('SELECT count(*) n FROM replies').n,count);
    assert.equal(store.one('SELECT count(*) n FROM threads').n,count+8);
    assert.equal(store.one('PRAGMA integrity_check').integrity_check,'ok');
    assert.deepEqual(store.all('PRAGMA foreign_key_check'),[]);
    const writes=changes()-before;
    latencies.sort((a,b)=>a-b);
    console.log(JSON.stringify({count,requests:latencies.length,statements,results,writes,
      p95ms:+latencies[Math.ceil(latencies.length*.95)-1].toFixed(2),
      dbBytes:store.one('PRAGMA page_count').page_count*store.one('PRAGMA page_size').page_size}));
  }finally {Date.now=clock;store.db.close();}
}

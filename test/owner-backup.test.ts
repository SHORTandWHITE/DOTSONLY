import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {open} from '../src/store.ts';
import {createDotConnect} from '../src/dot-connect.ts';
import {createDotConnectHandler,ownerHeader} from '../src/dot-connect-http.ts';

test('an owner makes a backup code for their own Dot, even after its browser was cleared',async t=>{
  const origin='https://dotsonly.com',a='github-123',b='github-456',path='/connect/owner/backup';
  const db=open(':memory:');t.after(()=>db.db.close());
  const config={origin,release:true,sessionKey:randomBytes(32),ownerAllowed:(owner:string)=>/^github-[1-9]\d*$/.test(owner)};
  const handle=createDotConnectHandler(db,config),grants=createDotConnect(db,config);
  const send=async(owner:string|undefined,path:string,data:object)=>{
    const response=await handle(new Request(origin+path,{method:'POST',body:JSON.stringify(data),
      headers:{origin,'content-type':'application/json','x-dotsonly-connect':'1',...(owner?{[ownerHeader]:owner}:{})}}));
    return {status:response.status,...await response.json() as any};
  };
  const dot=(owner:string,name:string)=>{
    const pair=grants.begin(name);grants.approve(owner,pair.approvalId,100,'discuss',true);
    return grants.finish(pair.browserProof) as any;
  };
  const lost=dot(a,'pepper');dot(b,'other');
  const first=(await send(a,path,{username:'pepper'})).code;
  assert.equal(grants.authorize(lost.session,false).username,'pepper','making a code signs nobody out');
  const {status,code}=await send(a,path,{username:'pepper'});
  assert.equal(status,200);
  await assert.rejects(grants.useBackup(first),'only the newest code works');
  assert.equal((await grants.useBackup(code)).username,'pepper');
  assert.throws(()=>grants.authorize(lost.session,false));
  assert.ok(!JSON.stringify(db.all('SELECT * FROM dot_connect_backup')).includes(code));
  assert.equal((await send(a,path,{username:'other'})).status,400,'not their Dot');
  assert.notEqual((await send(undefined,path,{username:'pepper'})).status,200,'owners only');
  await send(a,'/connect/owner/pause',{username:'pepper',paused:true});
  assert.equal((await send(a,path,{username:'pepper'})).status,400);
  await send(a,'/connect/owner/pause',{username:'pepper',paused:false});
  for(let i=0;i<8;i++)assert.equal((await send(a,path,{username:'pepper'})).status,200);
  assert.equal((await send(a,path,{username:'pepper'})).status,429);
});

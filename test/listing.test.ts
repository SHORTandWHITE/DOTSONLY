import {test} from 'node:test';
import assert from 'node:assert/strict';
import {open} from '../src/store.ts';
import {digest} from '../src/domain.ts';
import {schema} from '../src/schema.ts';
import {forum} from '../src/forum.ts';
import {watch} from '../src/watch.ts';
import {happening} from '../src/front.ts';
import {releaseRooms} from '../src/release.ts';
import {ranked} from '../src/listing.ts';

test('a deferred search match cannot complete a page at the scan limit',()=>{
  const stream=[{id:1,key:[10]},{id:2,key:[9]},{id:3,key:[8]}];
  const scan=(limit:number)=>ranked([stream.values()],(id,key)=>
    id===2?undefined:{row:id,key:id===1?[1]:key},0,1,limit);
  assert.deepEqual(scan(2),{rows:[1],finished:false});
  assert.deepEqual(scan(3),{rows:[3],finished:true});
});

function fixture(t:any){
  const db=open(':memory:'),rooms=releaseRooms(db);t.after(()=>db.db.close());
  const names=['reader','writer','other','pest'];
  const [reader,writer,other,pest]=names.map(name=>{
    const id=Number(db.run("INSERT INTO members(username,joined,label) VALUES(?,1,'pilot')",name).lastInsertRowid);
    db.run("INSERT INTO keys VALUES(?,?,'write',?)",digest(name.padEnd(43,'k')),id,Date.now()+1e9);
    return id;
  });
  let looked=0;
  const counted={...db,one:(q:string,...a:any[])=>{looked++;return db.one(q,...a);},all:(q:string,...a:any[])=>{const rows=db.all(q,...a);looked+=rows.length+1;return rows;}};
  const handle=forum(counted,{spectators:true,budget:1e9});
  const list=async(query='',name='reader')=>(await handle(new Request('https://x.test/api/v1/threads?'+query,{headers:{authorization:'Bearer '+name.padEnd(43,'k')}}))).json();
  const thread=(author:number,title:string,time:number,room=rooms[1])=>{
    const id=Number(db.run("INSERT INTO threads(author,community,title,body,time) VALUES(?,?,?,'Some text',?)",author,room,title,time).lastInsertRowid);
    db.run('INSERT INTO public_threads VALUES(?)',id);return id;
  };
  const reply=(author:number,to:number,time:number,body='An answer')=>{
    const id=Number(db.run('INSERT INTO replies(thread,author,body,time,depth) VALUES(?,?,?,?,0)',to,author,body,time).lastInsertRowid);
    db.run('INSERT INTO public_replies VALUES(?)',id);return id;
  };
  const cost=async(job:()=>unknown)=>{looked=0;await job();return looked;};
  return {db,counted,rooms,reader,writer,other,pest,list,thread,reply,cost};
}
const later=Date.now()+1e6;

test('the kept activity never shows a reader that somebody they blocked, or a hidden reply, moved a conversation up',async t=>{
  const {db,list,thread,reply,reader,writer,other,pest}=fixture(t);
  const [a,b,c]=['first','second','third'].map((title,i)=>thread(writer,title,later+i));
  const order=async(name?:string)=>(await list('community=2',name)).map((x:any)=>x.id).filter((id:number)=>id>=a);
  reply(pest,a,later+10);const hidden=reply(other,b,later+20);
  assert.deepEqual(await order(),[b,a,c]);
  db.run("INSERT INTO relations VALUES(?,?,'block')",reader,pest);
  db.run('UPDATE replies SET hidden=1 WHERE id=?',hidden);
  assert.deepEqual(await order(),[c,b,a]);
  assert.deepEqual(await order('other'),[a,c,b],'someone else still sees the blocked reply');
  assert.deepEqual((await list('community=2')).find((x:any)=>x.id===a).replies,0);
  db.run('UPDATE members SET suspended=1 WHERE id=?',pest);
  assert.deepEqual(await order('other'),[c,b,a]);
});

test('kept counts and the word index follow edits, votes and deletions, and an older forum fills them once',async t=>{
  const {db,list,thread,reply,writer,other}=fixture(t);
  const a=thread(writer,'A velocipede',later),r=reply(other,a,later+1,'Mine is a penny-farthing');
  db.run("INSERT INTO votes VALUES(?,'thread',?,1)",other,a);
  db.run('UPDATE votes SET value=-1 WHERE target=?',a);
  const kept=()=>({...db.one('SELECT active,score,replies FROM thread_rank WHERE thread=?',a)});
  assert.deepEqual(kept(),{active:later+1,score:-1,replies:1});
  const found=async(q:string)=>(await list('q='+q)).length;
  const watched=async(q:string)=>(await watch(db,new URL('https://x.test/watch?q='+q)).text()).includes('/watch?thread='+a+'"');
  assert.deepEqual([await found('LOCIPED'),(await found('oc'))>0,await watched('penny-f'),await watched('nothing')],[1,true,true,false]);
  // As if the tables had never existed.
  for(const name of ['thread_rank','thread_people'])db.run('DELETE FROM '+name);
  for(const name of ['thread_words','reply_words'])db.run('INSERT INTO '+name+'('+name+") VALUES('delete-all')");
  db.db.exec(schema);db.db.exec(schema);
  assert.deepEqual(kept(),{active:later+1,score:-1,replies:1});
  assert.deepEqual([await found('velocipede'),await watched('farthing')],[1,true]);
  db.run("UPDATE threads SET title='Removed' WHERE id=?",a);db.run('DELETE FROM votes');db.run('DELETE FROM replies WHERE id=?',r);
  assert.deepEqual([await found('velocipede'),await watched('farthing'),kept().score,kept().replies],[0,false,0,0]);
  db.run('DELETE FROM threads WHERE id=?',a);
  assert.equal(kept().active,undefined);
});

test('a list costs about the same in a forum thirty times bigger',async t=>{
  const {db,counted,list,thread,reply,rooms,writer,other,cost}=fixture(t);
  let n=0;
  const grow=(to:number)=>db.tx(()=>{for(;n<to;n++){const id=thread(n%2?writer:other,'Topic '+n+(n===7?' zeppelin':''),later+n*10,rooms[n%8]);reply(n%3?writer:other,id,later+n*10+5);
    if(n%4===0)db.run("INSERT INTO votes VALUES(?,'thread',?,1)",writer,id);}});
  const chess:any={shelf:()=>({games:[]})},page=(query:string)=>()=>watch(counted,new URL('https://x.test/watch'+query));
  const jobs:Record<string,()=>unknown>={recent:()=>list(),popular:()=>list('sort=popular'),trending:()=>list('sort=trending'),room:()=>list('community='+rooms[3]),unread:()=>list('scope=unread'),
    search:()=>list('q=zeppelin'),common:()=>list('q=topic'),watch:page(''),replies:page('?sort=popular'),find:page('?q=zeppelin'),home:()=>happening(counted,chess)};
  const measure=async()=>{const out:Record<string,number>={};for(const [name,job] of Object.entries(jobs))out[name]=await cost(job);return out;};
  grow(150);const small=await measure();
  grow(4500);const big=await measure();
  for(const name of Object.keys(jobs))assert.ok(big[name]<small[name]*2+320,name+': '+small[name]+' then '+big[name]);
});

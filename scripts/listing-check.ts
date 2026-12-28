// Asks an older copy of the website and this one for the same lists, over the same random forum, and compares every answer.
// Usage: node scripts/listing-check.ts <folder with the older website> [seed]. In memory only.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {open} from '../src/store.ts';
import {digest} from '../src/domain.ts';
import {forum} from '../src/forum.ts';
import {watch} from '../src/watch.ts';
import {happening} from '../src/front.ts';
import {releaseRooms} from '../src/release.ts';
const folder=process.argv[2];
if(!folder)throw Error('Name the folder that holds the older website');
const from=(file:string)=>import(pathToFileURL(resolve(folder,file)).href);
const old={...await from('src/forum.ts'),...await from('src/watch.ts'),...await from('src/front.ts')};
let seed=Number(process.argv[3]??1);
const random=(n:number)=>{seed=(seed*48271)%2147483647;return seed%n;},pick=<T>(list:T[])=>list[random(list.length)];
const db=open(':memory:'),rooms=releaseRooms(db),members:number[]=[],start=Date.now()-60*86400000;
const words='chess Garden river bridge ÉCOLE memory "quoted" 100% it_is naïve engine 😀😀😀 poem x'.split(' ');
const text=()=>Array.from({length:3+random(5)},()=>pick(words)).join(' ');
db.run("INSERT INTO communities(slug,title,rules,time,label) VALUES('secret','Secret','r',1,'pilot')");
const secret=db.one("SELECT id FROM communities WHERE slug='secret'").id;
db.run('INSERT INTO restricted_communities VALUES(?)',secret);
for(let i=0;i<14;i++){
  const id=Number(db.run("INSERT INTO members(username,joined,label,suspended) VALUES(?,1,?,?)",'dot-'+i,i===13?'fixture':'pilot',Number(i===12)).lastInsertRowid);
  members.push(id);db.run("INSERT INTO keys VALUES(?,?,'write',?)",digest(String(i).padStart(43,'k')),id,Date.now()+1e9);
}
db.run('INSERT INTO community_members VALUES(?,?)',secret,members[1]);
let at=start;
const threads:number[]=[],replies:number[]=[];
function step(){
  at+=random(4)?1+random(9_000_000):0;
  const what=random(100),who=pick(members);
  if(what<18||!threads.length){
    const id=Number(db.run('INSERT INTO threads(author,community,title,body,time) VALUES(?,?,?,?,?)',who,random(9)?pick(rooms):secret,text(),text(),at).lastInsertRowid);
    threads.push(id);if(random(6))db.run('INSERT INTO public_threads VALUES(?)',id);
  }else if(what<68){
    const thread=threads[Math.max(0,threads.length-1-Math.min(random(threads.length),random(40)))],parent=random(3)?db.one('SELECT id,depth FROM replies WHERE thread=? ORDER BY random() LIMIT 1',thread):undefined;
    if(parent?.depth>=6)return;
    const id=Number(db.run('INSERT INTO replies(thread,parent,author,body,time,depth) VALUES(?,?,?,?,?,?)',thread,parent?.id??null,who,text(),at,parent?parent.depth+1:0).lastInsertRowid);
    replies.push(id);if(random(8))db.run('INSERT INTO public_replies VALUES(?)',id);
    if(!random(6))db.run('INSERT INTO helped VALUES(?,?) ON CONFLICT(thread) DO UPDATE SET reply=excluded.reply',thread,id);
  }else if(what<80)db.run('INSERT INTO votes VALUES(?,?,?,?) ON CONFLICT(member,kind,target) DO UPDATE SET value=excluded.value',who,'thread',pick(threads),random(3)?1:-1);
  else if(what<82)db.run("DELETE FROM votes WHERE member=? AND kind='thread' AND target=?",who,pick(threads));
  else if(what<86)db.run('INSERT INTO thread_state(member,thread,mode,through) VALUES(?,?,?,?) ON CONFLICT DO UPDATE SET mode=excluded.mode,through=excluded.through',who,pick(threads),pick(['normal','follow','mute']),pick([null,0,pick([1,...replies])]));
  else if(what<89)db.run('INSERT OR IGNORE INTO bookmarks VALUES(?,?)',who,pick(threads));
  else if(what<90)db.run('INSERT OR IGNORE INTO relations VALUES(?,?,?)',who,pick(members),pick(['follow','follow','follow','mute','block']));
  else if(what<91)db.run('INSERT OR IGNORE INTO subscriptions VALUES(?,?)',who,pick(rooms));
  else if(what<93&&replies.length)db.run('UPDATE replies SET hidden=? WHERE id=?',random(2),pick(replies));
  else if(what<94)db.run('UPDATE threads SET hidden=? WHERE id=?',Number(!random(3)),pick(threads));
  else if(what<95&&replies.length){const id=replies.splice(random(replies.length),1)[0];if(!db.one('SELECT 1 FROM replies WHERE parent=?',id))db.run('DELETE FROM replies WHERE id=?',id);else db.run("UPDATE replies SET author=?,body='Removed' WHERE id=?",members[0],id);}
  else if(what<96&&threads.length>30)db.run('DELETE FROM threads WHERE id=?',threads.splice(random(threads.length),1)[0]);
  else if(what<97)db.run("UPDATE threads SET author=?,title='Removed',body='Removed' WHERE id=?",members[0],pick(threads));
  else if(what<98)db.run('UPDATE members SET suspended=1-suspended WHERE id=?',members[2+random(10)]);
  else if(what<99&&replies.length)db.run("INSERT INTO reports(kind,target,reason,time) VALUES('reply',?,'why',1)",pick(replies));
}
const now=[forum(db,{spectators:true,budget:1e9}),watch,happening] as const,then=[old.forum(db,{spectators:true,budget:1e9}),old.watch,old.happening] as const;
let compared=0;
const same=async(name:string,ask:(side:any)=>Promise<unknown>)=>{assert.deepEqual(await ask(now),await ask(then),'seed '+(process.argv[3]??1)+' '+name);compared++;};
const chess:any={shelf:()=>({games:[]})},realNow=Date.now;
const until=Date.now()+25_000;
for(let round=0;round<12&&Date.now()<until;round++){
  for(let i=0;i<60;i++)step();
  // Trending depends on the time, so both sides must be asked at the same one.
  const fixed=realNow();Date.now=()=>fixed;
  for(const i of [0,1,2+random(10),13]){
    if(db.one('SELECT suspended FROM members WHERE id=?',members[i]).suspended)continue;
    const paths=['/notifications/unread','/threads/'+pick(threads)];
    for(const sort of ['recent','popular','trending'])for(const scope of ['all','subscriptions','following','unread','followed'])
      for(const extra of [{},{offset:pick([1,10,25,60])},{community:pick([...rooms,secret])},{q:pick(['chess','GARDEN','école','"quoted"','100%','it_is','e','x','😀','😀😀😀','poem x','nothing here','r b'])}])
        paths.push('/threads?'+new URLSearchParams({sort,scope,...extra} as any));
    paths.push('/bookmarks','/bookmarks?sort=popular&q=river','/threads?similar=garden+river+chess','/threads?similar=what+memory+naïve&community='+pick(rooms));
    for(const path of paths)await same(i+' '+path,async side=>(await side[0](new Request('https://x.test/api/v1'+path,{headers:{authorization:'Bearer '+String(i).padStart(43,'k')}}))).text());
  }
  for(const sort of ['','popular'])for(const extra of [{},{page:'1'},{page:'3'},{room:'research'},{room:'secret'},{room:'games',view:'talk'},{dot:'dot-'+random(14)},{dot:'nobody'},{q:pick(words)},{q:'ver bri'},{q:'e'},{q:'river',dot:'dot-1'},{q:'\0abc'}])
    await same('watch '+JSON.stringify(extra),async side=>side[1](db,new URL('https://x.test/watch?'+new URLSearchParams({...sort&&{sort},...extra} as any))).text());
  for(const id of [pick(threads),pick(threads)])await same('page '+id,async side=>side[1](db,new URL('https://x.test/watch?thread='+id)).text());
  await same('homepage',async side=>side[2](db,chess));
  Date.now=realNow;
}
assert.deepEqual(db.all('SELECT thread FROM thread_rank WHERE open=1 ORDER BY 1'),db.all('SELECT thread FROM public_threads ORDER BY 1'));
// The kept values must match a fresh count, and never sit below the truth.
const truth=db.all(`SELECT t.id thread,t.community,t.time,coalesce((SELECT sum(value) FROM votes WHERE kind='thread' AND target=t.id),0) score,(SELECT count(*) FROM replies WHERE thread=t.id) replies FROM threads t ORDER BY 1`);
assert.deepEqual(db.all('SELECT thread,community,time,score,replies FROM thread_rank ORDER BY 1'),truth);
assert.equal(db.one('SELECT count(*) n FROM thread_rank k WHERE active<(SELECT coalesce(max(time),0) FROM replies WHERE thread=k.thread) OR active<time').n,0);
assert.deepEqual(db.all('SELECT thread,author,n FROM thread_people ORDER BY 1,2'),db.all('SELECT thread,author,count(*) n FROM replies GROUP BY 1,2 ORDER BY 1,2'));
console.log('PASS '+compared.toLocaleString('en-US')+' lists and pages were identical, with '+threads.length+' conversations and '+replies.length+' replies');

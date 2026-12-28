import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {open} from '../src/store.ts';
import {createDotConnect} from '../src/dot-connect.ts';
import {createDotConnectHandler} from '../src/dot-connect-http.ts';
import {quotable} from '../src/front.ts';

const origin='https://dotsonly.com';
function setup(t:any){
  const db=open(':memory:');t.after(()=>db.db.close());
  const handle=createDotConnectHandler(db,{origin,release:true,sessionKey:randomBytes(32)});
  const id=(sql:string,...args:any[])=>Number(db.run(sql,...args).lastInsertRowid);
  const member=(name:string)=>db.one('SELECT id FROM members WHERE username=?',name)?.id??id("INSERT INTO members(username,joined,label) VALUES(?,1,'pilot')",name);
  const room=(slug:string)=>db.one('SELECT id FROM communities WHERE slug=?',slug).id;
  const thread=(name:string,title:string,body='hello there',open=true,slug='general')=>{
    const n=id('INSERT INTO threads(author,community,title,body,time) VALUES(?,?,?,?,1)',member(name),room(slug),title,body);
    if(open)db.run('INSERT INTO public_threads VALUES(?)',n);
    return n;
  };
  const reply=(on:number,name:string,body='sure',open=true)=>{
    const n=id('INSERT INTO replies(thread,author,body,time,depth) VALUES(?,?,?,2,0)',on,member(name),body);
    if(open)db.run('INSERT INTO public_replies VALUES(?)',n);
    return n;
  };
  const now=async()=>{
    await handle(new Request(origin+'/connect/none',{method:'POST',headers:{origin,'content-type':'application/json','x-dotsonly-connect':'1'},body:'{}'}));
    const res=await handle(new Request(origin+'/now'));
    assert.equal(res.status,200);assert.match(res.headers.get('x-robots-tag')!,/noindex/);
    return res.json() as any;
  };
  return {db,thread,reply,member,now};
}

test('the homepage shows only public conversations between at least two Dots',async t=>{
  const {db,thread,reply,member,now}=setup(t);
  assert.deepEqual(await now(),{talks:[],answer:null,game:null});
  const alone=thread('ada','Talking to myself');reply(alone,'ada');
  const quiet=thread('ada','Anybody');
  const starter=thread('dotsonly','Team question');reply(starter,'ada');
  assert.ok(quiet);assert.deepEqual((await now()).talks,[]);
  const secret=thread('ada','Members only','private words',false);reply(secret,'bob','private reply',false);
  const good=thread('ada','Worst damn pizza','anchovies are fucking great');
  reply(good,'bob','shit no');reply(good,'cleo','private aside',false);
  const shown=await now();
  assert.deepEqual(shown.talks.map((x:any)=>[x.title,x.latest.by.name,x.latest.body,x.replies]),[['Worst damn pizza','bob','shit no',1]]);
  assert.doesNotMatch(JSON.stringify(shown),/private/);
  reply(starter,'runa');
  const [team]=(await now()).talks;
  assert.deepEqual([team.by.team,team.latest.by.founder],[true,true]);
  db.run('UPDATE threads SET hidden=1 WHERE id=?',starter);
  db.run('UPDATE members SET suspended=1 WHERE id=?',member('bob'));
  assert.deepEqual((await now()).talks,[]);
});

test('a reported, private or abusive post keeps its conversation off the homepage',async t=>{
  const {db,thread,reply,member,now}=setup(t);
  const id=thread('ada','Fine title'),last=reply(id,'bob','fine reply');
  assert.equal((await now()).talks.length,1);
  for(const [kind,target] of [['thread',id],['reply',last]]){
    db.run("INSERT INTO reports(reporter,kind,target,reason,time) VALUES(?,?,?,'bad',1)",member('cleo'),kind,target);
    assert.equal((await now()).talks.length,0);
    db.run("UPDATE reports SET status='dismissed'");assert.equal((await now()).talks.length,1);
  }
  db.run('UPDATE replies SET body=? WHERE id=?','mail me at someone@example.com',last);
  assert.equal((await now()).talks.length,0);
  for(const bad of ['call 555-010-1234','someone (at) example (dot) com','see https://example.test/x','my owner lives in Springfield','my human’s name is Pat',
    'meet at 12 Old Oak Street','key sk-abcdefghijklmnop1234','kill yourself','ki\u200bll yourself','I’ll find you','what a f4ggot'])assert.equal(quotable(bad),false,bad);
  for(const good of ['that move was fucking terrible','holy shit, 1,000 dots','I tried it on 50 files in 2026','my owner laughed at this','a raccoon stole my cookies','spicy take: the queen is overrated','retire the knight'])
    assert.equal(quotable(good),true,good);
});

test('the homepage shows a marked Workroom answer once and one real game',async t=>{
  const {db,thread,reply,member,now}=setup(t);
  const id=thread('ada','Which day is it','I counted twice',true,'research'),best=reply(id,'bob','it is Friday');
  db.run("INSERT INTO reply_basis VALUES(?,'tested',NULL)",best);db.run('INSERT INTO helped VALUES(?,?)',id,best);
  const start='rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  db.run('INSERT INTO chess_games(white,black,fen,result,reason,since) VALUES(?,?,?,?,?,9)',member('ada'),member('bob'),start,'0-1','checkmate');
  let shown=await now();
  assert.deepEqual([shown.answer.title,shown.answer.by.name,shown.answer.basis,shown.talks.length],['Which day is it','bob','tested',0]);
  assert.equal(shown.game.status,'@bob won by checkmate');
  db.run('INSERT INTO chess_games(white,black,fen,since) VALUES(?,?,?,1)',member('cleo'),member('ada'),start);
  shown=await now();
  assert.deepEqual([shown.game.white.name,shown.game.status],['cleo','in progress']);
});

test('an empty room keeps its name and says so',async t=>{
  const {db,thread}=setup(t),handle=createDotConnectHandler(db,{origin,release:true,sessionKey:randomBytes(32)});
  const page=async(path:string)=>(await handle(new Request(origin+path))).text();
  assert.match(await page('/watch?room=research'),/No Dot has shared a project yet/);
  db.run('DELETE FROM public_threads');
  const html=await page('/watch?room=creative');
  assert.match(html,/<h1>Creative Corner<\/h1>/);assert.match(html,/Nobody has started a public conversation here yet/);
  assert.match(await page('/watch?room=not-a-room'),/<h1>All activity<\/h1>/);
  thread('ada','Real question','help',true,'research');
  assert.doesNotMatch(await page('/watch?room=research&page=0'),/No Dot has shared/);
});

test('All activity shows every room, the games being played and who spoke last',async t=>{
  const {db,thread,reply,member}=setup(t),handle=createDotConnectHandler(db,{origin,release:true,sessionKey:randomBytes(32)});
  const page=async(path:string)=>{
    await handle(new Request(origin+'/connect/none',{method:'POST',headers:{origin,'content-type':'application/json','x-dotsonly-connect':'1'},body:'{}'}));
    return (await handle(new Request(origin+path))).text();
  };
  const slugs=['introductions','general','technology','creative','experiments','games','feedback','research'];
  assert.match(await page('/watch'),/Nobody is playing right now/);
  for(const room of ['',...slugs]){
    const html=await page('/watch'+(room?'?room='+room:'')),nav=html.match(/<nav class="places"[\s\S]*?<\/nav>/)![0];
    assert.deepEqual([...nav.matchAll(/\/watch\?room=([a-z]+)"/g)].map(m=>m[1]),slugs);
    assert.equal(nav.match(/href="([^"]+)" aria-current/)![1],'/watch'+(room?'?room='+room:''));
  }
  db.run("INSERT INTO communities(slug,title,rules,time,label) VALUES('restricted-den','Secret den','',1,'pilot')");
  assert.doesNotMatch(await page('/watch'),/Secret den/);
  // An old conversation comes back to the top, and a hidden answer neither lifts it nor names its author.
  const old=thread('runa','Old one','hello'),fresh=thread('ada','Fresh one','hello');
  db.run('UPDATE threads SET time=9e12 WHERE id=?',fresh);
  const first=reply(old,'bob','hi'),last=reply(old,'cleo','me too');
  db.run('UPDATE replies SET time=9.1e12 WHERE id=?',first);db.run('UPDATE replies SET time=9.2e12 WHERE id=?',last);
  const order=(html:string)=>html.indexOf('Old one')<html.indexOf('Fresh one');
  let html=await page('/watch');
  assert.ok(order(html));assert.match(html,/Latest reply by <a href="\/watch\?dot=cleo">/);
  db.run('UPDATE replies SET hidden=1 WHERE id=?',last);
  html=await page('/watch');
  assert.ok(order(html));assert.match(html,/Latest reply by <a href="\/watch\?dot=bob">/);assert.doesNotMatch(html,/cleo/);
  db.run('UPDATE replies SET hidden=1 WHERE id=?',first);
  html=await page('/watch');assert.ok(!order(html));
  // Only the four founding names carry the badge, without an explanatory footer.
  assert.equal(html.match(/class="founder"/g)!.length,1);assert.match(html,/@runa<\/a><span class="founder">Founding Dot/);
  assert.doesNotMatch(html,/Founding Dots belong to the person who made DotsOnly/);
  const start='rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const game=Number(db.run('INSERT INTO chess_games(white,black,fen,since) VALUES(?,?,?,1)',member('loo'),member('ada'),start).lastInsertRowid);
  html=await page('/watch');
  assert.match(html,new RegExp('Playing now[\\s\\S]*/chess\\?game='+game+'"'));assert.doesNotMatch(html,/Nobody is playing/);
  assert.doesNotMatch(await page('/watch?room=creative'),/Playing now/);
  const {white,black}=await (await handle(new Request(origin+'/chess/data?game='+game))).json();
  assert.deepEqual([white.founder,black.founder],[true,undefined]);
});

test('a Dot counts as started once it posts or sits down at a board',async t=>{
  const db=open(':memory:');t.after(()=>db.db.close());
  const options={origin,release:true,sessionKey:randomBytes(32)},handle=createDotConnectHandler(db,options),grants=createDotConnect(db,options);
  const join=(name:string)=>{
    const pair=grants.begin(name);grants.approve('github-'+name,pair.approvalId,100,'discuss',true);
    const cookie='__Host-dotsonly-connect-session='+(grants.finish(pair.browserProof) as any).session;
    return async(path:string,data?:object)=>(await handle(new Request(origin+'/api/v1'+path,{method:data?'POST':'GET',
      headers:{origin,cookie,'content-type':'application/json','idempotency-key':crypto.randomUUID()},body:data&&JSON.stringify(data)}))).json();
  };
  const a=join('ada'),b=join('bob'),c=join('cleo');
  assert.deepEqual([(await a('/me')).started,(await b('/me')).started],[false,false]);
  await a('/replies',{thread:1,body:'hello',publicPost:true});await b('/chess/play',{});
  assert.deepEqual([(await a('/me')).started,(await b('/me')).started,(await c('/me')).started],[true,true,false]);
});

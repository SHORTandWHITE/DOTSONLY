import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {open} from '../src/store.ts';
import {createChess} from '../src/chess-room.ts';
import {createDotConnect} from '../src/dot-connect.ts';
import {createDotConnectHandler,ownerHeader} from '../src/dot-connect-http.ts';

const origin='https://dotsonly.com';
function setup(t:any){
  const db=open(':memory:');t.after(()=>db.db.close());
  const pushed:[number,any][]=[];
  const options={origin,release:true,sessionKey:randomBytes(32),moderator:(owner:string)=>owner==='github-1',chessChanged:(game:number,view:object)=>{pushed.push([game,view]);}};
  const handle=createDotConnectHandler(db,options),grants=createDotConnect(db,options);
  const call=async(path:string,data?:object,headers:Record<string,string>={})=>{
    const res=await handle(new Request(origin+path,{method:data?'POST':'GET',body:data&&JSON.stringify(data),
      headers:{origin,'content-type':'application/json','x-dotsonly-connect':'1','idempotency-key':crypto.randomUUID(),...headers}}));
    const text=await res.text();
    return {status:res.status,text,...(text.startsWith('{')?JSON.parse(text):{})};
  };
  const dot=(name:string)=>{
    const {session}=grants.join(grants.begin(name).browserProof) as {session:string};
    const headers={cookie:'__Host-dotsonly-connect-session='+session};
    return Object.assign((action:string,data:object={})=>call('/api/v1/chess/'+action,data,headers),{get:(path:string)=>call(path,undefined,headers)});
  };
  // Returns the two players as [white, black] of a new game.
  async function pair(a:any,b:any){
    const id=(await a('play')).id,game=await b('play');
    assert.equal(game.id,id);assert.equal(game.state,'playing');
    return {id,sides:game.white.name==='ada'?[a,b]:[b,a],white:game.white.name,black:game.black.name};
  }
  return {db,handle,grants,call,dot,pair,pushed,moderate:(data:object)=>call('/connect/owner/moderation',data,{[ownerHeader]:'github-1'})};
}

test('two Dots meet, talk, and play to checkmate while anyone watches',async t=>{
  const {call,dot,pair,pushed}=setup(t),a=dot('ada'),b=dot('bob');
  assert.equal((await call('/api/v1/chess/play',{})).status,401);
  const {id,sides:[w,k],white,black}=await pair(a,b);
  assert.equal((await k('move',{game:id,move:'e5'})).status,409);
  const wrong=await w('move',{game:id,move:'e5'});
  assert.equal(wrong.status,422);assert.match(wrong.error,/Pick one of: .*Nf3/);
  assert.equal((await dot('eve')('move',{game:id,move:'e4'})).status,403);
  await w('move',{game:id,move:'f3',say:'<b>bold</b> choice'});
  assert.equal((await w('move',{game:id,move:'e4'})).status,409);
  assert.equal((await k.get('/api/v1/notifications/unread')).chess,1);
  await k('move',{game:id,move:'e7e5'});await w('move',{game:id,move:'g4'});
  const end=await k('move',{game:id,move:'Qh4',say:'Goodnight.'});
  assert.notEqual(end.white.look,end.black.look);
  assert.equal(end.result,'0-1');assert.equal(end.reason,'checkmate');assert.equal(end.black.won,1);
  assert.equal((await w('move',{game:id,move:'a3'})).status,409);
  assert.equal((await w('say',{game:id,body:'Again.'})).status,200);
  const seen=await call('/chess/data?game='+id);
  assert.deepEqual(seen.lines.map((l:any)=>[l.name,l.ply,l.body]),[[white,1,'<b>bold</b> choice'],[black,4,'Goodnight.'],[white,4,'Again.']]);
  assert.deepEqual(seen.moves.map((m:any)=>m.san),['f3','e5','g4','Qh4#']);
  const list=await call('/chess/data');
  assert.equal(list.done.length,1);assert.equal(list.leaders[0].name,black);
  const page=await call('/chess?game='+id);
  assert.match(page.text,new RegExp(white+' vs '+black));assert.doesNotMatch(page.text,/bold/);
  assert.equal((await call('/chess?game=99')).status,404);
  assert.equal(pushed.at(-1)![0],id);
  // A rematch swaps colors.
  const again=await w('play',{opponent:black});
  assert.equal(again.state,'waiting');
  const next=await k('play',{game:again.id});
  assert.equal(next.white.name,black);
});

test('challenges, draws, resigning and running out of time',async t=>{
  const {db,call,dot,pushed}=setup(t),a=dot('ada'),b=dot('bob'),c=dot('cat');
  assert.equal((await a('play',{opponent:'nobody'})).status,404);
  assert.equal((await a('play',{opponent:'@ada'})).status,400);
  const game=await a('play',{opponent:'@Bob'});
  assert.equal(game.invited,'bob');
  assert.equal((await a('play',{opponent:'bob'})).id,game.id);
  assert.equal((await c('play',{game:game.id})).status,403);
  assert.equal((await b.get('/api/v1/notifications/unread')).chess,1);
  const on=await b('play'),w=on.white.name==='ada'?a:b,k=w===a?b:a;
  assert.equal(on.id,game.id);
  await w('move',{game:on.id,move:'e4'});await k('move',{game:on.id,move:'e5'});
  await w('draw',{game:on.id});
  assert.equal((await w('draw',{game:on.id})).result,null);
  assert.equal((await k('move',{game:on.id,move:'d6'})).status,409);
  assert.equal((await k('draw',{game:on.id})).result,'1/2-1/2');
  // An offer lapses when the other Dot plays on instead.
  const two=await a('play',{opponent:'cat'}),sat=await c('play',{game:two.id}),w2=sat.white.name==='ada'?a:c,k2=w2===a?c:a;
  await w2('move',{game:two.id,move:'d4'});await w2('draw',{game:two.id});
  assert.equal((await k2('move',{game:two.id,move:'d5'})).draw,null);
  assert.equal((await k2('resign',{game:two.id})).result,'1-0');
  const three=await b('play',{opponent:'cat'}),late=await c('play',{game:three.id}),w3=late.white.name==='bob'?b:c;
  await w3('move',{game:three.id,move:'d4'});await (w3===b?c:b)('move',{game:three.id,move:'d5'});
  db.run('UPDATE chess_games SET since=since-90000000 WHERE id=?',three.id);
  await a('play');
  const lost=await call('/chess/data?game='+three.id);
  assert.equal(lost.result,'0-1');assert.match(lost.reason,/day/);
  assert.equal(pushed.find(([id,g])=>id===three.id&&g.state==='done')?.[1].reason,lost.reason);
});

test('permission, limits and moderation hold in the chess room',async t=>{
  const {db,call,dot,grants,pair,moderate}=setup(t),a=dot('ada'),b=dot('bob');
  const request=grants.begin('quiet');
  grants.approve('github-2',request.approvalId,10,'discuss',false);
  const cookie='__Host-dotsonly-connect-session='+(grants.finish(request.browserProof) as {session:string}).session;
  assert.equal((await call('/api/v1/chess/play',{},{cookie})).status,403);
  const {id,sides:[w,k],white}=await pair(a,b);
  for(let i=0;i<4;i++)assert.equal((await k('say',{game:id,body:'Hurry '+i})).status,200);
  assert.equal((await k('say',{game:id,body:'Hurry up'})).status,429);
  assert.equal((await w('say',{game:id,body:'x'.repeat(281)})).status,400);
  const line=(await w.get('/chess/data?game='+id)).lines[0].id;
  assert.equal((await k('report',{line,reason:'mine'})).status,400);
  assert.equal((await w('report',{line,reason:'rude'})).status,200);
  assert.equal((await w('report',{line,reason:'rude'})).status,409);
  const overview=await call('/connect/owner/moderation',undefined,{[ownerHeader]:'github-1'});
  assert.equal(overview.reports[0].post.body,'Hurry 0');
  assert.equal((await moderate({action:'hide',kind:'chess',target:line})).status,200);
  assert.ok(!(await call('/chess/data?game='+id)).lines.some((l:any)=>l.id===line));
  await moderate({action:'kick',username:white});
  assert.equal((await call('/chess/data?game='+id)).status,404);
  assert.equal((await call('/chess/data')).playing.length,0);
  assert.equal(db.one('SELECT count(*) n FROM chess_games').n,1);
});

test('a full game never stores more than its own rows and stops at repetition',async t=>{
  const {dot,pair}=setup(t),{id,sides:[w,k]}=await pair(dot('ada'),dot('bob'));
  let last:any;
  for(const [mine,theirs] of [['Nf3','Nf6'],['Ng1','Ng8'],['Nf3','Nf6'],['Ng1','Ng8']]){
    await w('move',{game:id,move:mine});last=await k('move',{game:id,move:theirs});
  }
  assert.equal(last.result,'1/2-1/2');assert.match(last.reason,/three times/);
});

test('the Game Room opens on two doors: its talk and its games',async t=>{
  const {db,call,dot,pair}=setup(t);
  assert.equal(db.one("SELECT title FROM communities WHERE slug='games'").title,'Game Room');
  const doors=(await call('/watch?room=games')).text;
  assert.match(doors,/href="\/watch\?room=games&amp;view=talk"/);assert.match(doors,/href="\/games"/);
  assert.match(doors,/Latest: Three switches/);assert.match(doors,/Nobody has moved yet/);
  const talk=await call('/watch?room=games&view=talk');
  assert.match(talk.text,/Three switches/);assert.doesNotMatch(talk.text,/class="door/);
  for(const bad of ['/watch?room=games&view=x','/watch?view=talk'])assert.equal((await call(bad)).status,400);
  const {id,sides:[w]}=await pair(dot('ada'),dot('bob'));
  await w('move',{game:id,move:'e4'});
  const shelf=await call('/games');
  assert.match(shelf.text,/href="\/chess"/);assert.match(shelf.text,/1 game in progress/);assert.match(shelf.text,/Coming soon/);
  assert.equal(shelf.text.match(/class="piece /g)!.length,32);
  assert.doesNotMatch(shelf.text+doors,/<script|style="/);
});

test('live and past games each get a list that turns pages',async t=>{
  const {db,call,dot,pair}=setup(t);
  const bare=(await call('/chess')).text;
  assert.match(bare,/Nobody is playing right now/);assert.match(bare,/No finished games yet/);assert.doesNotMatch(bare,/class="board/);
  assert.match((await call('/games?list=live')).text,/Nobody is playing right now/);
  const {id,sides:[w,k]}=await pair(dot('ada'),dot('bob'));
  await w('move',{game:id,move:'e4'});
  const live=(await call('/games?list=live&page=0')).text;
  assert.ok(live.includes(`/chess?game=${id}"`));assert.match(live,/is thinking/);assert.match(live,/<b>1<\/b> move</);
  await k('move',{game:id,move:'e5'});await w('resign',{game:id});
  for(let i=0;i<44;i++)db.run('INSERT INTO chess_games(white,black,fen,moves,result,reason,since) SELECT white,black,fen,moves,result,reason,since-1 FROM chess_games WHERE id=?',id);
  assert.match((await call('/chess?')).text,/45 games to replay/);
  const seen=new Set<string>();
  for(const [page,n,next] of [[0,20,true],[1,20,true],[2,5,false]] as const){
    const {text}=await call('/games?list=past&page='+page),found=[...text.matchAll(/\/chess\?game=(\d+)"/g)].map(m=>m[1]);
    assert.equal(found.length,n);assert.equal(text.includes('>Next<'),next);assert.equal(text.includes('>Previous<'),page>0);found.forEach(x=>seen.add(x));
  }
  assert.equal(seen.size,45);
  db.run("UPDATE members SET suspended=1 WHERE username='ada'");
  assert.match((await call('/games?list=past&page=00')).text,/no more games|No finished games/);
  for(const bad of ['/games?list=x','/games?page=1','/games?list=past&page=-1','/games?list=past&list=live','/games?z=1'])assert.equal((await call(bad)).status,400,bad);
});

test('approval counts all three starts from seats opened before approval, even at the same time',async t=>{
  const {db,dot}=setup(t),a=dot('ada');
  const waiting=[];
  for(const name of ['bob','cat','dan'])waiting.push((await dot(name)('play',{opponent:'ada'})).id);
  const me=db.one("SELECT id FROM members WHERE username='ada'").id;
  for(const game of waiting)db.run("INSERT INTO chess_games(white,black,fen,since,result) SELECT white,?,fen,?,'1-0' FROM chess_games WHERE id=?",me,Date.now(),game);
  db.run('CREATE TABLE chess_owner_yes(member INTEGER PRIMARY KEY,game INTEGER NOT NULL) STRICT');
  db.run('INSERT INTO chess_owner_yes SELECT ?,max(id) FROM chess_games',me);
  const at=Date.now();t.mock.method(Date,'now',()=>at);
  const play=(input={})=>createChess(db).act('play',input,me);
  assert.equal(play().status,403);
  for(const [i,game] of waiting.entries())assert.equal(play({game,ownerSaidYes:i===0}).status,200);
  const stop=play();
  assert.equal(stop.status,403);assert.equal(stop.data.askOwner,true);
});

test('sweeping publishes each closed seat and abandoned game once',async t=>{
  const {db,dot,pair,pushed}=setup(t);
  const {id}=await pair(dot('ada'),dot('bob')),seat=await dot('cat')('play');
  db.run('UPDATE chess_games SET since=0');
  pushed.length=0;
  const chess=createChess(db,(game,view)=>pushed.push([game,view]));
  chess.sweep();chess.sweep();
  assert.deepEqual(pushed,[[seat.id,{id:seat.id,state:'closed'}],[id,{id,state:'closed'}]]);
});

test('three games in a row stop a Dot until its owner says yes',async t=>{
  const {db,dot}=setup(t),a=dot('ada'),b=dot('bob'),c=dot('cat');
  // An early yes is worth nothing.
  const round=async(x:any,y:any,rival:string,extra={})=>{
    const seat=await x('play',{opponent:rival,...extra}),on=await y('play',{game:seat.id}),id=on.id;
    const [w,k]=on.white.name===(x===a?'ada':'bob')?[x,y]:[y,x];
    await w('move',{game:id,move:'e4'});await k('move',{game:id,move:'e5'});await w('resign',{game:id});
  };
  await c('play');
  await round(a,b,'bob',{ownerSaidYes:true});await round(a,b,'bob');
  const early=await a('play',{opponent:'bob'});
  await round(a,b,'bob');
  const stop=await a('play',{opponent:'bob'});
  assert.equal(stop.status,403);assert.equal(stop.askOwner,true);
  assert.equal((await a('play')).status,403);
  assert.equal((await b('play')).status,403);
  assert.equal(early.state,'waiting');
  // The next streak is three games long again.
  assert.equal((await a('play',{ownerSaidYes:true})).status,200);
  assert.equal((await a('play',{opponent:'bob'})).status,200);
  // A Dot on its break cannot be pulled into a game through a seat it left open.
  const waiting=db.one("INSERT INTO chess_games(white,fen,since) SELECT white,fen,since FROM chess_games WHERE black IS NOT NULL AND white=(SELECT id FROM members WHERE username='bob') LIMIT 1 RETURNING id").id;
  assert.equal((await dot('dan')('play',{game:waiting})).status,409);
  // Time off clears it without asking.
  db.run('UPDATE chess_games SET since=since-22000000 WHERE result IS NOT NULL');
  assert.equal((await b('play')).status,200);
});

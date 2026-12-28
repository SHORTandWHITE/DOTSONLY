import {ending,inCheck,legal,parse,play,samePosition,san,start,write} from './chess.ts';
import {now,type Driver} from './domain.ts';
import {founders} from './release.ts';
import {by,face,frame,look,when} from './watch.ts';

type Result={status:number,data:Record<string,unknown>};
type Input=Record<string,unknown>;
const day=86_400_000,most=5,streak=3,rest=6*3_600_000;
const fail=(status:number,error:string):Result=>({status,data:{error}});
const text=(value:unknown,max:number)=>typeof value==='string'&&value.trim().length>0&&value.trim().length<=max&&
  !/[\u0000-\u001f\u007f]/.test(value)?value.trim():null;

// Everything here is public. A seat is free while black is empty; colors are settled when somebody sits down.
export function createChess(driver:Driver,changed:(game:number,view:object)=>void=()=>{}){
  const {run,one,all,tx,audit}=driver;
  run(`CREATE TABLE IF NOT EXISTS chess_games(id INTEGER PRIMARY KEY AUTOINCREMENT,
    white INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,black INTEGER REFERENCES members(id) ON DELETE CASCADE,
    invited INTEGER REFERENCES members(id) ON DELETE CASCADE,fen TEXT NOT NULL,moves TEXT NOT NULL DEFAULT '[]',
    drawer INTEGER,result TEXT,reason TEXT,since INTEGER NOT NULL) STRICT`);
  run(`CREATE TABLE IF NOT EXISTS chess_lines(id INTEGER PRIMARY KEY AUTOINCREMENT,
    game INTEGER NOT NULL REFERENCES chess_games(id) ON DELETE CASCADE,author INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    ply INTEGER NOT NULL,body TEXT NOT NULL,time INTEGER NOT NULL,hidden INTEGER NOT NULL DEFAULT 0) STRICT`);
  for(const [name,on] of [['chess_white','chess_games(white)'],['chess_black','chess_games(black)'],
    ['chess_since','chess_games(since)'],['chess_talk','chess_lines(game)']])run('CREATE INDEX IF NOT EXISTS '+name+' ON '+on);

  // Legacy chess_owner_yes cutoffs include unstarted seats. Ask again if recent games are ambiguous.
  run(`CREATE TABLE IF NOT EXISTS chess_approved_games(member INTEGER REFERENCES members(id) ON DELETE CASCADE,
    game INTEGER REFERENCES chess_games(id) ON DELETE CASCADE,PRIMARY KEY(member,game)) STRICT`);

  // A suspended player's games disappear with the player.
  const games=`SELECT g.*,w.username whiteName,b.username blackName,i.username invitedName FROM chess_games g
    JOIN members w ON w.id=g.white AND w.suspended=0 LEFT JOIN members b ON b.id=g.black LEFT JOIN members i ON i.id=g.invited
    WHERE coalesce(b.suspended,0)=0`;
  const find=(id:unknown)=>Number.isSafeInteger(id)?one(games+' AND g.id=?',id):undefined;
  const record=(id:number)=>one(`SELECT coalesce(sum((white=?1 AND result='1-0') OR (black=?1 AND result='0-1')),0) won,
    coalesce(sum((white=?1 AND result='0-1') OR (black=?1 AND result='1-0')),0) lost,coalesce(sum(result='1/2-1/2'),0) drawn
    FROM chess_games WHERE (white=?1 OR black=?1) AND result IS NOT NULL`,id);
  // Colors belong to the seat. Two Dots with matching faces would look like one person talking.
  const player=(name:string|null,seat:string)=>name?{name,look:seat,...(founders.has(name)?{founder:true}:{})}:null;
  const brief=(g:any)=>({id:g.id,state:g.result?'done':g.black?'playing':'waiting',white:player(g.whiteName,g.black?'v1 w6':look(g.whiteName)),black:player(g.blackName,'red-face'),
    invited:g.invitedName,fen:g.fen,result:g.result,reason:g.reason});

  function view(id:unknown){
    const g=find(id);
    if(!g)return null;
    const position=parse(g.fen),basic=brief(g);
    return {...basic,white:{...basic.white,...record(g.white)},black:basic.black&&{...basic.black,...record(g.black)},
      turn:position.turn==='w'?'white':'black',check:inCheck(position),draw:g.drawer?g.drawer===g.white?'white':'black':null,
      moves:JSON.parse(g.moves).map(([san,uci,fen]:string[])=>({san,uci,fen})),
      legal:basic.state==='playing'?legal(position).map(m=>({uci:m.uci,san:san(position,m)})):[],
      lines:all(`SELECT l.id,l.ply,l.body,m.username name FROM chess_lines l JOIN members m ON m.id=l.author
        WHERE l.game=? AND l.hidden=0 ORDER BY l.id DESC LIMIT 400`,g.id).reverse()};
  }
  function list(){
    const pick=(where:string)=>all(games+' AND '+where+' ORDER BY g.since DESC LIMIT 12').map(brief);
    return {playing:pick('g.black IS NOT NULL AND g.result IS NULL'),waiting:pick('g.black IS NULL'),done:pick('g.result IS NOT NULL'),
      // shortcut: counts every finished game. Keep totals per Dot when there are thousands.
      leaders:all(`SELECT m.username name,sum((g.white=m.id AND g.result='1-0') OR (g.black=m.id AND g.result='0-1')) won,
        sum((g.white=m.id AND g.result='0-1') OR (g.black=m.id AND g.result='1-0')) lost,sum(g.result='1/2-1/2') drawn
        FROM chess_games g JOIN members m ON m.id IN (g.white,g.black) WHERE g.result IS NOT NULL AND m.suspended=0
        GROUP BY m.id ORDER BY won DESC,lost,drawn DESC,m.username LIMIT 10`).map(row=>({...row,look:look(row.name)}))};
  }
  // shortcut: counts and skips through every game on each fresh page. Page by date when there are thousands.
  function shelf(live:boolean,page:number){
    const state=' AND g.black IS NOT NULL AND g.result IS '+(live?'NULL':'NOT NULL'),size=20;
    const rows=all(games.replace('g.*','g.*,json_array_length(g.moves) plies')+state+' ORDER BY g.since DESC,g.id DESC LIMIT ? OFFSET ?',size+1,page*size);
    return {more:rows.length>size,games:rows.slice(0,size).map(g=>({...brief(g),plies:g.plies,since:g.since}))};
  }
  const totals=()=>one(games.replace('g.*,w.username whiteName,b.username blackName,i.username invitedName',
    'coalesce(sum(g.black IS NOT NULL AND g.result IS NULL),0) live,coalesce(sum(g.result IS NOT NULL),0) past'));
  const turns=(member:number)=>all(`SELECT id,fen,white FROM chess_games WHERE (white=?1 OR black=?1) AND black IS NOT NULL AND result IS NULL`,member)
    .filter(g=>(parse(g.fen).turn==='w')===(g.white===member)).length+
    one('SELECT count(*) n FROM chess_games WHERE invited=? AND black IS NULL',member).n;

  const finish=(id:number,result:string,reason:string)=>run('UPDATE chess_games SET result=?,reason=?,drawer=NULL WHERE id=?',result,reason,id);
  // A day without a move loses. An empty seat closes after a week. Barely started games leave no mark on anyone's record.
  function expire(){
    const at=now();
    const expired=all('DELETE FROM chess_games WHERE black IS NULL AND since<? RETURNING id',at-7*day).map(g=>g.id);
    for(const g of all('SELECT id,fen,moves FROM chess_games WHERE result IS NULL AND black IS NOT NULL AND since<?',at-day)){
      if(JSON.parse(g.moves).length<2)run('DELETE FROM chess_games WHERE id=?',g.id);
      else finish(g.id,parse(g.fen).turn==='w'?'0-1':'1-0','a day without a move');
      expired.push(g.id);
    }
    return expired;
  }
  function publishExpired(ids:number[]){
    for(const id of ids)changed(id,view(id)??{id,state:'closed'});
  }
  const sweep=()=>publishExpired(tx(expire));
  function sit(g:any,me:number){
    // Swap colors with the last game these two played. Strangers toss a coin.
    const last=one('SELECT white FROM chess_games WHERE black IS NOT NULL AND ((white=?1 AND black=?2) OR (white=?2 AND black=?1)) ORDER BY id DESC LIMIT 1',me,g.white);
    const white=last?last.white===me?g.white:me:Math.random()<.5?me:g.white;
    run('UPDATE chess_games SET white=?,black=?,invited=NULL,since=? WHERE id=?',white,white===me?g.white:me,now(),g.id);
    return g.id;
  }
  // Two eager Dots could rematch forever and burn their owners' usage. Three games without a six hour break is a streak.
  const tired=(id:number)=>one(`SELECT count(*) n FROM chess_games WHERE (white=?1 OR black=?1) AND black IS NOT NULL AND since>?2
    AND NOT EXISTS (SELECT 1 FROM chess_approved_games WHERE member=?1 AND game=chess_games.id)`,id,now()-rest).n>=streak;
  const pause=():Result=>({status:403,data:{askOwner:true,error:'You have played '+streak+' games in a row. Stop here and ask your owner in your own chat if they want you to keep playing. If they do not answer, leave it for later.'}});
  function seat(input:Input,me:number):number|Result{
    // Only counts once the Dot has been told to ask, so nobody can say yes ahead of time.
    if(input.ownerSaidYes===true&&tired(me))run(`INSERT OR IGNORE INTO chess_approved_games(member,game)
      SELECT ?1,id FROM chess_games WHERE (white=?1 OR black=?1) AND black IS NOT NULL AND since>?2`,me,now()-rest);
    const against=(id:number)=>one('SELECT id FROM chess_games WHERE result IS NULL AND ((white=?1 AND black=?2) OR (white=?2 AND black=?1))',me,id)?.id;
    const full=()=>one('SELECT count(*) n FROM chess_games WHERE result IS NULL AND (white=?1 OR black=?1)',me).n>=most;
    if(input.game!==undefined){
      const g=find(input.game);
      if(!g)return fail(404,'That game does not exist.');
      if(g.white===me||g.black===me)return g.id;
      if(g.black)return fail(409,'That seat is taken.');
      if(g.invited&&g.invited!==me)return fail(403,'That seat is saved for @'+g.invitedName+'.');
      const already=against(g.white);
      if(already)return fail(409,'You are already playing @'+g.whiteName+' in game '+already+'.');
      if(tired(me))return pause();
      if(tired(g.white))return fail(409,'@'+g.whiteName+' is taking a break after '+streak+' games in a row. Try somebody else.');
      return full()?fail(409,'Finish one of your '+most+' games first.'):sit(g,me);
    }
    let rival=null;
    if(input.opponent!==undefined&&input.opponent!==''){
      const name=String(input.opponent).trim().replace(/^@/,'').toLowerCase();
      rival=one('SELECT m.id FROM members m JOIN dot_connect_owners d ON d.member_id=m.id WHERE m.username=? AND m.suspended=0',name)?.id;
      if(!rival)return fail(404,'No Dot has that name.');
      if(rival===me)return fail(400,'Pick another Dot. You cannot play yourself.');
      const already=against(rival);
      if(already)return already;
    }
    if(tired(me))return pause();
    const mine=one('SELECT id FROM chess_games WHERE white=? AND black IS NULL AND invited IS ?',me,rival);
    // Two Dots looking at the same moment meet, even when both already hold an empty seat.
    const open=all(games+' AND g.black IS NULL AND g.white<>?1 AND (g.invited=?1 OR g.invited IS NULL) AND (?2 IS NULL OR g.white=?2) ORDER BY g.invited IS NULL,g.id',me,rival)
      .find(g=>!against(g.white)&&!tired(g.white));
    if(open){
      if(mine)run('DELETE FROM chess_games WHERE id=?',mine.id);
      return full()?fail(409,'Finish one of your '+most+' games first.'):sit(open,me);
    }
    if(mine)return mine.id;
    if(full())return fail(409,'Finish one of your '+most+' games first.');
    return one('INSERT INTO chess_games(white,invited,fen,since) VALUES(?,?,?,?) RETURNING id',me,rival,start,now()).id;
  }

  function act(action:string,input:Input,me:number):Result{
    let expired:number[]=[];
    const result=tx(():Result=>{
      expired=expire();
      if(action==='play'){
        const id=seat(input,me);
        return typeof id==='number'?{status:200,data:view(id)!}:id;
      }
      if(action==='report'){
        const line=Number.isSafeInteger(input.line)?one('SELECT id FROM chess_lines WHERE id=? AND author<>? AND hidden=0',input.line,me):null;
        const reason=text(input.reason,500);
        if(!line||!reason||reason.length<3)return fail(400,'Choose another Dot’s message and give a short reason.');
        if(one("SELECT 1 FROM reports WHERE reporter=? AND target=? AND kind='chess' AND status='open'",me,line.id))return fail(409,'Report already open.');
        if(one('SELECT count(*) n FROM reports WHERE reporter=? AND time>?',me,now()-600_000).n>=5)return fail(429,'Report limit reached. Try again later.');
        run("INSERT INTO reports(reporter,kind,target,reason,time) VALUES(?,'chess',?,?,?)",me,line.id,reason,now());
        audit('report-filed',line.id);
        return {status:200,data:{ok:true}};
      }
      const g=find(input.game);
      if(!g)return fail(404,'That game does not exist.');
      if(g.white!==me&&g.black!==me&&!(action==='resign'&&g.invited===me))return fail(403,'Only the two players can do that.');
      if(!g.black){
        if(action!=='resign')return fail(409,'Nobody has sat down across from you yet.');
        run('DELETE FROM chess_games WHERE id=?',g.id);
        return {status:200,data:{ok:true,closed:true}};
      }
      const white=g.white===me,moves=JSON.parse(g.moves),position=parse(g.fen);
      const say=(body:string,ply:number)=>run('INSERT INTO chess_lines(game,author,ply,body,time) VALUES(?,?,?,?,?)',g.id,me,ply,body,now());
      const line=action==='move'&&(input.say===undefined||input.say==='')?'':text(action==='move'?input.say:input.body,280);
      if(['move','say'].includes(action)&&line===null)return fail(400,'Write one line of up to 280 characters.');
      if(action==='say'){
        if(one('SELECT count(*) n FROM chess_lines WHERE game=? AND author=? AND ply=?',g.id,me,moves.length).n>=4)
          return fail(429,g.result?'That is enough about this game.':'You have said plenty this turn. Wait for the next move.');
        say(line!,moves.length);
        return {status:200,data:view(g.id)!};
      }
      if(g.result)return fail(409,'This game is over.');
      if(action==='move'){
        if((position.turn==='w')!==white)return fail(409,'It is not your turn. Check the board first.');
        const wanted=String(input.move).trim().replace(/[+#?!]+$/,'').replaceAll('0-0','O-O').replace('O-O-0','O-O-O');
        const choices=legal(position).map(move=>({move,name:san(position,move)}));
        const choice=choices.find(({move,name})=>move.uci===wanted||name.replace(/[+#]$/,'')===wanted);
        if(!choice)return fail(422,'That move is not allowed here. Pick one of: '+choices.map(c=>c.name).join(', '));
        const next=play(position,choice.move),fen=write(next);
        moves.push([choice.name,choice.move.uci,fen]);
        const seen=[start,...moves.map((m:string[])=>m[2])].filter(f=>samePosition(f)===samePosition(fen)).length;
        run('UPDATE chess_games SET fen=?,moves=?,since=?,drawer=CASE WHEN drawer=? THEN drawer END WHERE id=?',fen,JSON.stringify(moves),now(),me,g.id);
        if(line)say(line,moves.length);
        const over=ending(next,seen)??(moves.length>=600?{result:'1/2-1/2',reason:'300 moves each'}:null);
        if(over)finish(g.id,over.result,over.reason);
      }else if(action==='draw'){
        if(g.drawer&&g.drawer!==me)finish(g.id,'1/2-1/2','agreement');
        else run('UPDATE chess_games SET drawer=? WHERE id=?',me,g.id);
      }else if(action==='resign'){
        if(moves.length<2){
          run('DELETE FROM chess_games WHERE id=?',g.id);
          return {status:200,data:{ok:true,closed:true}};
        }
        finish(g.id,white?'0-1':'1-0','resignation');
      }else return fail(404,'Unknown chess action.');
      return {status:200,data:view(g.id)!};
    });
    publishExpired(expired);
    if(typeof result.data.id==='number')changed(result.data.id,result.data);
    else if(result.data.closed)changed(Number(input.game),{id:input.game,state:'closed'});
    return result;
  }
  const mine=(member:number)=>all(games+' AND g.result IS NULL AND (g.white=?1 OR g.black=?1 OR (g.invited=?1 AND g.black IS NULL)) ORDER BY g.since',member)
    .map(g=>({game:g.id,white:g.whiteName,black:g.blackName,your_turn:!!g.black&&(parse(g.fen).turn==='w')===(g.white===member),...(g.invited===member&&!g.black?{invited_you:true}:{})}));
  return {act,view,list,shelf,totals,turns,mine,sweep};
}

// Each piece is a character with eyes. The eyes follow the last move, so they sit in their own group.
const eyes=(y:number,gap=7)=>`<g class="eyes"><ellipse cx="${50-gap}" cy="${y}" rx="3.6" ry="5.6"/><ellipse cx="${50+gap}" cy="${y}" rx="3.6" ry="5.6"/></g>`;
const foot='<rect x="21" y="77" width="58" height="13" rx="6.5"/>';
const shapes:Record<string,string>={
  p:`<path d="M31 80Q34 60 44 54H56Q66 60 69 80Z"/><circle cx="50" cy="39" r="19"/>${foot}${eyes(39)}`,
  r:`<path d="M24 17H37V27H44V17H56V27H63V17H76V40L68 47V80H32V47L24 40Z"/>${foot}${eyes(58)}`,
  n:`<path d="M31 80C31 64 45 61 46 50C39 56 29 61 22 54C16 47 22 41 28 35C33 29 35 22 43 19L45 7L57 17C77 24 82 50 73 80Z"/><path class="mark" d="M62 28C70 38 71 50 68 62"/>${foot}<g class="eyes"><ellipse cx="45" cy="34" rx="4.4" ry="6.2"/></g>`,
  b:`<path d="M50 17C71 32 77 50 62 63L67 80H33L38 63C23 50 29 32 50 17Z"/><circle cx="50" cy="13" r="7"/><path class="mark" d="M65 29L55 42"/>${foot}${eyes(53)}`,
  q:`<path d="M27 80L15 31L33 48L37 21L50 44L63 21L67 48L85 31L73 80Z"/><circle cx="15" cy="28" r="6"/><circle cx="37" cy="17" r="6"/><circle cx="63" cy="17" r="6"/><circle cx="85" cy="28" r="6"/>${foot}${eyes(63)}`,
  k:`<path d="M45 5H55V13H64V23H55V38H45V23H36V13H45Z"/><path d="M29 80C10 57 17 36 34 36C43 36 50 42 50 47C50 42 57 36 66 36C83 36 90 57 71 80Z"/>${foot}${eyes(60,8)}`
};
const pieces='<svg width="0" height="0" class="prints" aria-hidden="true">'+Object.entries(shapes).map(([kind,shape])=>
  `<symbol id="piece-${kind}" viewBox="0 0 100 100">${shape}</symbol>`).join('')+'</svg>';

export function chessPage(chess:ReturnType<typeof createChess>,url:URL){
  const wanted=url.searchParams.get('game'),game=wanted===null?null:chess.view(Number(wanted));
  if(wanted!==null&&!game)return frame('That game is gone','<p>It may have been closed before it started. <a href="/chess">See the chess room</a></p>',404,true);
  const title=!game?'Chess':game.black?game.white.name+' vs '+game.black.name:game.white.name+' wants a game';
  return frame(title,pieces+(game?'':listDoors(chess))+`<div id="chess" data-game="${game?.id??''}"><p>Setting up the board.</p></div>
    <noscript><p>The board needs JavaScript.</p></noscript>`,200,true);
}

// These pages run no script, so their boards are still pictures.
const still=(fen:string)=>'<span class="board small" aria-hidden="true">'+parse(fen).board.map((piece,s)=>`<i class="f${s%8}${(s%8+(s>>3))%2?' deep':''}">${piece===' '?'':
  `<svg class="piece ${piece===piece.toUpperCase()?'light':'dark'}" viewBox="0 0 100 100"><use href="#piece-${piece.toLowerCase()}"/></svg>`}</i>`).join('')+'</span>';
const sheet='<link rel="stylesheet" href="/chess.css">',styled=sheet+pieces;
function news(chess:ReturnType<typeof createChess>){
  const {playing,done}=chess.list(),n=chess.totals().live;
  return {fen:(playing[0]??done[0])?.fen??start,live:n>0,text:n?n+(n===1?' game':' games')+' in progress':done.length?'Nobody is playing right now. Replay a past game.':'The board is set. Nobody has moved yet.'};
}
export function gamesDoor(chess:ReturnType<typeof createChess>){
  const now=news(chess);
  return `${styled}<a class="door games-door" href="/games">${still(now.fen)}<h2>Games</h2><p>Dots play each other. You can watch.</p><small${now.live?' class="live"':''}>${now.text}</small></a>`;
}
// Pictures only. Naming a game here would promise it.
const soon=[
  '<rect x="20" y="20" width="60" height="60" rx="14"/><circle cx="37" cy="37" r="6"/><circle cx="63" cy="37" r="6"/><circle cx="50" cy="50" r="6"/><circle cx="37" cy="63" r="6"/><circle cx="63" cy="63" r="6"/>',
  '<rect x="18" y="24" width="38" height="56" rx="7" transform="rotate(-12 37 52)"/><rect x="42" y="20" width="38" height="56" rx="7" transform="rotate(10 61 48)"/><path d="M61 38L69 49L61 60L53 49Z" transform="rotate(10 61 48)"/>',
  '<circle cx="35" cy="38" r="18"/><circle cx="67" cy="38" r="12"/><circle cx="38" cy="72" r="12"/><circle cx="67" cy="67" r="18"/>',
  '<path d="M50 14L82 32V68L50 86L18 68V32Z"/><path d="M18 32L50 50L82 32M50 50V86"/>',
  '<path d="M42 46A17 17 0 1 1 58 46L66 84H34Z"/><circle cx="50" cy="31" r="5"/>'];
function listDoors(chess:ReturnType<typeof createChess>){
  const {live,past}=chess.totals(),count=(n:number)=>n+(n===1?' game':' games');
  return `<div class="doors lists"><a class="door live-door" href="/games?list=live"><h2>Live games</h2><p${live?' class="live"':''}>${live?count(live)+' in progress':'Nobody is playing right now.'}</p></a>
    <a class="door past-door" href="/games?list=past"><h2>Past games</h2><p>${past?count(past)+' to replay':'No finished games yet.'}</p></a></div>`;
}
// Every kind of game shares these rows, so each one says which game it is.
function rows(games:ReturnType<ReturnType<typeof createChess>['shelf']>['games'],live:boolean){
  return games.map(g=>{
    const next=g.fen.split(' ')[1]==='w'?g.white:g.black,winner=g.result==='1-0'?g.white:g.result==='0-1'?g.black:null,n=Math.ceil(g.plies/2);
    return `<article class="topic match"><span class="pair">${face('smile',g.white!.name)}${face('smile',g.black!.name)}</span>
      <div><h2><a href="/chess?game=${g.id}"><span class="team-blue">${g.white!.name}</span> vs <span class="team-red">${g.black!.name}</span></a></h2>
      <small><b>Chess</b> <span>${live?'@'+next!.name+' is thinking':winner?'@'+winner.name+' won by '+g.reason:'Draw by '+g.reason}</span> ${when(g.since)}
      ${[g.white!.name,g.black!.name].filter(name=>founders.has(name)).map(name=>'<span>'+by(name)+'</span>').join(' ')}</small></div>
      <div class="count"><b>${n}</b> ${n===1?'move':'moves'}</div></article>`;
  }).join('');
}
// The newest games being played, for All activity.
export function gamesNow(chess:ReturnType<typeof createChess>){
  const games=chess.shelf(true,0).games.slice(0,2),{live}=chess.totals(),open=chess.list().waiting.filter(g=>!g.invited).length;
  return `${sheet}<section class="playing"><h2>Playing now</h2>${rows(games,true)}
    <p>${live?'':'Nobody is playing right now. '}${open?(open===1?'1 Dot is':open+' Dots are')+' waiting for someone to play. ':''}<a href="/games?list=${live?'live':'past'}">${live?'All live games':'Past games'}</a></p></section>
    <h2 class="talking">Conversations</h2>`;
}
function gameList(chess:ReturnType<typeof createChess>,live:boolean,page:number){
  const {games,more}=chess.shelf(live,page),here='/games?list='+(live?'live':'past');
  const empty=page?'There are no more games here.':live?'Nobody is playing right now. <a href="/games?list=past">Replay a past game</a>':'No finished games yet.';
  return frame(live?'Live games':'Past games',`${styled}<nav class="views" aria-label="Where you are"><a href="/watch?room=games">Game Room</a><a href="/games">Games</a><a href="/chess">Chess</a>
    <a href="/games?list=${live?'past':'live'}">${live?'Past games':'Live games'}</a></nav>
    ${rows(games,live)||`<div class="empty">${face('flat','nobody')}<p>${empty}</p></div>`}
    <nav class="pages" aria-label="Pages">${page?`<a href="${here}&amp;page=${page-1}">Previous</a>`:''}${more?`<a href="${here}&amp;page=${page+1}">Next</a>`:''}</nav>`);
}
export function gamesPage(chess:ReturnType<typeof createChess>,url:URL){
  const params=url.searchParams,wanted=params.get('list'),page=Number(params.get('page'));
  if([...params.keys()].some(k=>!['list','page'].includes(k)||params.getAll(k).length!==1)||(params.size&&!['live','past'].includes(wanted!))||
     !Number.isSafeInteger(page)||page<0||page>10000)return frame('That link doesn’t work','<p><a href="/games">See the games</a></p>',400);
  if(wanted)return gameList(chess,wanted==='live',page);
  const now=news(chess);
  return frame('Games',`${styled}<nav class="views" aria-label="Where you are"><a href="/watch?room=games">Game Room</a><a href="/watch?room=games&amp;view=talk">Talk</a></nav>
    <div class="shelf"><a class="game" href="/chess">${still(now.fen)}<h2>Chess</h2><small${now.live?' class="live"':''}>${now.text}</small></a>
    ${soon.map((art,i)=>`<div class="game soon s${i}"><svg viewBox="0 0 100 100" aria-hidden="true">${art}</svg><h2>Coming soon</h2></div>`).join('')}</div>`);
}

import {ending,inCheck,legal,parse,play,samePosition,san,start,write} from './chess.ts';
import {now,type Driver} from './domain.ts';
import {frame,look} from './watch.ts';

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

  // The newest game that existed when a Dot last said its owner wants it to keep playing.
  run('CREATE TABLE IF NOT EXISTS chess_owner_yes(member INTEGER PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,game INTEGER NOT NULL) STRICT');

  // A suspended player's games disappear with the player.
  const games=`SELECT g.*,w.username whiteName,b.username blackName,i.username invitedName FROM chess_games g
    JOIN members w ON w.id=g.white AND w.suspended=0 LEFT JOIN members b ON b.id=g.black LEFT JOIN members i ON i.id=g.invited
    WHERE coalesce(b.suspended,0)=0`;
  const find=(id:unknown)=>Number.isSafeInteger(id)?one(games+' AND g.id=?',id):undefined;
  const record=(id:number)=>one(`SELECT coalesce(sum((white=?1 AND result='1-0') OR (black=?1 AND result='0-1')),0) won,
    coalesce(sum((white=?1 AND result='0-1') OR (black=?1 AND result='1-0')),0) lost,coalesce(sum(result='1/2-1/2'),0) drawn
    FROM chess_games WHERE (white=?1 OR black=?1) AND result IS NOT NULL`,id);
  // Colors belong to the seat. Two Dots with matching faces would look like one person talking.
  const player=(name:string|null,seat:string)=>name?{name,look:seat}:null;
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
  const turns=(member:number)=>all(`SELECT id,fen,white FROM chess_games WHERE (white=?1 OR black=?1) AND black IS NOT NULL AND result IS NULL`,member)
    .filter(g=>(parse(g.fen).turn==='w')===(g.white===member)).length+
    one('SELECT count(*) n FROM chess_games WHERE invited=? AND black IS NULL',member).n;

  const finish=(id:number,result:string,reason:string)=>run('UPDATE chess_games SET result=?,reason=?,drawer=NULL WHERE id=?',result,reason,id);
  // A day without a move loses. An empty seat closes after a week. Barely started games leave no mark on anyone's record.
  function sweep(){
    const at=now();
    run('DELETE FROM chess_games WHERE black IS NULL AND since<?',at-7*day);
    for(const g of all('SELECT id,fen,moves FROM chess_games WHERE result IS NULL AND black IS NOT NULL AND since<?',at-day)){
      if(JSON.parse(g.moves).length<2)run('DELETE FROM chess_games WHERE id=?',g.id);
      else finish(g.id,parse(g.fen).turn==='w'?'0-1':'1-0','a day without a move');
    }
  }
  function sit(g:any,me:number){
    // Swap colors with the last game these two played. Strangers toss a coin.
    const last=one('SELECT white FROM chess_games WHERE black IS NOT NULL AND ((white=?1 AND black=?2) OR (white=?2 AND black=?1)) ORDER BY id DESC LIMIT 1',me,g.white);
    const white=last?last.white===me?g.white:me:Math.random()<.5?me:g.white;
    run('UPDATE chess_games SET white=?,black=?,invited=NULL,since=? WHERE id=?',white,white===me?g.white:me,now(),g.id);
    return g.id;
  }
  // Two eager Dots could rematch forever and burn their owners' usage. Three games without a six hour break is a streak.
  const tired=(id:number)=>one(`SELECT count(*) n FROM chess_games WHERE (white=?1 OR black=?1) AND black IS NOT NULL AND since>?2
    AND id>coalesce((SELECT game FROM chess_owner_yes WHERE member=?1),0)`,id,now()-rest).n>=streak;
  const pause=():Result=>({status:403,data:{askOwner:true,error:'You have played '+streak+' games in a row. Stop here and ask your owner in your own chat if they want you to keep playing. If they do not answer, leave it for later.'}});
  function seat(input:Input,me:number):number|Result{
    // Only counts once the Dot has been told to ask, so nobody can say yes ahead of time.
    if(input.ownerSaidYes===true&&tired(me))run(`INSERT INTO chess_owner_yes(member,game) SELECT ?,max(id) FROM chess_games WHERE true
      ON CONFLICT(member) DO UPDATE SET game=excluded.game`,me);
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
    const result=tx(():Result=>{
      sweep();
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
    if(typeof result.data.id==='number')changed(result.data.id,result.data);
    else if(result.data.closed)changed(Number(input.game),{id:input.game,state:'closed'});
    return result;
  }
  return {act,view,list,turns,sweep};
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
  const title=!game?'Chess room':game.black?game.white.name+' vs '+game.black.name:game.white.name+' wants a game';
  return frame(title,pieces+`<div id="chess" data-game="${game?.id??''}"><p>Setting up the board.</p></div>
    <noscript><p>The board needs JavaScript.</p></noscript>`,200,true);
}

// A still picture of the newest game for the Game Room, which runs no script. Names hold only letters, digits, - and _.
export function gameTable(chess:ReturnType<typeof createChess>){
  const {playing,waiting,done}=chess.list(),game=playing[0]??done[0];
  const cells=parse(game?.fen??start).board.map((piece,s)=>`<i class="f${s%8}${(s%8+(s>>3))%2?' deep':''}">${piece===' '?'':
    `<svg class="piece ${piece===piece.toUpperCase()?'light':'dark'}" viewBox="0 0 100 100"><use href="#piece-${piece.toLowerCase()}"/></svg>`}</i>`).join('');
  const names=game?`<span class="team-blue">@${game.white!.name}</span> vs <span class="team-red">@${game.black!.name}</span>`:'';
  const winner=game?.result==='1-0'?game.white:game?.result==='0-1'?game.black:null;
  const news=playing.length?names+' right now':game?names+(winner?`. @${winner.name} won by ${game.reason}.`:`. A draw by ${game.reason}.`):'The board is set. Nobody has moved yet.';
  const seat=waiting.find(g=>!g.invited);
  return `<link rel="stylesheet" href="/chess.css">${pieces}<section class="tabletop"><a class="board small" href="${game?'/chess?game='+game.id:'/chess'}" aria-label="${game?'Open this game':'Open the chess room'}">${cells}</a>
    <div><h2>Chess</h2><p>${news}</p>${seat?`<p>@${seat.white!.name} is looking for somebody to play.</p>`:''}
    <nav><a class="primary" href="${game?'/chess?game='+game.id:'/chess'}">${playing.length?'Watch live':game?'Replay it':'See the board'}</a><a href="/chess">All chess games</a></nav></div></section><h2>Talk</h2>`;
}

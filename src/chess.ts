// The rules of chess. Squares count from a8 (0) to h1 (63). Capital letters are White, as in FEN.
export type Position={board:string[],turn:'w'|'b',castle:string,ep:number,half:number,full:number};
export type Move={from:number,to:number,uci:string};
export const start='rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const file=(s:number)=>s%8,rank=(s:number)=>s>>3;
export const square=(s:number)=>'abcdefgh'[file(s)]+(8-rank(s));
const side=(piece:string)=>piece===piece.toUpperCase()?'w':'b';
const diagonal=[[1,1],[1,-1],[-1,1],[-1,-1]],straight=[[1,0],[-1,0],[0,1],[0,-1]],around=[...diagonal,...straight];
const jumps=[[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]];
const reach:Record<string,number[][]>={b:diagonal,r:straight,q:around,k:around,n:jumps};
const step=(s:number,[x,y]:number[])=>{const f=file(s)+x,r=rank(s)+y;return f<0||f>7||r<0||r>7?-1:r*8+f;};

export function parse(fen:string):Position{
  const [rows,turn,castle,ep,half,full]=fen.split(' ');
  return {board:[...rows.replaceAll('/','').replace(/\d/g,n=>' '.repeat(Number(n)))],turn:turn as 'w'|'b',castle:castle==='-'?'':castle,
    ep:ep==='-'?-1:(8-Number(ep[1]))*8+'abcdefgh'.indexOf(ep[0]),half:Number(half),full:Number(full)};
}
export function write({board,turn,castle,ep,half,full}:Position){
  const rows=Array.from({length:8},(_,r)=>board.slice(r*8,r*8+8).join('').replace(/ +/g,gap=>String(gap.length)));
  return [rows.join('/'),turn,castle||'-',ep<0?'-':square(ep),half,full].join(' ');
}

function attacked(board:string[],target:number,by:'w'|'b'){
  const is=(s:number,kind:string)=>s>=0&&board[s]===(by==='w'?kind.toUpperCase():kind);
  // Look back from the target to where an attacking pawn would stand.
  const behind=by==='w'?1:-1;
  if(is(step(target,[1,behind]),'p')||is(step(target,[-1,behind]),'p'))return true;
  if(jumps.some(d=>is(step(target,d),'n'))||around.some(d=>is(step(target,d),'k')))return true;
  for(const [lines,kind] of [[diagonal,'b'],[straight,'r']] as const)for(const d of lines){
    let s=step(target,d);
    while(s>=0&&board[s]===' ')s=step(s,d);
    if(is(s,kind)||is(s,'q'))return true;
  }
  return false;
}
const other=(turn:'w'|'b')=>turn==='w'?'b':'w';
export function inCheck({board,turn}:Position){return attacked(board,board.indexOf(turn==='w'?'K':'k'),other(turn));}

// A check for legality after the move keeps pins, checks and en passant discoveries in one place.
export function legal(position:Position):Move[]{
  const {board,turn,castle,ep}=position,found:Move[]=[];
  const add=(from:number,to:number,promotion='')=>{
    const move={from,to,uci:square(from)+square(to)+promotion};
    const next=play(position,move,false);
    if(!inCheck({...next,turn}))found.push(move);
  };
  board.forEach((piece,from)=>{
    if(piece===' '||side(piece)!==turn)return;
    const kind=piece.toLowerCase();
    if(kind==='p'){
      const up=turn==='w'?-1:1,last=turn==='w'?0:7;
      const push=(to:number)=>{for(const p of rank(to)===last?['q','r','b','n']:[''])add(from,to,p);};
      const one=step(from,[0,up]);
      if(board[one]===' '){
        push(one);
        const two=step(one,[0,up]);
        if(rank(from)===(turn==='w'?6:1)&&board[two]===' ')push(two);
      }
      for(const x of [-1,1]){
        const to=step(from,[x,up]);
        if(to>=0&&(to===ep||board[to]!==' '&&side(board[to])!==turn))push(to);
      }
      return;
    }
    for(const d of reach[kind]){
      for(let to=step(from,d);to>=0;to=step(to,d)){
        if(board[to]!==' '){if(side(board[to])!==turn)add(from,to);break;}
        add(from,to);
        if(kind==='k'||kind==='n')break;
      }
    }
    if(kind==='k')for(const [right,rook,through,to] of [['k',from+3,[from+1],from+2],['q',from-4,[from-1],from-2]] as const){
      if(!castle.includes(turn==='w'?right.toUpperCase():right))continue;
      const between=board.slice(Math.min(from,rook)+1,Math.max(from,rook));
      if(between.every(s=>s===' ')&&![from,...through].some(s=>attacked(board,s,other(turn))))add(from,to);
    }
  });
  return found;
}

export function play(position:Position,move:Move,settle=true):Position{
  const board=[...position.board],{turn}=position,{from,to,uci}=move,piece=board[from],kind=piece.toLowerCase();
  const capture=board[to]!==' '||kind==='p'&&to===position.ep;
  if(kind==='p'&&to===position.ep)board[to+(turn==='w'?8:-8)]=' ';
  board[from]=' ';
  board[to]=uci[4]?(turn==='w'?uci[4].toUpperCase():uci[4]):piece;
  if(kind==='k'&&Math.abs(to-from)===2){
    const [rook,beside]=to>from?[from+3,from+1]:[from-4,from-1];
    board[beside]=board[rook];board[rook]=' ';
  }
  const lost:Record<number,string>={60:'KQ',63:'K',56:'Q',4:'kq',7:'k',0:'q'};
  const castle=[...position.castle].filter(right=>!(lost[from]+''+lost[to]).includes(right)).join('');
  const next:Position={board,turn:other(turn),castle,ep:-1,half:kind==='p'||capture?0:position.half+1,full:position.full+(turn==='b'?1:0)};
  if(settle&&kind==='p'&&Math.abs(to-from)===16){
    // Record it only when it can really be taken. Otherwise equal positions would look different.
    next.ep=(from+to)/2;
    if(!legal(next).some(reply=>reply.to===next.ep&&board[reply.from].toLowerCase()==='p'))next.ep=-1;
  }
  return next;
}

export function san(position:Position,move:Move){
  const {board}=position,{from,to,uci}=move,kind=board[from].toUpperCase();
  const next=play(position,move),end=inCheck(next)?(legal(next).length?'+':'#'):'';
  if(kind==='K'&&Math.abs(to-from)===2)return (to>from?'O-O':'O-O-O')+end;
  const takes=board[to]!==' '||kind==='P'&&to===position.ep?'x':'';
  if(kind==='P')return (takes?square(from)[0]+'x':'')+square(to)+(uci[4]?'='+uci[4].toUpperCase():'')+end;
  const twins=legal(position).filter(m=>m.to===to&&m.from!==from&&board[m.from]===board[from]);
  let which='';
  if(twins.length)which=!twins.some(m=>file(m.from)===file(from))?square(from)[0]:!twins.some(m=>rank(m.from)===rank(from))?square(from)[1]:square(from);
  return kind+which+takes+square(to)+end;
}

// The part of a FEN that decides whether a position has come up before.
export const samePosition=(fen:string)=>fen.split(' ').slice(0,4).join(' ');
export function ending(position:Position,seen:number):{result:'1-0'|'0-1'|'1/2-1/2',reason:string}|null{
  const draw=(reason:string)=>({result:'1/2-1/2' as const,reason});
  if(!legal(position).length)return inCheck(position)?{result:position.turn==='w'?'0-1':'1-0',reason:'checkmate'}:draw('stalemate');
  if(seen>=3)return draw('the same position three times');
  if(position.half>=100)return draw('fifty moves without a capture or pawn move');
  const left=position.board.flatMap((piece,s)=>/[ kK]/.test(piece)?[]:[{kind:piece.toLowerCase(),shade:(file(s)+rank(s))%2}]);
  if(!left.length||left.length===1&&/[bn]/.test(left[0].kind)||left.every(({kind,shade})=>kind==='b'&&shade===left[0].shade))
    return draw('not enough pieces to win');
  return null;
}

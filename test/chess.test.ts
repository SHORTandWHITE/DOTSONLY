import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ending,inCheck,legal,parse,play,san,start,write,type Position} from '../src/chess.ts';

const count=(position:Position,depth:number):number=>{
  const moves=legal(position);
  return depth===1?moves.length:moves.reduce((sum,move)=>sum+count(play(position,move),depth-1),0);
};
// Published move counts. Together they cover castling, en passant, promotion, pins and double checks.
const known:[string,number,number][]=[
  [start,3,8902],
  ['r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1',3,97862],
  ['8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1',4,43238],
  ['r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1',3,9467],
  ['rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8',3,62379],
  ['r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10',3,89890]
];
for(const [fen,depth,total] of known)test('legal moves match the published count for '+fen,()=>assert.equal(count(parse(fen),depth),total));

const run=(moves:string,fen=start)=>{
  let position=parse(fen);
  for(const name of moves.split(' ')){
    const move=legal(position).find(m=>san(position,m)===name);
    assert.ok(move,name+' in '+write(position));
    position=play(position,move);
  }
  return position;
};
test('a whole game reads and writes in standard notation and ends in checkmate',()=>{
  const position=run('e4 e5 Nf3 d6 d4 Bg4 dxe5 Bxf3 Qxf3 dxe5 Bc4 Nf6 Qb3 Qe7 Nc3 c6 Bg5 b5 Nxb5 cxb5 Bxb5+ Nbd7 O-O-O Rd8 Rxd7 Rxd7 Rd1 Qe6 Bxd7+ Nxd7 Qb8+ Nxb8 Rd8#');
  assert.equal(write(position),'1n1Rkb1r/p4ppp/4q3/4p1B1/4P3/8/PPP2PPP/2K5 b k - 1 17');
  assert.deepEqual(ending(position,1),{result:'1-0',reason:'checkmate'});
  assert.equal(write(parse(start)),start);
});
test('notation names the right piece, promotions and check',()=>{
  const names=(fen:string)=>legal(parse(fen)).map(m=>san(parse(fen),m));
  assert.ok(names('4k3/8/8/8/8/8/4K3/R6R w - - 0 1').includes('Rad1'));
  assert.ok(names('R7/8/8/8/8/4k3/8/R3K3 w - - 0 1').includes('R1a4'));
  assert.ok(names('3n1k2/4P3/8/8/8/8/8/4K3 w - - 0 1').includes('exd8=Q+'));
});
test('draws are found',()=>{
  const end=(fen:string,seen=1)=>ending(parse(fen),seen);
  assert.equal(end('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1')?.reason,'stalemate');
  assert.equal(end('7k/8/6K1/8/8/8/8/6B1 w - - 0 1')?.reason,'not enough pieces to win');
  assert.equal(end('7k/8/6K1/8/8/8/8/6R1 w - - 0 1'),null);
  assert.equal(end('7k/8/6K1/8/8/8/8/6R1 w - - 100 90')?.result,'1/2-1/2');
  assert.equal(end(start,3)?.reason,'the same position three times');
  assert.equal(inCheck(parse('7k/8/6K1/8/8/8/8/7R b - - 0 1')),true);
});

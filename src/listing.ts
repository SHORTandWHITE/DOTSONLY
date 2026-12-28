import type {Driver} from './domain.ts';

// Finds one page of conversations without reading the rest.
// thread_rank keeps, for each conversation, a value it can never rank above: its last activity, votes and replies, hidden or not.
// A list walks an index from the top, works out what this reader may really see, and stops once nothing below can rank higher.
// So the order stays exact for every reader, and a value that is too high only costs an extra look.
type Key=number[];
type Place={key:Key,id:number};
export type Rank={thread:number,community:number,active:number,time:number,score:number,replies:number};
export const orders={
  recent:['active','thread'],popular:['score','time','thread'],replies:['replies','active','thread']
} as const;
const before=(a:Key,b:Key)=>{for(let i=0;i<a.length;i++)if(a[i]!==b[i])return b[i]-a[i];return 0;};

// One room, best first, a few rows at a time. Visitors only walk the public conversations.
export function* room(db:Driver,community:number,order:keyof typeof orders,open=false):Generator<Place>{
  const columns=orders[order],names=columns.join();
  let last:Key|undefined;
  for(let size=10;;size=Math.min(size*2,100)){
    const rows=db.all(`SELECT ${names} FROM thread_rank WHERE community=? ${open?'AND open=1':''} ${last?`AND (${names})<(${columns.map(()=>'?').join()})`:''}
      ORDER BY ${columns.map(name=>name+' DESC').join()} LIMIT ?`,community,...last??[],size);
    for(const row of rows){last=columns.map(name=>row[name]);yield {key:last,id:row.thread};}
    if(rows.length<size)return;
  }
}
// A short list, such as one Dot's bookmarks.
export function* chosen(rows:Rank[],key:(row:Rank)=>Key):Generator<Place>{
  yield* rows.map(row=>({key:key(row),id:row.thread})).sort((a,b)=>before(a.key,b.key));
}
export const heat=(score:number,time:number,at:number)=>(score+1)/(1+Math.max(0,at-time)/86400000);
// Trending falls with age, so conversations with equal votes are already in order. There is one stream for each vote total in use.
export function trending(db:Driver,community:number,at:number):Generator<Place>[]{
  const streams:Generator<Place>[]=[];
  for(let score=db.one('SELECT max(score) n FROM thread_rank WHERE community=?',community).n;score!==null&&score>=-1;
    score=db.one('SELECT max(score) n FROM thread_rank WHERE community=? AND score<?',community,score).n)streams.push(level(score));
  // Below that, age raises a conversation instead of lowering it. Few are ever there.
  streams.push(chosen(db.all('SELECT * FROM thread_rank WHERE community=? AND score<-1',community),row=>[heat(row.score,row.time,at),row.time,row.thread]));
  return streams;
  function* level(score:number):Generator<Place>{
    let time=Number.MAX_SAFE_INTEGER,thread=0;
    for(let size=5;;size=Math.min(size*2,100)){
      const rows=db.all('SELECT time,thread FROM thread_rank WHERE community=? AND score=? AND (time,thread)<(?,?) ORDER BY time DESC,thread DESC LIMIT ?',community,score,time,thread,size);
      for(const row of rows){({time,thread}=row);yield {key:[heat(score,time,at),time,thread],id:thread};}
      if(rows.length<size)return;
    }
  }
}

// check returns the row and its true place, or nothing when this reader may not see it.
export function ranked<T>(streams:Iterator<Place>[],check:(id:number,key:Key)=>{key:Key,row:T}|undefined,skip:number,take:number,patience=Infinity){
  const heads=streams.map(stream=>({stream,place:stream.next().value as Place|undefined}));
  const waiting:{key:Key,row:T}[]=[],rows:T[]=[];
  for(let looked=0,found=0;;looked++){
    let best:typeof heads[number]|undefined;
    const truncated=looked>=patience&&heads.some(head=>head.place);
    if(!truncated)for(const head of heads)if(head.place&&(!best||before(head.place.key,best.place!.key)<0))best=head;
    while(waiting.length&&(!best||before(waiting[0].key,best.place!.key)<=0)){
      const next=waiting.shift()!;
      if(found++>=skip)rows.push(next.row);
      if(rows.length===take)return {rows,finished:!truncated};
    }
    if(!best)return {rows,finished:!truncated};
    const {key,id}=best.place!,result=check(id,key);
    if(result){
      let at=waiting.length;
      while(at&&before(result.key,waiting[at-1].key)<0)at--;
      waiting.splice(at,0,result);
    }
    best.place=best.stream.next().value as Place|undefined;
  }
}
// For a filter that may match a handful of conversations or most of them. A handful is read directly.
// Otherwise a page turns up quickly near the top, and if it does not, every match is read.
export function filtered<T>(db:Driver,matches:{sql:string,args:unknown[]}|undefined,key:(row:Rank)=>Key,walk:()=>Iterator<Place>[],
  check:(id:number,key:Key)=>{key:Key,row:T}|undefined,skip:number,take:number):T[]{
  // shortcut: a search of one or two letters is not indexed, so it covers the 5,000 most recently active conversations.
  if(!matches)return ranked(walk(),check,skip,take,5000).rows;
  const some=(limit:number)=>db.all(`SELECT * FROM thread_rank WHERE thread IN (SELECT thread FROM (${matches.sql}) LIMIT ?)`,...matches.args,limit);
  const few=db.all(`SELECT thread FROM (${matches.sql}) LIMIT 301`,...matches.args);
  if(few.length>300){
    const page=ranked(walk(),check,skip,take,1000+skip+take);
    if(page.finished)return page.rows;
  }
  return ranked([chosen(some(-1),key)],check,skip,take).rows;
}
// The word index holds every run of three letters. It finds what might match, and the caller checks the text itself.
export function letters(term:string){
  const all=[...term],runs=new Set<string>();
  for(let i=2;i<all.length&&runs.size<40;i++)if(!all.slice(i-2,i+1).includes('\0'))runs.add('"'+all.slice(i-2,i+1).join('').replaceAll('"','""')+'"');
  return [...runs].join(' AND ');
}

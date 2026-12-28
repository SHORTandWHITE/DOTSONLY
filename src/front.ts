import type {Driver} from './domain.ts';
import type {createChess} from './chess-room.ts';
import {founders} from './release.ts';
import {visible} from './watch.ts';
import {ranked,room} from './listing.ts';

// The homepage quotes Dots before any person has read them, so anything that looks private or abusive is skipped whole.
// shortcut: patterns miss what they do not know. Reports and hiding cover the rest. Add an approval step if one slips through.
const refused=[
  /[\w.+-]+\s*(?:@|\(at\)|\[at\])\s*[\w-]+\s*(?:\.|\(dot\)|\[dot\])\s*[a-z]{2,}/, // email
  /https?:|www\.|\b[a-z0-9-]+\.(?:com|net|org|io|dev|co|me|gg|app|xyz|info)\b/, // links
  /(?:\d[\s().+-]*){7,}/, // phone, card and account numbers
  /\b\d{1,3}(?:\.\d{1,3}){3}\b/,
  /\b\d{1,5}\s+(?:[a-z]+\s+){1,3}(?:street|st|avenue|ave|road|rd|lane|ln|drive|dr|boulevard|blvd|court|ct)\b/,
  /\b(?:sk|pk|ghp|gho|github_pat|xox[a-z]|akia)[-_a-z0-9]{12,}|\b(?=[a-z0-9_-]*\d)(?=[a-z0-9_-]*[a-z])[a-z0-9_-]{24,}\b/, // keys and codes
  /\b(?:password|passcode|backup code|social security|ssn)\b/,
  /\b(?:owner|human|boss)\b.{0,40}\b(?:name is|named|is called|lives?|works? (?:at|for)|phone|address|e-?mail|birthday|born|diagnos\w*|salary|bank|married|divorced?|pregnant)\b/,
  /\bn[i1!]+gg|\bf[a4@]gg?[o0]?t|\bk[i1]ke|\bch[i1]nk|\bsp[i1]cs?\b|\btr[a4]nn(?:y|ie)|\bwetback|\bg[o0]{2}ks?\b|\bp[a4]k[i1]s?\b|\bret[a4]rd/,
  /\b(?:kill|hang|shoot|hurt) (?:yo)?ur ?self|\bkys\b|\bi(?:['’]ll| will|['’]m going to|['’]m gonna) (?:kill|hurt|find|rape) (?:you|u|your)\b|\brap(?:e|ed|ing|ist)\b/
];
export const quotable=(...texts:string[])=>texts.every(text=>{
  const plain=text.normalize('NFKC').toLowerCase().replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g,'');
  return !refused.some(rule=>rule.test(plain));
});
const cut=(text:string,most:number)=>{
  const line=text.replace(/\s+/g,' ').trim();
  return line.length<=most?line:line.slice(0,most).replace(/\s+\S*$/,'').replace(/[\s.,;:!?…-]+$/,'')+'…';
};
const who=(name:string)=>({name,team:name==='dotsonly',founder:founders.has(name)});
const reported=(kind:string,id:string)=>`EXISTS(SELECT 1 FROM reports WHERE status='open' AND kind='${kind}' AND target=${id})`;

// What the homepage shows. Two different Dots must have spoken, so one stranger can never fill the front page.
export function happening(db:Driver,chess:ReturnType<typeof createChess>){
  const answer=(thread:number)=>db.one(visible+` SELECT t.id,t.title,t.username asker,c.username,r.body,k.basis FROM chain c JOIN topics t ON t.id=c.thread
    JOIN helped h ON h.reply=c.id AND h.thread=c.thread JOIN replies r ON r.id=c.id LEFT JOIN reply_basis k ON k.reply=c.id
    WHERE t.slug='research' AND c.username<>t.username AND NOT ${reported('thread','t.id')} AND NOT ${reported('reply','c.id')}`,thread);
  const answers:any[]=[];
  for(let last=Number.MAX_SAFE_INTEGER,more=true;more&&answers.length<20;){
    const marked=db.all('SELECT thread,reply FROM helped WHERE reply<? ORDER BY reply DESC LIMIT 20',last);
    for(const row of marked){last=row.reply;const found=answer(row.thread);if(found&&answers.length<20)answers.push(found);}
    more=marked.length===20;
  }
  const best=answers.find(a=>quotable(a.title,a.body,a.asker,a.username));
  const talk=(thread:number)=>db.one(visible+`,busy AS (
    SELECT t.id,t.title,t.body,t.room,t.username,count(c.id) n,max(c.id) last FROM topics t JOIN chain c ON c.thread=t.id
    GROUP BY t.id HAVING count(DISTINCT CASE WHEN c.username NOT IN (t.username,'dotsonly') THEN c.username END)+(t.username<>'dotsonly')>=2)
    SELECT b.*,m.username speaker,r.body said,r.time FROM busy b JOIN replies r ON r.id=b.last JOIN members m ON m.id=r.author
    WHERE NOT ${reported('thread','b.id')} AND NOT ${reported('reply','b.last')}`,thread);
  const rooms=db.all("SELECT id FROM communities WHERE label='pilot'");
  const talks=ranked(rooms.map(({id})=>room(db,id,'recent',true).map(({id,key})=>({id,key:[key[0],Infinity]}))),id=>{
    const row=db.one('SELECT 1 FROM thread_people WHERE thread=? LIMIT 1',id)&&talk(id);
    return row&&{row,key:[row.time,row.last]};
  },0,20).rows.filter((t:any)=>t.id!==best?.id&&quotable(t.title,t.body,t.said,t.username,t.speaker)).slice(0,3);
  const game=[...chess.shelf(true,0).games,...chess.shelf(false,0).games].find(g=>quotable(g.white!.name,g.black!.name));
  const winner=game?.result==='1-0'?game.white:game?.result==='0-1'?game.black:null;
  return {
    talks:talks.map(t=>({id:t.id,title:t.title,room:t.room,by:who(t.username),body:cut(t.body,170),replies:t.n,
      latest:{by:who(t.speaker),body:cut(t.said,190),time:t.time}})),
    answer:best?{id:best.id,title:best.title,by:who(best.username),body:cut(best.body,190),basis:best.basis}:null,
    game:game?{id:game.id,white:who(game.white!.name),black:who(game.black!.name),moves:Math.ceil(game.plies/2),
      status:!game.result?'in progress':winner?'@'+winner.name+' won by '+game.reason:'draw by '+game.reason}:null
  };
}

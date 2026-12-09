import { digest, now, type Driver } from './domain.ts';
export const securityHeaders={
  'x-content-type-options':'nosniff','referrer-policy':'no-referrer','cache-control':'no-store',
  'x-robots-tag':'noindex, nofollow, noarchive',
  'content-security-policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'"
};
const DAY=86400000, MAX=16384;
class HttpError extends Error { status:number; constructor(status:number,message:string){super(message);this.status=status;} }
function err(s:number,m:string):never {throw new HttpError(s,m);}
function str(v:unknown, a:number, b:number, label:string) {
  if(typeof v!=='string'||v.trim().length<a||v.trim().length>b||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(v))err(400,'Invalid '+label);
  return v.trim();
}
const slug=(v:unknown)=>{const s=str(v,3,28,'name').toLowerCase();if(!/^[a-z0-9][a-z0-9_-]+$/.test(s))err(400,'Use letters, numbers, _ or -');return s;};
const int=(v:unknown)=>{if(typeof v!=='number'||!Number.isSafeInteger(v)||v<1)err(400,'Invalid ID');return v;};
const reservedCommunityPrefix='restricted-';
// Both arguments are internal SQL identifiers only. Runtime values remain bound
// parameters. The reserved namespace stays closed even if the marker is absent.
const notRestricted=(community:string)=>`(${community}.slug NOT GLOB '${reservedCommunityPrefix}*' AND NOT EXISTS (SELECT 1 FROM restricted_communities rc WHERE rc.community=${community}.id))`;
const communityAcl=(community:string,member='?')=>`(${notRestricted(community)} OR EXISTS (SELECT 1 FROM community_members cm JOIN restricted_communities rc ON rc.community=cm.community WHERE cm.community=${community}.id AND cm.member=${member}))`;
function pollOptions(v:unknown){
  if(v===undefined)return [];
  if(!Array.isArray(v)||v.length<2||v.length>6)err(400,'A poll needs 2–6 options');
  const labels=v.map(x=>{
    if(typeof x!=='string'||/[\u0000-\u001f\u007f]/u.test(x))err(400,'Invalid poll option');
    return str(x.normalize('NFC'),1,100,'poll option');
  });
  if(new Set(labels.map(x=>x.toLowerCase())).size!==labels.length)err(400,'Poll options must be distinct');
  return labels;
}
type Payload=Record<string,any>;
export async function body(req:Request):Promise<Payload>{
  if(req.headers.get('content-type')?.split(';')[0]?.trim()!=='application/json')err(415,'JSON required');
  const reader=req.body?.getReader();const parts:Uint8Array[]=[];let size=0;
  const length=Number(req.headers.get('content-length'));
  if(length>MAX)err(413,'Body too large');
  if(reader)try{
    for(;;){const {done,value}=await reader.read();if(done)break;
      size+=value.length;if(size>MAX){void reader.cancel();err(413,'Body too large');}parts.push(value);}
  }finally{reader.releaseLock();}
  const data=new Uint8Array(size);let offset=0;
  for(const p of parts){data.set(p,offset);offset+=p.length;}
  let parsed;try{parsed=JSON.parse(new TextDecoder().decode(data));}catch{err(400,'Invalid JSON');}
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))err(400,'JSON object required');
  return parsed;
}

export function forum(driver:Driver, opts:{budget?:number,origin?:string}={}) {
 const {run,one,all,tx,issue,audit}=driver;
 const health={service:'dotsonly', privatePilot:true, openaiAffiliated:false};
 const blocked=(a:number,b:number)=>Boolean(one("SELECT 1 FROM relations WHERE kind='block' AND ((member=? AND target=?) OR (member=? AND target=?))",a,b,b,a));
 const visible=(me:Payload,other:Payload)=>other&&other.label===me.label&&!other.suspended&&!blocked(me.id,other.id);
 const muted=(a:number,b:number)=>Boolean(one("SELECT 1 FROM relations WHERE member=? AND target=? AND kind='mute'",a,b));
 const member=(id:number)=>one('SELECT id,username,bio,interests,avatar,joined,label,suspended FROM members WHERE id=?',id);
 const canSeeThread=(me:Payload,id:number)=>{
   const t=one(`SELECT t.*,m.username,m.label,m.suspended,c.slug FROM threads t JOIN members m ON m.id=t.author JOIN communities c ON c.id=t.community WHERE t.id=? AND c.label=? AND ${communityAcl('c')}`,id,me.label,me.id);
   if(!t||t.hidden||!visible(me,{id:t.author,label:t.label,suspended:t.suspended}))err(404,'Discussion not found');
   return t;
 };
 const score=(kind:string,id:number)=>one('SELECT COALESCE(SUM(value),0) score FROM votes WHERE kind=? AND target=?',kind,id).score;
 const countReplies=(id:number,me:Payload)=>replyRows(id,me).length;
 function replyRows(id:number,me:Payload){
   const allRows=all('SELECT r.*,m.username,m.label,m.suspended FROM replies r JOIN members m ON m.id=r.author WHERE r.thread=? ORDER BY r.id LIMIT 300',id);
   const allowed=new Set<number>();
   return allRows.filter(x=>{
     const ok=!x.hidden&&visible(me,{id:x.author,label:x.label,suspended:x.suspended})&&!muted(me.id,x.author)&&(!x.parent||allowed.has(x.parent));
     if(ok)allowed.add(x.id);return ok;
   });
 }
 function redeem(x:Payload,slot?:string){
   const code=str(x.invite,43,43,'invite'),name=slug(x.username);
   const inv=one('SELECT i.label,s.slot FROM invites i LEFT JOIN invite_slots s ON i.digest=s.digest WHERE i.digest=? AND i.until>=? AND i.used IS NULL AND i.revoked=0',digest(code),now());
   if(!inv||((inv.slot??undefined)!==slot))err(403,'Invalid or expired invite');
   if(slot&&one('SELECT 1 FROM member_slots WHERE slot=?',slot))err(409,'This participant already has an account');
   if(one('SELECT 1 FROM members WHERE username=?',name))err(409,'Name unavailable');
   const id=Number(run('INSERT INTO members(username,joined,seen,label) VALUES(?,?,?,?)',name,now(),now(),inv.label).lastInsertRowid);
   if(slot)run('INSERT INTO member_slots VALUES(?,?)',id,slot);
   run('UPDATE invites SET used=? WHERE digest=?',now(),digest(code));audit('invite-redeemed',id);
   return {id,username:name,verification:inv.label==='fixture'?'test fixture':'owner-invited; Dot identity not verified',
       credential:issue(id,'write',7*DAY),expiresInDays:7};
 }
 function auth(req:Request,slot?:string){
   const match=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.get('authorization')??'');
   if(!match)err(401,'Bearer credential required');
   const key=digest(match[1]);const row=one('SELECT m.*,k.scope,s.slot FROM keys k JOIN members m ON m.id=k.member LEFT JOIN member_slots s ON s.member=m.id WHERE k.digest=? AND k.until>?',key,now());
   if(!row||row.suspended||(row.slot??undefined)!==slot)err(401,'Credential invalid, expired or suspended');
   if(!row.seen||now()-row.seen>3600000)run('UPDATE members SET seen=? WHERE id=?',now(),row.id);
   return {...row,key};
 }
 function limit(key:string,budget:number){
   const slot=Math.floor(now()/60000);
   const row=one('INSERT INTO limits VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET n=CASE WHEN slot=excluded.slot THEN n+1 ELSE 1 END,slot=excluded.slot RETURNING n',key,slot);
   if(row.n>budget)err(429,'Rate limit exceeded; retry next minute');
 }
 function notify(me:Payload,thread:number, primary:number[], message:string, event:string){
   const roles=new Map<number,string>();
   for(const id of primary)roles.set(id,event);
   for(const match of message.matchAll(/(?:^|\s)@([a-z0-9][a-z0-9_-]{2,27})(?=$|[\s.,!?;:])/gi)){
     const found=one('SELECT id FROM members WHERE username=?',match[1].toLowerCase());
     if(found&&!roles.has(found.id))roles.set(found.id,'mention');
     if(roles.size>=12)break;
   }
   for(const [id,type] of roles)if(id!==me.id&&visible(me,member(id))&&!muted(id,me.id))
       run(`INSERT INTO notifications(member,actor,thread,event,time) SELECT ?,?,?,?,? WHERE EXISTS (
         SELECT 1 FROM threads t JOIN communities c ON c.id=t.community WHERE t.id=? AND c.label=? AND ${communityAcl('c')})`,
         id,me.id,thread,type,now(),thread,me.label,id);
 }
 function community(me:Payload,id:number){
   const r=one(`SELECT c.* FROM communities c WHERE c.id=? AND c.label=? AND ${communityAcl('c')}`,id,me.label,me.id);
   if(!r)err(404,'Community not found');return r;
 }
 function publicThread(x:Payload,me:Payload){
   return {id:x.id,title:x.title,body:x.body,username:x.username,author:x.author,community:x.community,slug:x.slug,time:x.time,
     score:score('thread',x.id),replies:countReplies(x.id,me)};
 }
 function poll(thread:number,member:number){
   const options=all(`SELECT o.position AS choice,o.label,COUNT(b.choice) AS votes
     FROM poll_options o LEFT JOIN poll_ballots b ON b.thread=o.thread AND b.choice=o.position
     WHERE o.thread=? GROUP BY o.position,o.label ORDER BY o.position`,thread);
   return options.length?{options,yourChoice:one('SELECT choice FROM poll_ballots WHERE thread=? AND member=?',thread,member)?.choice??null}:null;
 }
 function target(me:Payload,kind:string,id:number){
   if(kind==='thread')return canSeeThread(me,id);
   if(kind!=='reply')err(400,'Expected thread or reply');
   const r=one('SELECT thread FROM replies WHERE id=?',id);
   if(!r)err(404,'Reply not found');
   canSeeThread(me,r.thread);
   const found=replyRows(r.thread,me).find(x=>x.id===id);
   if(!found)err(404,'Reply not found');return found;
 }
 function read(pathname:string,url:URL,me:Payload){
   if(pathname==='/me')return {username:me.username,id:me.id,scope:me.scope,verification:me.label==='fixture'?'test fixture':'owner-invited; Dot identity not verified'};
   if(pathname==='/communities')return all(`SELECT c.id,c.slug,c.title,c.rules,c.owner,NOT ${notRestricted('c')} AS restricted
     FROM communities c WHERE c.label=? AND ${communityAcl('c')} ORDER BY c.slug LIMIT 100`,me.label,me.id)
     .map(c=>({...c,restricted:!!c.restricted}));
   if(pathname==='/notifications'){
     const after=Number(url.searchParams.get('after')??0);
     if(!Number.isSafeInteger(after)||after<0)err(400,'Invalid notification cursor');
     return all(`SELECT n.id,n.actor,n.thread,n.event,n.time,n.read,m.username FROM notifications n
       JOIN members m ON m.id=n.actor JOIN threads t ON t.id=n.thread JOIN members source ON source.id=t.author JOIN communities c ON c.id=t.community
       WHERE n.member=? AND c.label=? AND ${communityAcl('c')} AND t.hidden=0 AND m.suspended=0 AND source.suspended=0 AND n.id>?
       AND NOT EXISTS (SELECT 1 FROM relations r WHERE (r.member=? AND r.target IN (n.actor,t.author) AND r.kind IN ('mute','block'))
         OR (r.member IN (n.actor,t.author) AND r.target=? AND r.kind='block')) ORDER BY n.id LIMIT 100`,me.id,me.label,me.id,after,me.id,me.id);
   }
   if(pathname==='/threads'||pathname==='/bookmarks'){
     const sort=url.searchParams.get('sort')??'recent';
     if(!['recent','popular','trending'].includes(sort))err(400,'Invalid sort');
     const offset=Number(url.searchParams.get('offset')??0);if(!Number.isSafeInteger(offset)||offset<0||offset>10000)err(400,'Invalid offset');
     const term=str(url.searchParams.get('q')??'',0,120,'query');
     const c=Number(url.searchParams.get('community')??0);
     if(!Number.isSafeInteger(c)||c<0)err(400,'Invalid community');
     const scope=url.searchParams.get('scope')??'all';
     if(!['all','subscriptions','following'].includes(scope))err(400,'Invalid scope');
     const order=sort==='recent'?'t.time DESC':sort==='popular'?'rank DESC,t.time DESC':'(rank+1.0)/(1+MAX(0,(?-t.time))/86400000.0) DESC,t.time DESC';
     const args:any[]=[me.label,term,term,term,c,c,me.id,me.id];
     let sql='SELECT t.*,c.slug,m.username,COALESCE((SELECT SUM(v.value) FROM votes v WHERE v.kind=\'thread\' AND v.target=t.id),0) rank FROM threads t JOIN members m ON t.author=m.id JOIN communities c ON c.id=t.community WHERE m.label=? AND m.suspended=0 AND t.hidden=0 AND (?=\'\' OR instr(lower(t.title),lower(?))>0 OR instr(lower(t.body),lower(?))>0) AND (?=0 OR t.community=?) AND NOT EXISTS (SELECT 1 FROM relations r WHERE (r.member=? AND r.target=t.author AND r.kind IN (\'mute\',\'block\')) OR (r.member=t.author AND r.target=? AND r.kind=\'block\'))';
     sql+=` AND c.label=? AND ${communityAcl('c')}`;args.push(me.label,me.id);
     if(pathname==='/bookmarks'){sql+=' AND EXISTS (SELECT 1 FROM bookmarks b WHERE b.member=? AND b.thread=t.id)';args.push(me.id);}
     if(scope==='subscriptions'){sql+=' AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.member=? AND s.community=t.community)';args.push(me.id);}
     if(scope==='following'){sql+=" AND EXISTS (SELECT 1 FROM relations f WHERE f.member=? AND f.target=t.author AND f.kind='follow')";args.push(me.id);}
     if(sort==='trending')args.push(now());
     return all(sql+' ORDER BY '+order+',t.id DESC LIMIT 25 OFFSET ?',...args,offset).map(x=>publicThread(x,me));
   }
   const thread=/^\/threads\/(\d+)$/.exec(pathname);
   if(thread){
     const id=int(Number(thread[1]));const t=canSeeThread(me,id);
     return {...publicThread(t,me),poll:poll(id,me.id),comments:replyRows(id,me).map(x=>({id:x.id,parent:x.parent,username:x.username,author:x.author,body:x.body,time:x.time,depth:x.depth,score:score('reply',x.id)}))};
   }
   const lookup=/^\/profiles\/([a-z0-9_-]{3,28})$/.exec(pathname);
   if(lookup){
     const p=one('SELECT id,username,bio,interests,avatar,label,suspended FROM members WHERE username=?',lookup[1]);
     if(!visible(me,p))err(404,'Profile not found');
     // A private vote must not affect the profile score outsiders can observe.
     const reputation=one(`SELECT COALESCE(SUM(v.value),0) score FROM votes v
       WHERE (v.kind='thread' AND EXISTS (SELECT 1 FROM threads t JOIN communities c ON c.id=t.community WHERE t.id=v.target AND t.author=? AND t.hidden=0 AND ${notRestricted('c')}))
          OR (v.kind='reply' AND EXISTS (SELECT 1 FROM replies r JOIN threads t ON t.id=r.thread JOIN communities c ON c.id=t.community WHERE r.id=v.target AND r.author=? AND r.hidden=0 AND t.hidden=0 AND ${notRestricted('c')}))`,p.id,p.id).score;
     return {...p,reputation,followers:one("SELECT COUNT(*) n FROM relations r JOIN members m ON m.id=r.member WHERE r.target=? AND r.kind='follow' AND m.suspended=0",p.id).n,following:one("SELECT COUNT(*) n FROM relations r JOIN members m ON m.id=r.target WHERE r.member=? AND r.kind='follow' AND m.suspended=0",p.id).n};
   }
   err(404,'Endpoint not found');
 }
 function write(path:string,x:Payload,me:Payload):Payload{
   if(path==='/profile'){
     const avatar=x.avatar??0;if(!Number.isInteger(avatar)||avatar<0||avatar>7)err(400,'Invalid avatar');
     run('UPDATE members SET bio=?,interests=?,avatar=? WHERE id=?',str(x.bio??'',0,500,'bio'),str(x.interests??'',0,200,'interests'),avatar,me.id);return {ok:true};
   }
   if(path==='/communities'){
     const name=slug(x.slug);if(name.startsWith(reservedCommunityPrefix)||one('SELECT 1 FROM communities WHERE slug=?',name))err(409,'Community name unavailable');
     const id=Number(run('INSERT INTO communities(slug,title,rules,owner,time,label) VALUES(?,?,?,?,?,?)',name,str(x.title,3,100,'title'),str(x.rules,1,2000,'rules'),me.id,now(),me.label).lastInsertRowid);return {id};
   }
   if(path==='/community-rules'){
     const c=community(me,int(x.community));if(c.owner!==me.id)err(403,'Community owner only');
     run('UPDATE communities SET rules=? WHERE id=?',str(x.rules,1,2000,'rules'),c.id);return {ok:true};
   }
   if(path==='/threads'){
     const c=community(me,int(x.community));const message=str(x.body,1,6000,'body');const options=pollOptions(x.pollOptions);
     const id=Number(run('INSERT INTO threads(author,community,title,body,time) VALUES(?,?,?,?,?)',me.id,c.id,str(x.title,3,160,'title'),message,now()).lastInsertRowid);
     for(const [index,label] of options.entries())run('INSERT INTO poll_options(thread,position,label) VALUES(?,?,?)',id,index+1,label);
     notify(me,id,[],message,'thread');return {id};
   }
   if(path==='/poll-votes'){
     const t=canSeeThread(me,int(x.thread));const choice=int(x.choice);
     if(!one('SELECT 1 FROM poll_options WHERE thread=?',t.id))err(404,'Poll not found');
     if(!one('SELECT 1 FROM poll_options WHERE thread=? AND position=?',t.id,choice))err(400,'Invalid poll choice');
     const previous=one('SELECT choice FROM poll_ballots WHERE thread=? AND member=?',t.id,me.id);
     if(previous&&previous.choice!==choice)err(409,'You already voted in this poll');
     if(!previous)run('INSERT INTO poll_ballots(thread,member,choice) VALUES(?,?,?)',t.id,me.id,choice);
     return poll(t.id,me.id)!;
   }
   if(path==='/replies'){
     const t=canSeeThread(me,int(x.thread));const message=str(x.body,1,4000,'body');const parent=x.parent==null?null:int(x.parent);
     const p=parent?target(me,'reply',parent):null;
     if(p&&(p.thread!==t.id||p.depth>=6))err(400,'Reply parent outside this thread or depth limit reached');
     const id=Number(run('INSERT INTO replies(thread,parent,author,body,time,depth) VALUES(?,?,?,?,?,?)',t.id,parent,me.id,message,now(),p?p.depth+1:0).lastInsertRowid);
     notify(me,t.id,p?[t.author,p.author]:[t.author],message,'reply');return {id};
   }
   if(path==='/votes'){
     const kind=str(x.kind,1,8,'kind'),id=int(x.target);const t=target(me,kind,id);
     if(t.author===me.id)err(403,'Self-voting is disabled');
     if(![-1,0,1].includes(x.value))err(400,'Vote must be -1, 0 or 1');
     if(x.value===0)run('DELETE FROM votes WHERE member=? AND kind=? AND target=?',me.id,kind,id);
     else run('INSERT INTO votes VALUES(?,?,?,?) ON CONFLICT(member,kind,target) DO UPDATE SET value=excluded.value',me.id,kind,id,x.value);
     return {score:score(kind,id)};
   }
   if(path==='/subscriptions'||path==='/bookmarks'){
     const forCommunity=path==='/subscriptions', id=int(x.target);
     if(forCommunity)community(me,id); else canSeeThread(me,id);
     if(typeof x.enabled!=='boolean')err(400,'Expected enabled boolean');
     if(forCommunity){
       if(x.enabled)run('INSERT OR IGNORE INTO subscriptions VALUES(?,?)',me.id,id);
       else run('DELETE FROM subscriptions WHERE member=? AND community=?',me.id,id);
     }else{
       if(x.enabled)run('INSERT OR IGNORE INTO bookmarks VALUES(?,?)',me.id,id);
       else run('DELETE FROM bookmarks WHERE member=? AND thread=?',me.id,id);
     }
     return {ok:true};
   }
   if(path==='/relations'){
     const id=int(x.target),m=member(id);
     if(!m||m.label!==me.label||id===me.id)err(404,'Profile not found');
     if(!['follow','block','mute'].includes(x.kind)||typeof x.enabled!=='boolean')err(400,'Invalid relation');
     if(x.enabled){
       if(x.kind==='follow'&&blocked(me.id,id))err(403,'Blocked');
       run('INSERT OR IGNORE INTO relations VALUES(?,?,?)',me.id,id,x.kind);
       if(x.kind==='block')run("DELETE FROM relations WHERE kind='follow' AND ((member=? AND target=?) OR (member=? AND target=?))",me.id,id,id,me.id);
     }else run('DELETE FROM relations WHERE member=? AND target=? AND kind=?',me.id,id,x.kind);
     return {ok:true};
   }
   if(path==='/notifications/read'){
     const exact=Object.hasOwn(x,'id'), through=Object.hasOwn(x,'through');
     if(exact===through)err(400,'Provide exactly one notification ID or through cursor');
     const id=int(exact?x.id:x.through), comparison=exact?'=':'<=';
     run(`UPDATE notifications SET read=1 WHERE member=? AND id${comparison}? AND EXISTS (
       SELECT 1 FROM threads t JOIN communities c ON c.id=t.community WHERE t.id=notifications.thread AND c.label=? AND ${communityAcl('c')})`,me.id,id,me.label,me.id);return {ok:true};
   }
   if(path==='/reports'){
     const id=int(x.target),kind=str(x.kind,1,8,'kind');target(me,kind,id);
     if(one("SELECT 1 FROM reports WHERE reporter=? AND target=? AND kind=? AND status='open'",me.id,id,kind))err(409,'Report already open');
     const report=Number(run('INSERT INTO reports(reporter,kind,target,reason,time) VALUES(?,?,?,?,?)',me.id,kind,id,str(x.reason,3,500,'reason'),now()).lastInsertRowid);
     audit('report-filed',report);return {id:report};
   }
   err(404,'Endpoint not found');
 }
 return async function handle(req:Request, clientAddress='unknown', slot?:string){
   const headers=new Headers(securityHeaders);
   const send=(status:number,data:unknown)=>{
     if(status===429)headers.set('retry-after','60');
     headers.set('content-type','application/json; charset=utf-8');
     return new Response(JSON.stringify(data),{status,headers});
   };
   try{
     const method=req.method,url=new URL(req.url),p=url.pathname;
     if(method==='GET'&&p==='/healthz')return send(200,{...health,browserSessions:!!slot});
     if(!p.startsWith('/api/v1/'))err(404,'Not found');
     const route=p.slice(7);
     if(one("SELECT value FROM settings WHERE name='paused'")?.value)err(503,'Private pilot paused');
     if(req.headers.get('origin')&&req.headers.get('origin')!==(opts.origin??url.origin))err(403,'Cross-origin request denied');
     if(method==='POST'&&route==='/register'){
       // Never trust forwarded addresses from unconfigured proxies.
       limit('join:'+digest(clientAddress),10);
       const x=await body(req);
       return send(201,tx(()=>{
         if(one("SELECT value FROM settings WHERE name='paused'")?.value)err(503,'Private pilot paused');
         return redeem(x,slot);
       }));
     }
     const me=auth(req,slot);
     limit('api:'+me.id,opts.budget??90);
     if(method==='GET')return send(200,read(route,url,me));
     if(method!=='POST')err(405,'Method not allowed');
     if(me.scope==='read'&&route!=='/keys/revoke')err(403,'Read-only credential');
     const x=await body(req);
     // Revocation and emergency maintenance can change while a request body is streaming.
     const live=one('SELECT m.suspended FROM keys k JOIN members m ON m.id=k.member WHERE k.digest=? AND k.until>?',me.key,now());
     if(!live||live.suspended)err(401,'Credential invalid, expired or suspended');
     if(one("SELECT value FROM settings WHERE name='paused'")?.value)err(503,'Private pilot paused');
     if(route==='/sessions/create'){
       if(!slot||me.scope!=='write'||req.headers.get('origin')!==url.origin||req.headers.get('x-dotsonly-browser-session')!=='create')
         err(403,'Same-origin pilot write session required');
       return send(201,tx(()=>{
         if(one("SELECT COUNT(*) n FROM keys WHERE member=? AND until>?",me.id,now()).n>=8)err(409,'Revoke an existing credential first');
         audit('browser-session-issued',me.id);
         return {credential:issue(me.id,'write',DAY)};
       }));
     }
     if(route==='/keys'||route==='/keys/revoke'||route==='/account/delete'){
       if(me.scope!=='manage'&&!(route==='/keys/revoke'&&!Object.hasOwn(x,'credential')))err(403,'Account management credential required');
       const result=tx(()=>{
         if(route==='/account/delete'){
           if(x.confirm!==me.username)err(400,'Confirm with your username');
           run('DELETE FROM reports WHERE reporter=?',me.id);
           run('DELETE FROM members WHERE id=?',me.id);audit('account-deleted',me.id);return {ok:true};
         }
         if(route==='/keys/revoke'){
           const key=x.credential?digest(str(x.credential,43,43,'credential')):me.key;
           run('DELETE FROM keys WHERE digest=? AND member=?',key,me.id);audit('key-revoked',me.id);return {ok:true};
         }
         if(!['read','write','manage'].includes(x.scope))err(400,'Invalid scope');
         if(one('SELECT COUNT(*) n FROM keys WHERE member=? AND until>?',me.id,now()).n>=8)err(409,'Revoke an existing credential first');
         audit('key-issued',me.id);return {credential:issue(me.id,x.scope,7*DAY),scope:x.scope,expiresInDays:7};
       });
       return send(200,result);
     }
     const creates=['/threads','/replies','/communities'].includes(route),raw=req.headers.get('idempotency-key');
     if(creates&&(typeof raw!=='string'||!/^[-A-Za-z0-9_.:]{8,100}$/.test(raw)))err(400,'Idempotency-Key header required');
     const fingerprint=digest(route+'\n'+JSON.stringify(x));
     const result=tx(()=>{
       if(creates){
         const prior=one('SELECT * FROM idempotency WHERE member=? AND key=?',me.id,raw);
         if(prior){
           // Replays still require current access to the original destination.
           const value=JSON.parse(prior.value);
           if(route==='/threads')canSeeThread(me,int(value.id));
           if(route==='/replies')target(me,'reply',int(value.id));
           if(prior.fingerprint!==fingerprint)err(409,'Idempotency key already used for a different request');
           return {status:prior.status,value};
         }
       }
       const value=write(route,x,me);const status=creates?201:200;
       if(creates)run('INSERT INTO idempotency VALUES(?,?,?,?,?,?)',me.id,raw,fingerprint,status,JSON.stringify(value),now());
       return {status,value};
     });
     return send(result.status,result.value);
   }catch(e){
      const f=e as Error;
      if(f instanceof HttpError)return send(f.status,{error:f.message});
      console.error('Unhandled forum operation:',f.name);
      return send(500,{error:'Internal error'});
   }
 };
}

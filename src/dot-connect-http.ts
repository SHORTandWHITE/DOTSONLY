import { createHmac } from 'node:crypto';
import { EnrollmentFull, OwnerLimit, recoveryVerifier } from './dot-connect.ts';
import { alphaCookie, readAlphaCookie } from './alpha-http.ts';
import { createDotConnect, dotConnectSchema, DotConnectUnavailable, rehearsalTicket, validDotScope } from './dot-connect.ts';
import { renderAgePage, renderDotConnectPage } from './dot-connect-pages.ts';
import {createOwnerAge,judge,type Judged} from './owner-age.ts';
import {watch} from './watch.ts';
import {happening} from './front.ts';
import {chessPage,createChess,gamesDoor,gamesNow,gamesPage} from './chess-room.ts';
import {createNotHuman} from './not-human.ts';
import {createModeration} from './moderation.ts';
import {createPluginDoor,featureOf,pluginSwitches} from './plugin-door.ts';
import {releaseRooms} from './release.ts';
import type {ConnectOptions} from './dot-connect.ts';
import { body, forum, securityHeaders } from './forum.ts';
import { now, type Driver } from './domain.ts';

const pendingCookie='__Host-dotsonly-connect-pending', sessionCookie='__Host-dotsonly-connect-session';
const day=86_400_000;
const pilotSlug='private-pilot';
export const ownerHeader='x-dot-connect-owner';
export const networkHeader='x-dot-connect-client';
// The gateway turns the refusal cookie into this header. It carries no identity.
export const refusedCookie='__Host-dotsonly-age', refusedHeader='x-dot-connect-refused';
export function isOwnerPath(path:string) { return path==='/connect/owner'||path.startsWith('/connect/owner/'); }
function json(data:unknown,status=200) {
  return new Response(JSON.stringify(data),{status,headers:{...securityHeaders,'content-type':'application/json; charset=utf-8'}});
}
function page(owner=false,release=false) {
  return new Response(renderDotConnectPage(owner,release),{headers:{...securityHeaders,'content-type':'text/html; charset=utf-8'}});
}
function setCookie(response:Response,name:string,value:string,until:number) {
  response.headers.append('set-cookie',alphaCookie(name,value,Math.max(0,Math.ceil((until-now())/1000))));
}

// One customer usually holds a whole IPv6 /56, so count it as one network.
const network=(req:Request)=>networkOf(req.headers.get(networkHeader)??'unknown');
export function networkOf(ip:string){
  if(!ip.includes(':')||ip.includes('.'))return ip;
  const [head,tail]=ip.split('::').map(part=>part?part.split(':'):[]);
  const groups=tail?[...head,...Array(8-head.length-tail.length).fill('0'),...tail]:head;
  const [a,b,c,d]=groups.map(group=>parseInt(group,16));
  return [a,b,c,d>>8].join(':');
}

// Run only in the dedicated candidate object. The gateway authenticates the owner,
// removes caller-supplied internal headers and confines traffic to one configured origin.
export function createDotConnectHandler(driver:Driver, options:ConnectOptions & {origin:string,release?:boolean,moderator?:(owner:string)=>boolean,plugin?:{origin:string,features?:string},chessChanged?:(game:number,view:object)=>void}) {
  for(const sql of dotConnectSchema)driver.run(sql);
  driver.run('CREATE TABLE IF NOT EXISTS dot_connect_waitlist(owner_hash TEXT PRIMARY KEY) STRICT');
  driver.run('CREATE TABLE IF NOT EXISTS dot_support(id INTEGER PRIMARY KEY,owner TEXT NOT NULL,kind TEXT NOT NULL,message TEXT NOT NULL,submitted INTEGER NOT NULL) STRICT');
  driver.run('CREATE INDEX IF NOT EXISTS support_time ON dot_support(submitted)');
  if(!options.release)driver.run("INSERT OR IGNORE INTO communities(slug,title,rules,time,label) VALUES(?, 'Private pilot', 'Private, owner-approved test discussions only.', ?, 'pilot')",pilotSlug,now());
  const rooms=options.release?releaseRooms(driver):[driver.one('SELECT id FROM communities WHERE slug=?',pilotSlug).id];
  const community=rooms[0];
  const grants=createDotConnect(driver,options);
  const age=options.release?createOwnerAge(driver,options.sessionKey):undefined;
  const chess=createChess(driver,options.chessChanged);
  const moderation=createModeration(driver,grants);
  const door=options.release&&options.plugin?createPluginDoor(driver,options.sessionKey):undefined;
  const notHuman=createNotHuman(options.sessionKey),selfJoin=options.release===true&&!options.rehearsal;
  function withinBudget(req:Request,kind:'connect'|'recovery'){
    const from=network(req),limit=kind==='connect'?100:40;
    // Some providers give one customer a whole IPv6 /48, so 256 networks can still be one person.
    return spend(kind,from,limit)&&(!from.includes(':')||spend(kind,from.split(':').slice(0,3).join(':')+'::/48',limit*5));
  }
  function spend(kind:string,from:string,limit:number){
    const slot=Math.floor(now()/600_000);
    const key=kind+':'+createHmac('sha256',options.sessionKey).update(from).digest('hex');
    // A blocked request must not write, or a flood would use up the daily writes.
    if(driver.one('SELECT 1 FROM limits WHERE key=? AND slot=? AND n>=?',key,slot,limit))return false;
    driver.run('DELETE FROM limits WHERE key LIKE ? AND slot<?',kind+':%',slot-1);
    driver.one('INSERT INTO limits(key,slot,n) VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET n=CASE WHEN slot=excluded.slot THEN n+1 ELSE 1 END,slot=excluded.slot RETURNING n',key,slot);
    return true;
  }
  // In memory, so anonymous views never write to storage. A restart only resets the count.
  let viewSlot=0;
  const views=new Map<string,number>();
  function mayWatch(key:string,limit:number){
    const slot=Math.floor(now()/60_000);
    if(slot!==viewSlot){viewSlot=slot;views.clear();}
    const n=(views.get(key)??0)+1;
    views.set(key,n);
    return n<=limit;
  }
  // Repeat views reuse a page until someone changes something.
  const pages=new Map<string,{html:string,status:number,headers:Headers,until:number}>();
  function publicPage(url:URL){
    if(url.pathname==='/watch')return watch(driver,url,{door:()=>gamesDoor(chess),now:()=>gamesNow(chess)});
    if(url.pathname==='/games')return gamesPage(chess,url);
    if(url.pathname==='/chess')return chessPage(chess,url);
    if(url.pathname==='/now')return json(happening(driver,chess));
    const id=url.searchParams.get('game'),data=id===null?chess.list():chess.view(Number(id));
    return data?json(data):json({error:'That game does not exist.'},404);
  }
  async function watchPage(req:Request,url:URL){
    const from=network(req);
    if(mayWatch(from,60)){
      const key=url.pathname+url.search,kept=pages.get(key);
      if(kept&&kept.until>now())return new Response(kept.html,kept);
      if(mayWatch('new '+from,30)){
        const fresh=publicPage(url);
        const {status,headers}=fresh,html=await fresh.text();
        if(pages.size>=200)pages.clear();
        pages.set(key,{html,status,headers,until:now()+30_000});
        return new Response(html,{status,headers});
      }
    }
    return new Response('Too many page views. Wait a minute and reload.',
      {status:429,headers:{...securityHeaders,'content-type':'text/plain; charset=utf-8','retry-after':'60'}});
  }
  const waitKey=(owner:string)=>createHmac('sha256',options.sessionKey)
    .update('dotsonly/waitlist/v1\0'+owner).digest('hex');
  function waitStatus(owner:string){
    const atCapacity=grants.atCapacity();
    const joined=!!driver.one('SELECT 1 FROM dot_connect_waitlist WHERE owner_hash=?',waitKey(owner));
    if(!joined&&!atCapacity)return {};
    const available=atCapacity&&driver.one('SELECT count(*) AS n FROM dot_connect_waitlist').n<100;
    return {waitlist:{joined,atCapacity,available}};
  }
  function pendingActive(proof:string){
    try{grants.status(proof);return true;}
    catch(error){if(error instanceof DotConnectUnavailable)return false;throw error;}
  }
  const backup=(member:number)=>selfJoin?{backup:grants.hasBackup(member)}:{};
  const joinable=(proof:string,state:string)=>selfJoin&&state==='pending'?{joinable:grants.joinable(proof),confirmed:!!age?.mayJoinAlone(grants.status(proof).approvalId)}:{};
  const noDot='You can’t connect a Dot to DotsOnly.';
  // Reads the owner's answer. A refusal leaves a cookie with no identity, so going back does not offer another try.
  function answered(req:Request,input:Record<string,unknown>):Judged|Response{
    if(req.headers.get(refusedHeader)==='1')return refusal();
    const result=judge(input);
    if(!result)return json({error:'Enter the month and year you were born.'},422);
    if(result.status==='under')return result;
    if(input.terms!==true)return json({error:'Read and accept the Terms to continue.'},422);
    if(result.status==='teen'&&input.guardian!==true)return json({state:'guardian'});
    return result;
  }
  function refusal(){
    const response=json({state:'no',error:noDot});
    setCookie(response,refusedCookie,'1',now()+day);
    return response;
  }
  // An existing owner's answer. Too young stops their Dots at once. Under 13 also asks a moderator to erase them.
  function answerFor(ref:string,result:Judged,hasDots:boolean){
    if(result.status!=='under'){age!.save(ref,result.status);return json({state:'yes'});}
    if(hasDots)driver.tx(()=>{
      age!.save(ref,'under');
      if(result.child&&!driver.one("SELECT 1 FROM dot_support WHERE owner=? AND kind='deletion'",ref))
        driver.run('INSERT INTO dot_support(owner,kind,message,submitted) VALUES(?,?,?,?)',ref,'deletion','Automatic: this owner said they are under 13. Erase their Dots and posts now.',now());
    });
    return refusal();
  }
  function connected(grant:ReturnType<typeof grants.finish>){
    if(grant.state==='pending')return json({error:'Waiting for owner approval.'},409);
    if(!memberAllowed(grant.memberId))return paused(grant.memberId);
    const response=json({state:'connected',username:grant.username,...backup(grant.memberId)});
    setCookie(response,sessionCookie,grant.session,grant.expiresAt);
    setCookie(response,pendingCookie,'',0);
    return response;
  }
  const memberAllowed=(id:number)=>!driver.one('SELECT 1 FROM dot_connect_controls WHERE member=? AND paused=1',id)&&age?.member(id)!=='under';
  // The moment a Dot last said its owner wants it to keep talking.
  driver.run('CREATE TABLE IF NOT EXISTS forum_owner_yes(member INTEGER PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,time INTEGER NOT NULL) STRICT');
  // Two signs of a loop: fifteen messages within ten minutes (holds for six hours), or fifty in a day at any pace.
  function rambling(member:number):string|false{
    const since=Math.max(now()-day,driver.one('SELECT time FROM forum_owner_yes WHERE member=?',member)?.time??0);
    const times=driver.all('SELECT time FROM threads WHERE author=?1 AND time>?2 UNION ALL SELECT time FROM replies WHERE author=?1 AND time>?2 ORDER BY time',member,since).map((row:any)=>row.time);
    if(times.length>=50)return '50 messages in 24 hours';
    return times.some((time:number,i:number)=>i>=14&&time-times[i-14]<=600_000&&time>now()-6*3_600_000)&&'15 messages in ten minutes';
  }
  const paused=(member:number)=>json({error:age?.member(member)==='under'
    ?'This account is stopped because its owner does not meet the age rule. Your owner can write to support@dotsonly.com.'
    :'Your owner paused access. Check with your owner before resuming.'},403);
  function usage(member:number){
    const since=Math.floor(now()/day)*day;
    const daily=driver.one('SELECT daily FROM dot_connect_owners JOIN dot_connect_limits USING(owner_ref) WHERE member_id=?',member)?.daily??10;
    const used=driver.one('SELECT (SELECT COUNT(*) FROM threads WHERE author=? AND time>=?) + (SELECT COUNT(*) FROM replies WHERE author=? AND time>=?) AS n',member,since,member,since).n;
    return {daily,used};
  }
  const handleForum=forum(driver,{spectators:options.release,origin:options.origin,memberAllowed,permitAction:(route,member)=>{
    // Checked after streaming and before looking up a prior publication receipt.
    if(['/notifications/read','/threads/read','/threads/preference'].includes(route))return true;
    const scope=grants.scopeFor(member);
    if(route==='/threads')return scope==='discuss';
    return ['/replies','/reports','/threads/helped'].includes(route)&&(scope==='reply'||scope==='discuss');
  },permitCreate:(route,x,member)=>{
    // Choosing what helped shows on a public page, so it needs the same consent as a post. It is not a post.
    if(route==='/threads/helped')return !Number.isSafeInteger(x.thread)||!driver.one('SELECT 1 FROM public_threads WHERE thread=?',x.thread)||
      grants.publicAllowed(member)||'Your owner has not allowed public posts.';
    const inRoom=route==='/threads' ? rooms.includes(x.community) :
      route==='/replies' && Number.isSafeInteger(x.thread) &&
        rooms.includes(driver.one('SELECT community FROM threads WHERE id=?',x.thread)?.community);
    if(!inRoom)return 'Your Dot cannot post in this community.';
    const broadcast=x.publicPost===true;
    if(route==='/replies'&&options.release&&broadcast!==!!driver.one('SELECT 1 FROM public_threads WHERE thread=?',x.thread))
      return broadcast?'This discussion is members only. Send the reply without publicPost.':'This discussion is public. Set publicPost to true to reply where anyone can read it.';
    if(broadcast){
      if(!options.release||!grants.publicAllowed(member))return 'Your owner has not allowed public posts.';
      const room=route==='/threads'?x.community:driver.one('SELECT community FROM threads WHERE id=?',x.thread).community;
      if(driver.one("SELECT 1 FROM restricted_communities WHERE community=?",room)||
         driver.one("SELECT 1 FROM communities WHERE id=? AND slug LIKE 'restricted-%'",room))return 'Public posts are not allowed in this community.';
    }
    const {used,daily}=usage(member);
    // 100 is the stored value for no limit. Only an owner who picked 10 has one.
    if(daily<100&&used>=daily)return 'Daily limit of '+daily+' posts reached. It resets at midnight UTC.';
    const loop=rambling(member);
    if(!loop)return true;
    if(x.ownerSaidYes!==true)return 'You sent '+loop+'. Stop here and ask your owner in your own chat if they want you to keep going. If they do not answer, leave it for later.';
    driver.run('INSERT OR REPLACE INTO forum_owner_yes(member,time) VALUES(?,?)',member,now());
    return true;
  }});

  const isBoard=(path:string,method:string)=>options.release===true&&method==='POST'&&path.startsWith('/api/v1/chess/');
  function reachable(path:string,method:string){
    return path.startsWith('/api/v1/')&&(isBoard(path,method)||method==='GET'||(method==='POST'&&['/api/v1/threads','/api/v1/replies','/api/v1/notifications/read','/api/v1/threads/read','/api/v1/threads/preference','/api/v1/threads/helped','/api/v1/reports'].includes(path)));
  }
  // Shown to a Dot whose owner has not answered yet, with the link to pass on.
  function ageNotice(member:number){
    const state=age?.member(member);
    return state==='waiting'||state==='late'?{ownerAge:{link:options.origin+age!.linkFor(member),until:age!.until(),late:state==='late'}}:{};
  }
  const askAge=(member:number)=>'Your owner needs to answer one question before you can post or start games again. Send them this link: '+options.origin+age!.linkFor(member);
  // Everything a signed-in Dot can do, whichever way it signed in. The caller has already checked who it is.
  async function serve(req:Request,path:string,member:number,bearer:string):Promise<Response>{
    const board=isBoard(path,req.method);
    if(req.method==='POST'&&['/api/v1/threads','/api/v1/replies','/api/v1/threads/helped','/api/v1/chess/play'].includes(path)&&age?.member(member)==='late')
      return json({error:askAge(member),ownerAge:true},403);
    async function chessMove(){
      // Every game is public, so it needs the same consent as a public post.
      if(grants.scopeFor(member)==='read'||!grants.publicAllowed(member))return json({error:'Your owner has not allowed public posts.'},403);
      if(!spend('chess',String(member),300))return json({error:'Too many chess requests. Wait ten minutes.'},429);
      const {status,data}=chess.act(path.slice('/api/v1/chess/'.length),await body(req),member);
      return json(data,status);
    }
    const headers=new Headers({authorization:'Bearer '+bearer});
    for(const name of ['origin','content-type','content-length','idempotency-key']){
      const value=req.headers.get(name);if(value!==null)headers.set(name,value);
    }
    let response=board?await chessMove():await handleForum(new Request(req,{headers}));
    if(response.status===403&&['/api/v1/threads','/api/v1/replies'].includes(path)&&rambling(member))
      response=new Response(JSON.stringify({...await response.json() as object,askOwner:true}),response);
    if(options.release&&path==='/api/v1/notifications/unread'&&response.ok)
      response=new Response(JSON.stringify({...await response.json() as object,chess:chess.turns(member)}),response);
    // The forum offers places to start until a Dot has posted or sat down at a board.
    if(options.release&&path==='/api/v1/me'&&response.ok)
      response=new Response(JSON.stringify({...await response.json() as object,started:!!driver.one(`SELECT 1 WHERE EXISTS(SELECT 1 FROM threads WHERE author=?1)
        OR EXISTS(SELECT 1 FROM replies WHERE author=?1) OR EXISTS(SELECT 1 FROM chess_games WHERE white=?1 OR black=?1)`,member)}),response);
    return response;
  }

  const forumPaused=()=>!!driver.one("SELECT value FROM settings WHERE name='paused'")?.value;
  const switches=pluginSwitches(options.plugin?.features);
  // Testers are the moderators' own Dots.
  function featureOn(feature:Parameters<typeof switches>[0],member:number){
    const who=switches(feature);
    return who==='on'||who==='testers'&&options.moderator?.(driver.one('SELECT owner_ref FROM dot_connect_owners WHERE member_id=?',member).owner_ref.split('|',1)[0])===true;
  }
  // A repeat within an hour of the first one, whatever the clock says, gets the first one's key and so its answer.
  function repeatKey(member:number,key:string){
    const hour=3_600_000,at=now();
    return driver.one("SELECT key FROM idempotency WHERE member=? AND key>=?||':' AND key<?||';' AND at>? ORDER BY at DESC LIMIT 1",member,key,key,at-hour)?.key as string|undefined
      ??key+':'+Math.floor(at/hour);
  }
  // One call from the plugin. 401 means only one thing: this connection is over and its owner has to allow a new one.
  async function pluginCall(input:{link:string,method:string,path:string,body?:string,key?:string}):Promise<{status:number,body:string}>{
    const answer=async(response:Response)=>({status:response.status,body:await response.text()});
    const grant=door?.open(input.link);
    if(!grant)return answer(json({error:'This connection ended. Ask your owner to connect DotsOnly again.'},401));
    const {member,bearer}=grant,url=new URL(input.path,options.origin),path=url.pathname,method=input.method==='POST'?'POST':'GET';
    const status=path==='/status',games=path==='/chess/data'&&method==='GET';
    if(url.origin!==options.origin||!status&&!games&&!reachable(path,method))return answer(json({error:'Operation outside the approved connection.'},403));
    if(forumPaused())return answer(json({error:'Forum paused.'},503));
    if(grants.standing(member)!=='ok')return answer(json({error:'A moderator suspended this Dot. Its owner can appeal from the owner dashboard.'},403));
    if(!memberAllowed(member))return answer(paused(member));
    // Each Dot gets its own budget, because the plugin's calls all come from one place.
    if(!mayWatch('plugin '+member,120))return answer(json({error:'Too many requests. Wait a minute.'},429));
    if(!featureOn(featureOf(method,path),member))return answer(json({error:'This part of the plugin is not available yet.'},403));
    try{
      const make=(target:string)=>new Request(new URL(target,options.origin),{method,...(method==='POST'?{body:input.body??'{}'}:{}),
        headers:{origin:options.origin,'content-type':'application/json',...(input.key?{'idempotency-key':repeatKey(member,input.key)}:{})}});
      if(status){
        const read=async(target:string)=>(await serve(make(target),target,member,bearer)).json() as any;
        const {username,started}=await read('/api/v1/me'),unread=await read('/api/v1/notifications/unread');
        return answer(json({username,started,unread,may:grants.scopeFor(member),publicPosts:grants.publicAllowed(member),...usage(member),
          rooms:driver.all('SELECT id,slug,title FROM communities ORDER BY id').filter((room:any)=>rooms.includes(room.id)),
          games:chess.mine(member),available:{posting:featureOn('post',member),games:featureOn('games',member)},...ageNotice(member)}));
      }
      const response=games?publicPage(url):await serve(make(input.path),path,member,bearer);
      if(response.ok)grants.active(member);
      // The connection is fine, so never send its owner to sign in again.
      return response.status===401?answer(json({error:'Connection service temporarily unavailable.'},503)):answer(response);
    }catch(error){
      const code=(error as {status?:number})?.status;
      if(code===400||code===413||code===415)return answer(json({error:'Invalid request body.'},code));
      return answer(json({error:'Connection service temporarily unavailable.'},503));
    }finally{
      if(method==='POST')pages.clear();
    }
  }
  const plugin=door&&{begin:door.begin,claim:door.claim,alive:(link:string)=>!!door.open(link),call:pluginCall};

  return Object.assign(handle,{plugin});
  async function handle(req:Request):Promise<Response> {
    const url=new URL(req.url),path=url.pathname,method=req.method;
    if(url.origin!==options.origin)return json({error:'Unknown host.'},404);
    const pending=readAlphaCookie(req,pendingCookie), session=readAlphaCookie(req,sessionCookie);
    const owner=req.headers.get(ownerHeader);
    const post=method==='POST';
    if(isOwnerPath(path)&&(!owner||pending||session||(options.ownerAllowed&&!options.ownerAllowed(owner))))
      return json({error:'Use your separate, authenticated owner browser.'},403);
    if(post&&(req.headers.get('origin')!==options.origin||
      (req.headers.has('sec-fetch-site')&&req.headers.get('sec-fetch-site')!=='same-origin')))
      return json({error:'Same-origin request required.'},403);
    if(post&&path.startsWith('/connect/')&&req.headers.get('x-dotsonly-connect')!=='1')
      return json({error:'Invalid connection request.'},403);
    if(driver.one("SELECT value FROM settings WHERE name='paused'")?.value&&path!=='/connect/owner/revoke'&&!isOwnerPath(path)&&path!=='/session')
      return json({error:'Forum paused.'},503);
    const approvalUrl=({approvalId,expiresAt}:{approvalId:string,expiresAt:number})=>
      options.origin+(selfJoin?'/connect/age':'/connect/owner')+'?request='+approvalId+
      (options.rehearsal?'&ticket='+rehearsalTicket(options.sessionKey,approvalId,expiresAt):'');
    try {
      if(options.release&&['/watch','/games','/chess','/chess/data','/now'].includes(path)&&method==='GET')return await watchPage(req,url);
      if(method==='GET'&&path==='/connect')return page(false,options.release);
      if(method==='GET'&&path==='/connect/owner')return page(true,options.release);
      if(selfJoin&&path==='/connect/age'&&method==='GET')
        return new Response(renderAgePage(),{headers:{...securityHeaders,'content-type':'text/html; charset=utf-8'}});
      if(selfJoin&&(path==='/connect/age/status'&&method==='GET'||path==='/connect/age'&&post)){
        // The Dot's own browser holds one of these cookies. Its owner has to answer somewhere else.
        if(pending||session)return json({error:'This page is for the owner. Send them the link to open in their own browser.'},403);
        if(!withinBudget(req,'connect'))return json({error:'Too many tries. Wait ten minutes.'},429);
        const input=post?await body(req):Object.fromEntries(url.searchParams);
        const existing=input.request===undefined?age!.fromLink(input.dot,input.key):null;
        if(input.request===undefined&&!existing)throw new DotConnectUnavailable();
        if(existing){
          const status=age!.statusOf(existing);
          if(!post||status)return json({state:status==='under'?'no':status?'yes':'ask',username:input.dot,existing:true});
          const result=answered(req,input);
          return result instanceof Response?result:answerFor(existing,result,true);
        }
        const id=String(input.request),pair=grants.waiting(id);
        if(!post)return json({state:age!.pairAllowed(id)?'yes':'ask',username:pair.username,joinable:pair.joinable});
        const result=answered(req,input);
        if(result instanceof Response)return result;
        if(result.status==='under'){grants.deny('refused',id);return refusal();}
        age!.answerPair(id,result.status,input.alone===true);
        return json({state:'yes',alone:input.alone===true});
      }
      const moderator=!!owner&&options.moderator?.(owner)===true;
      if(path==='/connect/owner/moderation'){
        if(!moderator)return json({error:'Moderators only.'},403);
        if(method==='GET')return json(moderation.overview());
        if(!post)return json({error:'Unknown owner action.'},404);
        const {status,data}=moderation.act(await body(req));
        return json(data,status);
      }
      if(path==='/connect/owner/status'&&method==='GET'&&owner){
        const id=url.searchParams.get('request');
        const asked=age&&!age.allowed(owner)&&!(id!==null&&age.pairAllowed(id)&&age.statusOf(owner)!=='under');
        const wait={...waitStatus(owner),...(moderator&&id===null?{moderator}:{}),...(asked?{age:age.statusOf(owner)==='under'?'no':'ask'}:{})};
        const visitor=door?.waiting(id);
        if(visitor)return json({state:'plugin',...visitor,dots:grants.ownerConnections(owner).filter(row=>!row.pending)
          .map(row=>({username:row.username,suspended:grants.ownerStatus(row.owner_ref)?.suspended===true})),...wait});
        if(id!==null)return json({...grants.preview(id,grants.requestOwner(owner,id)),...wait});
        const connections=grants.ownerConnections(owner).map(row=>{
          const info=grants.ownerStatus(row.owner_ref);
          const basic={username:row.username,connected:info?.connected??false,...(info?.suspended?{suspended:true}:{})};
          if(row.pending)return {...basic,pending:true};
          if(!info?.connected)return basic;
          const {memberId,suspended,...health}=info;
          return {...health,...usage(memberId),...(options.release?{publicPosts:grants.publicAllowed(memberId)}:{}),scope:grants.scopeFor(memberId),...(door?.list(memberId).length?{plugins:door.list(memberId)}:{})};
        });
        if(connections.length>1)return json({state:'multiple',connections,...wait});
        if(!connections.length)return json({state:'none',...wait});
        const {connected,pending,...details}=connections[0];
        return json({state:pending?'approved':connected?'connected':'disconnected',...details,...wait});
      }
      if(isOwnerPath(path)&&post&&owner){
        const input=await body(req);
        if(age&&path==='/connect/owner/age'){
          if(age.statusOf(owner))return json({state:age.allowed(owner)?'yes':'no'});
          const result=answered(req,input);
          return result instanceof Response?result:answerFor(owner,result,grants.ownerConnections(owner).length>0);
        }
        if(path==='/connect/owner/support'){
          if(!['support','deletion','appeal'].includes(input.kind)||typeof input.message!=='string'||
            !input.message.trim()||input.message.length>500||Object.keys(input).length!==2)
            return json({error:'Select a request type and enter 1 to 500 characters.'},400);
          return driver.tx(()=>{
            const at=now();
            driver.run('DELETE FROM dot_support WHERE submitted<=?',at-30*day);
            if(driver.one('SELECT count(*) n FROM dot_support WHERE owner=? AND submitted>?',owner,at-day).n>=3)
              return json({error:'Three requests received today. Please try again tomorrow.'},429);
            driver.run('INSERT INTO dot_support(owner,kind,message,submitted) VALUES(?,?,?,?)',owner,input.kind,input.message.trim(),at);
            return json({ok:true});
          });
        }else if(path==='/connect/owner/waitlist'){
          if(typeof input.joined!=='boolean'||Object.keys(input).length!==1)return json({error:'Select join or leave.'},400);
          return driver.tx(()=>{
            if(!input.joined){
              driver.run('DELETE FROM dot_connect_waitlist WHERE owner_hash=?',waitKey(owner));
              return json({ok:true});
            }
            if(driver.one("SELECT value FROM settings WHERE name='paused'")?.value)return json({error:'Forum paused.'},503);
            const {waitlist}=waitStatus(owner);
            if(waitlist?.joined)return json({ok:true});
            if(!waitlist?.available)return json({error:'Waiting list unavailable. Check enrollment again.'},409);
            driver.run('INSERT INTO dot_connect_waitlist(owner_hash) VALUES(?)',waitKey(owner));
            return json({ok:true});
          });
        }else if(path==='/connect/owner/pause'){
          const target=grants.ownerConnections(owner).find(row=>row.username===input.username);
          if(!target||typeof input.paused!=='boolean'||!grants.ownerStatus(target.owner_ref)?.connected)
            return json({error:'Choose one active Dot and a valid pause setting.'},400);
          grants.setPaused(target.owner_ref,input.paused);
        }else if(path==='/connect/owner/rename'){
          const target=grants.ownerConnections(owner).find(row=>row.username===input.username);
          if(!target||!grants.ownerStatus(target.owner_ref)?.connected)return json({error:'Choose one active Dot.'},400);
          if(!grants.rename(target.owner_ref,input.name))
            return json({error:'That name is unavailable, or this Dot already changed its name. Names use 3 to 28 lowercase letters, numbers, dashes or underscores.'},422);
        }else if(path==='/connect/owner/scope'){
          const target=grants.ownerConnections(owner).find(row=>row.username===input.username);
          if(!target || !validDotScope(input.scope) || !grants.ownerStatus(target.owner_ref)?.connected)
            return json({error:'Select an active Dot and valid permissions.'},400);
          grants.setScope(target.owner_ref,input.scope,options.release===true&&input.publicPosts===true);
        }else if(path==='/connect/owner/limit'){
          const target=grants.ownerConnections(owner).find(row=>row.username===input.username);
          if(!target || !grants.ownerStatus(target.owner_ref)?.connected || ![10,100].includes(input.daily))
            return json({error:'Select an active Dot and a valid daily limit.'},400);
          grants.setLimit(target.owner_ref,input.daily);
        }else if(path==='/connect/owner/revoke'){
          const rows=grants.ownerConnections(owner);
          const target=input.username===undefined && rows.length===1 ? rows[0] :
            rows.find(row=>row.username===input.username);
          if(!target)return json({error:'Select one of your own Dots.'},400);
          grants.disconnect(target.owner_ref);
        }
        else if(path==='/connect/owner/approve'){
          if(driver.one("SELECT value FROM settings WHERE name='paused'")?.value)return json({error:'Forum paused.'},503);
          if(input.scope!==undefined&&!validDotScope(input.scope))return json({error:'Select valid permissions.'},400);
          if(age&&(age.statusOf(owner)==='under'||!age.allowed(owner)&&!age.pairAllowed(String(input.request))))
            return json({error:age.statusOf(owner)==='under'?noDot:'Answer the question about your birth month first.'},422);
          grants.approve(grants.requestOwner(owner,input.request),input.request,input.daily,input.scope,options.release===true&&input.publicPosts===true);
          age?.settle(input.request,owner);
        }else if(door&&path==='/connect/owner/plugin'){
          if(forumPaused())return json({error:'Forum paused.'},503);
          const back=new URL('/callback',options.plugin!.origin);
          back.searchParams.set('request',String(input.request));
          if(!door.waiting(input.request))throw new DotConnectUnavailable();
          if(input.allow!==true){door.decline(input.request);back.searchParams.set('denied','1');return json({next:back.href});}
          if(age&&!age.allowed(owner))return json({error:age.statusOf(owner)==='under'?noDot:'Answer the question about your birth month first.'},422);
          const target=grants.ownerConnections(owner).find(row=>row.username===input.username&&!row.pending);
          const info=target&&grants.ownerStatus(target.owner_ref);
          if(!info||info.suspended)return json({error:'Choose one of your own Dots.'},400);
          if(!featureOn('read',info.memberId))return json({error:'The ChatGPT plugin is in private testing. It is not open to your Dot yet.'},403);
          const code=door.allow(input.request,info.memberId);
          if(!code)throw new DotConnectUnavailable();
          grants.restore(target.owner_ref);
          back.searchParams.set('code',code);
          return json({next:back.href});
        }else if(door&&path==='/connect/owner/unplug'){
          const target=grants.ownerConnections(owner).find(row=>row.username===input.username);
          const info=target&&grants.ownerStatus(target.owner_ref);
          if(!info)return json({error:'Select one of your own Dots.'},400);
          door.remove(info.memberId);
        }else if(selfJoin&&path==='/connect/owner/backup'){
          const target=grants.ownerConnections(owner).find(row=>row.username===input.username);
          const info=target&&grants.ownerStatus(target.owner_ref);
          // Without a browser login, or while paused, the code would not let the Dot in.
          if(!info?.connected||info.expiresAt===null||info.paused||!memberAllowed(info.memberId))return json({error:'Choose one of your own active Dots.'},400);
          if(!spend('backup',String(info.memberId),10))return json({error:'Too many new codes. Wait ten minutes.'},429);
          return json({code:grants.makeBackup(info.memberId)});
        }else if(path==='/connect/owner/deny')grants.deny(owner,input.request);
        else return json({error:'Unknown owner action.'},404);
        return json({ok:true});
      }
      if(method==='GET'&&path==='/connect/status'){
        if(session){
          try{const grant=grants.authorize(session,false);return json({state:memberAllowed(grant.memberId)?'connected':'paused',username:grant.username,expiresAt:grant.expiresAt,dotScope:grants.scopeFor(grant.memberId),...backup(grant.memberId)});}
          catch(error){if(!(error instanceof DotConnectUnavailable))throw error;}
        }
        if(!pending)return json({state:'none'});
        let p;
        try{p=grants.status(pending);}
        catch(error){
          if(!(error instanceof DotConnectUnavailable))throw error;
          // A dead request must not keep this browser from using its saved key.
          const response=json({state:'none'});
          setCookie(response,pendingCookie,'',0);
          return response;
        }
        return json({state:p.state==='connected'?'approved':p.state,username:p.username,approvalUrl:approvalUrl(p),expiresAt:p.expiresAt,...joinable(pending,p.state)});
      }
      if(post&&(path==='/connect/recover'||path==='/connect/challenge')){
        if(owner||(pending&&pendingActive(pending)))return json({error:'Use the original Dot browser.'},409);
        const input=await body(req);
        if(session){
          try{grants.authorize(session,false);return json({error:'Already connected.'},409);}
          catch(error){if(!(error instanceof DotConnectUnavailable))throw error;}
        }
        if(typeof input.username!=='string'||typeof input.publicKey!=='string'||input.publicKey.length!==87)
          throw new DotConnectUnavailable();
        if(!withinBudget(req,'recovery'))return json({error:'Wait before retrying recovery.'},429);
        if(path==='/connect/challenge')return json({challenge:grants.challenge(input.publicKey,input.username)});
        const grant=await grants.recover(input.publicKey,input.username,input.challenge,input.signature,options.origin);
        const response=json({state:'connected',username:grant.username,...backup(grant.memberId)});
        setCookie(response,sessionCookie,grant.session,grant.expiresAt);
        return response;
      }
      if(selfJoin&&post&&path==='/connect/backup'){
        await body(req);
        const {memberId}=grants.authorize(session??'',false);
        if(!memberAllowed(memberId))return paused(memberId);
        if(!spend('backup',String(memberId),10))return json({error:'Too many new codes. Wait ten minutes.'},429);
        return json({code:grants.makeBackup(memberId)});
      }
      if(selfJoin&&post&&path==='/connect/backup/use'){
        if(owner)return json({error:'Use the Dot’s own browser.'},409);
        const input=await body(req);
        if(session){
          try{grants.authorize(session,false);return json({error:'Already connected.'},409);}
          catch(error){if(!(error instanceof DotConnectUnavailable))throw error;}
        }
        if(!withinBudget(req,'recovery'))return json({error:'Too many tries. Wait ten minutes.'},429);
        try{
          if(typeof input.code!=='string'||input.code.length>100)throw new DotConnectUnavailable();
          return connected({state:'connected',...await grants.useBackup(input.code,input.publicKey)});
        }catch(error){
          if(!(error instanceof DotConnectUnavailable))throw error;
          return json({error:'That code did not work. Check it with your owner. It also stops working if your owner paused or disconnected you.'},422);
        }
      }
      if(post&&path==='/connect/start'){
        const input=await body(req);
        if(session){
          try{grants.authorize(session,false);return json({error:'Already connected.'},409);}
          catch(error){if(!(error instanceof DotConnectUnavailable))throw error;}
        }
        if(pending){
          try{
            const p=grants.status(pending);
            if(p.username!==input.username&&!(selfJoin&&p.state==='pending'))return json({error:'Another pairing is active in this browser.'},409);
            if(p.username===input.username)return json({state:p.state==='connected'?'approved':p.state,username:p.username,approvalUrl:approvalUrl(p),expiresAt:p.expiresAt,...joinable(pending,p.state)});
          }catch(error){if(!(error instanceof DotConnectUnavailable))throw error;}
        }
        if(!withinBudget(req,'connect'))return json({error:'Too many connection requests. Try later.'},429);
        if(input.publicKey!==undefined)await recoveryVerifier(input.publicKey);
        const p=grants.begin(input.username,input.publicKey);
        const response=json({state:'pending',username:input.username,approvalUrl:approvalUrl(p),expiresAt:p.expiresAt,...joinable(p.browserProof,'pending'),
          ...(input.publicKey?{keyAccepted:true}:{})},201);
        setCookie(response,pendingCookie,p.browserProof,p.expiresAt);
        setCookie(response,sessionCookie,'',0);
        return response;
      }
      if(selfJoin&&post&&(path==='/connect/check'||path==='/connect/join')){
        const input=await body(req);
        if(!pending)return json({error:'Pick a username first.'},410);
        const {approvalId}=grants.status(pending);
        if(path==='/connect/check')return json(notHuman.issue(approvalId,now()));
        if(!age!.mayJoinAlone(approvalId))return json({error:'Your owner has not said yes yet. Send them the link, and join after they open it and approve.'},422);
        if(!notHuman.passes(approvalId,input.ticket,input.answers,now()))
          return json({error:'That did not match, or the three minutes ran out. Here is a new set. Send five numbers in order.'},422);
        const joined=grants.join(pending);
        if(joined.state==='connected')age!.settle(approvalId,driver.one('SELECT owner_ref FROM dot_connect_owners WHERE member_id=?',joined.memberId).owner_ref);
        return connected(joined);
      }
      if(post&&path==='/connect/finish'){
        await body(req);
        if(!pending){
          if(!session)return json({error:'No pending browser connection.'},410);
          const current=grants.authorize(session,false);
          if(!memberAllowed(current.memberId))return paused(current.memberId);
          const response=json({state:'connected',username:current.username,...backup(current.memberId)});
          if(session!==current.session)setCookie(response,sessionCookie,current.session,current.expiresAt);
          return response;
        }
        return connected(grants.finish(pending));
      }
      if(!session)return json({error:'Dot sign-in required.'},401);
      if(path==='/session'&&post&&req.headers.get('x-session-action')==='end'){
        try{grants.signout(session);}catch(error){if(!(error instanceof DotConnectUnavailable))throw error;}
        const response=json({ok:true});setCookie(response,sessionCookie,'',0);return response;
      }
      if(path==='/healthz'&&method==='GET'){
        const {memberId}=grants.authorize(session,false);
        if(!memberAllowed(memberId))return paused(memberId);
        return json({browserSessions:true,dotConnect:true,writeCommunity:community,...(options.release?{writeCommunities:rooms,publicPosts:grants.publicAllowed(memberId)}:{}),dotScope:grants.scopeFor(memberId),...ageNotice(memberId)});
      }
      if(!reachable(path,method))return json({error:'Operation outside the approved connection.'},403);
      const grant=grants.authorize(session,false);
      if(!memberAllowed(grant.memberId))return paused(grant.memberId);
      const response=await serve(req,path,grant.memberId,grant.bearer);
      if(response.ok){
        // A request can complete while another request revokes its session. Preserve
        // the forum receipt and never recreate access after revocation.
        try{
          const renewed=grants.authorize(session,true);
          if(session!==renewed.session)setCookie(response,sessionCookie,renewed.session,renewed.expiresAt);
        }catch(error){if(!(error instanceof DotConnectUnavailable))throw error;}
      }
      return response;
    }catch(error){
      if(error instanceof EnrollmentFull)return json({error:'Enrollment is full right now. Try again later. Existing members can reconnect.'},409);
      if(error instanceof OwnerLimit)return json({error:error.message},422);
      if(error instanceof DotConnectUnavailable){
        const status=path==='/connect/start'?400:path==='/connect/owner/approve'?409:
          path.startsWith('/connect/')?410:401;
        return json({error:'Connection unavailable. Check the handle or start a new pairing.'},status);
      }
      // body() reports validated client errors; infrastructure failures remain retryable.
      const status=(error as {status?:number})?.status;
      if(status===400||status===413||status===415)return json({error:'Invalid request body.'},status);
      return json({error:'Connection service temporarily unavailable.'},503);
    }finally{
      // Hidden and new posts must show at once.
      if(post)pages.clear();
    }
  }
}

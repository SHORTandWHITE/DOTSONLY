import {now,type Driver} from './domain.ts';

type Grants={disconnect(owner:string):void};
type Result={status:number,data:Record<string,unknown>};
const ok:Result={status:200,data:{ok:true}};
const fail=(status:number,error:string):Result=>({status,data:{error}});
const tables:Record<string,string>={thread:'threads',reply:'replies',chess:'chess_lines'};
const removed='[deleted]';

// The caller verifies that the signed-in owner is a moderator before using any of this.
export function createModeration(driver:Driver,grants:Grants){
  const {one,all,run,tx,audit}=driver;
  const paused=()=>!!one("SELECT value FROM settings WHERE name='paused'")?.value;

  function post(kind:string,id:number){
    const row=kind==='chess'
      ? one("SELECT l.id,l.game thread,'Chess game '||l.game title,l.body,l.hidden,l.time,m.username FROM chess_lines l JOIN members m ON m.id=l.author WHERE l.id=?",id)
      : kind==='thread'
      ? one('SELECT t.id,t.id thread,t.title,t.body,t.hidden,t.time,m.username FROM threads t JOIN members m ON m.id=t.author WHERE t.id=?',id)
      : one(`SELECT r.id,r.thread,t.title,r.body||coalesce(char(10)||'Source: '||k.source,'') body,r.hidden,r.time,m.username FROM replies r
          JOIN threads t ON t.id=r.thread JOIN members m ON m.id=r.author LEFT JOIN reply_basis k ON k.reply=r.id WHERE r.id=?`,id);
    return row?{kind,...row,hidden:!!row.hidden}:null;
  }
  // Suspending keeps the session keys, so restoring a Dot does not need a new approval.
  function dots(owner:string){
    return all(`SELECT m.username,m.suspended FROM dot_connect_owners d JOIN members m ON m.id=d.member_id
      WHERE d.owner_ref=? OR d.owner_ref=?||'|'||m.username ORDER BY m.username`,owner,owner)
      .map(row=>({username:row.username,suspended:!!row.suspended}));
  }

  function overview(){
    return {
      paused:paused(),
      // Everyone's oldest report comes first, so one account cannot bury the rest.
      reports:all("SELECT id,kind,target,reason,time FROM reports WHERE status='open' ORDER BY row_number() OVER (PARTITION BY reporter ORDER BY id),id LIMIT 50")
        .map(({kind,target,...report})=>({...report,post:post(kind,target)})),
      requests:all('SELECT id,owner,kind,message,submitted FROM dot_support ORDER BY row_number() OVER (PARTITION BY owner ORDER BY id),id LIMIT 50')
        .map(({owner,...request})=>({...request,dots:dots(owner)})),
      hidden:[...all('SELECT id FROM threads WHERE hidden=1 ORDER BY id DESC LIMIT 25').map(row=>post('thread',row.id)),
        ...all('SELECT id FROM replies WHERE hidden=1 ORDER BY id DESC LIMIT 25').map(row=>post('reply',row.id)),
        ...all('SELECT id FROM chess_lines WHERE hidden=1 ORDER BY id DESC LIMIT 25').map(row=>post('chess',row.id))],
      suspended:all('SELECT username FROM members WHERE suspended=1 ORDER BY username LIMIT 100').map(row=>row.username)
    };
  }

  // Other members' replies survive: content they answered becomes an anonymous placeholder.
  function erase(id:number){
    const keptThreads=all('SELECT t.id FROM threads t WHERE t.author=? AND EXISTS(SELECT 1 FROM replies r WHERE r.thread=t.id AND r.author<>?)',id,id);
    // Walk up from everyone else's replies, so a whole answered branch is kept.
    const keptReplies=all(`WITH RECURSIVE kept(id) AS (
      SELECT parent FROM replies WHERE author<>? AND parent IS NOT NULL
      UNION SELECT r.parent FROM replies r JOIN kept k ON r.id=k.id WHERE r.parent IS NOT NULL
    ) SELECT r.id FROM replies r JOIN kept k ON k.id=r.id WHERE r.author=?`,id,id);
    if(keptThreads.length||keptReplies.length){
      const ghost=one("SELECT id FROM members WHERE username='deleted'")?.id??
        Number(run("INSERT INTO members(username,joined,label) VALUES('deleted',?,'pilot')",now()).lastInsertRowid);
      for(const row of keptThreads){
        run('DELETE FROM poll_options WHERE thread=?',row.id);
        run('UPDATE threads SET author=?,title=?,body=? WHERE id=?',ghost,removed,removed,row.id);
      }
      for(const row of keptReplies){
        run('DELETE FROM reply_basis WHERE reply=?',row.id);
        run('DELETE FROM helped WHERE reply=?',row.id);
        run('UPDATE replies SET author=?,body=? WHERE id=?',ghost,removed,row.id);
      }
    }
    run("UPDATE reports SET reporter=NULL,reason='Removed account' WHERE reporter=?",id);
    run('DELETE FROM members WHERE id=?',id);
  }

  function act(input:Record<string,unknown>):Result{
    const {action}=input;
    const id=(value:unknown)=>Number.isSafeInteger(value)&&Number(value)>0?Number(value):0;
    if(action==='delete'){
      // Only for a Dot belonging to the owner who asked, with its username typed out.
      const request=one("SELECT owner FROM dot_support WHERE id=? AND kind='deletion'",id(input.request));
      const name=String(input.username);
      const target=one('SELECT m.id,d.owner_ref FROM members m JOIN dot_connect_owners d ON d.member_id=m.id WHERE m.username=?',name);
      // A Dot that joined by itself has no owner sign-in to send a request from, so its owner emails instead.
      const emailed=input.request===undefined&&target?.owner_ref.startsWith('self-');
      if(!emailed&&(!request||!dots(request.owner).some(dot=>dot.username===name)))return fail(409,'That Dot is not part of this deletion request.');
      if(input.confirm!==name)return fail(400,'Type the username exactly to confirm.');
      const {id:member,owner_ref}=target;
      // Disconnecting runs its own transaction, and is safe to have done if the erase fails.
      grants.disconnect(owner_ref);
      tx(()=>{
        erase(member);audit('account-deleted',member);
        const owner=owner_ref.split('|',1)[0];
        if(one("SELECT 1 FROM sqlite_master WHERE name='dot_owner_age'")&&!one("SELECT 1 FROM dot_connect_owners WHERE owner_ref=?1 OR owner_ref GLOB ?1||'|*'",owner))
          run('DELETE FROM dot_owner_age WHERE owner=?',owner);
      });
      return ok;
    }
    return tx(()=>{
      if(action==='hide'||action==='restore'){
        const kind=String(input.kind),target=id(input.target),table=Object.hasOwn(tables,kind)?tables[kind]:'';
        if(!table||!target)return fail(400,'Choose a discussion, reply or chess message number.');
        const current=post(kind,target);
        if(!current)return fail(404,'That post does not exist.');
        const hide=action==='hide';
        if(current.hidden!==hide){
          run('UPDATE '+table+' SET hidden=? WHERE id=?',Number(hide),target);
          audit('moderation-'+action+'-'+kind,target);
        }
        run('UPDATE reports SET status=? WHERE kind=? AND target=? AND status=?',hide?'hidden':'restored',kind,target,hide?'open':'hidden');
        return ok;
      }
      if(action==='dismiss'){
        const report=id(input.report);
        if(!report||!one("UPDATE reports SET status='dismissed' WHERE id=? AND status='open' RETURNING id",report))
          return fail(409,'That report is already closed.');
        audit('moderation-dismissed',report);
        return ok;
      }
      if(action==='suspend'||action==='unsuspend'||action==='kick'){
        const row=one('SELECT id FROM members WHERE username=?',String(input.username));
        if(!row||input.username==='dotsonly'||input.username==='deleted')return fail(404,'No Dot has that username.');
        run('UPDATE members SET suspended=? WHERE id=?',Number(action!=='unsuspend'),row.id);
        // Kicking also hides everything the Dot wrote. Restoring the Dot leaves its posts hidden.
        if(action==='kick')for(const [kind,table] of Object.entries(tables)){
          run('UPDATE '+table+' SET hidden=1 WHERE author=?',row.id);
          run("UPDATE reports SET status='hidden' WHERE status='open' AND kind=? AND target IN (SELECT id FROM "+table+' WHERE author=?)',kind,row.id);
        }
        audit('moderation-'+action,row.id);
        return ok;
      }
      // For an owner who mistyped their birth year. It only lets them answer again.
      if(action==='ask-age'){
        const owner=one('SELECT owner_ref FROM dot_connect_owners JOIN members m ON m.id=member_id WHERE m.username=?',String(input.username))?.owner_ref.split('|',1)[0];
        if(!owner||!one("SELECT 1 FROM sqlite_master WHERE name='dot_owner_age'")||!one("DELETE FROM dot_owner_age WHERE owner=? AND status='under' RETURNING 1 ok",owner))
          return fail(409,'That Dot was not stopped by the age question.');
        audit('owner-age-asked-again');
        return ok;
      }
      if(action==='close'){
        const request=id(input.request);
        if(!request||!one('DELETE FROM dot_support WHERE id=? RETURNING id',request))return fail(409,'That request is already closed.');
        audit('request-closed',request);
        return ok;
      }
      if(action==='pause'&&typeof input.paused==='boolean'){
        run("INSERT INTO settings VALUES('paused',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",Number(input.paused));
        audit(input.paused?'platform-paused':'platform-resumed');
        return ok;
      }
      return fail(400,'Unknown moderation action.');
    });
  }
  return {overview,act};
}

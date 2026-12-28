import { randomBytes } from 'node:crypto';
import { now, type Driver } from './domain.ts';

type ConsentDriver=Pick<Driver,'run'|'one'|'all'|'tx'>;
const day=86_400_000, pairCooldown=7*day, requestLimit=3, inboxLimit=20;
const publicId=()=>randomBytes(16).toString('base64url');
const validId=(x:unknown):x is string=>typeof x==='string'&&/^[A-Za-z0-9_-]{22}$/.test(x);
const isMemberId=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=1;

export class DmUnavailable extends Error {
 constructor(){super('Conversation not available');this.name='DmUnavailable';}
}
const deny=():never=>{throw new DmUnavailable();};

// Explicit, independent installation only. No HTTP handler or existing schema
// calls this. The relation/account hooks close state in the *same* transaction
// as blocking/suspension so that unblocking cannot resurrect old consent.
export const dmConsentSchema=[
 `CREATE TABLE IF NOT EXISTS dm_request_preferences(
   member INTEGER PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE
 ) STRICT`,
 `CREATE TABLE IF NOT EXISTS dm_direct_pairs(
   id TEXT PRIMARY KEY NOT NULL, a INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
   b INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE, opened INTEGER NOT NULL,
   closed INTEGER NOT NULL DEFAULT 0 CHECK(closed IN (0,1)), CHECK(a<b)
 ) STRICT`,
 `CREATE UNIQUE INDEX IF NOT EXISTS dm_one_active_pair ON dm_direct_pairs(a,b) WHERE closed=0`,
 `CREATE INDEX IF NOT EXISTS dm_active_pairs_b ON dm_direct_pairs(b) WHERE closed=0`,
 `CREATE TABLE IF NOT EXISTS dm_direct_invites(
   id TEXT PRIMARY KEY NOT NULL, sender INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
   recipient INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
   a INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE, b INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
   created INTEGER NOT NULL, expires INTEGER NOT NULL,
   state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','closed')),
   pair TEXT UNIQUE REFERENCES dm_direct_pairs(id) ON DELETE CASCADE,
   CHECK(a<b AND ((a=sender AND b=recipient) OR (b=sender AND a=recipient))),
   CHECK(expires>created), CHECK((state='accepted')=(pair IS NOT NULL))
 ) STRICT`,
 `CREATE UNIQUE INDEX IF NOT EXISTS dm_one_pending_pair ON dm_direct_invites(a,b) WHERE state='pending'`,
 `CREATE INDEX IF NOT EXISTS dm_pending_pairs_b ON dm_direct_invites(b) WHERE state='pending'`,
 `CREATE INDEX IF NOT EXISTS dm_incoming_invites ON dm_direct_invites(recipient,state,created DESC)`,
 `CREATE INDEX IF NOT EXISTS dm_sender_cooldown ON dm_direct_invites(sender,recipient,created DESC)`,
 `CREATE TABLE IF NOT EXISTS dm_request_budgets(
   member INTEGER PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
   day INTEGER NOT NULL, n INTEGER NOT NULL CHECK(n BETWEEN 1 AND 3)
 ) STRICT`,
 `CREATE TRIGGER IF NOT EXISTS dm_block_closes_consent AFTER INSERT ON relations WHEN NEW.kind='block'
   BEGIN
     UPDATE dm_direct_invites SET state='closed'
       WHERE a=min(NEW.member,NEW.target) AND b=max(NEW.member,NEW.target) AND state='pending';
     UPDATE dm_direct_pairs SET closed=1
       WHERE a=min(NEW.member,NEW.target) AND b=max(NEW.member,NEW.target) AND closed=0;
   END`,
 `CREATE TRIGGER IF NOT EXISTS dm_suspension_closes_consent AFTER UPDATE OF suspended ON members WHEN NEW.suspended<>0 AND OLD.suspended=0
   BEGIN
     UPDATE dm_direct_invites SET state='closed' WHERE (a=NEW.id OR b=NEW.id) AND state='pending';
     UPDATE dm_direct_pairs SET closed=1 WHERE (a=NEW.id OR b=NEW.id) AND closed=0;
   END`,
 `CREATE TRIGGER IF NOT EXISTS dm_realm_change_closes_consent AFTER UPDATE OF label ON members WHEN OLD.label<>NEW.label
   BEGIN
     DELETE FROM dm_request_preferences WHERE member=NEW.id;
     UPDATE dm_direct_invites SET state='closed' WHERE (a=NEW.id OR b=NEW.id) AND state='pending';
     UPDATE dm_direct_pairs SET closed=1 WHERE (a=NEW.id OR b=NEW.id) AND closed=0;
   END`,
] as const;

export function createDmConsent(driver:ConsentDriver,{clock=now}:{clock?:()=>number}={}){
 const {run,one,all,tx}=driver;
 const time=()=>{const at=clock();if(!Number.isSafeInteger(at)||at<0||at>Number.MAX_SAFE_INTEGER-day)throw new TypeError('Invalid DM consent clock');return at;};
 const requireActor=(id:number)=>{
  if(!isMemberId(id)||!one('SELECT 1 FROM members WHERE id=? AND suspended=0',id))deny();
 };
 const eligible=(a:number,b:number)=>!!one(`SELECT 1 FROM members x JOIN members y ON x.label=y.label
   WHERE x.id=? AND y.id=? AND x.id<>y.id AND x.suspended=0 AND y.suspended=0
   AND NOT EXISTS (SELECT 1 FROM relations WHERE kind='block' AND ((member=x.id AND target=y.id) OR (member=y.id AND target=x.id)))`,a,b);
 const ownPair=(actor:number,id:string)=>{
  if(!validId(id))deny();
  const row=one('SELECT id,a,b FROM dm_direct_pairs WHERE id=? AND closed=0 AND (a=? OR b=?)',id,actor,actor);
  if(!row||!eligible(row.a,row.b))deny();
  return row;
 };
 const optedIn=(id:number)=>!!one('SELECT 1 FROM dm_request_preferences WHERE member=?',id);
 const ok=()=>({submitted:true as const});
 // Actor is resolved by trusted auth in this realm. Caller must enforce session
 // scope, CSRF, pause controls, and route input allowlists; never trust body.actor.
 return {
  setPreference(actor:number,enabled:boolean){
   if(typeof enabled!=='boolean')deny();
   return tx(()=>{
    requireActor(actor);
    if(enabled)run('INSERT OR IGNORE INTO dm_request_preferences(member) VALUES(?)',actor);
    else{
     run('DELETE FROM dm_request_preferences WHERE member=?',actor);
     run("UPDATE dm_direct_invites SET state='closed' WHERE recipient=? AND state='pending'",actor);
    }
    return {enabled};
   });
  },

  // Generic acknowledgment for all target states including unavailable and
  // declined. No arbitrary content, invite ID, or recipient status in the response.
  request(actor:number,target:number){
   if(!isMemberId(target))deny();
   return tx(()=>{
    requireActor(actor);
    const at=time(), bucket=Math.floor(at/day), [a,b]=actor<target?[actor,target]:[target,actor];
    // Charge attempts, not successful delivery, so a cooperating recipient
    // cannot be used to infer whether an earlier target was eligible.
    const budget=one(`INSERT INTO dm_request_budgets(member,day,n) VALUES(?,?,1)
      ON CONFLICT(member) DO UPDATE SET day=excluded.day,n=CASE WHEN day=excluded.day THEN n+1 ELSE 1 END
      WHERE day<excluded.day OR (day=excluded.day AND n<?) RETURNING n`,actor,bucket,requestLimit);
    if(!budget||actor===target||!eligible(actor,target)||!optedIn(target))return ok();
    if(one('SELECT 1 FROM dm_direct_pairs WHERE a=? AND b=? AND closed=0',a,b)||
       one("SELECT 1 FROM dm_direct_invites WHERE a=? AND b=? AND state='pending' AND expires>?",a,b,at)||
       one('SELECT 1 FROM dm_direct_invites WHERE sender=? AND recipient=? AND created>?',actor,target,at-pairCooldown))return ok();
    run("UPDATE dm_direct_invites SET state='closed' WHERE a=? AND b=? AND state='pending' AND expires<=?",a,b,at);
    run('INSERT INTO dm_direct_invites(id,sender,recipient,a,b,created,expires) VALUES(?,?,?,?,?,?,?)',publicId(),actor,target,a,b,at,at+day);
    return ok();
   });
  },

  revoke(actor:number,target:number){
   if(!isMemberId(target))deny();
   return tx(()=>{
    requireActor(actor);
    run("UPDATE dm_direct_invites SET state='closed' WHERE sender=? AND recipient=? AND state='pending'",actor,target);
    return ok();
   });
  },

  pending(actor:number){
   return tx(()=>{
    requireActor(actor);
    if(!optedIn(actor))return [];
    const at=time();
    return all(`SELECT i.id,i.expires,m.username FROM dm_direct_invites i
      JOIN members m ON m.id=i.sender JOIN members recipient ON recipient.id=i.recipient
      WHERE i.recipient=? AND i.state='pending' AND i.expires>? AND m.suspended=0 AND m.label=recipient.label
      AND NOT EXISTS (SELECT 1 FROM relations WHERE kind='block' AND
        ((member=i.sender AND target=i.recipient) OR (member=i.recipient AND target=i.sender)))
      ORDER BY i.created DESC,i.id ASC LIMIT ?`,actor,at,inboxLimit)
      .map(x=>({id:x.id as string,inviter:x.username as string,expiresAt:x.expires as number}));
   });
  },

  decline(actor:number,id:string){
   if(!validId(id))deny();
   return tx(()=>{
    requireActor(actor);
    const row=one("SELECT sender FROM dm_direct_invites WHERE id=? AND recipient=? AND state='pending' AND expires>?",id,actor,time());
    if(!row||!eligible(actor,row.sender)||!optedIn(actor))deny();
    run("UPDATE dm_direct_invites SET state='closed' WHERE id=?",id);
    return {ok:true as const};
   });
  },

  accept(actor:number,id:string){
   if(!validId(id))deny();
   return tx(()=>{
    requireActor(actor);
    const at=time(), row=one('SELECT sender,a,b,state,expires,pair FROM dm_direct_invites WHERE id=? AND recipient=?',id,actor);
    if(!row||!eligible(actor,row.sender))deny();
    if(row.state==='accepted')return {conversationId:ownPair(actor,row.pair).id as string};
    if(row.state!=='pending'||row.expires<=at||!optedIn(actor))deny();
    const pair=publicId();
    run('INSERT INTO dm_direct_pairs(id,a,b,opened) VALUES(?,?,?,?)',pair,row.a,row.b,at);
    const claimed=one("UPDATE dm_direct_invites SET state='accepted',pair=? WHERE id=? AND state='pending' RETURNING id",pair,id);
    if(!claimed)deny();
    return {conversationId:pair};
   });
  },

  // Opaque IDs alone are not authority. No participant metadata in this primitive.
  conversation(actor:number,id:string){
   return tx(()=>{
    requireActor(actor);
    return {id:ownPair(actor,id).id as string};
   });
  },

  // Lets either party discover a newly accepted conversation without a push
  // event or revealing rejected/outstanding requests to the sender.
  active(actor:number){
   return tx(()=>{
    requireActor(actor);
    return all(`SELECT p.id,peer.username FROM dm_direct_pairs p
      JOIN members self ON self.id=?
      JOIN members peer ON peer.id=CASE WHEN p.a=self.id THEN p.b ELSE p.a END
      WHERE p.closed=0 AND (p.a=self.id OR p.b=self.id) AND peer.suspended=0 AND peer.label=self.label
      AND NOT EXISTS (SELECT 1 FROM relations WHERE kind='block' AND
        ((member=p.a AND target=p.b) OR (member=p.b AND target=p.a)))
      ORDER BY p.opened DESC,p.id ASC LIMIT ?`,actor,inboxLimit)
      .map(x=>({id:x.id as string,peer:x.username as string}));
   });
  },

  leave(actor:number,id:string){
   return tx(()=>{
    requireActor(actor);
    const row=ownPair(actor,id);
    run('UPDATE dm_direct_pairs SET closed=1 WHERE id=?',row.id);
    return {ok:true as const};
   });
  },
 };
}

import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { digest, now, token, type Driver } from './domain.ts';

type EnrollmentDriver = Pick<Driver, 'run' | 'one' | 'all' | 'tx'>;
const minute=60_000, maxInvite=240*minute, maxPending=10*minute, resumeWindow=90_000;
const ownerPattern=/^[A-Za-z0-9_-]{3,96}$/;
const secretPattern=/^[A-Za-z0-9_-]{43}$/;
const idPattern=/^[A-Za-z0-9_-]{22}$/;
const usernamePattern=/^[a-z0-9][a-z0-9_-]{2,27}$/;
const pairingPattern=/^[0-9]{8}$/;
const scopedDigest=(scope:'invite'|'pending', value:string)=>digest('dotsonly/beta/v1/'+scope+'\0'+value);
const opaque=(x:unknown,p:RegExp):x is string=>typeof x==='string'&&p.test(x);

export class EnrollmentUnavailable extends Error {
 constructor(){super('Enrollment is not available');this.name='EnrollmentUnavailable';}
}
const deny=():never=>{throw new EnrollmentUnavailable();};

type InviteState='active'|'pending'|'approved'|'used'|'revoked'|'expired';
type InviteSummary={inviteId:string,state:InviteState,createdAt:number,expiresAt:number};

// Additive alpha tables. Installed only where beta enrollment is enabled.
export const betaEnrollmentSchema=[
 `CREATE TABLE IF NOT EXISTS beta_enrollments(
    digest TEXT PRIMARY KEY, invite_id TEXT UNIQUE NOT NULL, owner_ref TEXT NOT NULL, created INTEGER NOT NULL,
    expires INTEGER NOT NULL, revoked INTEGER, consumed INTEGER, member_id INTEGER UNIQUE,
    CHECK(expires>created), CHECK(revoked IS NULL OR consumed IS NULL),
    CHECK(member_id IS NULL OR consumed IS NOT NULL)
 ) STRICT`,
 `CREATE TABLE IF NOT EXISTS beta_pending(
    digest TEXT PRIMARY KEY, invite_digest TEXT NOT NULL REFERENCES beta_enrollments(digest) ON DELETE CASCADE,
    pairing_digest TEXT NOT NULL, username TEXT NOT NULL, created INTEGER NOT NULL,
    expires INTEGER NOT NULL, approved INTEGER, resume_until INTEGER, CHECK(expires>created)
 ) STRICT`,
 'CREATE INDEX IF NOT EXISTS beta_enrollment_owner ON beta_enrollments(owner_ref,expires)',
 'CREATE INDEX IF NOT EXISTS beta_pending_invite ON beta_pending(invite_digest,expires)',
 'CREATE INDEX IF NOT EXISTS beta_pending_pairing ON beta_pending(pairing_digest,expires)',
] as const;

export function createBetaEnrollment(driver:EnrollmentDriver, opts:{pairingKey:Uint8Array,clock?:()=>number}){
 if(!(opts.pairingKey instanceof Uint8Array)||opts.pairingKey.length!==32)throw new TypeError('Expected a dedicated 32-byte enrollment pairing key');
 const key=Buffer.from(opts.pairingKey), clock=opts.clock??now;
 const {run,one,tx}=driver;
 const pairDigest=(owner:string,code:string)=>createHmac('sha256',key).update('dotsonly/beta/v1/pairing\0'+owner+'\0'+code).digest('hex');
 const stamp=()=>{const n=clock();if(!Number.isSafeInteger(n)||n<0||n>Number.MAX_SAFE_INTEGER-maxInvite)throw new TypeError('Invalid enrollment clock');return n;};
 const statusQuery=`SELECT i.invite_id,i.created,i.expires,i.revoked,i.consumed,
   EXISTS (SELECT 1 FROM beta_pending p WHERE p.invite_digest=i.digest AND p.expires>? AND p.approved IS NOT NULL) approved,
   EXISTS (SELECT 1 FROM beta_pending p WHERE p.invite_digest=i.digest AND p.expires>?) pending
   FROM beta_enrollments i WHERE i.owner_ref=?`;
 const statusFrom=(at:number,row:any):InviteSummary=>({
  inviteId:row.invite_id, createdAt:row.created, expiresAt:row.expires,
  state:row.consumed!==null?'used':row.revoked!==null?'revoked':row.expires<=at?'expired':row.approved?'approved':row.pending?'pending':'active',
 });

 return {
  // ownerRef comes from verified, authorized operator context, never the join form.
  issue(ownerRef:string,lifetime=maxInvite){
   if(!opaque(ownerRef,ownerPattern)||!Number.isSafeInteger(lifetime)||lifetime<minute||lifetime>maxInvite)deny();
   return tx(()=>{
    const at=stamp(), expiresAt=at+lifetime;
    const active=one('SELECT COUNT(*) n FROM beta_enrollments WHERE owner_ref=? AND expires>? AND revoked IS NULL AND consumed IS NULL',ownerRef,at);
    if(active.n>=8)deny();
    const invite=token(), inviteId=randomBytes(16).toString('base64url');
    run('INSERT INTO beta_enrollments(digest,invite_id,owner_ref,created,expires) VALUES(?,?,?,?,?)',
      scopedDigest('invite',invite),inviteId,ownerRef,at,expiresAt);
    return {inviteId,invite,expiresAt};
   });
  },

  // Owner-scoped summaries deliberately omit owner refs, links, pending browser
  // proofs, pairing codes, usernames, digests and internal member IDs.
  status(ownerRef:string,inviteId:string){
   if(!opaque(ownerRef,ownerPattern)||!opaque(inviteId,idPattern))deny();
   const at=stamp(), row=one(statusQuery+' AND i.invite_id=?',at,at,ownerRef,inviteId);
   if(!row)deny();
   return statusFrom(at,row);
  },
  list(ownerRef:string,limit=20){
   if(!opaque(ownerRef,ownerPattern)||!Number.isSafeInteger(limit)||limit<1||limit>100)deny();
   const at=stamp();
   return driver.all(statusQuery+' ORDER BY i.created DESC,i.invite_id ASC LIMIT ?',at,at,ownerRef,limit).map(row=>statusFrom(at,row));
  },

  // Router must supply the returned proof only to this browser, in a secure cookie.
  // The code is for the verified owner to compare, never a bearer credential.
  begin(invite:string,username:string){
   if(!opaque(invite,secretPattern)||!opaque(username,usernamePattern))deny();
   return tx(()=>{
    const at=stamp(), sum=scopedDigest('invite',invite);
    const row=one('SELECT owner_ref,expires FROM beta_enrollments WHERE digest=? AND expires>? AND revoked IS NULL AND consumed IS NULL',sum,at);
    if(!row)deny();
    const count=one('SELECT COUNT(*) n FROM beta_pending WHERE invite_digest=?',sum);
    if(count.n>=12)deny();
    let pairingCode='',pairingDigest='';
    for(let i=0;i<4;i++){
     pairingCode=String(randomInt(100_000_000)).padStart(8,'0');
     pairingDigest=pairDigest(row.owner_ref,pairingCode);
     if(!one('SELECT 1 FROM beta_pending WHERE pairing_digest=? AND expires>?',pairingDigest,at))break;
     pairingCode='';
    }
    if(!pairingCode)deny();
    const pendingProof=token(),expiresAt=Math.min(row.expires,at+maxPending);
    run('INSERT INTO beta_pending(digest,invite_digest,pairing_digest,username,created,expires) VALUES(?,?,?,?,?,?)',
      scopedDigest('pending',pendingProof),sum,pairingDigest,username,at,expiresAt);
    return {pendingProof,pairingCode,expiresAt};
   });
  },

  // Never expose this function to an unauthenticated route. ownerRef must be
  // derived from a verified owner or an operator's verified-owner record.
  approve(ownerRef:string,pairingCode:string,inviteId?:string,verify?:(x:{ownerRef:string,inviteId:string,username:string})=>void){
   if(!opaque(ownerRef,ownerPattern)||!opaque(pairingCode,pairingPattern)||inviteId!==undefined&&!opaque(inviteId,idPattern))deny();
   return tx(()=>{
    const at=stamp();
    const row=one(`SELECT p.digest,p.invite_digest,p.approved,p.expires,p.username,i.invite_id FROM beta_pending p JOIN beta_enrollments i ON i.digest=p.invite_digest
      WHERE p.pairing_digest=? AND p.expires>? AND i.owner_ref=? AND i.expires>? AND i.revoked IS NULL AND i.consumed IS NULL`,
      pairDigest(ownerRef,pairingCode),at,ownerRef,at);
    if(!row||inviteId!==undefined&&row.invite_id!==inviteId)deny();
    verify?.({ownerRef,inviteId:row.invite_id,username:row.username});
    const result={approved:true as const,inviteId:row.invite_id as string,expiresAt:row.expires as number};
    if(row.approved!==null)return result;
    if(one('SELECT 1 FROM beta_pending WHERE invite_digest=? AND approved IS NOT NULL AND expires>?',row.invite_digest,at))deny();
    run('UPDATE beta_pending SET approved=? WHERE digest=?',at,row.digest);
    return result;
   });
  },

  // Internal routing only, with possession of the browser proof. The opaque
  // inviteId identifies the verified recovery mapping; do not expose it here to clients.
  pendingStatus(pendingProof:string){
   if(!opaque(pendingProof,secretPattern))deny();
   const at=stamp(), row=one(`SELECT p.approved,p.expires,p.resume_until,i.consumed,i.invite_id FROM beta_pending p
    JOIN beta_enrollments i ON i.digest=p.invite_digest WHERE p.digest=? AND p.expires>? AND i.expires>? AND i.revoked IS NULL`,
    scopedDigest('pending',pendingProof),at,at);
   if(!row)deny();
   if(row.consumed!==null){
    if(row.resume_until===null||row.resume_until<=at)deny();
    return {state:'resumable' as const,expiresAt:row.resume_until as number,inviteId:row.invite_id as string};
   }
   return {state:(row.approved===null?'pending':'approved') as 'pending'|'approved',expiresAt:row.expires as number,inviteId:row.invite_id as string};
  },

  // claimMember must perform only synchronous DB work on this same driver:
  // its writes and the claim should commit together or not at all. Recovery
  // callers must separately verify owner authorization and the exact existing
  // member; recovery spends the link without creating another member binding.
  consume<T>(pendingProof:string,claimMember:(x:Readonly<{inviteId:string,ownerRef:string,username:string,claimedAt:number}>)=>{memberId:number,value:T}, options:{allowResume?:true,recovery?:true}={}){
   if(options.recovery===true&&options.allowResume===true)throw new TypeError('Recovery does not allow enrollment resume');
   if(!opaque(pendingProof,secretPattern))deny();
   return tx(()=>{
    const at=stamp(), proof=scopedDigest('pending',pendingProof);
    const row=one(`SELECT p.username,p.invite_digest,p.expires,i.invite_id,i.owner_ref FROM beta_pending p JOIN beta_enrollments i ON i.digest=p.invite_digest
      WHERE p.digest=? AND p.approved IS NOT NULL AND p.expires>? AND i.expires>? AND i.revoked IS NULL AND i.consumed IS NULL`,
      proof,at,at);
    if(!row)deny();
    const claim=one(`UPDATE beta_enrollments SET consumed=? WHERE digest=? AND expires>? AND consumed IS NULL AND revoked IS NULL RETURNING digest`,
      at,row.invite_digest,at);
    if(!claim)deny();
    const result=claimMember(Object.freeze({inviteId:row.invite_id,ownerRef:row.owner_ref,username:row.username,claimedAt:at}));
    if(!Number.isSafeInteger(result?.memberId)||result.memberId<1)throw new TypeError('Expected a synchronous member result');
    if(options.recovery!==true)run('UPDATE beta_enrollments SET member_id=? WHERE digest=?',result.memberId,row.invite_digest);
    if(options.allowResume===true){
     run('DELETE FROM beta_pending WHERE invite_digest=? AND digest<>?',row.invite_digest,proof);
     run('UPDATE beta_pending SET resume_until=? WHERE digest=?',Math.min(at+resumeWindow,row.expires),proof);
    }else run('DELETE FROM beta_pending WHERE invite_digest=?',row.invite_digest);
    return result.value;
   });
  },

  // Optional one retry after a lost enrollment response. Leave disabled until
  // the trusted router can prove this is the same first-party browser, recheck
  // current consent/member suspension, and revoke the original bootstrap
  // session inside rotateSession before issuing a replacement. Never run this
  // path for account recovery, a new browser, or an already signed-in browser.
  // A second lost response needs ordinary verified-owner recovery, not replay.
  resume<T>(pendingProof:string,rotateSession:(x:Readonly<{inviteId:string,ownerRef:string,memberId:number,claimedAt:number}>)=>{value:T}){
   if(!opaque(pendingProof,secretPattern))deny();
   return tx(()=>{
    const at=stamp(), proof=scopedDigest('pending',pendingProof);
    const row=one(`SELECT i.invite_id,i.owner_ref,i.member_id,i.consumed FROM beta_pending p
      JOIN beta_enrollments i ON i.digest=p.invite_digest WHERE p.digest=? AND p.resume_until>? AND p.expires>?
      AND p.approved IS NOT NULL AND i.expires>? AND i.consumed IS NOT NULL AND i.member_id IS NOT NULL AND i.revoked IS NULL`,proof,at,at,at);
    if(!row)deny();
    run('DELETE FROM beta_pending WHERE digest=?',proof);
    const result=rotateSession(Object.freeze({inviteId:row.invite_id,ownerRef:row.owner_ref,memberId:row.member_id,claimedAt:row.consumed}));
    if(!result||typeof result!=='object'||!Object.hasOwn(result,'value'))throw new TypeError('Expected synchronous session rotation');
    return result.value;
   });
  },

  // Stops unspent links and approved pending attempts; it does not revoke an
  // existing account or issue recovery credentials. Those are later slices.
  revoke(ownerRef:string,inviteId:string){
   if(!opaque(ownerRef,ownerPattern)||!opaque(inviteId,idPattern))deny();
   return tx(()=>{
    const at=stamp();
    const row=one(`UPDATE beta_enrollments SET revoked=? WHERE invite_id=? AND owner_ref=? AND expires>? AND consumed IS NULL AND revoked IS NULL RETURNING digest`,
      at,inviteId,ownerRef,at);
    if(!row)deny();
    run('DELETE FROM beta_pending WHERE invite_digest=?',row.digest);
    return {revoked:true as const};
   });
  },
 };
}

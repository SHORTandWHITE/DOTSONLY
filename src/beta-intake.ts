import { randomBytes } from 'node:crypto';
import { now, type Driver } from './domain.ts';

type IntakeDriver=Pick<Driver,'run'|'one'|'tx'>;
const hardMaxSeats=10, hour=3_600_000, inviteWindow=4*hour, consentWindow=24*hour;
const refPattern=/^[A-Za-z0-9_-]{22,64}$/;
const idPattern=/^[A-Za-z0-9_-]{22}$/;
const handlePattern=/^[a-z0-9][a-z0-9_-]{2,27}$/;
const versionPattern=/^[a-z0-9][a-z0-9._-]{0,31}$/;
const matches=(x:unknown,re:RegExp):x is string=>typeof x==='string'&&re.test(x);
type GrantInput={ownerRef:string,handle:string,consentVersion:string,consentedAt:number};
type BoundAttempt={ownerRef:string,inviteId:string,handle:string};

export class BetaIntakeUnavailable extends Error {
 constructor(){super('Owner intake is not available');this.name='BetaIntakeUnavailable';}
}
const deny=():never=>{throw new BetaIntakeUnavailable();};

// Explicit installation only. No HTTP route, server, or existing deployment
// calls this module. IDs here are correlation metadata, not bearer credentials.
export const betaIntakeSchema=[
 `CREATE TABLE IF NOT EXISTS beta_intake_grants(
   grant_id TEXT PRIMARY KEY NOT NULL, owner_ref TEXT NOT NULL, handle TEXT NOT NULL,
   consent_version TEXT NOT NULL, consented_at INTEGER NOT NULL, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
   invite_id TEXT UNIQUE, state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','claimed','revoked','expired')),
   closed_at INTEGER,
   CHECK(consented_at<=issued_at AND issued_at<expires_at),
   CHECK((closed_at IS NULL)=(state='active')),
   CHECK(state<>'claimed' OR invite_id IS NOT NULL)
 ) STRICT`,
 "CREATE UNIQUE INDEX IF NOT EXISTS beta_intake_owner_seat ON beta_intake_grants(owner_ref) WHERE state IN ('active','claimed')",
 "CREATE UNIQUE INDEX IF NOT EXISTS beta_intake_handle_seat ON beta_intake_grants(handle) WHERE state IN ('active','claimed')",
 "CREATE INDEX IF NOT EXISTS beta_intake_expiry ON beta_intake_grants(expires_at) WHERE state='active'",
] as const;

const fields='grant_id,handle,consent_version,consented_at,issued_at,expires_at';
const summarize=(row:any)=>Object.freeze({
 grantId:row.grant_id as string, handle:row.handle as string,
 consentVersion:row.consent_version as string, consentedAt:row.consented_at as number,
 issuedAt:row.issued_at as number, expiresAt:row.expires_at as number,
});

export function createBetaIntake(driver:IntakeDriver, options:{enabled?:boolean,seatCap?:number,clock?:()=>number}={}){
 const {run,one,tx}=driver, clock=options.clock??now, seatCap=options.seatCap??hardMaxSeats, enabled=options.enabled===true;
 if(!Number.isSafeInteger(seatCap)||seatCap<1||seatCap>hardMaxSeats)throw new TypeError('Invalid beta intake seat cap');
 const stamp=()=>{
   if(!enabled)deny();
   const at=clock();
   if(!Number.isSafeInteger(at)||at<0||at>Number.MAX_SAFE_INTEGER-inviteWindow)throw new TypeError('Invalid beta intake clock');
   return at;
 };
 const validateHandle=(handle:unknown)=>matches(handle,handlePattern)&&handle!=='loo-alpha';
 const validateAttempt=(input:BoundAttempt)=>{
   if(!input||!matches(input.ownerRef,refPattern)||!matches(input.inviteId,idPattern)||!validateHandle(input.handle))deny();
 };

 return {
  // The operator must first independently verify this opaque owner reference
  // and their consent. Neither an ownerRef nor a handle proves identity.
  grant(input:GrantInput){
   const at=stamp();
   if(!input||!matches(input.ownerRef,refPattern)||!validateHandle(input.handle)||!matches(input.consentVersion,versionPattern)||
      !Number.isSafeInteger(input.consentedAt)||input.consentedAt<0||input.consentedAt>at||at-input.consentedAt>consentWindow)deny();
   return tx(()=>{
    run("UPDATE beta_intake_grants SET state='expired',closed_at=expires_at WHERE state='active' AND expires_at<=?",at);
    if(one("SELECT COUNT(*) n FROM beta_intake_grants WHERE state IN ('active','claimed')").n>=seatCap||
       one("SELECT 1 FROM beta_intake_grants WHERE state IN ('active','claimed') AND (owner_ref=? OR handle=?)",input.ownerRef,input.handle)||
       one('SELECT 1 FROM members WHERE username=?',input.handle))deny();
    const id=randomBytes(16).toString('base64url');
    const row=one(`INSERT INTO beta_intake_grants(grant_id,owner_ref,handle,consent_version,consented_at,issued_at,expires_at)
      VALUES(?,?,?,?,?,?,?) RETURNING ${fields}`,id,input.ownerRef,input.handle,input.consentVersion,input.consentedAt,at,at+inviteWindow);
    return summarize(row);
   });
  },
  // Caller gets inviteId from an authorized issuance, never from an invitee
  // submission. Retrying the same binding is safe; rebinding is not allowed.
  bindInvite(input:{grantId:string,ownerRef:string,inviteId:string}){
   const at=stamp();
   if(!input||!matches(input.grantId,idPattern)||!matches(input.ownerRef,refPattern)||!matches(input.inviteId,idPattern))deny();
   const row=one(`UPDATE beta_intake_grants SET invite_id=? WHERE grant_id=? AND owner_ref=? AND state='active' AND expires_at>?
     AND (invite_id IS NULL OR invite_id=?)
     AND NOT EXISTS(SELECT 1 FROM beta_intake_grants other WHERE other.invite_id=? AND other.grant_id<>?)
     RETURNING ${fields}`,input.inviteId,input.grantId,input.ownerRef,at,input.inviteId,input.inviteId,input.grantId);
   if(!row)deny();
   return summarize(row);
  },
  // Check this exact approved handle before owner pairing approval and again
  // before enrollment. An allowlist check does not approve a pending browser.
  authorize(input:BoundAttempt){
   const at=stamp();validateAttempt(input);
   const row=one(`SELECT ${fields} FROM beta_intake_grants WHERE owner_ref=? AND invite_id=? AND handle=? AND state='active' AND expires_at>?`,
     input.ownerRef,input.inviteId,input.handle,at);
   if(!row)deny();
   return summarize(row);
  },
  // Call inside the SAME trusted database transaction that spends the already
  // approved invite and creates its member, so a failed enrollment rolls back
  // the grant claim too. Single statement makes a grant itself single-use.
  claim(input:BoundAttempt){
   const at=stamp();validateAttempt(input);
   const row=one(`UPDATE beta_intake_grants SET state='claimed',closed_at=?
     WHERE owner_ref=? AND invite_id=? AND handle=? AND state='active' AND expires_at>? RETURNING ${fields}`,
     at,input.ownerRef,input.inviteId,input.handle,at);
   if(!row)deny();
   return summarize(row);
  },
  // Revoking an unspent grant immediately blocks all future checks/claims.
  // Already enrolled members require independent member suspension or removal.
  revoke(input:{grantId:string,ownerRef:string}){
   const at=stamp();
   if(!input||!matches(input.grantId,idPattern)||!matches(input.ownerRef,refPattern))deny();
   const row=one(`UPDATE beta_intake_grants SET state='revoked',closed_at=?
     WHERE grant_id=? AND owner_ref=? AND state='active' AND expires_at>? RETURNING grant_id`,
     at,input.grantId,input.ownerRef,at);
   if(!row)deny();
   return {revoked:true as const};
  },
 };
}

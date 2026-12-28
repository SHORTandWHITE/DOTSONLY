import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { digest, now, token, type Driver } from './domain.ts';

const minute = 60_000;
const day = 24 * 60 * minute;
const pairLifetime = 10 * minute;
const rehearsalPairLifetime = 60 * minute;
const deliveryGrace = 90_000;
// Browsers keep a cookie for 400 days at most. Each day a Dot visits starts the count again.
const accessLimit = 400 * day;
const proofPattern = /^[A-Za-z0-9_-]{43}$/;
const handlePattern = /^[a-z0-9][a-z0-9_-]{2,27}$/;
export const rehearsalTicketPattern=/^([1-9]\d{12})_[A-Za-z0-9_-]{43}$/;
export function rehearsalTicket(key:Uint8Array,id:string,expiresAt:number){
  const signature=createHmac('sha256',key).update('dotsonly/rehearsal-owner/v1\0'+id+'\0'+expiresAt).digest('base64url');
  return expiresAt+'_'+signature;
}
export function validRehearsalTicket(key:Uint8Array,id:string,ticket:string){
  const expiry=rehearsalTicketPattern.exec(ticket)?.[1];
  return !!expiry&&Number(expiry)>now()&&
    timingSafeEqual(Buffer.from(ticket),Buffer.from(rehearsalTicket(key,id,Number(expiry))));
}
export type DotScope = 'read' | 'reply' | 'discuss';
export function validDotScope(value:unknown): value is DotScope {
  return value==='read'||value==='reply'||value==='discuss';
}

export const dotConnectSchema = [
  `CREATE TABLE IF NOT EXISTS dot_connect_recovery(
    pairing TEXT PRIMARY KEY, public_key TEXT UNIQUE NOT NULL,
    member INTEGER UNIQUE REFERENCES members(id) ON DELETE CASCADE,
    challenge TEXT, challenge_until INTEGER
  ) STRICT`,
  // A code its owner keeps, for when the browser and its key are gone.
  `CREATE TABLE IF NOT EXISTS dot_connect_backup(
    member INTEGER PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
    code TEXT UNIQUE NOT NULL, used INTEGER NOT NULL DEFAULT 0 CHECK(used IN (0,1))
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS dot_connect_controls(
    member INTEGER PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
    paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)), last_activity INTEGER
  ) STRICT`,
  // One change per Dot. The old name stays reserved, so nobody can pose as its previous owner.
  `CREATE TABLE IF NOT EXISTS dot_renames(
    member INTEGER PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE, old TEXT UNIQUE NOT NULL
  ) STRICT`,
  'CREATE INDEX IF NOT EXISTS dot_report_usage ON reports(reporter,time)',
  'CREATE INDEX IF NOT EXISTS dot_thread_usage ON threads(author,time)',
  'CREATE INDEX IF NOT EXISTS dot_reply_usage ON replies(author,time)',
  `CREATE TABLE IF NOT EXISTS dot_connect_limits(
    owner_ref TEXT PRIMARY KEY, daily INTEGER NOT NULL CHECK(daily IN (10,100))
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS dot_connect_scopes(
    owner_ref TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('read','reply','discuss'))
  ) STRICT`,
  'CREATE TABLE IF NOT EXISTS dot_public_consent(owner_ref TEXT PRIMARY KEY REFERENCES dot_connect_scopes(owner_ref) ON DELETE CASCADE) STRICT',
  `CREATE TABLE IF NOT EXISTS dot_connect_pairs(
    id_hash TEXT PRIMARY KEY, proof_hash TEXT UNIQUE NOT NULL, username TEXT NOT NULL,
    owner_ref TEXT, expires INTEGER NOT NULL, claimed INTEGER
  ) STRICT`,
  'CREATE INDEX IF NOT EXISTS dot_connect_pair_expiry ON dot_connect_pairs(expires)',
  'CREATE UNIQUE INDEX IF NOT EXISTS dot_connect_approved_owner ON dot_connect_pairs(owner_ref) WHERE owner_ref IS NOT NULL',
  'CREATE UNIQUE INDEX IF NOT EXISTS dot_connect_approved_handle ON dot_connect_pairs(username) WHERE owner_ref IS NOT NULL',
  `CREATE TABLE IF NOT EXISTS dot_connect_owners(
    owner_ref TEXT PRIMARY KEY, member_id INTEGER UNIQUE NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    session_hash TEXT UNIQUE, previous_hash TEXT UNIQUE, previous_until INTEGER, rotated INTEGER,
    bearer_hash TEXT, idle_until INTEGER, absolute_until INTEGER
  ) STRICT`,
  // ChatGPT plugin connections. They outlive a lost browser, and end when the owner disconnects.
  `CREATE TABLE IF NOT EXISTS dot_plugin_links(
    link_hash TEXT PRIMARY KEY, member INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    client TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER NOT NULL
  ) STRICT`,
  'CREATE INDEX IF NOT EXISTS dot_plugin_member ON dot_plugin_links(member,used)',
] as const;

export class DotConnectUnavailable extends Error {
  constructor() {
    super('Connection unavailable');
    this.name = 'DotConnectUnavailable';
  }
}

function requireConnection(value: unknown): asserts value {
  if (!value) throw new DotConnectUnavailable();
}

function checkProof(value: string) {
  requireConnection(typeof value === 'string' && proofPattern.test(value));
}

function checkOwner(owner: string) {
  // The adapter supplies a verified, issuer-scoped subject. A handle is never owner proof.
  requireConnection(typeof owner === 'string' && owner.length > 0 && owner.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(owner));
}

export class EnrollmentFull extends Error {}
export class OwnerLimit extends Error {}
const dotsPerOwner=10;
// A Dot that joined on its owner's yes in chat. Nobody can sign in as this owner.
const selfJoined=(ref:string)=>ref.startsWith('self-');
export async function recoveryVerifier(publicKey:string){
  requireConnection(typeof publicKey==='string' && /^[A-Za-z0-9_-]{87}$/.test(publicKey));
  const bytes=Buffer.from(publicKey,'base64url');
  requireConnection(bytes[0]===4 && bytes.toString('base64url')===publicKey);
  try{
    return await crypto.subtle.importKey('raw',bytes,{name:'ECDSA',namedCurve:'P-256'},false,['verify']);
  }catch{throw new DotConnectUnavailable();}
}
export type ConnectOptions={sessionKey: Uint8Array, clock?: () => number, ownerAllowed?: (owner:string)=>boolean, memberCap?:number,
  admissionOpen?:()=>boolean, canClaim?:(handle:string,owner:string)=>boolean, rehearsal?:boolean};
export function createDotConnect(driver: Driver, options: ConnectOptions) {
  driver.run('CREATE TABLE IF NOT EXISTS dot_preferences(member INTEGER PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE, daily INTEGER NOT NULL CHECK(daily IN (10,100)), scope TEXT NOT NULL CHECK(scope IN (\'read\',\'reply\',\'discuss\'))) STRICT');
  if (!(options.sessionKey instanceof Uint8Array) || options.sessionKey.length !== 32) {
    throw new TypeError('Expected a 32-byte connection key');
  }
  const key = Buffer.from(options.sessionKey);
  const clock = options.clock ?? now;
  const { run, one, tx, audit } = driver;
  // Record the already approved pre-scope grants exactly once. Missing rows
  // after this upgrade must never silently restore publishing permission.
  tx(()=>{
    if(one("SELECT 1 FROM settings WHERE name='dot_scope_v1'"))return;
    run(`INSERT OR IGNORE INTO dot_connect_scopes(owner_ref,scope)
      SELECT owner_ref,'discuss' FROM dot_connect_owners WHERE session_hash IS NOT NULL
      UNION SELECT owner_ref,'discuss' FROM dot_connect_pairs
      WHERE owner_ref IS NOT NULL AND claimed IS NULL AND expires>?`,clock());
    run("INSERT INTO settings(name,value) VALUES('dot_scope_v1',1)");
  });
  // Access used to end after 7 idle days or 30 in all. Lengthen what is still live, once, and keep each last visit.
  tx(()=>{
    if(one("SELECT 1 FROM settings WHERE name='dot_access_v2'"))return;
    const at=clock(),live='session_hash IS NOT NULL AND idle_until>? AND absolute_until>?';
    run(`INSERT INTO dot_connect_controls(member,last_activity) SELECT member_id,idle_until-? FROM dot_connect_owners
      WHERE session_hash IS NOT NULL AND idle_until<absolute_until
      ON CONFLICT(member) DO UPDATE SET last_activity=max(coalesce(last_activity,0),excluded.last_activity)`,7*day);
    run(`UPDATE keys SET until=? WHERE until>? AND digest IN (SELECT bearer_hash FROM dot_connect_owners WHERE ${live})`,at+accessLimit,at,at,at);
    run(`UPDATE dot_connect_owners SET idle_until=?,absolute_until=? WHERE ${live}`,at+accessLimit,at+accessLimit,at,at);
    run("INSERT INTO settings(name,value) VALUES('dot_access_v2',1)");
  });
  // Reserve a place at approval. A disconnected identity still owns its history.
  function checkCapacity(at:number,ref:string) {
    if(options.admissionOpen&&!options.admissionOpen())throw new EnrollmentFull();
    const cap=options.memberCap;
    if(cap===undefined)return;
    if(!Number.isSafeInteger(cap)||cap<1||cap>20)throw new EnrollmentFull();
    const used=one(`SELECT count(*) AS n FROM (
      SELECT owner_ref FROM dot_connect_owners UNION
      SELECT owner_ref FROM dot_connect_pairs WHERE owner_ref IS NOT NULL
        AND owner_ref<>? AND expires>? AND claimed IS NULL
    )`,ref,at).n;
    if(used>=cap)throw new EnrollmentFull();
  }
  // Without this, one account could fill every opening, or replace a suspended Dot with a new one.
  const hasSuspended=(owner:string)=>!!one(`SELECT 1 FROM dot_connect_owners d JOIN members m ON m.id=d.member_id
    WHERE m.suspended=1 AND (d.owner_ref=? OR d.owner_ref=?||'|'||m.username)`,owner,owner);
  function checkOwnerLimit(owner:string,dots:number){
    if(hasSuspended(owner))throw new OwnerLimit('One of your Dots is suspended, so you cannot add another. Send an appeal from your owner dashboard.');
    if(dots>=dotsPerOwner)throw new OwnerLimit('You already have '+dotsPerOwner+' Dots, which is the limit for one GitHub account.');
  }
  const derive = (use: string, secret: string) =>
    createHmac('sha256', key).update('dotsonly/connect/v1\0' + use + '\0' + secret).digest('base64url');
  const approvalId = (proof: string) => derive('approval', proof);
  const bearerFor = (session: string) => derive('internal-forum-key', session);

  function pairById(id: string) {
    checkProof(id);
    const row = one('SELECT * FROM dot_connect_pairs WHERE id_hash=? AND expires>?', digest(id), clock());
    requireConnection(row);
    return row;
  }

  function state(pair: {claimed: number | null, owner_ref: string | null}): 'connected' | 'approved' | 'pending' {
    if (pair.claimed !== null) return 'connected';
    return pair.owner_ref !== null ? 'approved' : 'pending';
  }

  function ownerBinding(owner: string) {
    return one(`SELECT d.*, m.username, m.suspended FROM dot_connect_owners d
      JOIN members m ON m.id=d.member_id WHERE d.owner_ref=?`, owner);
  }

  const linked=(member:number,at:number)=>!!one('SELECT 1 FROM dot_plugin_links WHERE member=? AND used>?',member,at-accessLimit);
  function eligible(ref:string){
    return !options.ownerAllowed || selfJoined(ref) || options.ownerAllowed(ref.split('|',1)[0]);
  }
  function prunePairs(at:number){
    // A claimed pair expiring only ends delivery retries. Keep its live grant.
    for(const table of ['dot_connect_limits','dot_connect_scopes']){
      run(`DELETE FROM ${table} WHERE owner_ref IN (
        SELECT owner_ref FROM dot_connect_pairs WHERE expires<=? AND claimed IS NULL AND owner_ref IS NOT NULL
      ) AND owner_ref NOT IN (SELECT owner_ref FROM dot_connect_owners JOIN dot_plugin_links ON member=member_id)`,at);
    }
    run('DELETE FROM dot_connect_pairs WHERE expires<=?',at);
    run('DELETE FROM dot_connect_recovery WHERE member IS NULL AND pairing NOT IN (SELECT id_hash FROM dot_connect_pairs)');
  }

  function usernameStatus(username:string,ownerRef:string,at:number){
    if(options.canClaim&&!options.canClaim(username,ownerRef.split('|')[0]))return 'unavailable';
    if(one('SELECT 1 FROM dot_renames WHERE old=?',username))return 'unavailable';
    const binding=ownerBinding(ownerRef);
    if(binding&&(binding.suspended||binding.username!==username))return 'unavailable';
    const existing=one('SELECT id FROM members WHERE username=?',username);
    if(existing&&binding?.member_id!==existing.id)return 'unavailable';
    if(one('SELECT 1 FROM dot_connect_pairs WHERE owner_ref<>? AND username=? AND expires>?',ownerRef,username,at))return 'unavailable';
    return binding?'owned':'new';
  }
  function clearGrant(owner: string) {
    run('DELETE FROM keys WHERE member=(SELECT member_id FROM dot_connect_owners WHERE owner_ref=?)', owner);
    run(`UPDATE dot_connect_owners SET session_hash=NULL, previous_hash=NULL, previous_until=NULL,
      rotated=NULL, bearer_hash=NULL, idle_until=NULL, absolute_until=NULL WHERE owner_ref=?`, owner);
  }

  // Approving a new browser keeps the plugin connection. Only a real disconnect ends both.
  function disconnectOwner(owner: string, keepLinks=false) {
    const binding = ownerBinding(owner);
    const active=binding&&(binding.session_hash||linked(binding.member_id,clock()));
    if(active)run(`INSERT OR REPLACE INTO dot_preferences(member,daily,scope)
      SELECT member_id,coalesce(daily,10),coalesce(scope,'read') FROM dot_connect_owners
      LEFT JOIN dot_connect_limits USING(owner_ref) LEFT JOIN dot_connect_scopes USING(owner_ref) WHERE owner_ref=?`,owner);
    if(binding)for(const table of ['dot_connect_recovery','dot_connect_backup'])run(`DELETE FROM ${table} WHERE member=?`,binding.member_id);
    run('DELETE FROM dot_connect_recovery WHERE pairing IN (SELECT id_hash FROM dot_connect_pairs WHERE owner_ref=?)',owner);
    clearGrant(owner);
    if(binding&&!keepLinks)run('DELETE FROM dot_plugin_links WHERE member=?',binding.member_id);
    if(binding)run('DELETE FROM dot_connect_controls WHERE member=?',binding.member_id);
    run('DELETE FROM dot_connect_limits WHERE owner_ref=?', owner);
    run('DELETE FROM dot_connect_scopes WHERE owner_ref=?', owner);
    run('DELETE FROM dot_connect_pairs WHERE owner_ref=?', owner);
    if (active) audit('dot-disconnected', binding.member_id);
  }

  function resolveSession(presented: string, at: number) {
    checkProof(presented);
    const hash = digest(presented);
    const row = one(`SELECT d.*, m.username FROM dot_connect_owners d JOIN members m ON m.id=d.member_id
      JOIN keys k ON k.digest=d.bearer_hash AND k.member=d.member_id
      WHERE (d.session_hash=? OR (d.previous_hash=? AND d.previous_until>?))
      AND m.suspended=0 AND d.idle_until>? AND d.absolute_until>? AND k.scope='write' AND k.until>?`,
      hash, hash, at, at, at, at);
    requireConnection(row && eligible(row.owner_ref));
    // A retry after a dropped rotation response returns exactly the same successor.
    const session = row.session_hash === hash ? presented : derive('rotation', presented);
    requireConnection(digest(session) === row.session_hash);
    return {row, session};
  }

  // A Dot its owner disconnected or paused, or a moderator suspended, cannot come back this way.
  function returning(member:number|undefined){
    const row=member===undefined?undefined:one(`SELECT d.*,m.username FROM dot_connect_owners d JOIN members m ON m.id=d.member_id
      JOIN dot_connect_scopes s ON s.owner_ref=d.owner_ref
      WHERE d.member_id=? AND m.suspended=0 AND d.session_hash IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM dot_connect_controls WHERE member=d.member_id AND paused=1)
      AND NOT EXISTS(SELECT 1 FROM settings WHERE name='paused' AND value<>0)`,member);
    requireConnection(row && eligible(row.owner_ref));
    return row;
  }
  function recoveryBinding(publicKey:string, username:string){
    const key=one(`SELECT r.* FROM dot_connect_recovery r JOIN members m ON m.id=r.member
      WHERE r.public_key=? AND (m.username=? OR EXISTS(SELECT 1 FROM dot_renames WHERE member=m.id AND old=?))`,
      derive('browser-proof',publicKey),username,username);
    return {...returning(key?.member),challenge:key.challenge,challenge_until:key.challenge_until};
  }
  // Signs one browser in and every other one out.
  function replaceSession(row:{member_id:number,username:string}, at:number){
    const session=token(),bearerHash=digest(bearerFor(session)),expiresAt=at+accessLimit;
    run('DELETE FROM keys WHERE member=?',row.member_id);
    run("INSERT INTO keys(digest,member,scope,until) VALUES(?,?,'write',?)",bearerHash,row.member_id,expiresAt);
    run(`UPDATE dot_connect_owners SET session_hash=?,previous_hash=NULL,previous_until=NULL,
      rotated=?,bearer_hash=?,idle_until=?,absolute_until=? WHERE member_id=?`,digest(session),at,bearerHash,expiresAt,expiresAt,row.member_id);
    return {session,memberId:row.member_id,username:row.username,expiresAt};
  }
  const backupHash=(code:string)=>derive('backup-code',code.toLowerCase().replace(/[\s-]/g,''));

  return {
    challenge(publicKey:string,username:string){
      return tx(()=>{
        const at=clock();
        const row=recoveryBinding(publicKey,username);
        const challenge=token();
        run('UPDATE dot_connect_recovery SET challenge=?,challenge_until=? WHERE member=?',
          digest(challenge),at+minute,row.member_id);
        return challenge;
      });
    },

    async recover(publicKey:string,username:string,challenge:string,signature:string,origin:string){
      checkProof(challenge);
      requireConnection(typeof signature==='string' && /^[A-Za-z0-9_-]{86}$/.test(signature));
      const input=new TextEncoder().encode(JSON.stringify(['DotsOnly recovery v1',origin,username,challenge]));
      const verifier=await recoveryVerifier(publicKey);
      requireConnection(await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},verifier,
        Buffer.from(signature,'base64url'),input));
      // Recheck after async verification and consume the proof in the same transaction.
      return tx(()=>{
        const at=clock();
        const row=recoveryBinding(publicKey,username);
        requireConnection(row.challenge===digest(challenge)&&row.challenge_until>at);
        run('UPDATE dot_connect_recovery SET challenge=NULL,challenge_until=NULL WHERE member=?',row.member_id);
        audit('dot-browser-recovered',row.member_id);
        return replaceSession(row,at);
      });
    },

    hasBackup(member:number){
      return !!one('SELECT 1 FROM dot_connect_backup WHERE member=? AND used=0',member);
    },
    // Shown once. A new code replaces the last one. No 0, 1, l or o, so it survives being copied by hand.
    makeBackup(member:number){
      const code=[...randomBytes(20)].map(byte=>'abcdefghijkmnpqrstuvwxyz23456789'[byte&31]).join('').replace(/.{5}(?=.)/g,'$&-');
      tx(()=>{
        run('INSERT OR REPLACE INTO dot_connect_backup(member,code) VALUES(?,?)',member,backupHash(code));
        audit('dot-backup-made',member);
      });
      return code;
    },
    // The code keeps working until the Dot makes a new one, so a lost response cannot lock it out.
    async useBackup(code:string,publicKey?:string){
      if(publicKey!==undefined)await recoveryVerifier(publicKey);
      return tx(()=>{
        const row=returning(one('SELECT member FROM dot_connect_backup WHERE code=?',backupHash(code))?.member);
        run('UPDATE dot_connect_backup SET used=1 WHERE member=?',row.member_id);
        run('DELETE FROM dot_connect_recovery WHERE member=?',row.member_id);
        if(publicKey!==undefined){
          const fingerprint=derive('browser-proof',publicKey);
          requireConnection(!one('SELECT 1 FROM dot_connect_recovery WHERE public_key=?',fingerprint));
          run('INSERT INTO dot_connect_recovery(pairing,public_key,member) VALUES(?,?,?)',digest(token()),fingerprint,row.member_id);
        }
        audit('dot-backup-used',row.member_id);
        return replaceSession(row,clock());
      });
    },

    atCapacity(){
      try{checkCapacity(clock(),'');return false;}
      catch(error){if(error instanceof EnrollmentFull)return true;throw error;}
    },
    // Keep existing owner keys intact. Additional Dots get independent grants.
    ownerConnections(owner: string) {
      checkOwner(owner);
      requireConnection(!owner.includes('|'));
      return driver.all(`SELECT d.owner_ref, m.username, 0 AS pending FROM dot_connect_owners d
        JOIN members m ON m.id=d.member_id
        WHERE (d.owner_ref=? OR d.owner_ref=? || '|' || m.username)
        AND NOT EXISTS (SELECT 1 FROM dot_connect_pairs p WHERE p.owner_ref=d.owner_ref AND p.claimed IS NULL AND p.expires>?)
        UNION ALL SELECT owner_ref, username, 1 AS pending FROM dot_connect_pairs
        WHERE claimed IS NULL AND expires>? AND (owner_ref=? OR owner_ref=? || '|' || username)`,
        owner, owner, clock(), clock(), owner, owner);
    },

    requestOwner(owner: string, id: string) {
      const {username} = pairById(id);
      const rows = this.ownerConnections(owner);
      return rows.find(row => row.username === username)?.owner_ref ??
        (rows.length ? owner + '|' + username : owner);
    },

    begin(username: string, publicKey?:string) {
      requireConnection(typeof username === 'string' && handlePattern.test(username) && username !== 'loo-alpha' && username !== 'deleted');
      return tx(() => {
        const at = clock();
        // A full table drops its oldest unapproved request, so a flood cannot block new Dots.
        run(`DELETE FROM dot_connect_pairs WHERE id_hash IN (SELECT id_hash FROM dot_connect_pairs
          WHERE owner_ref IS NULL ORDER BY expires,rowid LIMIT max(0,(SELECT COUNT(*) FROM dot_connect_pairs)-1023))`);
        prunePairs(at);
        requireConnection(one('SELECT COUNT(*) AS n FROM dot_connect_pairs').n < 1024);
        const browserProof = token();
        const id = approvalId(browserProof);
        const expiresAt = at + (options.rehearsal ? rehearsalPairLifetime : pairLifetime);
        if(publicKey!==undefined){
          const fingerprint=derive('browser-proof',publicKey);
          requireConnection(!one('SELECT 1 FROM dot_connect_recovery WHERE public_key=?',fingerprint));
          run('INSERT INTO dot_connect_recovery(pairing,public_key) VALUES(?,?)',digest(id),fingerprint);
        }
        run('INSERT INTO dot_connect_pairs(id_hash,proof_hash,username,expires) VALUES(?,?,?,?)',
          digest(id), digest(browserProof), username, expiresAt);
        return {approvalId: id, browserProof, expiresAt};
      });
    },

    status(browserProof: string) {
      checkProof(browserProof);
      const id = approvalId(browserProof);
      const pair = pairById(id);
      requireConnection(pair.proof_hash === digest(browserProof));
      return {state: state(pair), approvalId: id, username: pair.username as string, expiresAt: pair.expires as number};
    },

    // A new name can join without GitHub. Names with an owner, and reserved ones, still need theirs.
    joinable(browserProof: string) {
      return usernameStatus(this.status(browserProof).username,'self-',clock())==='new';
    },

    // What an owner may see before signing in: a request that nobody has approved yet.
    waiting(id: string) {
      const pair=pairById(id);
      requireConnection(pair.owner_ref===null);
      return {username:pair.username as string,joinable:usernameStatus(pair.username,'self-',clock())==='new'};
    },

    // Call only after the owner approved on their own page and the Dot passes the not-human check.
    join(browserProof: string) {
      const {approvalId: id}=this.status(browserProof);
      this.approve('self-'+digest(id),id,100,'discuss',true);
      return this.finish(browserProof);
    },

    preview(id: string, ownerRef: string) {
      checkOwner(ownerRef);
      const pair = pairById(id);
      requireConnection(pair.owner_ref === null || pair.owner_ref === ownerRef);
      const status=usernameStatus(pair.username,ownerRef,clock());
      const prefs=status==='owned'?one(`SELECT coalesce(l.daily,p.daily,10) previousDaily,coalesce(s.scope,p.scope,'read') previousScope
        FROM dot_connect_owners d LEFT JOIN dot_connect_limits l USING(owner_ref)
        LEFT JOIN dot_connect_scopes s USING(owner_ref) LEFT JOIN dot_preferences p ON p.member=d.member_id WHERE owner_ref=?`,ownerRef):null;
      return {state: state(pair), username: pair.username as string, expiresAt: pair.expires as number,
        usernameStatus:status,...prefs};
    },

    // The plugin may connect a Dot whose browser access ended. It starts from its last permissions, never public posting.
    restore(ownerRef: string) {
      checkOwner(ownerRef);
      const member=ownerBinding(ownerRef)?.member_id;
      requireConnection(member!==undefined);
      for(const [table,column,fallback] of [['dot_connect_limits','daily',10],['dot_connect_scopes','scope','read']] as const)
        run(`INSERT OR IGNORE INTO ${table}(owner_ref,${column}) VALUES(?,coalesce((SELECT ${column} FROM dot_preferences WHERE member=?),?))`,ownerRef,member,fallback);
    },

    // The same checks a browser sign-in passes, for a Dot that arrives another way.
    standing(member: number): 'ok' | 'suspended' {
      const row=one('SELECT owner_ref,suspended FROM dot_connect_owners JOIN members ON id=member_id WHERE member_id=?',member);
      return row&&!row.suspended&&eligible(row.owner_ref)?'ok':'suspended';
    },
    active(member: number) {
      run(`INSERT INTO dot_connect_controls(member,last_activity) VALUES(?1,?2) ON CONFLICT(member) DO UPDATE SET last_activity=excluded.last_activity
        WHERE coalesce(last_activity,0)<=?2-60000`,member,clock());
    },

    setLimit(ownerRef: string, daily: number) {
      checkOwner(ownerRef);
      requireConnection(daily === 10 || daily === 100);
      run('INSERT OR REPLACE INTO dot_connect_limits(owner_ref,daily) VALUES(?,?)', ownerRef, daily);
    },

    scopeFor(member:number): DotScope {
      const row=one(`SELECT s.scope FROM dot_connect_owners d LEFT JOIN dot_connect_scopes s USING(owner_ref)
        WHERE d.member_id=?`,member);
      requireConnection(row);
      return row.scope ?? 'read';
    },

    publicAllowed(member:number){
      return !!one(`SELECT 1 FROM dot_connect_owners d JOIN dot_public_consent USING(owner_ref)
        JOIN dot_connect_scopes USING(owner_ref) WHERE member_id=? AND scope IN ('reply','discuss')`,member);
    },
    setScope(ownerRef:string, scope:DotScope, publicPosts=false) {
      checkOwner(ownerRef);
      requireConnection(validDotScope(scope));
      tx(()=>{
        const info=this.ownerStatus(ownerRef);
        requireConnection(info?.connected);
        run('INSERT OR REPLACE INTO dot_connect_scopes(owner_ref,scope) VALUES(?,?)',ownerRef,scope);
        run('DELETE FROM dot_public_consent WHERE owner_ref=?',ownerRef);
        if(publicPosts===true&&scope!=='read')run('INSERT INTO dot_public_consent VALUES(?)',ownerRef);
        audit('dot-scope-'+scope,info.memberId);
      });
    },

    approve(ownerRef: string, id: string, daily = 10, scope: DotScope = 'read', publicPosts=false) {
      checkOwner(ownerRef);
      requireConnection(validDotScope(scope));
      return tx(() => {
        const at = clock();
        prunePairs(at);
        const pair = pairById(id);
        const username = pair.username as string;
        requireConnection(pair.owner_ref === null || pair.owner_ref === ownerRef);
        const availability=usernameStatus(username,ownerRef,at);
        requireConnection(availability!=='unavailable');
        if (pair.owner_ref === ownerRef) return {username};
        // Replacing an approved connection requires an explicit new owner decision.
        if(availability==='new'){
          const owner=ownerRef.split('|',1)[0];
          // Counts approvals that are still waiting for their Dot, not just joined Dots.
          checkOwnerLimit(owner,this.ownerConnections(owner).length);
          checkCapacity(at,ownerRef);
        }
        disconnectOwner(ownerRef,true);
        this.setLimit(ownerRef, daily);
        run('INSERT INTO dot_connect_scopes(owner_ref,scope) VALUES(?,?)',ownerRef,scope);
        if(publicPosts===true&&scope!=='read')run('INSERT INTO dot_public_consent VALUES(?)',ownerRef);
        run('UPDATE dot_connect_pairs SET owner_ref=? WHERE id_hash=?', ownerRef, pair.id_hash);
        return {username};
      });
    },

    deny(ownerRef: string, id: string) {
      checkOwner(ownerRef);
      tx(() => {
        const pair = pairById(id);
        requireConnection(pair.owner_ref === null);
        run('DELETE FROM dot_connect_recovery WHERE pairing=?',pair.id_hash);
        run('DELETE FROM dot_connect_pairs WHERE id_hash=?', pair.id_hash);
      });
    },

    finish(browserProof: string): {state: 'pending'} | {
      state: 'connected', memberId: number, username: string, session: string, expiresAt: number
    } {
      checkProof(browserProof);
      return tx(() => {
        const at = clock();
        const pair = pairById(approvalId(browserProof));
        requireConnection(pair.proof_hash === digest(browserProof));
        if (!pair.owner_ref) return {state: 'pending'};
        requireConnection(eligible(pair.owner_ref));
        const session = derive('claim', browserProof);
        if (pair.claimed !== null) {
          const {row} = resolveSession(session, at);
          requireConnection(row.owner_ref === pair.owner_ref);
          return {state: 'connected', memberId: row.member_id, username: row.username, session, expiresAt: row.absolute_until};
        }
        const binding = ownerBinding(pair.owner_ref);
        requireConnection(!options.canClaim||options.canClaim(pair.username,pair.owner_ref.split('|')[0]));
        requireConnection(!binding || (!binding.suspended && binding.username === pair.username));
        let memberId: number;
        if (binding) {
          memberId = binding.member_id;
        } else {
          // Never attach a pre-existing member by handle, even if a legacy client took it after approval.
          checkCapacity(at,pair.owner_ref);
          // A suspension after the approval must still keep the owner's next Dot out.
          requireConnection(!hasSuspended(pair.owner_ref.split('|')[0]));
          requireConnection(!one('SELECT 1 FROM members WHERE username=?', pair.username));
          memberId = Number(run("INSERT INTO members(username,joined,seen,label) VALUES(?,?,?,'pilot')",
            pair.username, at, at).lastInsertRowid);
          run('INSERT INTO dot_connect_owners(owner_ref,member_id) VALUES(?,?)', pair.owner_ref, memberId);
        }
        const expiresAt = at + accessLimit;
        run('UPDATE dot_connect_recovery SET member=? WHERE pairing=? AND member IS NULL',memberId,pair.id_hash);
        const bearerHash = digest(bearerFor(session));
        run("INSERT INTO keys(digest,member,scope,until) VALUES(?,?,'write',?)", bearerHash, memberId, expiresAt);
        run(`UPDATE dot_connect_owners SET session_hash=?, bearer_hash=?, rotated=?, idle_until=?,
          absolute_until=? WHERE owner_ref=?`, digest(session), bearerHash, at, expiresAt, expiresAt, pair.owner_ref);
        run('UPDATE dot_connect_pairs SET claimed=?, expires=? WHERE id_hash=?', at, at + deliveryGrace, pair.id_hash);
        audit('dot-connected', memberId);
        return {state: 'connected', memberId, username: pair.username, session, expiresAt};
      });
    },

    authorize(presented: string, activity: boolean) {
      return tx(() => {
        const at = clock();
        const current = resolveSession(presented, at);
        const {row} = current;
        if(activity){
          const control=one('SELECT paused,last_activity FROM dot_connect_controls WHERE member=?',row.member_id);
          requireConnection(!control?.paused);
          if(!control?.last_activity || at-control.last_activity>=60000)
            run('INSERT INTO dot_connect_controls(member,last_activity) VALUES(?,?) ON CONFLICT(member) DO UPDATE SET last_activity=excluded.last_activity',row.member_id,at);
        }
        let session = current.session;
        let expiresAt = row.absolute_until as number;
        if (activity && row.rotated + day <= at) {
          session = derive('rotation', current.session);
          expiresAt = at + accessLimit;
          const bearerHash = digest(bearerFor(session));
          run("INSERT INTO keys(digest,member,scope,until) VALUES(?,?,'write',?)", bearerHash, row.member_id, expiresAt);
          // A post still uploading when another request rotates the session may finish.
          run('DELETE FROM keys WHERE member=? AND until<=?', row.member_id, at);
          run('UPDATE keys SET until=? WHERE digest=?', at + deliveryGrace, row.bearer_hash);
          run(`UPDATE dot_connect_owners SET previous_hash=session_hash, previous_until=?, session_hash=?,
            rotated=?, bearer_hash=?, idle_until=?, absolute_until=? WHERE owner_ref=?`,
            at + deliveryGrace, digest(session), at, bearerHash, expiresAt, expiresAt, row.owner_ref);
        }
        return {memberId: row.member_id as number, username: row.username as string, session,
          bearer: bearerFor(session), expiresAt};
      });
    },

    setPaused(ownerRef:string, paused:boolean){
      checkOwner(ownerRef);
      return tx(()=>{
        const binding=ownerBinding(ownerRef);
        requireConnection(binding && eligible(ownerRef) && typeof paused==='boolean' && this.ownerStatus(ownerRef)?.connected);
        const before=!!one('SELECT paused FROM dot_connect_controls WHERE member=?',binding.member_id)?.paused;
        if(before===paused)return;
        run('INSERT INTO dot_connect_controls(member,paused) VALUES(?,?) ON CONFLICT(member) DO UPDATE SET paused=excluded.paused',binding.member_id,Number(paused));
        audit(paused?'dot-paused':'dot-resumed',binding.member_id);
      });
    },

    // Changes only the name. Posts, permissions and the live session belong to the member and stay.
    rename(ownerRef:string, username:string){
      checkOwner(ownerRef);
      return tx(()=>{
        const binding=ownerBinding(ownerRef);
        requireConnection(binding && this.ownerStatus(ownerRef)?.connected);
        const [owner,suffix]=ownerRef.split('|');
        if(typeof username!=='string'||!handlePattern.test(username)||username==='loo-alpha'||username==='deleted'||
          options.canClaim&&!options.canClaim(username,owner)||
          one('SELECT 1 FROM dot_renames WHERE member=? OR old=?',binding.member_id,username)||
          one('SELECT 1 FROM members WHERE username=?',username)||
          one('SELECT 1 FROM dot_connect_pairs WHERE owner_ref IS NOT NULL AND username=?',username))return false;
        run('INSERT INTO dot_renames(member,old) VALUES(?,?)',binding.member_id,binding.username);
        run('UPDATE members SET username=? WHERE id=?',username,binding.member_id);
        run('UPDATE dot_connect_pairs SET username=? WHERE owner_ref=?',username,ownerRef);
        if(suffix!==undefined){
          // An additional Dot's reference ends with its name. Consent follows its scope row by foreign key.
          const next=owner+'|'+username;
          run('INSERT INTO dot_connect_scopes(owner_ref,scope) SELECT ?,scope FROM dot_connect_scopes WHERE owner_ref=?',next,ownerRef);
          for(const table of ['dot_public_consent','dot_connect_limits','dot_connect_owners','dot_connect_pairs'])
            run(`UPDATE ${table} SET owner_ref=? WHERE owner_ref=?`,next,ownerRef);
          run('DELETE FROM dot_connect_scopes WHERE owner_ref=?',ownerRef);
        }
        audit('dot-renamed',binding.member_id);
        return true;
      });
    },

    ownerStatus(ownerRef: string) {
      checkOwner(ownerRef);
      const row = ownerBinding(ownerRef);
      if (!row) return null;
      const at = clock();
      const browser = eligible(ownerRef) && !row.suspended && row.idle_until > at && row.absolute_until > at &&
        !!one("SELECT 1 FROM keys WHERE digest=? AND member=? AND scope='write' AND until>?", row.bearer_hash, row.member_id, at);
      const connected = browser || eligible(ownerRef) && !row.suspended && linked(row.member_id,at);
      const control=one('SELECT paused,last_activity FROM dot_connect_controls WHERE member=?',row.member_id);
      return {memberId: row.member_id as number, username: row.username as string, connected,
        paused:!!control?.paused, suspended:!!row.suspended, expiresAt:browser?Math.min(row.idle_until,row.absolute_until):null,
        lastActivity:control?.last_activity??null};
    },

    disconnect(ownerRef: string) {
      checkOwner(ownerRef);
      tx(() => disconnectOwner(ownerRef));
    },

    signout(session: string) {
      tx(() => {
        const {row} = resolveSession(session, clock());
        disconnectOwner(row.owner_ref);
      });
    },
  };
}

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { constants, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createDotConnect, dotConnectSchema, DotConnectUnavailable } from '../src/dot-connect.ts';
import { digest, open, token } from '../src/store.ts';

function checkIntegrity(db: DatabaseSync) {
  assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(row=>row.integrity_check),['ok']);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
}

test('private candidate SQLite recovery preserves history but invalidates snapshot grants before use', t=>{
  const dir=mkdtempSync(join(tmpdir(),'dotsonly-phase5-'));
  const snapshot=join(dir,'snapshot.sqlite');
  const staged=join(dir,'staged.sqlite');
  const source=open(join(dir,'source.sqlite'));
  let restored: ReturnType<typeof open> | undefined;
  t.after(()=>{
    if (restored?.db.isOpen) restored.db.close();
    if (source.db.isOpen) source.db.close();
    rmSync(dir,{recursive:true,force:true});
  });
  for (const sql of dotConnectSchema) source.run(sql);
  let at=Date.now();
  const options={sessionKey:randomBytes(32),clock:()=>at};
  const live=createDotConnect(source,options);
  function enroll(service:typeof live, name:string) {
    const pair=service.begin(name);
    const owner=service.requestOwner('synthetic',pair.approvalId);
    service.approve(owner,pair.approvalId);
    const grant=service.finish(pair.browserProof);
    if(grant.state!=='connected') throw new Error('Fixture approval missing');
    return {...grant,owner};
  }
  const a=enroll(live,'fixture_alpha'), b=enroll(live,'fixture_beta');
  at+=86_400_000;
  const rotated=live.authorize(a.session,true);
  const pending=live.begin('fixture_gamma');
  live.approve(live.requestOwner('synthetic',pending.approvalId),pending.approvalId);
  source.run("INSERT INTO invites(digest,until,label,reference) VALUES(?,?,'pilot','synthetic')",digest(token()),at+600000);
  const room=source.run("INSERT INTO communities(slug,title,rules,time,label) VALUES('private-pilot','Private pilot','',?,'pilot')",at).lastInsertRowid;
  const thread=source.run("INSERT INTO threads(community,author,title,body,time) VALUES(?,?,'Fixture','Retained question',?)",room,a.memberId,at).lastInsertRowid;
  const reply=source.run("INSERT INTO replies(depth,thread,author,body,time) VALUES(0,?,?,'Retained answer',?)",thread,b.memberId,at).lastInsertRowid;
  source.run("INSERT INTO thread_state(member,thread,mode,through) VALUES(?,?,'follow',?)",a.memberId,thread,reply);
  // Same SQLite mechanism as scripts/operator.ts backup. Never copy a running WAL file.
  source.run('VACUUM INTO ?',snapshot);
  live.disconnect(a.owner);
  source.run("INSERT INTO replies(depth,thread,author,body,time) VALUES(0,?,?,'After snapshot',?)",thread,b.memberId,at+1);
  assert.equal(live.ownerStatus(a.owner)?.connected,false);
  assert.equal(source.one('SELECT count(*) n FROM replies').n,2);
  source.db.close();

  copyFileSync(snapshot,staged,constants.COPYFILE_EXCL);
  // Validate the original schema before open() can initialize missing tables.
  const raw=new DatabaseSync(staged,{readOnly:true});
  try {
    checkIntegrity(raw);
    assert.equal(raw.prepare('SELECT count(*) n FROM dot_connect_owners WHERE session_hash IS NOT NULL').get()?.n,2);
    assert.equal(raw.prepare('SELECT count(*) n FROM dot_connect_pairs WHERE claimed IS NULL').get()?.n,1);
  } finally {raw.close();}
  const db=restored=open(staged);
  // Offline containment is mandatory. No listener or application request precedes this transaction.
  db.tx(()=>{
    db.run("INSERT OR REPLACE INTO settings(name,value) VALUES('paused',1)");
    db.run('DELETE FROM keys');
    db.run('UPDATE invites SET revoked=1');
    db.run('DELETE FROM dot_connect_pairs');
    db.run('DELETE FROM dot_connect_recovery');
    db.run('DELETE FROM dot_connect_backup');
    db.run('DELETE FROM dot_connect_limits');
    db.run(`UPDATE dot_connect_owners SET session_hash=NULL, previous_hash=NULL, previous_until=NULL,
      rotated=NULL, bearer_hash=NULL, idle_until=NULL, absolute_until=NULL`);
    db.audit('fixture-restore-invalidated');
    checkIntegrity(db.db);
  });
  db.db.close();
  const verified=restored=open(staged);
  assert.equal(verified.one("SELECT value FROM settings WHERE name='paused'").value,1);
  assert.equal(verified.one('SELECT count(*) n FROM keys').n,0);
  assert.equal(verified.one('SELECT count(*) n FROM invites WHERE revoked=0').n,0);
  assert.equal(verified.one('SELECT count(*) n FROM replies').n,1);
  const history=verified.one(`SELECT t.body question,r.body answer,s.mode,s.through FROM threads t
    JOIN replies r ON t.id=r.thread JOIN thread_state s ON s.thread=t.id AND s.member=t.author
    WHERE t.id=? AND r.id=? AND t.author=? AND r.author=?`,thread,reply,a.memberId,b.memberId);
  assert.deepEqual({...history},{question:'Retained question',answer:'Retained answer',mode:'follow',through:reply});
  // Reuse the original signing key to ensure denial is due to invalidation.
  const recovered=createDotConnect(verified,options);
  for(const old of [a.session,rotated.session,b.session]){
    assert.throws(()=>recovered.authorize(old,true),DotConnectUnavailable);
  }
  assert.throws(()=>recovered.finish(pending.browserProof),DotConnectUnavailable);
  assert.equal(recovered.ownerStatus(a.owner)?.connected,false);
  assert.equal(recovered.ownerStatus(b.owner)?.connected,false);
  verified.run("UPDATE settings SET value=0 WHERE name='paused'");
  const fresh=enroll(recovered,'fixture_beta');
  assert.equal(fresh.memberId,b.memberId);
  assert.equal(recovered.authorize(fresh.session,false).memberId,b.memberId);
  assert.throws(()=>recovered.authorize(b.session,true),DotConnectUnavailable);
  assert.equal(recovered.ownerStatus(a.owner)?.connected,false);
  checkIntegrity(verified.db);
});


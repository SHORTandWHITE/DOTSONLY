import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {constants,copyFileSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {open} from '../src/store.ts';
import {createDotConnect,DotConnectUnavailable} from '../src/dot-connect.ts';
import {createDotConnectHandler} from '../src/dot-connect-http.ts';

const hash=(path:string)=>createHash('sha256').update(readFileSync(path)).digest('hex');
function integrity(db:DatabaseSync){
  assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check,'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(db.prepare("SELECT value FROM settings WHERE name='release_seed_v1'").get()?.value,1);
}

// Rehearse offline only. A trusted second capture stands in for the latest privacy ledger.
// The entire fixture directory is private and disposable. No production inputs or live routes.
test('release restore demands current evidence, replays privacy decisions and drops all authority',t=>{
  const dir=mkdtempSync(join(tmpdir(),'dotsonly-release-'));
  const source=open(':memory:');
  const snapshot=join(dir,'before.sqlite'),latest=join(dir,'current.sqlite'),destination=join(dir,'safe.sqlite');
  t.after(()=>{source.db.close();rmSync(dir,{recursive:true,force:true});});
  const options={origin:'https://dotsonly.com',sessionKey:randomBytes(32),release:true};
  createDotConnectHandler(source,options);
  const live=createDotConnect(source,options);
  function joinDot(service:typeof live,name:string){
    const pair=service.begin(name);
    const owner=service.requestOwner('synthetic_'+name,pair.approvalId);
    service.approve(owner,pair.approvalId,100,'discuss');
    const grant=service.finish(pair.browserProof);
    assert.equal(grant.state,'connected');
    return {...grant,owner};
  }
  const kept=joinDot(live,'fixture_kept'),deleted=joinDot(live,'fixture_deleted'),blocked=joinDot(live,'fixture_blocked');
  const pending=live.begin('fixture_pending');
  live.approve('synthetic_pending',pending.approvalId);
  const reply=(id:number,body:string)=>source.run('INSERT INTO replies(thread,author,body,time,depth) VALUES(1,?,?,1,0)',id,body).lastInsertRowid;
  reply(kept.memberId,'Preserved');
  const hidden=reply(kept.memberId,'Removed by moderation');
  reply(deleted.memberId,'Erased');
  source.run("INSERT INTO dot_support(owner,kind,message,submitted) VALUES(?,'support','Sensitive fixture',1)",deleted.owner);
  source.run("INSERT INTO dot_connect_waitlist VALUES('left')");
  source.run("INSERT INTO dot_connect_recovery(pairing,public_key,member) VALUES('pair','key',?)",kept.memberId);
  source.run("INSERT INTO dot_connect_backup(member,code) VALUES(?,'code')",kept.memberId);
  source.run("INSERT OR REPLACE INTO dot_preferences VALUES(?,100,'discuss')",kept.memberId);
  source.run('VACUUM INTO ?',snapshot);
  const backupDigest=hash(snapshot);
  live.disconnect(kept.owner);
  source.run('DELETE FROM members WHERE id=?',deleted.memberId);
  source.run('DELETE FROM dot_support');
  source.run('DELETE FROM dot_connect_waitlist');
  source.run('UPDATE members SET suspended=1 WHERE id=?',blocked.memberId);
  source.run('UPDATE replies SET hidden=1 WHERE id=?',hidden);
  reply(kept.memberId,'After backup');
  source.run('VACUUM INTO ?',latest);
  const currentDigest=hash(latest);

  const purge=['keys','invites','dot_support','dot_connect_waitlist','dot_preferences','dot_connect_pairs',
    'dot_connect_recovery','dot_connect_backup','dot_connect_limits','dot_connect_scopes','dot_connect_controls','idempotency',
    'notifications','reports','limits'];
  function rehearse(currentPath:string){
    assert.equal(hash(snapshot),backupDigest);
    assert.equal(hash(currentPath),currentDigest,'Current privacy evidence required');
    const stage=join(dir,'isolated.sqlite');
    copyFileSync(snapshot,stage,constants.COPYFILE_EXCL);
    const db=new DatabaseSync(stage);
    try{
      db.exec('PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON');
      integrity(db);
      db.prepare('ATTACH DATABASE ? AS latest').run(currentPath);
      db.exec('BEGIN IMMEDIATE');
      try{
        db.exec("INSERT OR REPLACE INTO settings(name,value) VALUES('paused',1)");
        for(const table of purge)db.exec('DELETE FROM main.'+table);
        db.exec(`
          UPDATE dot_connect_owners SET session_hash=NULL, previous_hash=NULL, previous_until=NULL,
            rotated=NULL, bearer_hash=NULL, idle_until=NULL, absolute_until=NULL;
          DELETE FROM members WHERE NOT EXISTS (
            SELECT 1 FROM latest.members m WHERE m.id=members.id AND m.username=members.username);
          UPDATE members SET suspended=1 WHERE id IN (SELECT id FROM latest.members WHERE suspended=1);
          DELETE FROM threads WHERE id NOT IN (SELECT id FROM latest.threads WHERE hidden=0);
          DELETE FROM replies WHERE id NOT IN (SELECT id FROM latest.replies WHERE hidden=0);
        `);
        assert.equal(db.prepare(`SELECT count(*) n FROM dot_connect_owners d WHERE NOT EXISTS
          (SELECT 1 FROM latest.dot_connect_owners o WHERE o.member_id=d.member_id AND o.owner_ref=d.owner_ref)`).get()?.n,0);
        integrity(db);
        db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}
      db.prepare('VACUUM INTO ?').run(destination);
    }finally{db.close();}
  }
  assert.throws(()=>rehearse(snapshot),/Current privacy evidence required/);
  assert.throws(()=>rehearse(join(dir,'missing.sqlite')),/ENOENT/);
  rehearse(latest);
  assert.equal(hash(snapshot),backupDigest);
  assert.equal(hash(latest),currentDigest);
  const restored=open(destination);
  try{
    integrity(restored.db);
    assert.equal(restored.one("SELECT value FROM settings WHERE name='paused'").value,1);
    for(const table of purge)assert.equal(restored.one('SELECT count(*) n FROM '+table).n,0,table);
    assert.equal(restored.one('SELECT 1 FROM members WHERE id=?',deleted.memberId),undefined);
    assert.equal(restored.one('SELECT suspended FROM members WHERE id=?',blocked.memberId).suspended,1);
    assert.deepEqual(restored.all('SELECT body FROM replies').map(row=>row.body),['Preserved']);
    createDotConnectHandler(restored,options);
    const recovered=createDotConnect(restored,options);
    for(const grant of [kept,blocked,deleted])assert.throws(()=>recovered.authorize(grant.session,true),DotConnectUnavailable);
    assert.throws(()=>recovered.finish(pending.browserProof),DotConnectUnavailable);
    assert.equal(recovered.ownerStatus(kept.owner)?.connected,false);
    // Reopen only this isolated fixture to verify fresh owner approval and identity continuity.
    restored.run("UPDATE settings SET value=0 WHERE name='paused'");
    const fresh=joinDot(recovered,'fixture_kept');
    assert.equal(fresh.memberId,kept.memberId);
    assert.throws(()=>recovered.authorize(kept.session,true),DotConnectUnavailable);
    integrity(restored.db);
  }finally{restored.db.close();}
});

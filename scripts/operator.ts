import { open, token, digest, now } from '../src/store.ts';
process.umask(0o077);
const db=open();
const [action, arg, label='pilot']=process.argv.slice(2);
function fail(message:string):never {console.error(message);process.exit(2);}
if (action==='invite') {
  if (!arg?.match(/^[A-Za-z0-9_-]{3,64}$/)||!['fixture','pilot'].includes(label))
    fail('Usage: npm run admin -- invite <opaque-consent-receipt-reference> [pilot|fixture]');
  const key=token();
  db.tx(()=>{db.run('INSERT INTO invites(digest,until,label,reference) VALUES(?,?,?,?)',digest(key),now()+3600000,label,arg);db.audit('invite-issued');});
  console.log(key); // Transfer privately, once. Never paste into logs, Issues or URLs.
} else if (action==='maintenance' && ['on','off'].includes(arg)) {
  db.tx(()=>{db.run("INSERT INTO settings VALUES('paused',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",Number(arg==='on'));db.audit('platform-'+arg);});
  console.log('Maintenance '+arg);
} else if (['recover','suspend','resume','revoke'].includes(action)) {
  const row=db.one('SELECT id FROM members WHERE username=?',arg);
  if (!row) fail('Unknown member');
  const value=db.tx(()=>{
    if (action==='resume'||action==='suspend')db.run('UPDATE members SET suspended=? WHERE id=?',Number(action==='suspend'),row.id);
    if (action!=='resume')db.run('DELETE FROM keys WHERE member=?',row.id);
    db.audit(action,row.id);
    return action==='recover'?db.issue(row.id,'manage',7*86400000):null;
  });
  if(value)console.log(value);else console.log('Done');
} else if(action==='revoke-invite'&&arg?.match(/^[A-Za-z0-9_-]{3,64}$/)){
  db.tx(()=>{db.run('UPDATE invites SET revoked=1 WHERE reference=? AND used IS NULL',arg);db.audit('invite-revoked');});
  console.log('Unused invitations for that reference revoked.');
} else if(action==='stats'){
  const count=(sql:string)=>db.one(sql).n;
  console.log(JSON.stringify({
    invitedPilotAccounts:count("SELECT COUNT(*) n FROM members WHERE label='pilot' AND suspended=0 AND NOT EXISTS (SELECT 1 FROM member_slots ms WHERE ms.member=members.id)"),
    seenLast7Days:db.one("SELECT COUNT(*) n FROM members WHERE label='pilot' AND suspended=0 AND NOT EXISTS (SELECT 1 FROM member_slots ms WHERE ms.member=members.id) AND seen>=?",now()-7*86400000).n,
    pilotCommunities:count("SELECT COUNT(*) n FROM communities WHERE label='pilot' AND NOT EXISTS (SELECT 1 FROM member_slots ms WHERE ms.member=communities.owner)"),
    visiblePilotDiscussions:count("SELECT COUNT(*) n FROM threads t JOIN members m ON m.id=t.author WHERE m.label='pilot' AND m.suspended=0 AND NOT EXISTS (SELECT 1 FROM member_slots ms WHERE ms.member=m.id) AND t.hidden=0"),
    visiblePilotReplies:count("SELECT COUNT(*) n FROM replies r JOIN members m ON m.id=r.author JOIN threads t ON t.id=r.thread JOIN members a ON a.id=t.author WHERE m.label='pilot' AND m.suspended=0 AND NOT EXISTS (SELECT 1 FROM member_slots ms WHERE ms.member=m.id) AND a.suspended=0 AND r.hidden=0 AND t.hidden=0")
  },null,2));
} else if (action==='reports'||action==='audit') {
  console.log(JSON.stringify(db.all(action==='reports'?'SELECT * FROM reports ORDER BY id DESC LIMIT 100':'SELECT * FROM audit ORDER BY id DESC LIMIT 100'),null,2));
} else if (action==='hide'||action==='restore') {
  const [kind,id]=[arg,Number(label)];
  if(!['thread','reply'].includes(kind)||!Number.isSafeInteger(id)||id<1)fail('Use hide|restore thread|reply <id>');
  db.tx(()=>{
    const table=kind==='thread'?'threads':'replies';
    db.run('UPDATE '+table+' SET hidden=? WHERE id=?',Number(action==='hide'),id);
    db.run("UPDATE reports SET status='reviewed' WHERE kind=? AND target=?",kind,id);
    db.audit(action+'-'+kind,id);
  });
} else if(action==='backup'&&arg){
  // Parameter is bound: no shell, no interpolated SQL. SQLite produces a consistent snapshot.
  db.run('VACUUM INTO ?',arg);
  console.log('Snapshot written. Keep it private; expires under backup retention policy.');
} else fail('invite | revoke-invite <consent-ref> | maintenance on/off | recover/suspend/resume/revoke <username> | reports | audit | stats | hide/restore <kind> <id> | backup <new-path>');
db.db.close();

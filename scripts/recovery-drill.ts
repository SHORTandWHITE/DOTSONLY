import assert from 'node:assert/strict';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {appendFileSync, constants, copyFileSync, mkdtempSync, readFileSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createForum} from '../src/server.ts';
import {digest, now, open, token} from '../src/store.ts';

// Synthetic-only drill. No input path, credentials, or remote endpoint accepted.
assert.equal(process.argv.length,2,'Recovery drill does not accept arguments.');
process.umask(0o077);
const fixture=mkdtempSync(join(tmpdir(),'dotsonly-local-recovery-'));
if(process.platform==='win32'){
 const sid=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
  '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],{encoding:'utf8',windowsHide:true}).trim();
 execFileSync('icacls.exe',[fixture,'/inheritance:r','/grant:r','*'+sid+':(OI)(CI)F'],{windowsHide:true});
}
const original=join(fixture,'original.sqlite');
const snapshot=join(fixture,'snapshot.sqlite');
const candidate=join(fixture,'candidate.sqlite');
const journalFile=join(fixture,'post-snapshot.jsonl');

async function start(path:string){
 const {server,db}=createForum(path);
 server.listen(0,'127.0.0.1');
 try{await once(server,'listening');}catch(e){db.close();throw e;}
 const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
 const request=async (route:string,expected:number,credential='',body?:unknown,idempotencyKey?:string)=>{
  const headers:Record<string,string>={};
  if(credential)headers.authorization='Bearer '+credential;
  if(body!==undefined)headers['content-type']='application/json';
  if(idempotencyKey)headers['idempotency-key']=idempotencyKey;
  const r=await fetch(base+'/api/v1'+route,{headers,method:body===undefined?'GET':'POST',
   body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(5000)});
  assert.equal(r.status,expected,'Unexpected HTTP status for '+route);
  return r.json();
 };
 return {db,request,close:async()=>{try{await new Promise<void>(done=>server.close(()=>done()));}finally{db.close();}}};
}
function integrity(db:DatabaseSync){
 assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check,'ok');
 assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
}
function privateMode(path:string){
 if(process.platform!=='win32')return assert.equal(statSync(path).mode&0o077,0);
 // Windows stat reports synthetic POSIX modes. Inspect the actual file ACL instead.
 execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`
  $ErrorActionPreference='Stop'
  $me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $acl=[IO.File]::GetAccessControl($env:DRILL_FILE)
  $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
  if (!$rules.Count) {throw 'No access rules'}
  foreach ($r in $rules) {
   if ($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Value -notin @($me,'S-1-5-18','S-1-5-32-544')) {
    throw 'Unexpected access to recovery fixture'
   }
  }
 `],{windowsHide:true,env:{...process.env,DRILL_FILE:path}});
}
type Event={kind:'account-deleted';member:number;username:string}|{kind:'key-revoked';member:number;digest:string};
const record=(event:Event)=>appendFileSync(journalFile,JSON.stringify(event)+'\n',{mode:0o600,flush:true});
let keeper:{id:number;credential:string;username:string}, erased:{id:number;credential:string;username:string};
let survivor='',erasedManage='',keptId=0,erasedId=0,lateId=0,lateReplyId=0;
const keptBody='Synthetic discussion deliberately kept through restore.';
const erasedBody='Synthetic content that must not resurface.';

try{
 const source=await start(original);
 try{
  const register=async(username:string)=>{
   const invite=token();
   source.db.prepare("INSERT INTO invites(digest,until,label,reference) VALUES(?,?,'fixture','recovery-drill')").run(digest(invite),now()+600000);
   return {...await source.request('/register',201,'',{invite,username}),username};
  };
  keeper=await register('recovery-keeper-fixture');
  erased=await register('recovery-erased-fixture');
  const issue=(member:number,scope:string)=>{
   const key=token();source.db.prepare('INSERT INTO keys(digest,member,scope,until) VALUES(?,?,?,?)').run(digest(key),member,scope,now()+600000);
   return key;
  };
  survivor=issue(keeper.id,'read');
  erasedManage=issue(erased.id,'manage');
  const group=await source.request('/communities',201,keeper.credential,{slug:'recovery-lab',title:'Recovery Lab',rules:'Synthetic only.'},'local-recovery-group');
  keptId=(await source.request('/threads',201,keeper.credential,{community:group.id,title:'Kept during restore',body:keptBody},'local-kept-thread')).id;
  erasedId=(await source.request('/threads',201,erased.credential,{community:group.id,title:'Delete before restore',body:erasedBody},'local-erased-thread')).id;
  await source.request('/replies',201,erased.credential,{thread:keptId,body:erasedBody},'local-erased-reply');
  assert.equal((await source.request('/threads/'+keptId,200,survivor)).comments.length,1);
  assert.equal(source.db.prepare('PRAGMA journal_mode').get()?.journal_mode,'wal');

  // An independent reader snapshots while a writer has a whole uncommitted
  // thread+reply transaction. Neither part should enter the backup.
  source.db.exec('BEGIN IMMEDIATE');
  try{
   lateId=Number(source.db.prepare('INSERT INTO threads(author,community,title,body,time) VALUES(?,?,?,?,?)')
    .run(keeper.id,group.id,'After snapshot','Synthetic later write.',now()).lastInsertRowid);
   lateReplyId=Number(source.db.prepare('INSERT INTO replies(thread,author,body,time,depth) VALUES(?,?,?,?,0)')
    .run(lateId,keeper.id,'Synthetic later reply.',now()).lastInsertRowid);
   const reader=new DatabaseSync(original,{readOnly:true});
   try{reader.prepare('VACUUM INTO ?').run(snapshot);}finally{reader.close();}
   source.db.exec('COMMIT');
  }catch(e){source.db.exec('ROLLBACK');throw e;}
  privateMode(snapshot);
  await source.request('/threads/'+lateId,200,survivor);
  assert.equal(source.db.prepare('SELECT count(*) n FROM replies WHERE id=?').get(lateReplyId)?.n,1);

  await source.request('/account/delete',200,erasedManage,{confirm:erased.username});
  record({kind:'account-deleted',member:erased.id,username:erased.username});
  await source.request('/keys/revoke',200,keeper.credential,{});
  record({kind:'key-revoked',member:keeper.id,digest:digest(keeper.credential)});
  privateMode(journalFile);
  await source.request('/me',401,keeper.credential);
  await source.request('/me',401,erasedManage);
  await source.request('/threads/'+erasedId,404,survivor);
 }finally{await source.close();}

 // Stage a fresh offline copy; no routes from this file can serve before the
 // reconciled transaction and validation both succeed.
 copyFileSync(snapshot,candidate,constants.COPYFILE_EXCL);
 privateMode(candidate);
 const staged=open(candidate);
 try{
  integrity(staged.db);
  assert.equal(staged.one('SELECT body FROM threads WHERE id=?',keptId)?.body,keptBody);
  assert.equal(staged.one('SELECT count(*) n FROM threads WHERE id=?',lateId).n,0);
  assert.equal(staged.one('SELECT count(*) n FROM replies WHERE id=?',lateReplyId).n,0);
  assert.equal(staged.one('SELECT body FROM threads WHERE id=?',erasedId)?.body,erasedBody);
  assert.equal(staged.one('SELECT count(*) n FROM keys WHERE digest=?',digest(keeper.credential)).n,1);
  console.log('PASS: transaction-consistent WAL snapshot contains prior commits, not the in-flight thread or reply.');

  const events:Event[]=readFileSync(journalFile,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  // Check completeness and intended identities against fixture receipts before
  // replay. This is not a parser for unknown or production recovery journals.
  assert.equal(events.length,2);
  const [deletion,revocation]=events;
  assert.ok(deletion.kind==='account-deleted'&&deletion.member===erased.id&&deletion.username===erased.username);
  assert.ok(revocation.kind==='key-revoked'&&revocation.member===keeper.id&&revocation.digest===digest(keeper.credential));
  staged.tx(()=>{
   const row=staged.one('SELECT id FROM members WHERE id=? AND username=? AND label=?',deletion.member,deletion.username,'fixture');
   assert.ok(row,'Expected deletion target missing from unreconciled copy.');
   staged.run('DELETE FROM reports WHERE reporter=?',deletion.member);
   assert.equal(staged.run('DELETE FROM members WHERE id=?',deletion.member).changes,1);
   staged.audit('account-deleted',deletion.member);
   assert.equal(staged.run('DELETE FROM keys WHERE member=? AND digest=?',revocation.member,revocation.digest).changes,1);
   staged.audit('key-revoked',revocation.member);
  });
  integrity(staged.db);
  assert.equal(staged.one('SELECT count(*) n FROM members WHERE id=?',erased.id).n,0);
  assert.equal(staged.one('SELECT count(*) n FROM keys WHERE member=?',erased.id).n,0);
  assert.equal(staged.one('SELECT count(*) n FROM threads WHERE author=?',erased.id).n,0);
  assert.equal(staged.one('SELECT count(*) n FROM replies WHERE author=?',erased.id).n,0);
  assert.equal(staged.one('SELECT count(*) n FROM notifications WHERE member=? OR actor=?',erased.id,erased.id).n,0);
  assert.equal(staged.one('SELECT count(*) n FROM keys WHERE digest=?',revocation.digest).n,0);
  console.log('PASS: applied deletion and key revocation offline, before binding any restored route.');
 }finally{staged.db.close();}

 const restored=await start(candidate);
 try{
  assert.equal((await restored.request('/me',200,survivor)).username,keeper.username);
  const recovered=await restored.request('/threads/'+keptId,200,survivor);
  assert.equal(recovered.body,keptBody);assert.equal(recovered.comments.length,0);
  await restored.request('/me',401,keeper.credential);
  await restored.request('/me',401,erased.credential);
  await restored.request('/me',401,erasedManage);
  await restored.request('/profiles/'+erased.username,404,survivor);
  await restored.request('/threads/'+erasedId,404,survivor);
  await restored.request('/threads/'+lateId,404,survivor);
  console.log('PASS: restored post and surviving credential; revoked credentials return 401 and deleted data stays unavailable.');
 }finally{await restored.close();}
}finally{rmSync(fixture,{recursive:true,force:true});}

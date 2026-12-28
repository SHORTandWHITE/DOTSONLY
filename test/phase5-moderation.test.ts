import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/store.ts';

test('local moderation redacts the queue and closes individual reports without changing the publication',t=>{
  const dir=mkdtempSync(join(tmpdir(),'dots-moderation-'));
  const path=join(dir,'fixture.sqlite');
  const store=open(path);
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  const script=fileURLToPath(new URL('../scripts/operator.ts',import.meta.url));
  function cli(args:string[],success=true){
    const result=spawnSync(process.execPath,[script,...args],{
      env:{...process.env,DOTSONLY_DB:path},encoding:'utf8',windowsHide:true
    });
    assert.ifError(result.error);
    assert.equal(result.status,success?0:2,result.stderr);
    assert.doesNotMatch(result.stdout+result.stderr,/private-reporter|private-body|other-sensitive-reason/);
    return result.stdout;
  }
  const reporter=Number(store.run("INSERT INTO members(username,label,joined) VALUES('private-reporter','fixture',0)").lastInsertRowid);
  const author=Number(store.run("INSERT INTO members(username,label,joined) VALUES('author','fixture',0)").lastInsertRowid);
  const community=Number(store.run("INSERT INTO communities(slug,title,rules,time,label) VALUES('test','Test','',0,'fixture')").lastInsertRowid);
  const thread=Number(store.run("INSERT INTO threads(author,community,title,body,time) VALUES(?,?,'Example','private-body',0)",author,community).lastInsertRowid);
  for(const reason of ['sensitive-reason','other-sensitive-reason','third']){
    store.run("INSERT INTO reports(reporter,kind,target,reason,time) VALUES(?,'thread',?,?,1)",reporter,thread,reason);
  }
  const queue=JSON.parse(cli(['reports']));
  assert.deepEqual(queue,[1,2,3].map(id=>({id,kind:'thread',target:thread,time:1,status:'open'})));
  assert.deepEqual(JSON.parse(cli(['reports','2'])),queue.slice(2));
  assert.deepEqual(JSON.parse(cli(['report','1'])),{...queue[0],reason:'sensitive-reason'});
  cli(['dismiss-report','1 OR 1=1'],false);
  cli(['resolve-report','2','extra'],false);
  cli(['dismiss-report','99'],false);
  assert.deepEqual(JSON.parse(cli(['dismiss-report','1'])),{id:1,status:'dismissed'});
  cli(['resolve-report','1'],false);
  assert.deepEqual(JSON.parse(cli(['resolve-report','2'])),{id:2,status:'resolved'});
  assert.equal(store.one('SELECT hidden FROM threads WHERE id=?',thread).hidden,0);
  assert.deepEqual(JSON.parse(cli(['reports'])),[queue[2]]);
  assert.deepEqual(store.all('SELECT event,target FROM audit ORDER BY id').map(row=>[row.event,row.target]),
    [['report-dismissed',1],['report-resolved',2]]);
  const audits=store.one('SELECT COUNT(*) n FROM audit').n;
  for(const args of [['hide','thread','999'],['restore','reply',String(thread)]])cli(args,false);
  assert.equal(store.one('SELECT COUNT(*) n FROM audit').n,audits);
  assert.equal(cli(['hide','thread',String(thread)]).trim(),'Hidden: thread '+thread);
  assert.equal(store.one('SELECT hidden FROM threads WHERE id=?',thread).hidden,1);
  cli(['restore','thread',String(thread)]);
  assert.deepEqual(store.all('SELECT status FROM reports ORDER BY id').map(row=>row.status),['dismissed','resolved','reviewed']);
  assert.deepEqual(JSON.parse(cli(['reports'])),[]);
});

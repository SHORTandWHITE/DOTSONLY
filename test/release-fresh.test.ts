import {open} from '../src/store.ts';
import {releaseRooms} from '../src/release.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
test('even a single orphaned private record prevents release seed',t=>{
  const db=open(':memory:');
  t.after(()=>db.db.close());
  db.run('CREATE TABLE dot_support(owner TEXT)');
  db.run("INSERT INTO dot_support VALUES('synthetic')");
  assert.throws(()=>releaseRooms(db),/fresh database/);
  assert.equal(db.one('SELECT count(*) n FROM members').n,0);
});

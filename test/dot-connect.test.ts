import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { createDotConnect, dotConnectSchema, DotConnectUnavailable } from '../src/dot-connect.ts';
import { digest } from '../src/domain.ts';
import { open } from '../src/store.ts';

const day = 86_400_000;
function fixture(t: {after: (f: () => void) => void}, rehearsal=false) {
  const store = open(':memory:');
  t.after(() => store.db.close());
  for (const statement of dotConnectSchema) store.run(statement);
  let at = Date.now();
  const service = createDotConnect(store, {sessionKey: randomBytes(32), clock: () => at, rehearsal});
  function claim(proof: string) {
    const grant = service.finish(proof);
    assert.equal(grant.state, 'connected');
    if (grant.state !== 'connected') throw new Error('Unexpected pending grant');
    return grant;
  }
  function enroll(owner = 'ownerA', handle = 'alpha_dot') {
    const pair = service.begin(handle);
    service.approve(owner, pair.approvalId);
    return {...pair, ...claim(pair.browserProof)};
  }
  return {store, service, enroll, claim, advance: (ms: number) => {at += ms;}};
}

test('new rehearsal requests last one hour while ordinary requests still expire after ten minutes',t=>{
  const ordinary=fixture(t),staged=fixture(t,true);
  const old=ordinary.service.begin('regular_dot');
  const invite=staged.service.begin('rehearsal_dot');
  ordinary.advance(600000);
  staged.advance(600000);
  assert.throws(()=>ordinary.service.status(old.browserProof),DotConnectUnavailable);
  assert.equal(staged.service.preview(invite.approvalId,'owner').state,'pending');
  staged.advance(3000000);
  assert.throws(()=>staged.service.preview(invite.approvalId,'owner'),DotConnectUnavailable);
  assert.notEqual(staged.service.begin('rehearsal_dot').approvalId,invite.approvalId);
});

test('an owner renames a Dot once; its session, posts, permissions and place stay and the old name is never reissued', t => {
  const {service, store, enroll} = fixture(t);
  const first = enroll('ownerA', 'first_dot');
  const pair = service.begin('second-test');
  const ref = service.requestOwner('ownerA', pair.approvalId);
  service.approve(ref, pair.approvalId, 100, 'discuss', true);
  const second = service.finish(pair.browserProof);
  assert.ok(second.state === 'connected');
  store.run('INSERT INTO threads(author,community,title,body,time) SELECT ?,id,?,?,1 FROM communities LIMIT 1', second.memberId, 'Kept', 'Kept');
  const posts = store.one('SELECT count(*) n FROM threads WHERE author=?', second.memberId).n;
  for (const bad of ['first_dot', 'second-test', 'deleted', 'loo-alpha', 'No', 'a', undefined as any])
    assert.equal(service.rename(ref, bad), false);
  assert.equal(service.rename(ref, 'second'), true);
  const rows = service.ownerConnections('ownerA');
  assert.deepEqual(rows.map(row => row.username).sort(), ['first_dot', 'second']);
  const renamed = rows.find(row => row.username === 'second')!.owner_ref;
  assert.equal(service.authorize(second.session, true).username, 'second');
  assert.equal(service.ownerStatus(renamed)?.memberId, second.memberId);
  assert.equal(service.scopeFor(second.memberId), 'discuss');
  assert.equal(service.publicAllowed(second.memberId), true);
  assert.equal(store.one('SELECT daily FROM dot_connect_limits WHERE owner_ref=?', renamed).daily, 100);
  assert.equal(store.one('SELECT count(*) n FROM threads WHERE author=?', second.memberId).n, posts);
  assert.equal(store.all('PRAGMA foreign_key_check').length, 0);
  for (const table of ['dot_connect_scopes', 'dot_public_consent', 'dot_connect_limits', 'dot_connect_owners', 'dot_connect_pairs'])
    assert.equal(store.one(`SELECT count(*) n FROM ${table} WHERE owner_ref=?`, ref).n, 0);
  assert.equal(service.rename(renamed, 'third'), false);
  assert.equal(service.rename('ownerA', 'second-test'), false);
  const taken = service.begin('second-test');
  assert.equal(service.preview(taken.approvalId, 'ownerB').usernameStatus, 'unavailable');
  assert.throws(() => service.approve('ownerB', taken.approvalId), DotConnectUnavailable);
  // Disconnecting and returning under the new name keeps the same member.
  service.disconnect(renamed);
  const back = service.begin('second');
  service.approve(service.requestOwner('ownerA', back.approvalId), back.approvalId);
  const returned = service.finish(back.browserProof);
  assert.ok(returned.state === 'connected' && returned.memberId === second.memberId);
  // The only Dot of an owner has no name in its reference.
  assert.equal(service.rename('ownerA', 'primary'), true);
  assert.equal(service.authorize(first.session, false).username, 'primary');
});

test('legacy links neither authorize an expired browser nor preserve an unclaimed approval', t => {
  const {store, service, enroll, advance} = fixture(t);
  const first = enroll();
  advance(400 * day);
  store.run('CREATE TABLE dot_plugin_links(link_hash TEXT PRIMARY KEY, member INTEGER, used INTEGER)');
  store.run('INSERT INTO dot_plugin_links VALUES(?,?,?)', 'legacy', first.memberId, first.expiresAt);
  assert.equal(service.ownerStatus('ownerA')?.connected, false);
  assert.throws(() => service.setScope('ownerA', 'discuss', true), DotConnectUnavailable);
  const pair = service.begin('alpha_dot');
  service.approve('ownerA', pair.approvalId, 100, 'discuss', true);
  assert.equal(service.ownerStatus('ownerA')?.connected, false);
  advance(600000);
  const next = service.begin('alpha_dot');
  assert.equal(service.scopeFor(first.memberId), 'read');
  assert.equal(service.publicAllowed(first.memberId), false);
  assert.equal(service.preview(next.approvalId, 'ownerA').previousDaily, 10);
  service.disconnect('ownerA');
  assert.equal(store.one('SELECT member FROM dot_plugin_links').member, first.memberId);
});

test('pending browser and authenticated owner are separate credentials; approval and claim retries are idempotent', t => {
  const {service, store, claim} = fixture(t);
  const p = service.begin('alpha_dot');
  assert.notEqual(p.approvalId, p.browserProof);
  assert.equal(service.status(p.browserProof).approvalId, p.approvalId);
  assert.equal(service.preview(p.approvalId, 'ownerA').state, 'pending');
  assert.deepEqual(service.finish(p.browserProof), {state: 'pending'});
  assert.throws(() => service.finish(p.approvalId), DotConnectUnavailable);
  assert.throws(() => service.approve('ownerA', p.browserProof), DotConnectUnavailable);
  assert.throws(() => service.approve('', p.approvalId), DotConnectUnavailable);
  assert.deepEqual(service.approve('ownerA', p.approvalId), {username:'alpha_dot'});
  assert.deepEqual(service.approve('ownerA', p.approvalId), {username:'alpha_dot'});
  assert.throws(() => service.preview(p.approvalId, 'ownerB'), DotConnectUnavailable);
  assert.throws(() => service.approve('ownerB', p.approvalId), DotConnectUnavailable);
  assert.throws(() => service.deny('ownerB', p.approvalId), DotConnectUnavailable);
  const grant = claim(p.browserProof);
  assert.equal(claim(p.browserProof).session, grant.session);
  assert.equal(service.status(p.browserProof).state, 'connected');
  const live = service.authorize(grant.session, false);
  assert.notEqual(live.session, live.bearer);
  assert.equal(store.one('SELECT member,scope FROM keys WHERE digest=?', digest(live.bearer)).member, grant.memberId);
  assert.equal(store.one('SELECT scope FROM keys WHERE digest=?', digest(live.bearer)).scope, 'write');
  assert.equal(store.one('SELECT 1 FROM keys WHERE digest=?', digest(live.session)), undefined);
  assert.throws(() => service.authorize(live.bearer, false), DotConnectUnavailable);
  const storage = JSON.stringify([store.all('SELECT * FROM dot_connect_pairs'), store.all('SELECT * FROM dot_connect_owners'), store.all('SELECT * FROM keys')]);
  for (const secret of [p.browserProof, p.approvalId, live.session, live.bearer]) assert.ok(!storage.includes(secret));
  assert.equal(store.one('SELECT COUNT(*) AS n FROM members').n, 1);
  assert.equal(store.one('SELECT COUNT(*) AS n FROM keys').n, 1);
});

test('only verified approval reserves handles; enrollment cannot take over legacy members', t => {
  const {store, service, claim} = fixture(t);
  store.run("INSERT INTO members(username,joined,label) VALUES('legacy_handle',0,'pilot')");
  assert.throws(() => service.begin('loo-alpha'), DotConnectUnavailable);
  assert.throws(() => service.begin('bad handle'), DotConnectUnavailable);
  const legacy = service.begin('legacy_handle');
  assert.throws(() => service.approve('ownerA', legacy.approvalId), DotConnectUnavailable);
  const p = service.begin('desired');
  const q = service.begin('desired');
  service.approve('ownerB', q.approvalId);
  assert.throws(() => service.approve('ownerA', p.approvalId), DotConnectUnavailable);
  const b = claim(q.browserProof);
  assert.equal(service.ownerStatus('ownerB')?.memberId, b.memberId);
  assert.equal(service.ownerStatus('ownerA'), null);
  const collision = service.begin('late_taken');
  service.approve('ownerA', collision.approvalId);
  store.run("INSERT INTO members(username,joined,label) VALUES('late_taken',0,'pilot')");
  assert.throws(() => service.finish(collision.browserProof), DotConnectUnavailable);
  assert.equal(service.ownerStatus('ownerA'), null);
});

test('expiry and owner deny fail closed; a full table drops the oldest unapproved request', t => {
  const {service, advance} = fixture(t);
  const p = service.begin('alpha_dot');
  service.deny('ownerA', p.approvalId);
  assert.throws(() => service.status(p.browserProof), DotConnectUnavailable);
  const approved = service.begin('approved_dot');
  service.approve('ownerB', approved.approvalId);
  const oldest = service.begin('alpha_dot');
  const kept = service.begin('alpha_dot');
  for (let i = 0; i < 1021; i++) service.begin('alpha_dot');
  assert.equal(service.status(oldest.browserProof).state, 'pending');
  const another = service.begin('another');
  assert.throws(() => service.status(oldest.browserProof), DotConnectUnavailable);
  assert.equal(service.status(kept.browserProof).state, 'pending');
  assert.equal(service.status(another.browserProof).state, 'pending');
  assert.equal(service.status(approved.browserProof).state, 'approved');
  advance(10*60_000);
  const q = service.begin('alpha_dot');
  service.approve('ownerA', q.approvalId);
  advance(10*60_000);
  assert.throws(() => service.finish(q.browserProof), DotConnectUnavailable);
  assert.equal(service.ownerStatus('ownerA'), null);
});

test('a visiting Dot stays signed in for good, and only 400 days away ends access', t => {
  const {service, enroll, advance} = fixture(t);
  const a = enroll();
  const b = enroll('ownerB', 'beta_dot');
  let current = a.session;
  for (let i = 1; i <= 8; i++) {
    advance(50*day);
    if (i < 8) assert.equal(service.authorize(b.session, false).session, b.session);
    else {
      assert.throws(() => service.authorize(b.session, true), DotConnectUnavailable);
      assert.equal(service.ownerStatus('ownerB')?.connected, false);
    }
    const refreshed = service.authorize(current, true);
    assert.notEqual(refreshed.session, current);
    assert.equal(refreshed.expiresAt, a.expiresAt + i*50*day);
    current = refreshed.session;
  }
  advance(400*day);
  assert.throws(() => service.authorize(current, true), DotConnectUnavailable);
  assert.equal(service.ownerStatus('ownerA')?.connected, false);
});

test('the update lengthens live access from before it once, and keeps the last visit', t => {
  const {service, store, enroll, advance} = fixture(t);
  const [a, b] = [enroll(), enroll('ownerB', 'beta_dot')];
  const at = store.one('SELECT idle_until n FROM dot_connect_owners WHERE member_id=?', a.memberId).n - 400*day;
  store.run("DELETE FROM settings WHERE name='dot_access_v2'");
  store.run('DELETE FROM dot_connect_controls');
  const old = (id: number, idle: number) => {
    store.run('UPDATE dot_connect_owners SET idle_until=?,absolute_until=? WHERE member_id=?', idle, at+20*day, id);
    store.run('UPDATE keys SET until=? WHERE member=?', idle, id);
  };
  old(a.memberId, at+5*day);
  old(b.memberId, at-day);
  const updated = createDotConnect(store, {sessionKey:Buffer.alloc(32, 1), clock:() => at});
  assert.equal(updated.ownerStatus('ownerA')?.expiresAt, at+400*day);
  assert.equal(updated.ownerStatus('ownerA')?.lastActivity, at-2*day);
  assert.equal(updated.ownerStatus('ownerB')?.connected, false);
  store.run('UPDATE dot_connect_owners SET idle_until=? WHERE member_id=?', at+day, a.memberId);
  createDotConnect(store, {sessionKey:Buffer.alloc(32, 1), clock:() => at});
  assert.equal(updated.ownerStatus('ownerA')?.expiresAt, at+day);
});

test('lost claim and rotation responses have bounded same-browser recovery; old internal bearer ends with the grace period', t => {
  const {service, enroll, advance, claim, store} = fixture(t);
  const a = enroll();
  const initial = service.authorize(a.session, true);
  assert.equal(claim(a.browserProof).session, a.session);
  advance(90_000);
  assert.throws(() => service.finish(a.browserProof), DotConnectUnavailable);
  advance(day);
  const replacement = service.authorize(a.session, true);
  assert.notEqual(replacement.session, a.session);
  assert.equal(service.authorize(a.session, true).session, replacement.session);
  assert.equal(service.authorize(a.session, false).bearer, replacement.bearer);
  // The old internal key outlives rotation by 90 seconds only, for a request already in flight.
  const lasting = store.one('SELECT until FROM keys WHERE digest=?', digest(replacement.bearer)).until;
  const closing = store.one('SELECT until FROM keys WHERE digest=?', digest(initial.bearer)).until;
  assert.equal(lasting - closing, 400*day - 90_000);
  assert.equal(store.one('SELECT COUNT(*) n FROM keys').n, 2);
  advance(90_000);
  assert.throws(() => service.authorize(a.session, true), DotConnectUnavailable);
  assert.equal(service.authorize(replacement.session, false).memberId, a.memberId);
});

test('disconnect, reconnect and signout preserve the member and do not affect another owner', t => {
  const {service, store, enroll, claim} = fixture(t);
  const a = enroll();
  const b = enroll('ownerB', 'beta_dot');
  const oldBearer = service.authorize(a.session, false).bearer;
  service.disconnect('unknown-owner');
  assert.equal(service.ownerStatus('ownerA')?.connected, true);
  const failed = service.begin('changed_handle');
  assert.throws(() => service.approve('ownerA', failed.approvalId), DotConnectUnavailable);
  assert.equal(service.authorize(a.session, false).memberId, a.memberId);
  const replacement = service.begin('alpha_dot');
  service.approve('ownerA', replacement.approvalId);
  assert.throws(() => service.authorize(a.session, true), DotConnectUnavailable);
  assert.equal(store.one('SELECT 1 FROM keys WHERE digest=?', digest(oldBearer)), undefined);
  service.disconnect('ownerA');
  assert.throws(() => claim(replacement.browserProof), DotConnectUnavailable);
  const fresh = enroll();
  assert.equal(fresh.memberId, a.memberId);
  assert.throws(() => service.finish(a.browserProof), DotConnectUnavailable);
  service.signout(fresh.session);
  assert.equal(service.ownerStatus('ownerA')?.connected, false);
  assert.throws(() => service.authorize(fresh.session, true), DotConnectUnavailable);
  assert.equal(service.authorize(b.session, false).memberId, b.memberId);
  assert.equal(store.one('SELECT COUNT(*) n FROM members').n, 2);
});

test('suspension and independent server-side key revocation disable authorize and claim retries', t => {
  const {store, service, enroll} = fixture(t);
  const a = enroll();
  store.run('UPDATE members SET suspended=1 WHERE id=?', a.memberId);
  assert.throws(() => service.authorize(a.session, true), DotConnectUnavailable);
  assert.throws(() => service.finish(a.browserProof), DotConnectUnavailable);
  assert.equal(service.ownerStatus('ownerA')?.connected, false);
  const b = enroll('ownerB', 'beta_dot');
  store.run('DELETE FROM keys WHERE member=?', b.memberId);
  assert.throws(() => service.authorize(b.session, false), DotConnectUnavailable);
  assert.throws(() => service.finish(b.browserProof), DotConnectUnavailable);
});

test('a claim can recover from failed issuance and overlapping finish calls return the same session', {timeout:30_000}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dots-connect-race-'));
  const path = join(dir, 'fixture.sqlite');
  const key = randomBytes(32);
  const store = open(path);
  const workers: Worker[] = [];
  t.after(async () => {
    await Promise.all(workers.map(worker => worker.terminate()));
    store.db.close();
    rmSync(dir, {recursive:true, force:true});
  });
  for (const statement of dotConnectSchema) store.run(statement);
  const service = createDotConnect(store, {sessionKey:key});
  const p = service.begin('racing_dot');
  service.approve('owner-A', p.approvalId);
  store.run("CREATE TRIGGER fixture_issue_failure BEFORE INSERT ON keys BEGIN SELECT RAISE(ABORT,'synthetic issue failure'); END");
  assert.throws(() => service.finish(p.browserProof), /synthetic issue failure/);
  assert.equal(service.status(p.browserProof).state, 'approved');
  assert.equal(store.one('SELECT COUNT(*) n FROM members').n, 0);
  store.run('DROP TRIGGER fixture_issue_failure');

  const gate = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const source = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { open } from ${JSON.stringify(new URL('../src/store.ts', import.meta.url).href)};
    import { createDotConnect } from ${JSON.stringify(new URL('../src/dot-connect.ts', import.meta.url).href)};
    const db = open(workerData.path);
    try {
      const service = createDotConnect(db, {sessionKey:workerData.key});
      parentPort.postMessage('ready');
      Atomics.wait(new Int32Array(workerData.gate), 0, 0, 20_000);
      parentPort.postMessage(service.finish(workerData.proof));
    } finally { db.db.close(); }
  `;
  const url = new URL('data:text/javascript,' + encodeURIComponent(source));
  for (let i = 0; i < 2; i++) {
    workers.push(new Worker(url, {workerData:{path, key, gate, proof:p.browserProof}}));
  }
  assert.deepEqual(await Promise.all(workers.map(w => once(w, 'message'))), [['ready'], ['ready']]);
  const results = Promise.all(workers.map(w => once(w, 'message')));
  const flag = new Int32Array(gate);
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
  const [[left], [right]] = await results;
  assert.equal(left.state, 'connected');
  assert.deepEqual(left, right);
  assert.equal(store.one('SELECT COUNT(*) n FROM members').n, 1);
  assert.equal(store.one('SELECT COUNT(*) n FROM keys').n, 1);
});

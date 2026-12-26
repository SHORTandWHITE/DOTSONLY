import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { createDotConnect, dotConnectSchema, DotConnectUnavailable } from '../src/dot-connect.ts';
import { digest } from '../src/domain.ts';
import { open } from '../src/store.ts';

const day = 86_400_000;
const start = Date.UTC(2026, 0, 1);

function fixture(t: TestContext) {
  const store = open(':memory:');
  t.after(() => store.db.close());
  for (const sql of dotConnectSchema) store.run(sql);
  let at = start;
  const options = {sessionKey: randomBytes(32), clock: () => at};
  const service = createDotConnect(store, options);
  function join(name: string) {
    const pair = service.begin(name);
    const ref = service.requestOwner('owner', pair.approvalId);
    service.approve(ref, pair.approvalId);
    const grant = service.finish(pair.browserProof);
    if (grant.state !== 'connected') throw new Error('Test enrollment failed');
    return {...grant, ref};
  }
  return {join, store, service, restart: () => createDotConnect(store, options),
    advance: (duration: number) => {at += duration;}};
}

test('daily rotations keep one lasting internal key, and access ends exactly 400 days after the last one', t => {
  const {join, store, advance, restart} = fixture(t);
  const first = join('alpha');
  let end = 0;
  let session = first.session;
  for (let i=1; i<30; i++) {
    advance(day-90_000);
    const service = restart();
    const before = service.authorize(session, true);
    assert.ok(before.session === session);
    advance(90_000);
    const after = service.authorize(session, true);
    assert.ok(after.session !== session && after.bearer !== before.bearer);
    assert.equal(after.memberId, first.memberId);
    end = start+(i+400)*day;
    assert.equal(after.expiresAt, end);
    const keys = store.all('SELECT digest,until FROM keys WHERE member=? ORDER BY until DESC',first.memberId);
    // The previous key only lives long enough for a request already in flight.
    assert.equal(keys.length, 2);
    assert.equal(keys[1].until, start+i*day+90_000);
    assert.ok(keys[0].digest === digest(after.bearer));
    assert.equal(keys[0].until, end);
    assert.ok(restart().authorize(session,true).session === after.session);
    session = after.session;
  }
  advance(400*day-1);
  assert.equal(restart().authorize(session,false).expiresAt,end);
  advance(1);
  assert.throws(()=>restart().authorize(session,true),DotConnectUnavailable);
  assert.equal(restart().ownerStatus(first.ref)?.connected,false);
});

test('disconnect during rotation grace stops both credentials, preserves sibling and reconnects only by new approval', t => {
  const {join, store, service, advance, restart} = fixture(t);
  const first = join('alpha');
  const second = join('beta');
  advance(day);
  const rotated = service.authorize(first.session,true);
  assert.ok(service.authorize(first.session,false).session === rotated.session);
  service.disconnect(first.ref);
  assert.equal(store.one('SELECT count(*) n FROM keys WHERE member=?', first.memberId).n,0);
  for (const old of [first.session,rotated.session]) {
    assert.throws(()=>restart().authorize(old,true),DotConnectUnavailable);
  }
  assert.equal(service.authorize(second.session,true).memberId,second.memberId);
  const replacement = join('alpha');
  assert.equal(replacement.memberId,first.memberId);
  assert.equal(service.authorize(replacement.session,true).memberId,first.memberId);
  for (const old of [first.session,rotated.session]) {
    assert.throws(()=>service.authorize(old,false),DotConnectUnavailable);
  }
});

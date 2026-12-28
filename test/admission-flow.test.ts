import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { createDotConnect, dotConnectSchema, EnrollmentFull, EnrollmentPaused } from '../src/dot-connect.ts';
import { open } from '../src/store.ts';

function fixture(t: TestContext) {
  const store = open(':memory:');
  t.after(() => store.db.close());
  for (const statement of dotConnectSchema) store.run(statement);
  let paused = false;
  store.run('CREATE TABLE admissions(id INTEGER PRIMARY KEY)');
  const charges = () => store.one('SELECT count(*) n FROM admissions').n;
  const service = createDotConnect(store, {
    sessionKey: randomBytes(32),
    admissionState(consume = false) {
      if (paused) return 'paused';
      if (charges() >= 1) return 'full';
      if (consume) store.run('INSERT INTO admissions DEFAULT VALUES');
      return 'open';
    }
  });
  return {service, store, pause: () => { paused = true; }, charges};
}

test('two approvals can compete for one admission and only the first committed grant spends it', t => {
  const {service, charges} = fixture(t);
  const first = service.begin('alpha_dot');
  const second = service.begin('beta_dot');
  service.approve('ownerA', first.approvalId);
  service.approve('ownerB', second.approvalId);
  assert.equal(charges(), 0);

  const grant = service.finish(second.browserProof);
  assert.equal(grant.state, 'connected');
  assert.equal(charges(), 1);
  assert.deepEqual(service.finish(second.browserProof), grant);
  assert.throws(() => service.finish(first.browserProof), EnrollmentFull);
  const third = service.begin('gamma_dot');
  assert.throws(() => service.approve('ownerC', third.approvalId), EnrollmentFull);
  assert.equal(charges(), 1);
});

test('a pause blocks new approvals and outstanding grants without spending admission', t => {
  const {service, pause, charges} = fixture(t);
  const first = service.begin('alpha_dot');
  const second = service.begin('beta_dot');
  service.approve('ownerA', first.approvalId);
  pause();
  assert.throws(() => service.approve('ownerB', second.approvalId), EnrollmentPaused);
  assert.throws(() => service.finish(first.browserProof), EnrollmentPaused);
  assert.equal(charges(), 0);
});

test('an eligible owner reconnects while full or paused without spending another admission', t => {
  const {service, pause, charges} = fixture(t);
  function connect() {
    const pair = service.begin('alpha_dot');
    service.approve('ownerA', pair.approvalId);
    const grant = service.finish(pair.browserProof);
    assert.ok(grant.state === 'connected');
    return grant.memberId;
  }
  const member = connect();
  service.disconnect('ownerA');
  assert.equal(connect(), member);
  pause();
  service.disconnect('ownerA');
  assert.equal(connect(), member);
  assert.equal(charges(), 1);
});

test('a failed member insert rolls back admission and leaves the grant retryable', t => {
  const {service, store, charges} = fixture(t);
  const pair = service.begin('alpha_dot');
  service.approve('ownerA', pair.approvalId);
  store.run("CREATE TRIGGER fail_join BEFORE INSERT ON members BEGIN SELECT RAISE(ABORT, 'failed join'); END");
  assert.throws(() => service.finish(pair.browserProof), /failed join/);
  assert.equal(charges(), 0);
  store.run('DROP TRIGGER fail_join');
  assert.equal(service.finish(pair.browserProof).state, 'connected');
  assert.equal(charges(), 1);
});
